// Tool reads happen inside the dispatch transaction. An answer is published
// only if every result the provider saw is still available to the same people.
import { and, asc, count, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import type { ReadCall, ReadTool } from '../../shared/agent-knowledge-tools'
import { documentDisplayPaths, folderDisplayPath, resolveDocFolder, resolveDocument, shownName, type DocFolder } from '../../shared/docs'
import type { Memory, Person, PersonAccess, Role } from '../../shared/types'
import { rankMemories } from '../memory-search'
import type { Asked } from './agent-access'
import { canReadFolder, readableVersion, type KnowledgeAudience } from './agent-knowledge-access'
import { ownerIdIn } from './agents'
import { loadWorld, subtree } from './document-access'
import type { World } from './document-access'
import { documentContains, documentSnippet } from './document-search'
import { documentVersions as old } from './document-versions-schema'
import { shareDocsLock } from './documents'
import { documents as files } from './documents-schema'
import { drizzleOn, type Tx } from './drizzle'
import { memoriesOf } from './memories'
import { sees } from './opening'
import { NAME_LOCK } from './person-names'
import { writerStillRuns } from './routine-writer'
import { shareSkillsLock, skillScope } from './skills'
import { skills } from './skills-schema'
import { hasOtherThread, threadKnowledge } from './thread-lookups'
import { searchWiki, WIKI_LOCK } from './wiki'
import { likeAnywhere, pageKey, searchWords } from './wiki-rules'
import { wikiPages } from './wiki-schema'

const SKILLS: ReadTool[] = ['list_skills', 'read_skill']
export const WIKI: ReadTool[] = ['wiki_index', 'wiki_search', 'wiki_read']
const DOCS: ReadTool[] = ['docs_list', 'docs_search', 'docs_read']
const ITEMS = 16
const TEXT = 8000

type Page = { key: string; hash: string }
type File = { id: string; folder: string; name: string; path: string; version: number }
type Folder = Pick<DocFolder, 'id' | 'name'> & { path: string; fileCount: number }

export interface KnowledgeRead {
  call: ReadCall
  output: string
  lines?: string[]
  notes?: Pick<Memory, 'id' | 'text'>[]
  pages?: Page[]
  recipes?: { id: string; updatedAt: number }[]
  documents?: File[]
  folders?: Folder[]
  // Server only. A path must keep identifying the same readable folder.
  selectedFolder?: string
}

// Whether the wiki is all these read: words everyone on the team has.
export const readsOnlyWiki = (reads: readonly KnowledgeRead[]): boolean => reads.every(r => WIKI.includes(r.call.name))

export async function audienceOf(c: PoolClient, a: Asked, personal: boolean): Promise<KnowledgeAudience> {
  if (a.conversation.kind === 'dm') return { kind: 'dm', personal }
  // Offline people are readers too. Use the same access data as an opening.
  const owner = await ownerIdIn(c)
  const { rows } = await c.query<{ id: string; name: string; about: string; role: Role; access: PersonAccess | null }>(
    'SELECT id, name, about, role, effective_access(id, access) AS access FROM people WHERE removed_at IS NULL')
  const people: Person[] = rows.map(({ id, name, about, role, access }) => ({ id, name, about, role, ...(access ? { access } : {}) }))
  return { kind: 'channel', readers: people.filter(p => sees(p, a.conversation, owner)) }
}

// The folders the agent reads there, for whoever will read what it says, and all that whoever asked may know about.
export async function readableFolders(c: PoolClient, a: Asked, personal: boolean): Promise<{ folders: DocFolder[]; world: World } | undefined> {
  // Most installations have no grants. Avoid fetching a folder tree for every mention.
  if (!personal && !(await c.query(
    `SELECT 1 FROM document_folder_agent_access WHERE agent_id = $1
     UNION ALL SELECT 1 FROM document_folders WHERE all_agents = 'read' LIMIT 1`, [a.agent.id])).rowCount) return undefined
  const audience = await audienceOf(c, a, personal)
  const world = await loadWorld(c, a.person)
  return { folders: world.folders.filter(f => canReadFolder(a.person, a.agent, audience, world.folders, f.id)), world }
}

const missing = JSON.stringify({ available: false })
// A folder no id or display path names: unknown and unreadable look the same.
const missingFolder = JSON.stringify({ available: false })
// More than one readable folder shows that path: the id docs_list gave for each always works.
const ambiguousFolder = JSON.stringify({ available: false, ambiguous: true, use: 'the folder id from docs_list' })
const ambiguousDocument = JSON.stringify({ available: false, ambiguous: true, use: 'the document id from docs_list or docs_search' })

// The service receives no recipe until it asks. Store only server-side
// revision pointers alongside the result so an intervening edit revokes it.
type RecipeCall = Extract<ReadCall, { name: 'list_skills' | 'read_skill' }>
async function recipeResult(db: Tx, scope: ReturnType<typeof skillScope>, call: RecipeCall): Promise<KnowledgeRead> {
  const identity = { id: skills.id, name: skills.name, updatedAt: skills.updatedAt }
  if (call.name === 'read_skill') {
    const [row] = await db.select({ ...identity, text: sql<string>`left(${skills.body}, 12000)`,
      truncated: sql<boolean>`length(${skills.body}) > 12000` })
      .from(skills).where(and(scope, eq(skills.name, call.skill)))
    if (!row) return { call, output: missing }
    const { id, updatedAt, ...value } = row
    return { call, output: JSON.stringify(value), recipes: [{ id, updatedAt }] }
  }
  const q = likeAnywhere(call.query)
  const rows = await db.select({ ...identity, description: sql<string>`left(${skills.description}, 240)` })
    .from(skills).where(and(scope, call.query ? or(ilike(skills.name, q), ilike(skills.description, q)) : undefined))
    .orderBy(asc(skills.name)).limit(ITEMS)
  return {
    call, output: JSON.stringify({ skills: rows.map(({ name, description }) => ({ name, description })) }),
    recipes: rows.map(({ id, updatedAt }) => ({ id, updatedAt }))
  }
}

async function pageVersions(db: Tx, keys: string[]): Promise<Page[]> {
  if (!keys.length) return []
  return db.select({ key: wikiPages.key, hash: wikiPages.hash }).from(wikiPages).where(inArray(wikiPages.key, keys))
}

async function wikiResult(db: Tx, call: Extract<ReadCall, { name: 'wiki_index' | 'wiki_search' | 'wiki_read' }>): Promise<KnowledgeRead> {
  if (call.name === 'wiki_read') {
    const [page] = await db.select({ key: wikiPages.key, hash: wikiPages.hash, title: wikiPages.title, text: sql<string>`left(${wikiPages.body}, ${TEXT})`,
      truncated: sql<boolean>`length(${wikiPages.body}) > ${TEXT}` })
      .from(wikiPages).where(eq(wikiPages.key, pageKey(call.page)))
    if (!page) return { call, output: missing }
    const { key, hash, ...source } = page
    return { call, output: JSON.stringify(source), pages: [{ key, hash }] }
  }
  const rows = call.name === 'wiki_search'
    ? await searchWiki(db, searchWords(call.query), ITEMS)
    : await db.select({ key: wikiPages.key, hash: wikiPages.hash, title: wikiPages.title, summary: sql<string>`left(${wikiPages.summary}, 200)` })
      .from(wikiPages).orderBy(desc(wikiPages.updatedAt), asc(wikiPages.key)).limit(ITEMS)
  const pages = rows.map(({ key, hash }) => ({ key, hash }))
  const sources = rows.map(({ key, hash, ...source }) => source)
  return { call, output: JSON.stringify(sources), pages }
}

// A team file must never expose personal revisions from before it was shared.
const official = and(eq(old.documentId, files.id), eq(old.n, files.officialVersion), isNull(old.privateTo), sql`${old.n} < ${files.version}`)
const current = sql`(${files.status} IS NULL OR (${files.status} = 'official' AND ${files.officialVersion} = ${files.version}))`
const readable = or(current, and(inArray(files.status, ['review', 'draft']), sql`${old.n} IS NOT NULL`))
const versionColumns = {
  id: files.id, name: files.name, folder: files.folderId, status: files.status, version: files.version,
  officialVersion: files.officialVersion, trashedAt: files.trashedAt
}

// Count direct files only. Apply the same approval and privacy checks as
// the file list before counting, without its limit on individual results.
async function fileCounts(db: Tx, ids: string[]): Promise<Map<string, number>> {
  if (!ids.length) return new Map()
  const rows = await db.select({ id: files.folderId, n: count() }).from(files).leftJoin(old, official)
    .where(and(inArray(files.folderId, ids), isNull(files.trashedAt), readable))
    .groupBy(files.folderId)
  return new Map(rows.map(({ id, n }) => [id, n]))
}

function visibleParent(folder: DocFolder, allowed: Set<string>): string | undefined {
  return folder.parentId && allowed.has(folder.parentId) ? folder.parentId : undefined
}

// Every document the agent may read, by its metadata alone. A reference is matched here before any body is loaded, so
// neither a draft, a trashed file nor an ambiguous match sends text to the service.
async function readableDocuments(db: Tx, allowed: Set<string>) {
  const rows = await db.select(versionColumns).from(files).leftJoin(old, official)
    .where(and(inArray(files.folderId, [...allowed]), isNull(files.trashedAt), readable))
  return rows.filter(row => readableVersion(row)).map(({ id, name, folder }) => ({ id, name, folderId: folder }))
}

async function documentResult(db: Tx, folders: DocFolder[], call: Extract<ReadCall, { name: 'docs_list' | 'docs_search' | 'docs_read' }>): Promise<KnowledgeRead> {
  const ref = call.name === 'docs_read' ? null : call.folder
  const allowed = new Set(folders.map(f => f.id))
  const found = ref ? resolveDocFolder(ref, allowed, folders) : undefined
  if (found === 'ambiguous') return { call, output: ambiguousFolder }
  if (ref && !found) return { call, output: missingFolder }
  const selectedFolder = found?.id
  const pathOf = documentDisplayPaths(folders, allowed)
  const named = call.name === 'docs_read' ? resolveDocument(call.document, await readableDocuments(db, allowed), pathOf) : undefined
  if (named === 'ambiguous') return { call, output: ambiguousDocument }
  if (call.name === 'docs_read' && !named) return { call, output: missing }
  const ids = !selectedFolder ? [...allowed]
    : call.name === 'docs_list' ? [selectedFolder] : [...subtree(folders, selectedFolder)]
  // Choose the readable version BEFORE filtering by text. A draft must not
  // contribute a match, excerpt or summary, even if its approved body is null.
  const body = sql`CASE WHEN ${current} THEN ${files.body} ELSE ${old.body} END`
  const summary = sql`CASE WHEN ${current} THEN ${files.summary} ELSE ${old.summary} END`
  const q = call.name === 'docs_search' ? call.query : undefined
  const scope = and(
    inArray(files.folderId, ids), isNull(files.trashedAt),
    readable,
    named ? eq(files.id, named.id) : undefined,
    q ? or(documentContains(files.name, q), documentContains(summary, q), documentContains(body, q)) : undefined
  )
  const rows = await db.select({
    ...versionColumns,
    summary: sql<string>`left(${summary}, 200)`,
    ...(call.name === 'docs_read' ? {
      text: sql<string | null>`left(${body}, ${TEXT})`, truncated: sql<boolean>`coalesce(length(${body}), 0) > ${TEXT}`
    } : call.name === 'docs_search' ? {
      excerpt: documentSnippet(body, call.query)
    } : {})
  }).from(files).leftJoin(old, official)
    .where(scope).orderBy(asc(files.name), asc(files.id)).limit(ITEMS)
  const documents = rows.flatMap(row => {
    const version = readableVersion(row)
    if (!version) return []
    const { status, officialVersion, trashedAt, ...source } = row
    return [{ ...source, name: shownName(row.name), path: pathOf({ folderId: row.folder, name: row.name }), version }]
  })
  if (call.name === 'docs_read') return { call, documents, output: documents[0] ? JSON.stringify(documents[0]) : missing }
  if (call.name === 'docs_search') return { call, selectedFolder, documents, output: JSON.stringify({ documents }) }
  // A child may have its own access. Never expose an invisible parent's id or title. Its path is the string a later
  // call may give back to name it (resolveDocFolder).
  const listed = folders.filter(f => visibleParent(f, allowed) === selectedFolder)
    .sort((a, b) => a.id.localeCompare(b.id)).slice(0, ITEMS)
  const counts = await fileCounts(db, listed.map(f => f.id))
  const children = listed.map(({ id, name }) => ({
    id, name: shownName(name), path: folderDisplayPath(folders, id, allowed), fileCount: counts.get(id) ?? 0
  }))
  return { call, selectedFolder, folders: children, documents, output: JSON.stringify({ folders: children, documents }) }
}

// Revalidate only the sources sent to the provider. Unrelated edits must
// neither invalidate a list nor cause a search to run again on a later round.
async function stillReadable(db: Tx, folders: DocFolder[], reads: readonly KnowledgeRead[]): Promise<boolean> {
  const pages = reads.flatMap(r => r.pages ?? [])
  if (pages.length) {
    const now = new Map((await pageVersions(db, pages.map(p => p.key))).map(p => [p.key, p.hash]))
    if (pages.some(p => now.get(p.key) !== p.hash)) return false
  }
  const visible = new Map(folders.map(f => [f.id, f]))
  const allowed = new Set(visible.keys())
  const pathOf = documentDisplayPaths(folders, allowed)
  let metadata: ReturnType<typeof readableDocuments> | undefined
  const live = () => metadata ??= readableDocuments(db, allowed)
  for (const { call, selectedFolder, documents, folders: children } of reads) {
    if (call.name === 'docs_read' && documents?.[0]) {
      const now = resolveDocument(call.document, await live(), pathOf)
      if (typeof now !== 'object' || now.id !== documents[0].id) return false
    }
    if (call.name !== 'docs_list' && call.name !== 'docs_search') continue
    if (selectedFolder) {
      const now = call.folder ? resolveDocFolder(call.folder, allowed, folders) : undefined
      if (typeof now !== 'object' || now.id !== selectedFolder) return false
      // A nested folder can move without changing the file it contains.
      if (call.name === 'docs_search') {
        const within = subtree(folders, selectedFolder)
        if (documents?.some(d => !within.has(d.folder))) return false
      }
    }
    for (const child of children ?? []) {
      const current = visible.get(child.id)
      if (!current || shownName(current.name) !== child.name || folderDisplayPath(folders, child.id, allowed) !== child.path
        || visibleParent(current, allowed) !== selectedFolder) return false
    }
  }
  // A new file elsewhere keeps the answer, as it does for a list of documents. A lower count can mean a file was
  // trashed, moved or withdrawn. The total alone cannot show a removal that an addition made up for.
  const listed = reads.flatMap(r => r.folders ?? [])
  const counts = await fileCounts(db, [...new Set(listed.map(f => f.id))])
  if (listed.some(f => (counts.get(f.id) ?? 0) < f.fileCount)) return false
  const used = reads.flatMap(r => r.documents ?? [])
  if (!used.length) return true
  if (used.some(d => !allowed.has(d.folder))) return false
  const rows = await db.select(versionColumns).from(files).leftJoin(old, official)
    .where(and(inArray(files.id, used.map(d => d.id)), readable, isNull(files.trashedAt)))
  const now = new Map(rows.map(r => [r.id, r]))
  return used.every(d => {
    const row = now.get(d.id)
    return row && row.folder === d.folder && pathOf({ folderId: row.folder, name: row.name }) === d.path && readableVersion(row) === d.version
  })
}

export async function knowledgeFor(c: PoolClient, a: Asked, personal: boolean, reads: readonly KnowledgeRead[], next: readonly ReadCall[] = [], searchable: Memory[] = []) {
  // A routine whose writer lost access looks nothing up, and what it had read for them goes no further.
  if (!(await writerStillRuns(c, a))) {
    return reads.length > 0 || next.length > 0 ? undefined : { offered: [], results: [] }
  }
  const [only] = next
  if (only?.name === 'search_threads' || only?.name === 'read_thread' || reads[0]?.call.name === 'search_threads') {
    const found = next.length > 1 ? undefined : await threadKnowledge(c, a, reads, only)
    return found && { offered: found.offered, results: found.result ? [found.result] : [] }
  }
  // The first call can search private notes. No other tool can supply the
  // query or use the result. Keep identifiers out of the provider's input.
  const privateChat = a.conversation.kind === 'dm' && !a.routine && !a.requestThreadId
  if (only?.name === 'search_memories') {
    if (next.length > 1 || !privateChat || reads.length || !searchable.length) return undefined
    const notes: NonNullable<KnowledgeRead['notes']> = []
    let room = TEXT
    for (const { id, text } of rankMemories(searchable, only.query, 5)) {
      if (text.length > room) break
      notes.push({ id, text })
      room -= text.length
    }
    const output = JSON.stringify({ notes: notes.map(m => m.text) })
    return { offered: [], results: [{ call: only, output, notes }] }
  }
  if (reads.some(r => r.call.name === 'search_memories')) {
    const notes = reads[0]?.notes
    if (!privateChat || only || reads.length !== 1 || !notes) return undefined
    const current = new Map((await memoriesOf(c, a.person.id, true)).map(m => [m.id, m]))
    for (const note of notes) {
      const row = current.get(note.id)
      if (!row || row.text !== note.text) return undefined
    }
    return { offered: [], results: [] }
  }
  const calls = [...reads.map(r => r.call), ...next]
  // Roles and the conversation are locked already. Joining by invitation
  // takes the names lock and also changes the audience of an open channel.
  const needsDocs = calls.some(k => DOCS.includes(k.name))
  const needsRecipes = calls.some(k => SKILLS.includes(k.name))
  if ((needsDocs || needsRecipes) && a.conversation.kind === 'channel' && !a.conversation.people) {
    await c.query('SELECT pg_advisory_xact_lock_shared($1)', [NAME_LOCK])
  }
  if (calls.some(k => WIKI.includes(k.name))) await c.query('SELECT pg_advisory_xact_lock_shared($1)', [WIKI_LOCK])
  if (needsDocs) await shareDocsLock(c)
  if (needsRecipes) await shareSkillsLock(c)
  const { folders } = await readableFolders(c, a, personal) ?? { folders: [] }
  const offered: ReadTool[] = [...(a.agent.wiki === 'read' ? WIKI : []), ...(folders.length ? DOCS : [])]
  const db = drizzleOn(c)
  if (privateChat && !calls.length && searchable.length) offered.push('search_memories')
  if (!calls.length && await hasOtherThread(c, a)) offered.push('search_threads')
  // First check assignment without loading texts or the audience in
  // installations where no agent uses a recipe.
  let scope = skillScope(db, a.agent.id, true)
  const available = async () => (await db.select({ id: skills.id }).from(skills).where(scope).limit(1)).length > 0
  if (await available()) {
    const who = await audienceOf(c, a, personal)
    if (who.kind === 'dm') offered.push(...SKILLS)
    else if (who.readers.some(p => p.id === a.person.id)) {
      const assigned = who.readers.every(p => seesAgent(p, [], a.agent.id))
      if (!assigned) scope = skillScope(db, a.agent.id, false)
      if (assigned || await available()) offered.push(...SKILLS)
    }
  }
  const used = reads.flatMap(r => r.recipes ?? [])
  if (used.length) {
    const rows = await db.select({ id: skills.id, updatedAt: skills.updatedAt }).from(skills)
      .where(and(scope, inArray(skills.id, used.map(r => r.id))))
    const versions = new Map(rows.map(r => [r.id, r.updatedAt]))
    if (used.some(r => versions.get(r.id) !== r.updatedAt)) return undefined
  }
  if (calls.some(call => !offered.includes(call.name)) || !(await stillReadable(db, folders, reads))) return undefined
  const lookUp = async (call: ReadCall): Promise<KnowledgeRead> => {
    switch (call.name) {
      case 'list_skills': case 'read_skill': return await recipeResult(db, scope, call)
      case 'wiki_index': case 'wiki_search': case 'wiki_read': return await wikiResult(db, call)
      case 'docs_list': case 'docs_search': case 'docs_read': { return await documentResult(db, folders, call) }
      // Answered above, and never next to another.
      default: { throw new Error(`${call.name} goes alone`) }
    }
  }
  const results: KnowledgeRead[] = []
  for (const call of next) {
    // oxlint-disable-next-line eslint/no-await-in-loop -- they share this transaction and its one connection
    results.push(await lookUp(call))
  }
  return { offered, results }
}

// Whether all that keeps these reads from standing (knowledgeFor) is a wiki page edited since: each page is still there,
// and everything else holds for the same people. Asked in the transaction that found they don't, under its locks.
export async function onlyEdited(c: PoolClient, a: Asked, personal: boolean, reads: readonly KnowledgeRead[], next: readonly ReadCall[] = []): Promise<boolean> {
  const pages = reads.flatMap(r => r.pages ?? [])
  const now = await pageVersions(drizzleOn(c), pages.map(p => p.key))
  return pages.length > 0 && pages.every(p => now.some(n => n.key === p.key))
    && await knowledgeFor(c, a, personal, reads.map(r => ({ ...r, pages: [] })), next) !== undefined
}
