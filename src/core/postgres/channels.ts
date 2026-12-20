// Making conversations on PostgreSQL (docs/postgres-channels.md): a channel, open to everyone or closed to the
// people picked, and a conversation between two people, with the rules and answers of the SQLite core
// (createChannel and openPair in src/core/index.ts), made asynchronous.
//
// Each transaction takes the shared administration lock first, so changes to permissions wait for it.
// createChannel then locks channel names before reading the caller's access and checking create_channels.
// Even a restricted maker sees the grant from a previous request for the same name.
// openPair looks up the two people and locks their pair. Starting a new conversation requires post.
// Requests from either side open the same conversation.
//
// Its events go to the chat's queue for that conversation (PostgresChat.announce) only after the commit, each
// addressed to one person who reads it: an open channel to everyone who sees it, a closed one to its people, a pair
// to its two. No role adds anyone: the owner and the admins read a closed channel or a pair only when they are in it.
// A #name taken by a closed channel the caller doesn't read gets a number without a word: the suffix can tell that the
// name was taken, never anything else of that channel.
//
// Changes to a channel's name, topic or threads take the same turn as its messages and membership changes.
// Lock the row before taking the names lock, as a channel proposal approved there does.
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { freeChannelName } from '../../shared/free-names'
import { L } from '../../shared/lang'
import { channelName, pairName, type Conversation, type Person, type PersonAccess, type Role } from '../../shared/types'
import { channelEditError, mayEditChannel } from '../people'
import { permissionsIn, shareAdministration } from './administration'
import { conversationAt, conversationEvents, type ChatDelivery, type PostgresChat } from './chat'
import { drizzleOn } from './drizzle'
import { conversations } from './schema'
import { sees } from './opening'
import { Refusal } from './refusal'
import { transaction } from './transaction'

// Channels' names take turns under this lock; each pair under PAIR_LOCK and its name's hash.
export const CHANNEL_NAMES_LOCK = 7_318_043_301
export const PAIR_LOCK = 731_804_302

interface People {
  person: Person
  everyone: Person[]
  ownerId: string
}

type ChannelChange = { name?: string; topic?: string | null; threads?: boolean }

function topicChange(conv: Conversation, input?: string): { topic: string | null } | undefined {
  if (input === undefined) return
  const topic = input.trim() || null
  if (topic !== (conv.topic ?? null)) return { topic }
}

// Whether each message's answers go in its thread: stored as asked, whatever agents the channel has.
function threadsChange(conv: Conversation, on?: boolean): { threads: boolean } | undefined {
  if (on !== undefined && on !== !!conv.threads) return { threads: on }
}

// The changes asked, or none when nothing differs: an edit that changes nothing tells no one.
function changed(...parts: (ChannelChange | undefined)[]): ChannelChange | undefined {
  const all = Object.assign({}, ...parts) as ChannelChange
  return Object.keys(all).length ? all : undefined
}

export class PostgresChannels {
  constructor(
    private readonly pool: Pool,
    private readonly chat: Pick<PostgresChat, 'announce' | 'changeChannel'>
  ) {}

  // A channel named `name` (or after `label`, when no name is given), made by this person. `people`: closed, read
  // only by them and its maker; none, open to everyone who sees channels. Returns its id, once it committed.
  async createChannel(who: Pick<Person, 'id'>, p: { name: string; label?: string; topic?: string; threads?: boolean; people?: string[] }, now = Date.now()): Promise<string> {
    const out = await transaction(this.pool, (c) => makeChannel(c, who, p, now))
    this.chat.announce(out.events, out.id)
    return out.id
  }

