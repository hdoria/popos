// Reading back what a conversation holds on PostgreSQL: a page further back (olderMessages), a thread whole
// (threadMessages) and the message search (searchMessages), with the rules and answers of the SQLite core
// (those methods in src/core/index.ts, Db.messagesBefore and Db.recentMessages in src/core/db.ts, People.pageFor
// in src/core/people.ts and src/core/message-search.ts), made asynchronous.
//
// Each call reads one read-only REPEATABLE READ snapshot, as an opening does: who the person is now and who
// is in the conversation come from the database, never from the caller, whose id alone is taken. Someone
// taken out of a closed channel is refused its pages and threads with the SQLite error, and searching finds
// nothing of it, from the moment the change that took them out committed. Each call runs a fixed number of
// queries, however many conversations there are.
//
// A page and a thread carry each message's attachments' details (attachment-store.ts). One attachment's file, and a
// text attachment's text, are read the same way, for whoever reads its message now (attachmentFile, attachmentText).
//
// Searches don't take the local core's 'busy' pause.
import { inArray } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import { foldText } from '../../shared/fold-text'
import { L } from '../../shared/lang'
import type { Conversation, Message, MessageHit, Person, PersonAccess, Role } from '../../shared/types'
import { snippetOf } from '../message-snippet'
import { attachmentAt, attachmentData, withAttachments } from './attachment-store'
import { withReactions } from './reaction-store'
import type { AttachmentKind } from './attachments'
import { visibleAt } from '../message-routing'
import { historyLimit, KIND_COLUMNS, threadSummaryColumn, sees, toConversation, toMessage, type ConversationRow, type MessageRow } from './opening'
import { drizzleOn } from './drizzle'
import { agents } from './schema'
import { transaction } from './transaction'
import { Refusal } from './refusal'

// As on SQLite: messages outside threads per page further back (PAGE in src/core/index.ts), the search's
// limits (src/core/message-search.ts) and the newest rows it reads (SEARCH_SCAN_ROWS in src/core/db.ts).
const PAGE = 100
const THREAD = 100_000
const SEARCH_MIN = 2
const SEARCH_MAX_QUERY = 200
const SEARCH_SCAN = 300
const SEARCH_SHOW = 8
const SEARCH_WINDOW_DAYS = 180
const SEARCH_SCAN_ROWS = 20_000

export const MESSAGE = 'id, conversation_id, author_kind, author_id, text, at, thread_id, routine_run, edited_at, deleted_at, picked, picked_why, web_pages, web_searches'

// Who reads, as the database has them now.
export interface Reader {
  person: Person
  ownerId: string
  limit: number
}

// A page further back in a conversation the person reads: the PAGE messages outside threads before `before`,
// with any others of the oldest one's millisecond (all of them back to `through`'s, when it is a message of
// this conversation, from its thread's first one), with their replies. `since`: from when it's whole now, 0
// once all of it is or past the history limit.
export function olderMessages(pool: Pool, who: Pick<Person, 'id'>, p: { conversationId: string; before: number; through?: string }): Promise<{ messages: Message[]; since: number }> {
  return read(pool, async (c) => {
    const r = await reader(c, who.id)
    const conv = reach(r, await conversationAt(c, p.conversationId))
    const target = p.through ? await messageAt(c, p.through) : undefined
    const start = target?.threadId ? await messageAt(c, target.threadId) : target
    const from = start?.conversationId === conv.id ? start.at : undefined
    // Without `through`, back to the PAGE-th message, and every other one of its millisecond: the next page
    // starts before it, so a page never splits the messages of one millisecond. SQLite cuts there, and its next
    // page skips the rest of them.
    const edge = from ?? (await c.query<{ at: string }>('SELECT at FROM messages WHERE conversation_id = $1 AND thread_id IS NULL AND at < $2 ORDER BY at DESC, seq DESC OFFSET $3 LIMIT 1', [conv.id, p.before, PAGE - 1])).rows[0]?.at
    const { rows: ids } = await c.query<{ id: string; at: string }>('SELECT id, at FROM messages WHERE conversation_id = $1 AND thread_id IS NULL AND at < $2 AND at >= $3 ORDER BY at DESC, seq DESC', [conv.id, p.before, edge ?? 0])
    const oldest = ids.length ? Number(ids.at(-1)!.at) : Math.min(p.before, from ?? p.before)
    const more = (await c.query('SELECT 1 FROM messages WHERE conversation_id = $1 AND thread_id IS NULL AND at < $2 LIMIT 1', [conv.id, oldest])).rows.length > 0
    const since = more ? oldest : 0
    if (!ids.length) return { messages: [], since }
    const page = ids.map((m) => m.id)
    const all = (await c.query<MessageRow>(`SELECT ${MESSAGE}, ${KIND_COLUMNS}, ${threadSummaryColumn('$3', '$4')} FROM messages m WHERE conversation_id = $1 AND (id = ANY($2) OR thread_id = ANY($2)) ORDER BY at, seq`, [conv.id, page, r.person.id, r.limit])).rows.map(toMessage)
    const shown = pageFor(r, conv, all)
    // Past the history limit, to a member, there's nothing more to read.
    return { messages: await withReactions(c, await withAttachments(c, shown)), since: shown.length < all.length ? 0 : since }
  })
}

