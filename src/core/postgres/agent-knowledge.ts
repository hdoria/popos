// Tool reads happen inside the dispatch transaction. An answer is published
// only if every result the provider saw is still available to the same people.
import { and, asc, desc, eq, ilike, inArray, isNull, or, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import type { ReadCall, ReadTool } from '../../shared/agent-knowledge-tools'
import type { DocFolder } from '../../shared/docs'
import type { Person, PersonAccess, Role } from '../../shared/types'
import type { Asked } from './agent-access'
import { canReadFolder, readableVersion, type KnowledgeAudience } from './agent-knowledge-access'
import { ownerIdIn } from './agents'
import { loadWorld, subtree } from './document-access'
import { documentVersions as old } from './document-versions-schema'
import { shareDocsLock } from './documents'
import { documents as files } from './documents-schema'
import { drizzleOn, type Tx } from './drizzle'
import { sees } from './opening'
import { NAME_LOCK } from './person-names'
import { searchWiki, WIKI_LOCK } from './wiki'
import { likeAnywhere, pageKey, searchWords } from './wiki-rules'
import { wikiPages } from './wiki-schema'

const WIKI: ReadTool[] = ['wiki_index', 'wiki_search', 'wiki_read']
const DOCS: ReadTool[] = ['docs_list', 'docs_search', 'docs_read']
export const MAX_READS = 3
const ITEMS = 16
const TEXT = 8000

type Page = { key: string; hash: string }
type File = { id: string; folder: string; name: string; version: number }
type Folder = Pick<DocFolder, 'id' | 'name'>

export interface KnowledgeRead {
  call: ReadCall
  output: string
  pages?: Page[]
  documents?: File[]
  folders?: Folder[]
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

async function documentResult(db: Tx, folders: DocFolder[], call: Extract<ReadCall, { name: 'docs_list' | 'docs_search' | 'docs_read' }>): Promise<KnowledgeRead> {
  const folder = call.name === 'docs_read' ? null : call.folder
  const allowed = new Set(folders.map(f => f.id))
  if (folder && !allowed.has(folder)) return { call, output: missing }
  const ids = folder ? [...subtree(folders, folder)] : [...allowed]
  // Choose the readable version BEFORE filtering by text. A draft must not
  // contribute a match, excerpt or summary, even if its approved body is null.
  const body = sql`CASE WHEN ${current} THEN ${files.body} ELSE ${old.body} END`
  const summary = sql`CASE WHEN ${current} THEN ${files.summary} ELSE ${old.summary} END`
  const q = call.name === 'docs_search' ? likeAnywhere(call.query) : undefined
  const scope = and(
    inArray(files.folderId, ids), isNull(files.trashedAt),
    readable,
    call.name === 'docs_read' ? eq(files.id, call.document) : undefined,
    q ? or(ilike(files.name, q), ilike(summary, q), ilike(body, q)) : undefined
  )
  const rows = await db.select({
    ...versionColumns,
    summary: sql<string>`left(${summary}, 200)`,
    ...(call.name === 'docs_read' ? {
      text: sql<string | null>`left(${body}, ${TEXT})`, truncated: sql<boolean>`coalesce(length(${body}), 0) > ${TEXT}`
    } : call.name === 'docs_search' ? {
      excerpt: sql<string | null>`substring(${body} from greatest(1, strpos(lower(${body}), lower(${call.query})) - 60) for 200)`
    } : {})
  }).from(files).leftJoin(old, official)
    .where(scope).orderBy(asc(files.name), asc(files.id)).limit(ITEMS)
  const documents = rows.flatMap(row => {
    const version = readableVersion(row)
    if (!version) return []
    const { status, officialVersion, trashedAt, ...source } = row
    return [{ ...source, version }]
  })
  if (call.name === 'docs_read') return { call, documents, output: documents[0] ? JSON.stringify(documents[0]) : missing }
  if (call.name === 'docs_search') return { call, documents, output: JSON.stringify({ documents }) }
  // A child may have its own access. Never expose an invisible parent's id or title.
  const children = folders.filter(f => (f.parentId && allowed.has(f.parentId) ? f.parentId : null) === folder)
    .sort((a, b) => a.id.localeCompare(b.id)).slice(0, ITEMS).map(({ id, name }) => ({ id, name }))
  return { call, folders: children, documents, output: JSON.stringify({ folders: children, documents }) }
}

// Revalidate only the sources sent to the provider. Unrelated edits must
// neither invalidate a list nor cause a search to run again on a later round.
async function stillReadable(db: Tx, folders: DocFolder[], reads: readonly KnowledgeRead[]): Promise<boolean> {
  const pages = reads.flatMap(r => r.pages ?? [])
  if (pages.length) {
    const now = new Map((await pageVersions(db, pages.map(p => p.key))).map(p => [p.key, p.hash]))
    if (pages.some(p => now.get(p.key) !== p.hash)) return false
  }
  const allowed = new Map(folders.map(f => [f.id, f.name]))
  if (reads.some(r => r.folders?.some(f => allowed.get(f.id) !== f.name))) return false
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

export async function knowledgeFor(c: PoolClient, a: Asked, personal: boolean, reads: readonly KnowledgeRead[], next?: ReadCall) {
  const calls = [...reads.map(r => r.call), ...(next ? [next] : [])]
  // Roles and the conversation are locked already. Joining by invitation
  // takes the names lock and also changes the audience of an open channel.
  const needsDocs = calls.some(k => DOCS.includes(k.name))
  if (needsDocs && a.conversation.kind === 'channel' && !a.conversation.people) {
    await c.query('SELECT pg_advisory_xact_lock_shared($1)', [NAME_LOCK])
  }
  if (calls.some(k => WIKI.includes(k.name))) await c.query('SELECT pg_advisory_xact_lock_shared($1)', [WIKI_LOCK])
  if (needsDocs) await shareDocsLock(c)
  const folders = await foldersFor(c, a, personal)
  const offered = [...(a.agent.wiki === 'read' ? WIKI : []), ...(folders.length ? DOCS : [])]
  const db = drizzleOn(c)
  if (calls.some(call => !offered.includes(call.name)) || !(await stillReadable(db, folders, reads))) return undefined
  if (!next) return { offered, result: undefined }
  switch (next.name) {
    case 'wiki_index': case 'wiki_search': case 'wiki_read': return { offered, result: await wikiResult(db, next) }
    default: return { offered, result: await documentResult(db, folders, next) }
  }
}