  // This person's conversation with another, made the first time: only the two of them read it. The same one
  // whichever of them opens it, however many times and at once. Someone removed, or this person themself: refused.
  async openPair(who: Pick<Person, 'id'>, p: { personId: string }, now = Date.now()): Promise<string> {
    const out = await transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const at = await present(c, who.id)
      const other = at.everyone.find((q) => q.id === p.personId)
      if (!other || other.id === at.person.id) throw new Refusal(L('core.index.thatPersonIsntHereAnyMore'))
      const name = pairName(at.person.id, other.id)
      await c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [PAIR_LOCK, name])
      const has = (await c.query<{ id: string }>(`SELECT id FROM conversations WHERE kind = 'channel' AND pair AND name = $1 ORDER BY created_at, id LIMIT 1`, [name])).rows[0]
      if (has) return { id: has.id, events: [] }
      if (!(await permissionsIn(c, at.person.id)).includes('post')) throw new Refusal(L('core.postgresChannels.youCantSendMessages'))
      const id = randomUUID()
      await c.query('INSERT INTO conversations (id, kind, name, closed, pair, created_by, created_at) VALUES ($1, $2, $3, true, true, $4, $5)', [id, 'channel', name, at.person.id, now])
      await join(c, id, [at.person.id, other.id], now)
      return { id, events: await madeFor(c, at, id) }
    })
    this.chat.announce(out.events, out.id)
    return out.id
  }

  // A channel's new #name, from `name`, or from `label` when no name is given. Taken by another channel the caller
  // reads and asked by hand: refused. Taken only where they don't read, or made from a label: numbered. The label
  // itself isn't kept. A topic or threads submitted with the name commit in the same edit.
  async renameChannel(who: Pick<Person, 'id'>, p: { id: string; name: string; label?: string; topic?: string; threads?: boolean }): Promise<void> {
    return this.edit(who.id, p.id, 'channel', async (c, conv, at) => {
      const typed = p.label?.trim()
      const asked = channelName(p.name) || channelName(typed ?? '')
      if (!asked) throw new Refusal(L('core.index.giveTheChannelAName'))
      const rest = changed(topicChange(conv, p.topic), threadsChange(conv, p.threads))
      if (asked === conv.name) return rest
      await c.query('SELECT pg_advisory_xact_lock($1)', [CHANNEL_NAMES_LOCK])
      const name = await freeName(c, at, asked, !!typed, conv.id)
      return name === conv.name ? rest : { name, ...rest }
    })
  }

  setTopic(who: Pick<Person, 'id'>, p: { id: string; topic: string }): Promise<void> {
    return this.edit(who.id, p.id, 'channel', async (_c, conv) => topicChange(conv, p.topic))
  }

  setThreads(who: Pick<Person, 'id'>, p: { conversationId: string; on: boolean }): Promise<void> {
    return this.edit(who.id, p.conversationId, 'reply-location', async (_c, conv) => threadsChange(conv, p.on))
  }

  private edit(
    personId: string,
    id: string,
    field: 'channel' | 'reply-location',
    patch: (c: PoolClient, conv: Conversation, at: People) => Promise<ChannelChange | undefined>
  ): Promise<void> {
    return this.chat.changeChannel(id, async (c) => {
      await shareAdministration(c)
      const conv = await conversationAt(c, id, 'FOR NO KEY UPDATE')
      const at = await present(c, personId)
      // Only the participant sees a DM. The only setting it has is where its agent replies.
      if (!conv || !sees(at.person, conv, at.ownerId) || (conv.kind === 'dm' && field !== 'reply-location')) throw new Refusal(L('core.accessPolicy.thatChannelIsntAvailable'))
      if (conv.kind === 'channel' && !mayEditChannel(at.person, conv, at.ownerId)) throw new Refusal(channelEditError())
      const changes = await patch(c, conv, at)
      if (!changes) return []
      await drizzleOn(c).update(conversations).set(changes).where(eq(conversations.id, id))
      return madeFor(c, at, id)
    })
  }
}

