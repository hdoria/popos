// What a person's chat opens with on PostgreSQL: who they are, the people, and the conversations and
// messages they may read, with the rules the SQLite core applies (People.canSeeConversation and
// People.visibleAt in src/core/people.ts). A closed channel is its people's alone, whatever their role; a DM
// is its person's; what a channel held before the history limit stays the owner's, with one line in its
// place for everyone else. The conversations are filtered before their messages are read, in a fixed
// number of queries however many conversations there are. Each conversation carries the person's unread
// count, and messages written in the same millisecond keep the order they were written in, as on SQLite.
// Not here yet: paging, agents and routines.
//
// Everything is read in one read-only REPEATABLE READ transaction, so the whole opening sees the database as
// it was at its first query: who the person is now (their role and access come from there, never from the
// caller), the conversations they are in and those conversations' messages. Someone taken out of a closed
// channel while an opening runs gets that channel as it was before, and the next opening leaves it out.
import type { Pool, PoolClient } from 'pg'
import { L } from '../../shared/lang'
import { restricted, seesAgent, seesChannel } from '../../shared/access'
import type { ChannelPerson, Conversation, Message, Person, PersonAccess, Role } from '../../shared/types'
import { peopleFor } from '../access-policy'
import { dmOwner } from '../people'
import { transaction } from './transaction'

export interface Opening {
  you: string
  people: Person[]
  conversations: Conversation[]
  messages: Message[]
}

export interface ConversationRow {
  id: string
  kind: 'channel' | 'dm'
  name: string
  closed: boolean
  pair: boolean
  owner: string | null
  created_by: string | null
  created_at: string
  people: ChannelPerson[]
}

export interface MessageRow {
  id: string
  conversation_id: string
  author_kind: Message['author']['kind']
  author_id: string | null
  text: string
  at: string
  thread_id: string | null
}

// The opening of the person with this id. Someone removed, or never here, gets an error and nothing else.
export function openingFor(pool: Pool, who: Pick<Person, 'id'>): Promise<Opening> {
  return transaction(pool, (c) => read(c, who.id), 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
}

async function read(db: PoolClient, personId: string): Promise<Opening> {
  const everyone = (
    await db.query<{ id: string; name: string; role: Role; about: string; access: PersonAccess | null }>(
      'SELECT id, name, role, about, access FROM people WHERE removed_at IS NULL ORDER BY created_at, name'
    )
  ).rows.map((r): Person => ({ id: r.id, name: r.name, role: r.role, about: r.about, ...(r.access ? { access: r.access } : {}) }))
  const person = everyone.find((p) => p.id === personId)
  if (!person) throw new Error(L('core.people.thatPersonIsNoLongerHere'))
  const ownerId = everyone.find((p) => p.role === 'owner')?.id ?? ''
  const limit = await historyLimit(db)
  const { rows } = await db.query<ConversationRow>(
    `SELECT c.id, c.kind, c.name, c.closed, c.pair, c.owner, c.created_by, c.created_at,
            coalesce(json_agg(json_build_object('id', cp.person_id, 'since', cp.joined_at) ORDER BY cp.joined_at, cp.person_id)
              FILTER (WHERE cp.person_id IS NOT NULL), '[]') AS people
       FROM conversations c LEFT JOIN conversation_people cp ON cp.conversation_id = c.id
      GROUP BY c.id ORDER BY c.created_at, c.id`
  )
  const conversations = rows.map(toConversation).filter((c) => sees(person, c, ownerId))
  const ids = conversations.map((c) => c.id)
  // Before the limit, a channel's messages are the owner's: anyone else reads from the limit on.
  const limited = person.role === 'owner' || !limit ? [] : conversations.filter((c) => c.kind === 'channel').map((c) => c.id)
  const messages = (
    await db.query<MessageRow>(
      `SELECT id, conversation_id, author_kind, author_id, text, at, thread_id FROM messages
        WHERE conversation_id = ANY($1) AND (at >= $3 OR NOT conversation_id = ANY($2))
        ORDER BY at, seq`,
      [ids, limited, limit]
    )
  ).rows.map(toMessage)
  const cut = limited.length
    ? (await db.query<{ conversation_id: string }>('SELECT DISTINCT conversation_id FROM messages WHERE conversation_id = ANY($1) AND at < $2', [limited, limit])).rows.map((r) => r.conversation_id)
    : []
  const unread = await unreadCounts(db, ids, [person.id])
  for (const c of conversations) c.unread = unread.get(`${person.id} ${c.id}`) ?? 0
  const lines = cut.map((id): Message => ({ id: `heritage:${id}`, conversationId: id, author: { kind: 'system' }, text: L('core.people.earlierHistoryVisibleToThe'), at: limit }))
  return { you: person.id, people: peopleFor(person, everyone), conversations, messages: [...lines, ...messages] }
}

// The history limit: when the installation's first invite was made (0 before any). Invites are never deleted
// on PostgreSQL (taking one back marks it), so the first one stays the first.
export async function historyLimit(db: Pool | PoolClient): Promise<number> {
  const { rows } = await db.query<{ at: string | null }>('SELECT min(created_at) AS at FROM invites')
  return Number(rows[0]?.at ?? 0)
}

// How many messages each of these people has not read in each of these conversations, in one query: keyed
// by `${personId} ${conversationId}`, with no entry where there are none.
export async function unreadCounts(db: Pool | PoolClient, conversationIds: string[], personIds: string[]): Promise<Map<string, number>> {
  const { rows } = await db.query<{ person_id: string; conversation_id: string; n: number }>(
    `SELECT u.person_id, m.conversation_id, count(*)::int AS n FROM unread u JOIN messages m ON m.id = u.message_id
      WHERE u.person_id = ANY($1) AND m.conversation_id = ANY($2) GROUP BY u.person_id, m.conversation_id`,
    [personIds, conversationIds]
  )
  return new Map(rows.map((r) => [`${r.person_id} ${r.conversation_id}`, r.n]))
}

// As People.canSeeConversation and withinAccess (src/core/access-policy.ts) decide it.
export function sees(person: Person, c: Conversation, ownerId: string): boolean {
  const dm = dmOwner(c, ownerId)
  if (dm !== undefined && dm !== person.id) return false
  if (c.kind !== 'dm' && c.people) return c.people.some((p) => p.id === person.id)
  if (!restricted(person)) return true
  // No agents in this schema yet: a restricted person's DM is one with an agent they were given by name.
  return c.kind === 'dm' ? seesAgent(person, [], c.name) : seesChannel(person, c.id)
}

export function toConversation(r: ConversationRow): Conversation {
  return {
    id: r.id,
    kind: r.kind,
    name: r.name,
    members: [],
    ...(r.owner ? { owner: r.owner } : {}),
    ...(r.created_by ? { createdBy: r.created_by } : {}),
    ...(r.closed ? { people: r.people.map((p) => ({ id: p.id, since: Number(p.since) })) } : {}),
    ...(r.closed && r.pair ? { pair: true } : {}),
    createdAt: Number(r.created_at)
  }
}

export function toMessage(r: MessageRow): Message {
  const author: Message['author'] = r.author_kind === 'system' ? { kind: 'system' } : { kind: r.author_kind, id: r.author_id ?? '' }
  return { id: r.id, conversationId: r.conversation_id, author, text: r.text, at: Number(r.at), ...(r.thread_id ? { threadId: r.thread_id } : {}) }
}
