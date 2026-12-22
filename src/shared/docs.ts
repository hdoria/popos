// Documentos: the team's files, kept in folders that say who sees them. The types and the few pure
// helpers the core and the page share. What a person or an agent may do with a folder is in
// doc-access.ts; how the files are kept (disk + index) is in core/docs.ts.
import type { ArtifactKind } from './types'

// What a document is, for the viewer: the artifact kinds that fit, plus Word and Excel.
export type DocKind = Extract<ArtifactKind, 'image' | 'markdown' | 'html' | 'pdf' | 'csv' | 'text'> | 'docx' | 'xlsx'

// The wiki's readable files (core/wiki-extract.ts ACCEPTS: keep in step), web pages and pictures.
// No video, audio, zip or anything else.
export const DOC_EXTENSIONS = ['.pdf', '.docx', '.xlsx', '.csv', '.txt', '.md', '.markdown', '.json', '.log', '.yml', '.yaml', '.html', '.htm', '.png', '.jpg', '.jpeg', '.gif', '.webp'] as const
export const MAX_DOC_BYTES = 20 * 1024 * 1024
export const MAX_SERVER_DOC_BYTES = 10 * 1024 * 1024

const KINDS: Record<string, DocKind> = {
  png: 'image', jpg: 'image', jpeg: 'image', gif: 'image', webp: 'image',
  md: 'markdown', markdown: 'markdown',
  html: 'html', htm: 'html',
  pdf: 'pdf', csv: 'csv', docx: 'docx', xlsx: 'xlsx',
  txt: 'text', json: 'text', log: 'text', yml: 'text', yaml: 'text'
}

const extOf = (name: string): string => {
  const i = name.lastIndexOf('.')
  return i > 0 ? name.slice(i + 1).toLowerCase() : ''
}

// The kind of a file by its extension; null for one Documentos doesn't take.
export const docKind = (name: string): DocKind | null => KINDS[extOf(name)] ?? null
export const acceptsDoc = (name: string): boolean => docKind(name) !== null

export type DocLevel = 'view' | 'edit' // what a person may do in a folder
export type AgentLevel = 'read' | 'write' // what an agent may do in a folder

// Who may do what in a folder. A sector is its head's agent id: every agent of that sector, as the org chart has it now.
export interface FolderAccess {
  everyone?: DocLevel // the whole team (every person)
  allAgents?: AgentLevel // every agent, the ones made later too
  people: Record<string, DocLevel> // person id
  sectors: Record<string /* head agent id */, AgentLevel>
  agents: Record<string /* agent id */, AgentLevel>
}

export const noAccess = (): FolderAccess => ({ people: {}, sectors: {}, agents: {} })

export interface DocFolder {
  audience?: string // PostgreSQL checks this when publishing a new revision into a team folder.
  id: string
  parentId: string | null
  name: string // also its directory name on disk
  rule: string // what belongs here, for people and for agents ("contratos assinados dos clientes")
  access: FolderAccess | null // null: inherits from the parent
  privateTo: string | null // person id: a personal folder, no one else's (owners and admins included)
  needsApproval: boolean // what agents (or the scan) save here waits for an approver; holds for every folder under it
  createdBy: string // an actor
  createdAt: number
}

// Where a document came from.
export interface DocOrigin {
  conversationId?: string
  messageId?: string
  artifactId?: string
  agentId?: string
  askedBy?: string // person id: whom the agent worked for
  routineId?: string
  threadId?: string // the thread of the conversation it came from
  sources?: string[] // what it was made from (document ids, page titles, links)
}

// Where a document stands in a folder that asks for approval. `null` on a Doc: no approval asked (or nobody marked it).
export type DocStatus = 'draft' | 'review' | 'official'

// A file a person dropped for the cataloguer to put away: pending (not yet), filed (it did), kept (stays in their personal folder).
export interface DocFiling {
  state: 'pending' | 'filed' | 'kept'
  by: string // person id who dropped it
  at: number
  note?: string
  suggestedFolderId?: string
  suggestedName?: string
}