// A thread whole, in a conversation the person reads: the message that started it and its replies. One
// that isn't there: nothing.
export function threadMessages(pool: Pool, who: Pick<Person, 'id'>, p: { rootId: string }): Promise<Message[]> {
  return read(pool, async (c) => {
    const r = await reader(c, who.id)
    const root = await messageAt(c, p.rootId)
    if (!root) return []
    const conv = reach(r, await conversationAt(c, root.conversationId))
    const result = await c.query<MessageRow>(
      `SELECT ${MESSAGE}, ${KIND_COLUMNS}, ${threadSummaryColumn('$3', '$4')} FROM messages m
       WHERE conversation_id = $1 AND (id = $2 OR thread_id = $2)
       ORDER BY (id = $2) DESC, at DESC, seq DESC LIMIT $5`,
      [conv.id, root.id, r.person.id, r.limit, THREAD + 1]
    )
    const [start, ...replies] = result.rows.map(toMessage)
    if (!start) return []
    return withReactions(c, await withAttachments(c, pageFor(r, conv, [start, ...replies.reverse()])))
  })
}

// The messages with these words, newest first, in the conversations the person reads (one of them, when
// named) and of those only what they see: the same rule as the history. Without accents or case, in the
// newest messages of the last days, as on SQLite.
export function searchMessages(pool: Pool, who: Pick<Person, 'id'>, p: { q: string; conversationId?: string }, now = Date.now()): Promise<MessageHit[]> {
  return read(pool, async (c) => {
    const r = await reader(c, who.id)
    const query = p.q.trim().slice(0, SEARCH_MAX_QUERY)
    if (query.length < SEARCH_MIN) return []
    const convs = (await conversations(c, p.conversationId)).filter((conv) => sees(r.person, conv, r.ownerId))
    if (!convs.length) return []
    const byId = new Map(convs.map((conv) => [conv.id, conv]))
    // The database reads the newest rows; the words are compared here, folded as SQLite's tucano_fold folds them.
    const { rows } = await c.query<MessageRow>(`SELECT ${MESSAGE} FROM messages WHERE conversation_id = ANY($1) AND at > $2 ORDER BY at DESC, seq DESC LIMIT $3`, [
      convs.map((conv) => conv.id),
      now - SEARCH_WINDOW_DAYS * 86_400_000,
      SEARCH_SCAN_ROWS
    ])
    const words = foldText(query)
    const found = rows.filter((m) => foldText(m.text).includes(words)).slice(0, SEARCH_SCAN).map(toMessage)
    // Each conversation goes through the history's rule; the "earlier history" line it adds isn't a hit.
    const groups = new Map<string, Message[]>()
    for (const m of found) groups.set(m.conversationId, [...(groups.get(m.conversationId) ?? []), m])
    const visible = [...groups.values()].flatMap((list) => pageFor(r, byId.get(list[0]!.conversationId)!, list).filter((m) => !m.id.startsWith('heritage:'))).sort((a, b) => b.at - a.at)
    const hits = visible.slice(0, SEARCH_SHOW)
    const names = await namesOf(c, r.person, byId, hits)
    return hits.map((m): MessageHit => ({
      conversationId: m.conversationId, messageId: m.id, ...(m.threadId ? { threadId: m.threadId } : {}),
      at: m.at, author: authorOf(m, names), where: whereOf(r, byId.get(m.conversationId)!, names), snippet: snippetOf(m.text, query)
    }))
  })
}

// One attachment and its bytes, when the person reads its message now: they are here, they read its conversation,
// and its message is not from before the history limit for them. Otherwise nothing, the same for an attachment that
// isn't there: asked again on every download, so a revocation counts from its commit.
export interface AttachmentDetails {
  name: string
  kind: AttachmentKind
  mime: string
  size: number
}
export interface AttachmentFile extends AttachmentDetails {
  data: Buffer
}

