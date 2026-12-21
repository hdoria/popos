// Tool reads happen inside the dispatch transaction. An answer is published
// only if every result the provider saw is still available to the same people.
import { and, asc, count, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import type { ReadCall, ReadTool } from '../../shared/agent-knowledge-tools'
import { looseName, resolveDocFolder, type DocFolder } from '../../shared/docs'
import type { Memory, Person, PersonAccess, Role } from '../../shared/types'
import { rankMemories } from '../memory-search'
import type { Asked } from './agent-access'
import { canReadFolder, readableVersion, type KnowledgeAudience } from './agent-knowledge-access'
import { ownerIdIn } from './agents'
import { loadWorld, subtree } from './document-access'
import { documentContains, documentSnippet } from './document-search'
import { documentVersions as old } from './document-versions-schema'
import { shareDocsLock } from './documents'
import { documents as files } from './documents-schema'
import { drizzleOn, type Tx } from './drizzle'
import { memoriesOf } from './memories'
import { sees } from './opening'
import { NAME_LOCK } from './person-names'
import { shareSkillsLock, skillScope } from './skills'
import { skills } from './skills-schema'
import { hasOtherThread, threadKnowledge } from './thread-lookups'
import { searchWiki, WIKI_LOCK } from './wiki'
import { likeAnywhere, pageKey, searchWords } from './wiki-rules'
import { wikiPages } from './wiki-schema'

const SKILLS: ReadTool[] = ['list_skills', 'read_skill']
const WIKI: ReadTool[] = ['wiki_index', 'wiki_search', 'wiki_read']
const DOCS: ReadTool[] = ['docs_list', 'docs_search', 'docs_read']
export const MAX_READS = 3
const ITEMS = 16
const TEXT = 8000

type Page = { key: string; hash: string }
type File = { id: string; folder: string; name: string; version: number }
type Folder = Pick<DocFolder, 'id' | 'name'> & { fileCount: number }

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

async function audienceOf(c: PoolClient, a: Asked, personal: boolean): Promise<KnowledgeAudience> {
  if (a.conversation.kind === 'dm') return { kind: 'dm', personal }
  // Offline people are readers too. Use the same access data as an opening.
  const owner = await ownerIdIn(c)
  const { rows } = await c.query<{ id: string; name: string; about: string; role: Role; access: PersonAccess | null }>(
    'SELECT id, name, about, role, access FROM people WHERE removed_at IS NULL')
  const people: Person[] = rows.map(({ id, name, about, role, access }) => ({ id, name, about, role, ...(access ? { access } : {}) }))
  return { kind: 'channel', readers: people.filter(p => sees(p, a.conversation, owner)) }
}

async function foldersFor(c: PoolClient, a: Asked, personal: boolean): Promise<DocFolder[]> {
  // Most installations have no grants. Avoid fetching a folder tree for every mention.
  if (!personal && !(await c.query(
    `SELECT 1 FROM document_folder_agent_access WHERE agent_id = $1
     UNION ALL SELECT 1 FROM document_folders WHERE all_agents = 'read' LIMIT 1`, [a.agent.id])).rowCount) return []
  const audience = await audienceOf(c, a, personal)
  const { folders } = await loadWorld(c, a.person)
  return folders.filter(f => canReadFolder(a.person, a.agent.id, audience, folders, f.id))
}

const missing = JSON.stringify({ available: false })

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

// Names are unique only within the readable selection. Match metadata first
// so neither a draft nor an ambiguous match supplies a body to the service.
async function namedDocument(db: Tx, ref: string, allowed: Set<string>, folders: DocFolder[]) {
  const parts = ref.split(/[/›>]/).map(s => s.trim()).filter(Boolean)
  const name = looseName(parts.pop() ?? '')
  if (!name) return
  const folder = parts.length ? resolveDocFolder(parts.join('/'), allowed, folders) : undefined
  if (parts.length && !folder) return
  const scope = folder ? eq(files.folderId, folder.id) : inArray(files.folderId, [...allowed])
  const rows = await db.select({ id: files.id, name: files.name }).from(files).leftJoin(old, official)
    .where(and(scope, isNull(files.trashedAt), readable))
  const matches = rows.filter(row => looseName(row.name) === name)
  return matches.length === 1 ? matches[0]!.id : undefined
}

async function documentResult(db: Tx, folders: DocFolder[], call: Extract<ReadCall, { name: 'docs_list' | 'docs_search' | 'docs_read' }>): Promise<KnowledgeRead> {
  const ref = call.name === 'docs_read' ? null : call.folder
  const allowed = new Set(folders.map(f => f.id))
  const selectedFolder = ref ? resolveDocFolder(ref, allowed, folders)?.id : undefined
  if (ref && !selectedFolder) return { call, output: missing }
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
    q ? or(documentContains(files.name, q), documentContains(summary, q), documentContains(body, q)) : undefined
  )
  const load = (id?: string) => db.select({
    ...versionColumns,
    summary: sql<string>`left(${summary}, 200)`,
    ...(call.name === 'docs_read' ? {
      text: sql<string | null>`left(${body}, ${TEXT})`, truncated: sql<boolean>`coalesce(length(${body}), 0) > ${TEXT}`
    } : call.name === 'docs_search' ? {
      excerpt: documentSnippet(body, call.query)
    } : {})
  }).from(files).leftJoin(old, official)
    .where(and(scope, id === undefined ? undefined : eq(files.id, id))).orderBy(asc(files.name), asc(files.id)).limit(ITEMS)
  let rows = await load(call.name === 'docs_read' ? call.document : undefined)
  if (call.name === 'docs_read' && !rows.length) {
    const id = await namedDocument(db, call.document, allowed, folders)
    if (id) rows = await load(id)
  }
  const documents = rows.flatMap(row => {
    const version = readableVersion(row)
    if (!version) return []
    const { status, officialVersion, trashedAt, ...source } = row
    return [{ ...source, version }]
  })
  if (call.name === 'docs_read') return { call, documents, output: documents[0] ? JSON.stringify(documents[0]) : missing }
  if (call.name === 'docs_search') return { call, selectedFolder, documents, output: JSON.stringify({ documents }) }
  // A child may have its own access. Never expose an invisible parent's id or title.
  const listed = folders.filter(f => visibleParent(f, allowed) === selectedFolder)
    .sort((a, b) => a.id.localeCompare(b.id)).slice(0, ITEMS)
  const counts = await fileCounts(db, listed.map(f => f.id))
  const children = listed.map(({ id, name }) => ({ id, name, fileCount: counts.get(id) ?? 0 }))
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
  for (const { call, selectedFolder, documents, folders: children } of reads) {
    if (call.name === 'docs_read' && documents?.[0] && call.document !== documents[0].id) {
      if (await namedDocument(db, call.document, allowed, folders) !== documents[0].id) return false
    }
    if (call.name !== 'docs_list' && call.name !== 'docs_search') continue
    if (selectedFolder) {
      if (!call.folder || resolveDocFolder(call.folder, allowed, folders)?.id !== selectedFolder) return false
      // A nested folder can move without changing the file it contains.
      if (call.name === 'docs_search') {
        const within = subtree(folders, selectedFolder)
        if (documents?.some(d => !within.has(d.folder))) return false
      }
    }
    for (const child of children ?? []) {
      const current = visible.get(child.id)
      if (!current || current.name !== child.name || visibleParent(current, allowed) !== selectedFolder) return false
    }
  }
  const listed = reads.flatMap(r => r.folders ?? [])
  const counts = await fileCounts(db, [...new Set(listed.map(f => f.id))])
  if (listed.some(f => (counts.get(f.id) ?? 0) !== f.fileCount)) return false
  const used = reads.flatMap(r => r.documents ?? [])
  if (!used.length) return true
  if (used.some(d => !allowed.has(d.folder))) return false
  const rows = await db.select(versionColumns).from(files).leftJoin(old, official)
    .where(and(inArray(files.id, used.map(d => d.id)), readable, isNull(files.trashedAt)))
  const now = new Map(rows.map(r => [r.id, r]))
  return used.every(d => {
    const row = now.get(d.id)
    return row && row.folder === d.folder && row.name === d.name && readableVersion(row) === d.version
  })
}