export interface Doc {
  id: string
  folderId: string
  name: string // file name with extension; also its name on disk
  kind: DocKind
  summary: string
  size: number
  hash: string // sha256 of the current bytes
  version: number // 1, 2, 3…
  origin: DocOrigin
  createdBy: string // an actor
  createdAt: number
  updatedBy: string
  updatedAt: number
  trashedAt: number | null
  status: DocStatus | null
  officialVersion: number | null // the last approved version
  statusBy: string | null // an actor
  statusAt: number | null
  statusNote: string // what the approver asked to change
  routineId: string | null // the routine that keeps it up to date ("living" document)
  catalogedAt: number | null
  filing: DocFiling | null
  // PostgreSQL only: the current version has no text yet (a read that failed, or a file without words). An identical
  // re-upload can fill it without a new version, so the reading pane keys on it too.
  textless?: true
}

export interface DocVersion {
  id: number
  docId: string
  n: number
  at: number
  by: string
  note: string
  size: number
  hash: string
}

export type DocAction = 'created' | 'version' | 'moved' | 'renamed' | 'trashed' | 'restored' | 'reverted' | 'saved-from-chat' | 'approved' | 'changes-asked' | 'made-official' | 'filed' | 'unfiled' | 'sent-to-wiki'
export interface DocEvent {
  docId: string
  at: number
  by: string
  action: DocAction
  detail: string
}

// What one person may see: the folders (one whose parent they can't see comes with parentId null),
// every document in them (the trashed ones too: trashedAt set), and what they may do in each folder.
// A date found in a document ("vence em 12/03") that someone may want to be reminded of.
export interface DocDate {
  id: string
  docId: string
  date: string // YYYY-MM-DD
  what: string
  state: 'open' | 'reminded' | 'dismissed'
  routineId: string | null
}

// What waits for a person in "Para você": documents to approve, and dates coming up.
export interface InboxDoc {
  doc: Doc
  folderPath: string[]
}
export interface InboxDocDate {
  date: DocDate
  doc: Pick<Doc, 'id' | 'name' | 'kind' | 'folderId'>
  folderPath: string[]
  daysLeft: number
}

// The answer to a question about the documents, with where it came from.
export interface DocAnswer {
  found: boolean
  answer: string
  sources: { n: number; doc: Doc; snippet: string }[]
}

export interface DocsTree {
  folders: DocFolder[]
  docs: Doc[]
  dates: DocDate[] // open and reminded ones, for the documents this person sees
  can: Record<string /* folder id */, DocLevel>
  forAll: string[] // the folders, of these, that every person of the workspace sees: what is in them may go to the wiki
}

export interface DocHit {
  doc: Doc
  snippet: string
}

// Who did something: a person, an agent, or `outside` (a file that showed up in the folder on disk).
export const OUTSIDE = 'outside'
export const actorOfPerson = (id: string): string => `person:${id}`
export const actorOfAgent = (id: string): string => `agent:${id}`
export function parseActor(actor: string): { kind: 'person' | 'agent' | 'outside'; id: string } {
  const i = actor.indexOf(':')
  const kind = i > 0 ? actor.slice(0, i) : ''
  return kind === 'person' || kind === 'agent' ? { kind, id: actor.slice(i + 1) } : { kind: 'outside', id: '' }
}

// A document's address: in a browser (Tucano as a server) the server serves it under /doc, else the
// desktop's tucano:// scheme. `version`: an older one (the current one when left out).
export const docUrl = (d: Pick<Doc, 'id' | 'name'>, version?: number): string =>
  `${(globalThis as { __TUCANO_WEB__?: boolean }).__TUCANO_WEB__ ? './doc/' : 'tucano://doc/'}${d.id}/${encodeURIComponent(d.name)}${version ? `?v=${version}` : ''}`