export function attachmentFile(pool: Pool, who: Pick<Person, 'id'>, id: string): Promise<AttachmentFile | undefined> {
  return read(pool, async (c) => {
    const found = await attachmentAt(c, id)
    if (!found || !(await readableAttachments(c, who.id, [found])).length) return undefined
    const data = await attachmentData(c, id)
    return data && { name: found.name, kind: found.kind, mime: found.mime, size: found.size, data }
  })
}

// Downloads, copies and links in Documents check all referenced conversations in the caller's transaction.
export async function readableAttachments<T extends { conversationId: string; at: number }>(c: PoolClient, personId: string, files: T[]): Promise<T[]> {
  if (!files.length) return []
  const r = await reader(c, personId).catch((error: unknown) => {
    if (error instanceof Refusal) return undefined
    throw error
  })
  if (!r) return []
  const ids = [...new Set(files.map((file) => file.conversationId))]
  const { rows } = await c.query<ConversationRow>(`${CONVERSATION} WHERE c.id = ANY($1) GROUP BY c.id`, [ids])
  const readable = new Map(rows.map(toConversation).filter((conv) => sees(r.person, conv, r.ownerId)).map((conv) => [conv.id, conv]))
  return files.filter((file) => {
    const conv = readable.get(file.conversationId)
    return conv && visibleAt(r.person, conv, file.at, r.limit)
  })
}

// A text attachment's text, for the side panel (artifactText), under the same rule. Null for anything else.
export async function attachmentText(pool: Pool, who: Pick<Person, 'id'>, id: string): Promise<string | null> {
  const file = await attachmentFile(pool, who, id)
  return file && (file.kind === 'text' || file.kind === 'csv') ? file.data.toString('utf8') : null
}