// createChannel's whole rule, in the caller's transaction (`c`, from `transaction`): what it locks and checks, the
// channel and its people written, and the events to announce once that transaction committed. An approved proposal
// (tool-approvals.ts) makes its channel through this, in the decision's own transaction.
export async function makeChannel(c: PoolClient, who: Pick<Person, 'id'>, p: { name: string; label?: string; topic?: string; threads?: boolean; people?: string[] }, now: number): Promise<{ id: string; events: ChatDelivery[] }> {
  const typed = p.label?.trim()
  const asked = channelName(p.name) || channelName(typed ?? '')
  await shareAdministration(c)
  // The names' turn first, then who the maker is: a channel made just before by the same person (and added to
  // their picked channels) is one they read, so its #name is refused rather than numbered.
  await c.query('SELECT pg_advisory_xact_lock($1)', [CHANNEL_NAMES_LOCK])
  const at = await present(c, who.id)
  if (!(await permissionsIn(c, at.person.id)).includes('create_channels')) throw new Refusal(L('core.postgresChannels.youCantCreateChannels'))
  if (!asked) throw new Refusal(L('core.index.giveTheChannelAName'))
  const name = await freeName(c, at, asked, !!typed)
  const known = new Set(at.everyone.map((q) => q.id))
  const people = p.people ? [...new Set([at.person.id, ...p.people.filter((id) => known.has(id))])] : undefined
  const id = randomUUID()
  await drizzleOn(c).insert(conversations).values({ id, kind: 'channel', name, topic: p.topic?.trim() || null, threads: !!p.threads, closed: !!people, createdBy: at.person.id, createdAt: now })
  if (people) await join(c, id, people, now)
  // As grantOwnChannel on SQLite, open or closed: someone who sees only the channels picked for them keeps the one
  // they made if it opens later. Appended to the row as it is when written, so two channels made at once both stay.
  const granted = await c.query(
    `UPDATE people SET access = jsonb_set(access, '{channels}', coalesce(access->'channels', '[]'::jsonb) || to_jsonb($2::text))
      WHERE id = $1 AND role = 'member' AND access->>'mode' = 'picked'`,
    [at.person.id, id]
  )
  return { id, events: await madeFor(c, granted.rowCount ? await reread(c, at) : at, id) }
}

// The caller, while they have access, and everyone who has.
async function present(c: PoolClient, personId: string): Promise<People> {
  const everyone = (await c.query<{ id: string; name: string; role: Role; about: string; access: PersonAccess | null }>('SELECT id, name, role, about, access FROM people WHERE removed_at IS NULL ORDER BY created_at, name')).rows.map(
    (r): Person => ({ id: r.id, name: r.name, role: r.role, about: r.about, ...(r.access ? { access: r.access } : {}) })
  )
  const person = everyone.find((q) => q.id === personId)
  if (!person) throw new Refusal(L('core.people.thatPersonIsNoLongerHere'))
  return { person, everyone, ownerId: everyone.find((q) => q.role === 'owner')?.id ?? '' }
}

// The same people, read again after this transaction changed someone's access.
const reread = (c: PoolClient, at: People): Promise<People> => present(c, at.person.id)

// The #name a channel gets, as askedChannelName and freeChannelName on SQLite: taken by a channel the person reads,
// asked by hand, it is refused; taken only where they don't read, or made from a typed label, it gets a number.
// `except`: the channel being renamed, whose own name is no clash.
async function freeName(c: PoolClient, at: People, asked: string, typed: boolean, except?: string): Promise<string> {
  const names = (await c.query<{ id: string; name: string }>(`SELECT id, name FROM conversations WHERE kind = 'channel'`)).rows.filter((r) => r.id !== except)
  const clash = names.filter((r) => r.name === asked)
  if (!clash.length) return asked
  if (!typed) {
    for (const r of clash) {
      const conv = await conversationAt(c, r.id)
      if (conv && sees(at.person, conv, at.ownerId)) throw new Refusal(L('core.index.theresAlreadyANameChannel', { name: asked }))
    }
  }
  return freeChannelName(asked, names.map((r) => r.name))
}

async function join(c: PoolClient, id: string, people: string[], now: number): Promise<void> {
  await c.query(
    `INSERT INTO conversation_people (conversation_id, person_id, joined_at, joined_after_seq, kept_access)
     SELECT $1, member, $3, 0, false FROM unnest($2::text[]) AS member`,
    [id, people, now]
  )
}

// The new conversation for each person who reads it, as their opening names it (conversationEvents).
async function madeFor(c: PoolClient, at: People, id: string): Promise<ChatDelivery[]> {
  const conv: Conversation = (await conversationAt(c, id))!
  return conversationEvents(c, conv, at.everyone.filter((q) => sees(q, conv, at.ownerId)))
}