export async function knowledgeFor(c: PoolClient, a: Asked, personal: boolean, reads: readonly KnowledgeRead[], next?: ReadCall, searchable: Memory[] = []) {
  if (next?.name === 'search_threads' || next?.name === 'read_thread' || reads[0]?.call.name === 'search_threads') {
    return threadKnowledge(c, a, reads, next)
  }
  // The first call can search private notes. No other tool can supply the
  // query or use the result. Keep identifiers out of the provider's input.
  const privateChat = a.conversation.kind === 'dm' && !a.routine && !a.requestThreadId
  if (next?.name === 'search_memories') {
    if (!privateChat || reads.length || !searchable.length) return undefined
    const notes: NonNullable<KnowledgeRead['notes']> = []
    let room = TEXT
    for (const { id, text } of rankMemories(searchable, next.query, 5)) {
      if (text.length > room) break
      notes.push({ id, text })
      room -= text.length
    }
    const output = JSON.stringify({ notes: notes.map(m => m.text) })
    return { offered: [], result: { call: next, output, notes } }
  }
  if (reads.some(r => r.call.name === 'search_memories')) {
    const notes = reads[0]?.notes
    if (!privateChat || next || reads.length !== 1 || !notes) return undefined
    const current = new Map((await memoriesOf(c, a.person.id, true)).map(m => [m.id, m]))
    for (const note of notes) {
      const row = current.get(note.id)
      if (!row || row.text !== note.text) return undefined
    }
    return { offered: [], result: undefined }
  }
  const calls = [...reads.map(r => r.call), ...(next ? [next] : [])]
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
  const folders = await foldersFor(c, a, personal)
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
  if (!next) return { offered, result: undefined }
  switch (next.name) {
    case 'list_skills': case 'read_skill': return { offered, result: await recipeResult(db, scope, next) }
    case 'wiki_index': case 'wiki_search': case 'wiki_read': return { offered, result: await wikiResult(db, next) }
    default: return { offered, result: await documentResult(db, folders, next) }
  }
}