function read<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>): Promise<T> {
  return transaction(pool, fn, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
}

// The person, while they have access, the owner and the history limit.
export async function reader(c: PoolClient, personId: string): Promise<Reader> {
  const { rows } = await c.query<{ id: string; name: string; role: Role; about: string; access: PersonAccess | null }>(
    `SELECT id, name, role, about, effective_access(id, access) AS access FROM people WHERE active AND (id = $1 OR role = 'owner')`,
    [personId]
  )
  const row = rows.find((q) => q.id === personId)
  if (!row) throw new Refusal(L('core.people.thatPersonIsNoLongerHere'))
  const person: Person = { id: row.id, name: row.name, role: row.role, about: row.about, ...(row.access ? { access: row.access } : {}) }
  return { person, ownerId: rows.find((q) => q.role === 'owner')?.id ?? '', limit: await historyLimit(c) }
}

// The conversation, when the person reads it; otherwise why not, as People.conversationError says it.
function reach(r: Reader, conv: Conversation | undefined): Conversation {
  if (!conv) throw new Refusal(L('core.people.thatConversationNoLonger'))
  if (!sees(r.person, conv, r.ownerId)) throw new Refusal(L('core.people.thatConversationBelongsTo'))
  return conv
}

// As People.pageFor: before the history limit a channel's messages are the owner's, with one line in their place.
function pageFor(r: Reader, conv: Conversation, messages: Message[]): Message[] {
  const visible = (m: Message): boolean => r.person.role === 'owner' || !r.limit || m.at >= r.limit || conv.kind !== 'channel'
  const shown = messages.filter(visible)
  if (shown.length === messages.length) return shown
  return [{ id: `heritage:${conv.id}`, conversationId: conv.id, author: { kind: 'system' }, text: L('core.people.earlierHistoryVisibleToThe'), at: r.limit }, ...shown]
}

const CONVERSATION = `SELECT c.id, c.kind, c.name, c.closed, c.label, c.pair, c.owner, c.created_by, c.created_at, c.topic, c.threads, c.archived, c.kept_at, c.agent_ids, c.answers, c.lead_agent_id,
         coalesce(json_agg(json_build_object('id', cp.person_id, 'since', cp.joined_at) ORDER BY cp.joined_at, cp.person_id)
           FILTER (WHERE cp.person_id IS NOT NULL), '[]') AS people
    FROM conversations c LEFT JOIN conversation_people cp ON cp.conversation_id = c.id`

async function conversationAt(c: PoolClient, id: string): Promise<Conversation | undefined> {
  const row = (await c.query<ConversationRow>(`${CONVERSATION} WHERE c.id = $1 GROUP BY c.id`, [id])).rows[0]
  return row && toConversation(row)
}

// Every conversation, or the one named.
export async function conversations(c: PoolClient, id?: string): Promise<Conversation[]> {
  const { rows } = id === undefined ? await c.query<ConversationRow>(`${CONVERSATION} GROUP BY c.id ORDER BY c.created_at, c.id`) : await c.query<ConversationRow>(`${CONVERSATION} WHERE c.id = $1 GROUP BY c.id`, [id])
  return rows.map(toConversation)
}

// The conversations with these ids, whoever reads them.
export async function conversationsNamed(c: PoolClient, ids: string[]): Promise<Conversation[]> {
  const { rows } = await c.query<ConversationRow>(`${CONVERSATION} WHERE c.id = ANY($1) GROUP BY c.id`, [ids])
  return rows.map(toConversation)
}

// The names now of those of these conversations that this person reads, by id. None set aside.
export async function namesRead(c: PoolClient, who: Pick<Reader, 'person' | 'ownerId'>, ids: string[]): Promise<Map<string, string>> {
  const { rows } = await c.query<ConversationRow>(`${CONVERSATION} WHERE c.id = ANY($1) AND NOT c.archived GROUP BY c.id`, [ids])
  return new Map(rows.map(toConversation).filter((conv) => sees(who.person, conv, who.ownerId)).map((conv) => [conv.id, conv.name]))
}

async function messageAt(c: PoolClient, id: string): Promise<Message | undefined> {
  const row = (await c.query<MessageRow>(`SELECT ${MESSAGE} FROM messages WHERE id = $1`, [id])).rows[0]
  return row && toMessage(row)
}

interface SearchNames {
  people: Map<string, string>
  agents: Map<string, string>
  routines: Map<string, string>
}

// A shared channel can contain an answer by an agent the reader cannot see.
// Resolve only visible names, including a DM's agent when the person wrote the hit.
async function namesOf(c: PoolClient, person: Person, byId: Map<string, Conversation>, hits: Message[]): Promise<SearchNames> {
  const ids = new Set<string>()
  const routineIds: string[] = []
  for (const m of hits) {
    const conv = byId.get(m.conversationId)!
    if (conv.kind === 'dm') ids.add(conv.name)
    if (m.author.kind === 'agent') ids.add(m.author.id)
    if (m.author.kind === 'routine') routineIds.push(m.author.id)
  }
  const visible = [...ids].filter(id => seesAgent(person, [], id))
  const authors = visible.length ? await drizzleOn(c).select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, visible)) : []
  const everyone = (await c.query<{ id: string; name: string }>('SELECT id, name FROM people')).rows
  const routines = routineIds.length ? (await c.query<{ id: string; name: string }>('SELECT id, name FROM routines WHERE id = ANY($1)', [routineIds])).rows : []
  return {
    // Whoever wrote it, with access or not: the message is there to read, and its page names them too (former-names.ts).
    people: new Map(everyone.map((q) => [q.id, q.name])),
    agents: new Map(authors.map(a => [a.id, a.name])),
    routines: new Map(routines.map((q) => [q.id, q.name]))
  }
}

function authorOf(m: Message, names: SearchNames): string {
  const author = m.author
  if (author.kind === 'agent') return names.agents.get(author.id) ?? ''
  if (author.kind === 'person') return names.people.get(author.id) ?? ''
  if (author.kind === 'routine') return m.routine?.name || names.routines.get(author.id) || L('core.messageSearch.routine')
  return author.kind === 'system' ? 'Tucano' : ''
}

function whereOf(r: Reader, conv: Conversation, names: SearchNames): string {
  if (conv.pair) {
    const other = conv.people?.find((q) => q.id !== r.person.id)?.id
    return (other && names.people.get(other)) || ''
  }
  return conv.kind === 'channel' ? `#${conv.label || conv.name}` : names.agents.get(conv.name) ?? ''
}

// What attachmentFile finds, without its bytes, for whoever only asks what it is (HEAD): up to 5 MiB stay in the
// database.
export async function attachmentDetails(pool: Pool, who: Pick<Person, 'id'>, id: string): Promise<AttachmentDetails | undefined> {
  return await read(pool, async (c) => {
    const found = await attachmentAt(c, id)
    const [readable] = await readableAttachments(c, who.id, found ? [found] : [])
    return readable && { name: readable.name, kind: readable.kind, mime: readable.mime, size: readable.size }
  })
}
