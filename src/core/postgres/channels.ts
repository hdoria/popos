// Making conversations on PostgreSQL (docs/postgres-channels.md): a channel, open to everyone or closed to the
// people picked, and a conversation between two people, with the rules and answers of the SQLite core
// (createChannel and openPair in src/core/index.ts), made asynchronous.
//
// Each one is one transaction. It takes the shared hold on administration first (shareAdministration), so a change of
// who may do what waits for it and the next one sees it, then reads who the caller is and what they may do from the
// database: only their id is taken. Making a channel takes `create_channels`; starting a conversation with someone
// takes `post` (opening one that exists takes nothing). Then a lock of its own: channels' names take turns, so two
// people asking for the same #name get one channel and a refusal, and each pair takes turns with itself, so two
// pages opening the same two people's conversation at once, from either side, get the same one.
//
// Its events go to the chat's queue for that conversation (PostgresChat.announce) only after the commit, each
// addressed to one person who reads it: an open channel to everyone who sees it, a closed one to its people, a pair
// to its two. No role adds anyone: the owner and the admins read a closed channel or a pair only when they are in it.
// A #name taken by a closed channel the caller doesn't read gets a number without a word: the suffix can tell that the
// name was taken, never anything else of that channel.
//
// Not here, and left out rather than kept: a channel's agents (on PostgreSQL an agent answers where it is called by
// name, src/core/postgres/agent-replies.ts), its threads choice, its typed label and its topic.
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { freeChannelName } from '../../shared/free-names'
import { L } from '../../shared/lang'
import { channelName, pairName, type Conversation, type Person, type PersonAccess, type Role } from '../../shared/types'
import { permissionsIn, shareAdministration } from './administration'
import { conversationAt, conversationEvents, type ChatDelivery, type PostgresChat } from './chat'
import { pairLabel, sees } from './opening'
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

export class PostgresChannels {
  constructor(
    private readonly pool: Pool,
    private readonly chat: Pick<PostgresChat, 'announce'>
  ) {}

  // A channel named `name` (or after `label`, when no name is given), made by this person. `people`: closed, read
  // only by them and its maker; none, open to everyone who sees channels. Returns its id, once it committed.
  async createChannel(who: Pick<Person, 'id'>, p: { name: string; label?: string; people?: string[] }, now = Date.now()): Promise<string> {
    const typed = p.label?.trim()
    const asked = channelName(p.name) || channelName(typed ?? '')
    const out = await transaction(this.pool, async (c) => {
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
      await c.query('INSERT INTO conversations (id, kind, name, closed, pair, created_by, created_at) VALUES ($1, $2, $3, $4, false, $5, $6)', [id, 'channel', name, !!people, at.person.id, now])
      if (people) await join(c, id, people, now)
      // As grantOwnChannel on SQLite, open or closed: someone who sees only the channels picked for them keeps the one
      // they made if it opens later. Appended to the row as it is when written, so two channels made at once both stay.
      const granted = await c.query(
        `UPDATE people SET access = jsonb_set(access, '{channels}', coalesce(access->'channels', '[]'::jsonb) || to_jsonb($2::text))
          WHERE id = $1 AND role = 'member' AND access->>'mode' = 'picked'`,
        [at.person.id, id]
      )
      return { id, events: await madeFor(c, granted.rowCount ? await reread(c, at) : at, id) }
    })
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
async function freeName(c: PoolClient, at: People, asked: string, typed: boolean): Promise<string> {
  const names = (await c.query<{ id: string; name: string }>(`SELECT id, name FROM conversations WHERE kind = 'channel'`)).rows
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

// The new conversation for each person who reads it, as their opening names it.
async function madeFor(c: PoolClient, at: People, id: string): Promise<ChatDelivery[]> {
  const conv: Conversation = (await conversationAt(c, id))!
  const names = new Map(at.everyone.map((q) => [q.id, q.name]))
  const events = await conversationEvents(c, conv, at.everyone.filter((q) => sees(q, conv, at.ownerId)))
  return events.map((d) => (d.event.type === 'conversation' ? { to: d.to, event: { ...d.event, conversation: pairLabel(d.event.conversation, d.to, names) } } : d))
}