// Folder names from the root down, for "Guardado em A › B" and breadcrumbs.
export function folderPath(folders: Pick<DocFolder, 'id' | 'parentId' | 'name'>[], folderId: string | null): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (let id = folderId; id && !seen.has(id); ) {
    seen.add(id)
    const f = folders.find((x) => x.id === id)
    if (!f) break
    out.unshift(f.name)
    id = f.parentId
  }
  return out
}

// The same, but only through the folders in `allowed`: the walk up stops at the first ancestor outside it, so the
// nearest reachable one is the root of the path (an agent must not see the names of folders it can't read).
export function folderPathWithin(folders: Pick<DocFolder, 'id' | 'parentId' | 'name'>[], folderId: string | null, allowed: Set<string>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (let id = folderId; id && allowed.has(id) && !seen.has(id); ) {
    seen.add(id)
    const f = folders.find((x) => x.id === id)
    if (!f) break
    out.unshift(f.name)
    id = f.parentId
  }
  return out
}

// How many characters a file's or folder's name may have, and how many folders may sit inside one another under a
// top one (DOC_LIMITS, src/core/postgres/documents-rules.ts).
export const MAX_DOC_NAME = 120
export const MAX_FOLDER_DEPTH = 8

// Bidi controls reorder how a name looks without being seen. An agent never reads them in a folder's name and they
// never tell two names apart, so a name an agent copies back finds the same folder.
export const BIDI_CONTROLS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g
export const shownFolderName = (name: string): string => name.replace(BIDI_CONTROLS, '')

// A folder's path as an agent is shown it: the names it may read from the top down, each as shown, joined by /. A
// stored name never holds / (cleanName), but nothing here relies on it: a path is only ever compared whole.
export const folderDisplayPath = (folders: Pick<DocFolder, 'id' | 'parentId' | 'name'>[], folderId: string | null, readable: Set<string>): string =>
  folderPathWithin(folders, folderId, readable).map(shownFolderName).join('/')

// A folder path, typed or shown, as it is compared: one way of writing its letters, no bidi controls, no spaces around it.
export const folderPathKey = (path: string): string => shownFolderName(path.normalize('NFC')).trim()
// The same with case, accents and runs of spaces gone, for a path typed by hand. Still the whole string, never its pieces.
const loosePathKey = (key: string): string => key.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/\s+/g, ' ')

// The folder an agent named, among `allowedIds`, by id or by its display path (read through `pathIds`, what the agent
// may read), compared whole: first the readable folders whose path is the same string once both go through
// folderPathKey, and only when there are none, through loosePathKey as well. Never a piece of a path or a suffix. The
// round that matched decides: one folder is the answer if it is allowed (a folder the agent only reads is never swapped
// for an allowed lookalike), more than one is 'ambiguous', each still answering to its id. A path docs_list showed,
// copied back, therefore names its own folder or none; so does an id, which is 'ambiguous' too when it is also another
// folder's path. Undefined when nothing matches.
export function resolveDocFolder(ref: string, allowedIds: Set<string>, folders: DocFolder[], pathIds: Set<string> = allowedIds): DocFolder | 'ambiguous' | undefined {
  const want = folderPathKey(ref)
  const seen = folders.filter((f) => allowedIds.has(f.id) || pathIds.has(f.id)).map((f) => ({ f, key: folderPathKey(folderDisplayPath(folders, f.id, pathIds)) }))
  let named = seen.filter((x) => x.key === want)
  if (!named.length) named = seen.filter((x) => loosePathKey(x.key) === loosePathKey(want))
  const byPath = named.length > 1 ? 'ambiguous' : named[0] && allowedIds.has(named[0].f.id) ? named[0].f : undefined
  const byId = folders.find((f) => f.id === ref.trim() && allowedIds.has(f.id))
  if (!byId) return byPath
  return named.length && (named.length > 1 || named[0]!.f !== byId) ? 'ambiguous' : byId
}
