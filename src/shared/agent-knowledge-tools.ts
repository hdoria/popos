import { BIDI_CONTROLS, MAX_DOC_NAME, MAX_FOLDER_DEPTH } from './docs'

// These tools read a bounded portion of the installation's knowledge. Identity,
// permissions, audience and the version to read come from the server.
const ARGUMENTS = {
  string: { type: 'string' },
  folder: { type: ['string', 'null'], description: 'A folder id or path exactly as docs_list returned it, or null for all available folders.' },
  thread: { type: 'string', enum: ['1', '2', '3', '4', '5'], description: 'A result key returned by search_threads in this reply.' }
}
function tool<N extends string>(name: N, description: string, args: Record<string, keyof typeof ARGUMENTS>) {
  const properties = Object.fromEntries(Object.entries(args).map(([key, kind]) => [key, ARGUMENTS[kind]]))
  return {
    type: 'function' as const, name, description, strict: true as const,
    parameters: { type: 'object', properties, required: Object.keys(args), additionalProperties: false }
  }
}

export const READ_TOOLS = {
  search_memories: tool('search_memories', 'Find up to five more of the current user’s saved personal notes by keyword. This ends tool use for this reply.', { query: 'string' }),
  search_threads: tool('search_threads', 'Find up to five other threads by keyword in the current conversation only.', { query: 'string' }),
  read_thread: tool('read_thread', 'Read one thread in the current conversation using its key from search_threads. This ends tool use for this reply.', { thread: 'thread' }),
  list_skills: tool('list_skills', 'Find assigned team recipes by name or description. Use an empty query to list up to 16 recipes.', { query: 'string' }),
  read_skill: tool('read_skill', 'Read an assigned team recipe using its exact name from list_skills.', { skill: 'string' }),
  wiki_index: tool('wiki_index', 'List team wiki page titles and short summaries.', {}),
  wiki_search: tool('wiki_search', 'Find team wiki pages by words in their titles and text.', { query: 'string' }),
  wiki_read: tool('wiki_read', 'Read a team wiki page by its exact title.', { page: 'string' }),
  docs_list: tool('docs_list', 'List the direct files and subfolders of a folder. With null, list visible roots and files across accessible folders.', { folder: 'folder' }),
  docs_search: tool('docs_search', 'Search available files by words in their name or readable text, including readable subfolders.', { query: 'string', folder: 'folder' }),
  docs_read: tool('docs_read', 'Read text from a document by id from docs_list or docs_search.', { document: 'string' })
}

export type ReadTool = keyof typeof READ_TOOLS
export type ReadCall =
  | { name: 'search_memories'; query: string }
  | { name: 'search_threads'; query: string }
  | { name: 'read_thread'; thread: string }
  | { name: 'list_skills'; query: string }
  | { name: 'read_skill'; skill: string }
  | { name: 'wiki_index' }
  | { name: 'wiki_search'; query: string }
  | { name: 'wiki_read'; page: string }
  | { name: 'docs_list'; folder: string | null }
  | { name: 'docs_search'; query: string; folder: string | null }
  | { name: 'docs_read'; document: string }

const value = (s: unknown, limit: number): s is string =>
  typeof s === 'string' && s.length <= limit && !!s.trim() && !/[\u0000-\u001f\u007f\u2028-\u202e\u2066-\u2069\p{Surrogate}]/u.test(s)
// The longest display path (folderDisplayPath): a name at every level a folder can be, each of its characters outside
// the BMP (two UTF-16 units), with a / between them.
const FOLDER = (MAX_FOLDER_DEPTH + 1) * (MAX_DOC_NAME * 2 + 1)
// The longest value each argument may take, in UTF-16 units.
const LONGEST = { query: 200, folder: FOLDER, thread: 1, skill: 40, page: 240, document: 128 }
const longest = (key: string): number => {
  if (!Object.hasOwn(LONGEST, key)) throw new Error(`no longest value for argument ${key}`)
  return LONGEST[key as keyof typeof LONGEST]
}
// A call's JSON may write every value decomposed (NFD: at most four units for each unit in NFC, Hangul three) and escape
// every unit as \uXXXX: six times that for the largest call's values, plus room for its keys, quotes and spacing. Each
// value's own limit is checked after it is composed again.
const DECOMPOSED = 4
const ARGUMENTS_LIMIT = 6 * DECOMPOSED * Math.max(...Object.values(READ_TOOLS).map(t => t.parameters.required.reduce((n, k) => n + longest(k), 0))) + 1024
// A folder as docs_list shows it: a name copied with bidi controls finds the same folder without them.
const folder = (v: unknown): string | null | undefined => {
  if (v === null) return null
  const shown = typeof v === 'string' ? v.normalize('NFC').replace(BIDI_CONTROLS, '').trim() : undefined
  return value(shown, FOLDER) ? shown : undefined
}

export function readCall(calls: readonly { name: string; arguments: string }[], offered: readonly ReadTool[]): ReadCall | undefined {
  if (calls.length !== 1) return
  const call = calls[0]!
  const name = offered.find(n => n === call.name)
  if (!name || call.arguments.length > ARGUMENTS_LIMIT) return
  let raw: unknown
  try { raw = JSON.parse(call.arguments) } catch { return }
  if (!raw || Array.isArray(raw) || typeof raw !== 'object') return
  const args = raw as Record<string, unknown>
  const keys = READ_TOOLS[name].parameters.required
  if (Object.keys(args).length !== keys.length || !keys.every(k => Object.hasOwn(args, k))) return
  switch (name) {
    case 'list_skills': return args.query === '' || value(args.query, 120) ? { name, query: args.query.trim() } : undefined
    case 'read_skill': return value(args.skill, LONGEST.skill) && /^[a-z0-9-]+$/.test(args.skill) ? { name, skill: args.skill } : undefined
    case 'wiki_index': return { name }
    case 'search_memories':
    case 'search_threads':
    case 'wiki_search': return value(args.query, LONGEST.query) ? { name, query: args.query.trim() } : undefined
    case 'read_thread': return typeof args.thread === 'string' && ARGUMENTS.thread.enum.includes(args.thread) ? { name, thread: args.thread } : undefined
    case 'wiki_read': return value(args.page, LONGEST.page) ? { name, page: args.page.trim() } : undefined
    case 'docs_list': {
      const f = folder(args.folder)
      return f !== undefined ? { name, folder: f } : undefined
    }
    case 'docs_search': {
      const f = folder(args.folder)
      return f !== undefined && value(args.query, LONGEST.query) ? { name, folder: f, query: args.query.trim() } : undefined
    }
    case 'docs_read': return value(args.document, LONGEST.document) ? { name, document: args.document.trim() } : undefined
  }
}
