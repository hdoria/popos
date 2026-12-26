// The fictional opening at 74f631e6, with stable names for generated ids and a fixed first invite.
// Insert order matters for ties on both the main timeline and the pair's private conversation.
import type { Pool } from 'pg'
import type { Opening } from '../../src/core/postgres/opening'
import type { Routine } from '../../src/shared/types'
import reference from '../fixtures/postgres-opening/reference.json' with { type: 'json' }
import type { Comparable } from './postgres-opening'
import { transaction } from '../../src/core/postgres/transaction'

export const FIRST_INVITE = Date.UTC(2026, 0, 5, 12, 1)
export const VIEWERS = ['owner', 'admin', 'member', 'peer'] as const
export type Who = typeof VIEWERS[number]

// The seven original conversations, in the order used by chat-baseline/views.json.
// The owner created the DM and #general at the same time. PostgreSQL breaks the tie by id.
const labels = new Map([
  ['general', '#general'], ['dm-owner', 'dm:owner/scribe'], ['ops', '#ops (owner, member)'],
  ['project-x', '#project-x (member, admin)'], ['member-and-peer', 'pair:member/peer'],
  ['dm-member', 'dm:member/scribe'], ['dm-peer', 'dm:peer/scribe']
])

// The historical snapshot after the admin and member marked their conversations read.
// The web client now gets its routines separately.
export function historicalView(opening: Opening, routines: Routine[]) {
  const order = [...labels.keys()]
  const text = new Map(opening.messages.map((m) => [m.id, m.text]))
  const messages: Record<string, string[]> = {}
  for (const m of opening.messages) {
    const by = m.author.kind === 'person' || m.author.kind === 'agent' ? m.author.id : m.author.kind
    const thread = m.threadId ? ` [thread: ${text.get(m.threadId) ?? 'not shown'}]` : ''
    ;(messages[labels.get(m.conversationId)!] ??= []).push(`${by}${thread}: ${m.text}`)
  }
  return {
    conversations: [...opening.conversations].sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id)).map((c) => ({
      label: labels.get(c.id), kind: c.kind, closed: !!c.people, pair: !!c.pair, unread: c.unread ?? 0, older: opening.since?.[c.id] !== undefined
    })),
    messages,
    routines: routines.map((r) => `${r.name} in ${labels.get(r.conversationId)}`),
    agents: opening.agents.map((a) => a.id),
    people: opening.people.map((p) => p.id)
  }
}

export async function seedOpening(admin: Pool, size: number): Promise<void> {
  const conversations: { id: string; kind: string; name: string; owner?: Who; created_by?: Who; created_at: number; closed: boolean; pair: boolean }[] = []
  const members: { conversation_id: string; person_id: Who; joined_at: number }[] = []
  const messages: { id: string; conversation_id: string; author_kind: string; author_id: string; text: string; at: number; thread_id?: string }[] = []
  const unread: { person_id: Who; message_id: string }[] = []
  const h = FIRST_INVITE

  function channel(id: string, created_at: number, created_by: Who, people?: Who[], pair = false) {
    conversations.push({ id, kind: 'channel', name: pair ? 'pair-member-peer' : id, created_by, created_at, closed: !!people, pair })
    for (const person_id of people ?? []) members.push({ conversation_id: id, person_id, joined_at: created_at })
  }
  function dm(owner: Who, created_at: number) {
    conversations.push({ id: 'dm-' + owner, kind: 'dm', name: 'scribe', owner, created_at, closed: false, pair: false })
  }
  channel('general', h - 60_000, 'owner')
  dm('owner', h - 60_000)
  channel('ops', h + 4, 'owner', ['owner', 'member'])
  channel('project-x', h + 5, 'member', ['member', 'admin'])
  channel('member-and-peer', h + 6, 'member', ['member', 'peer'], true)
  dm('member', h + 7)
  dm('peer', h + 8)

  // The unread marks are part of the input. An agent finishing a reply didn't add a second
  // mark for someone who already had unread messages in that conversation.
  function post(id: string, conversation_id: string, author_id: Who | 'scribe' | 'planner' | 'daily', seconds: number, text: string, marks: readonly Who[], thread_id?: string) {
    const author_kind = author_id === 'daily' ? 'routine' : author_id === 'scribe' || author_id === 'planner' ? 'agent' : 'person'
    messages.push({ id, conversation_id, author_kind, author_id, text, at: h + seconds * 1000, thread_id })
    for (const person_id of marks) unread.push({ person_id, message_id: id })
  }
  post('pre-1', 'general', 'owner', -59, 'before invite: budget draft', [])
  post('pre-2', 'general', 'scribe', -58, 'before invite: budget notes', ['owner'])
  post('pre-root', 'general', 'owner', -56, 'before invite: launch plan', [])
  post('pre-dm', 'dm-owner', 'owner', -55, 'owner dm: salary review', [])
  post('pre-dm-reply', 'dm-owner', 'scribe', -54, 'owner dm: salary notes', ['owner'])
  post('pre-root-reply', 'general', 'admin', 1, 'reply after invite to a thread from before it', ['owner', 'member', 'peer'], 'pre-root')
  post('old-root', 'general', 'admin', 2, 'old thread: release checklist', ['owner', 'member', 'peer'])
  post('old-reply-1', 'general', 'peer', 3, 'old thread: first reply', ['owner', 'admin', 'member'], 'old-root')
  post('routine-ask', 'general', 'daily', 4, 'Summarize the day', VIEWERS)
  post('routine-reply', 'general', 'scribe', 5, 'routine reply: nothing urgent today', [])
  for (let i = 1; i <= 110; i++) {
    const writer = VIEWERS[i % 4]!
    const at = i === 10 ? 21 : i === 51 ? 60 : 10 + i
    post(`filler-${i}`, 'general', writer, at, `general ${String(i).padStart(3, '0')}`, VIEWERS.filter((p) => p !== writer))
  }
  post('old-reply-2', 'general', 'member', 500, 'old thread: newest reply', ['owner', 'admin', 'peer'], 'old-root')
  post('ops-1', 'ops', 'owner', 201, 'ops: vendor shortlist', ['member'])
  post('ops-2', 'ops', 'member', 202, 'ops: shortlist checked', ['owner'])
  post('px-1', 'project-x', 'member', 211, 'project-x: confidential scope', ['admin'])
  post('px-2', 'project-x', 'planner', 212, 'project-x: planner estimate', ['member'])
  post('px-3', 'project-x', 'admin', 214, 'project-x: admin approves', ['member'])
  post('pair-1', 'member-and-peer', 'member', 221, 'pair: private between member and peer', ['peer'])
  post('pair-2', 'member-and-peer', 'peer', 222, 'pair: peer answers privately', ['member'])
  post('pair-3', 'member-and-peer', 'peer', 223, 'pair: same millisecond A', ['member'])
  post('pair-4', 'member-and-peer', 'peer', 223, 'pair: same millisecond B', ['member'])
  post('dm-owner-1', 'dm-owner', 'owner', 231, 'owner dm: after invite', [])
  post('dm-member-1', 'dm-member', 'member', 241, 'member dm: draft my review', [])
  post('dm-member-2', 'dm-member', 'scribe', 242, 'member dm: review drafted', ['member'])
  post('dm-peer-1', 'dm-peer', 'peer', 251, 'peer dm: plan my week', [])
  post('dm-peer-2', 'dm-peer', 'scribe', 252, 'peer dm: week planned', ['peer'])

  for (let i = 0; i < size - 7; i++) {
    const id = `filler-channel-${i}`
    const closed: Who[] | undefined = i % 4 === 2 ? ['owner', 'member'] : i % 4 === 3 ? ['admin', 'peer'] : undefined
    channel(id, h + 20 + i, closed?.[0] ?? 'owner', closed)
    const readers = closed ?? VIEWERS
    for (const n of [0, 1, 2, 5]) {
      const writer = closed ? closed[n % 2]! : VIEWERS[(i + n) % 4]!
      const reply = n === 5
      post(reply ? id + '-r' : id + '-m' + n, id, writer, 1000 + i * 10 + n,
        reply ? id + ' reply' : id + ' message ' + n, readers.filter((p) => p !== writer), reply ? id + '-m0' : undefined)
    }
  }

  await transaction(admin, async (db) => {
    await db.query('TRUNCATE people, invites, agents, conversations, conversation_people, messages, unread, routines, person_keys, activity, read_state RESTART IDENTITY CASCADE')
    await db.query(`INSERT INTO people (id, name, role, created_at) VALUES
      ('owner', 'Owen', 'owner', $1::bigint - 60000), ('admin', 'Ada', 'admin', $1::bigint + 1),
      ('member', 'Mia', 'member', $1::bigint + 2), ('peer', 'Pat', 'member', $1::bigint + 3)`, [h])
    await db.query(`INSERT INTO invites (hash, role, created_by, created_at, expires_at, used_at, used_by)
      SELECT 'fixture-' || id, role, 'owner', created_at - 1, created_at + 60000, created_at, id FROM people WHERE id <> 'owner'`)
    await db.query(`INSERT INTO agents (id, name, handle, created_by, created_at, updated_at) VALUES
      ('scribe', 'Scribe', 'scribe', 'owner', $1, $1), ('planner', 'Planner', 'planner', 'owner', $2, $2)`, [h - 60_000, h - 59_000])
    const tables: [string, string, object[]][] = [
      ['conversations', 'id text, kind text, name text, closed boolean, pair boolean, owner text, created_by text, created_at bigint', conversations],
      ['conversation_people', 'conversation_id text, person_id text, joined_at bigint', members],
      ['messages', 'id text, conversation_id text, author_kind text, author_id text, text text, at bigint, thread_id text', messages],
      ['unread', 'person_id text, message_id text', unread]
    ]
    for (const [table, columns, rows] of tables) {
      const names = columns.split(', ').map((c) => c.split(' ')[0]).join(', ')
      await db.query(`INSERT INTO ${table} (${names}) SELECT ${names} FROM jsonb_to_recordset($1::jsonb) AS r(${columns}, n int) ORDER BY n`,
        [JSON.stringify(rows.map((row, n) => ({ ...row, n })))])
    }
    await db.query(`INSERT INTO routines (id, name, agent_id, conversation_id, owner, scope, prompt, days, time, enabled, last_at, created_at)
      VALUES ('daily', 'Daily digest', 'scribe', 'general', 'owner', 'channel', 'Summarize the day', '[0,1,2,3,4,5,6]', '08:00', true, $1, $2)`, [h + 4000, h + 9])
  })
}

// Expand the recorded views independently of the seed and of openingFor. Only the regular run of
// general 010..110 and repeated blocks of four extra channels are stored as patterns.
export function referenceOpening(who: Who, size: number): Comparable {
  const view = reference.views[who]
  const conversations = [...view.conversations] as Comparable['conversations']
  const recorded = new Map(reference.messages.map((m) => [m.id, m]))
  const message = (id: string) => recorded.get(id)! as Comparable['messages'][number]
  const messages = view.before.map(message)
  const h = message('heritage:general').at
  for (let n = 10; n <= 110; n++) {
    const author = ['owner', 'admin', 'member', 'peer'][n % 4]!
    const at = h + (n === 10 ? 21 : n === 51 ? 60 : n + 10) * 1000
    messages.push({ id: 'filler-' + n, conversationId: 'general', author: { kind: 'person', id: author }, text: 'general ' + String(n).padStart(3, '0'), at })
  }
  messages.push(...view.after.map(message))
  for (let i = 0; i < size - 7; i++) {
    const unread = view.extraUnread[i % 4]
    if (unread === null) continue // outside this person's opening
    const room = reference.extraChannels[i % 4]!
    const id = 'filler-channel-' + i
    const createdAt = h + 20 + i
    const at = h + 1_000_000 + i * 10_000
    const people = room.people?.map((id) => ({ id, since: createdAt }))
    conversations.push({ id, kind: 'channel', name: id, createdBy: room.createdBy, ...(people ? { people } : {}), createdAt, lastAt: at + 5000, unread })
    room.authors.forEach((writer, n) => {
      const author = { kind: 'person' as const, id: writer }
      messages.push(n === 3
        ? { id: id + '-r', conversationId: id, author, text: id + ' reply', at: at + 5000, threadId: id + '-m0' }
        : { id: id + '-m' + n, conversationId: id, author, text: id + ' message ' + n, at: at + n * 1000 })
    })
  }
  return { you: view.you, people: reference.people as Comparable['people'], conversations, messages, since: { ...view.since } }
}
