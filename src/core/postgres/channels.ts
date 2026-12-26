// Making conversations on PostgreSQL (docs/postgres-channels.md): a channel, open to everyone or closed to the
// people picked, and a conversation between two people, with the rules and answers of the SQLite core
// (createChannel and openPair in src/core/index.ts), made asynchronous.
//
// Changes share the administration lock except deletion, which must also exclude sends and task edits.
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
// Changes to a channel's name, label, topic, threads, fixed agents or lead take the same turn as its messages and membership
// changes. Lock the row before taking the names lock, as a channel proposal approved there does.
//
// Leaving a closed channel, passing it on and bringing one back that was set aside follow the SQLite core's rules
// (channel-keeping.ts). Leaving takes the caller out through PostgresChat.changeMembership, so it is in the revocation
// registry before it commits and their pages drop the channel at the commit, as when its keeper takes them out.
// A new keeper is said in the channel by a line of the Tucano's own (author `system`), counted unread by no one.
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { freeChannelName } from '../../shared/free-names'
import { L } from '../../shared/lang'
import { seesAgent } from '../../shared/access'
import { agentsAfter } from '../../shared/channel-agents'
import type { AgentsChange } from '../../shared/channel-agents'
import { channelName, pairName, type Conversation, type Message, type Person, type PersonAccess, type Role } from '../../shared/types'
import { channelEditError, mayEditChannel } from '../people-rules'
import { adminError, isAdmin } from '../policy-people'
import { lockAdministration, permissionsIn, shareAdministration } from './administration'
import { leaving, passing, restoring } from './channel-keeping'
import { conversationAt, conversationEvents, suspendedAmong, type ChatDelivery, type PostgresChat } from './chat'
import { eraseConversation } from './conversation-removal'
import { drizzleOn } from './drizzle'
import { systemLine } from './channel-keeper'
import { activity, conversations } from './schema'
import { releasedAgents } from './agent-rows'
import { endWhereLeft } from './agent-leaving'
import type { Ended } from './message-edits'
import { activeMembers, sees } from './opening'
import { endLost, standingIn } from './proposal-standing'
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

type ChannelChange = { name?: string; label?: string | null; topic?: string | null; threads?: boolean; agentIds?: string[]; answers?: Conversation['answers']; leadAgentId?: string | null }

// Missing fields preserve the current value. Explicitly clearing a field stores NULL.
function textChange(conv: Conversation, field: 'label' | 'topic', input?: string): ChannelChange | undefined {
  if (input === undefined) return
  const value = input.trim() || null
  if (value !== (conv[field] ?? null)) return { [field]: value }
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
  private readonly agentsLeft: ((ended: Ended[]) => void) | undefined

  // `agentsLeft`: once the change committed, ends the calls of the answers that went with an agent, and tells whoever
  // asked, of those and of the proposals that went with it.
  constructor(
    private readonly pool: Pool,
    private readonly chat: Pick<PostgresChat, 'announce' | 'changeChannel' | 'changeMembership'>,
    private readonly abortDeleted?: (ids: string[]) => void,
    agentsLeft?: (ended: Ended[]) => void
  ) {
    this.agentsLeft = agentsLeft
  }

  // A missing or invisible conversation has the same answer, including on a retry.
  async deleteConversation(who: Pick<Person, 'id'>, { id }: { id: string }, now = Date.now()): Promise<void> {
    let running: string[] = []
    await this.chat.changeMembership(id, async (c, revoke) => {
      await lockAdministration(c)
      const conv = await conversationAt(c, id, 'FOR UPDATE')
      const at = await present(c, who.id)
      if (!conv || !sees(at.person, conv, at.ownerId)) return []
      if (conv.kind === 'channel') {
        if (conv.pair) throw new Refusal(L('core.index.conversationBetweenTwoPeople'))
        if (conv.people) {
          if (!mayEditChannel(at.person, conv, at.ownerId)) throw new Refusal(channelEditError())
        } else if (!isAdmin(at.person)) throw new Refusal(adminError())
      }

      const removed = at.everyone.filter((person) => sees(person, conv, at.ownerId)).map((person) => person.id)
      running = (await c.query<{ id: string }>(
        "SELECT id FROM agent_replies WHERE conversation_id = $1 AND status IN ('pending', 'running')", [id]
      )).rows.map((row) => row.id)
      await eraseConversation(c, id)
      await drizzleOn(c).insert(activity).values({
        id: randomUUID(), at: now, personId: at.person.id, target: id,
        kind: conv.kind === 'channel' ? 'channel.deleted' : 'dm.deleted',
        detail: conv.kind === 'channel' ? JSON.stringify(conv.people ? { closed: true } : { name: conv.name }) : null
      })
      const out = removed.map((to): ChatDelivery => ({ to, event: { type: 'conversation_removed', id, for: to } }))
      await revoke({ conversationId: id, removed, members: [], deleted: true, at: now })
      return out
    })
    if (running.length) this.abortDeleted?.(running)
  }

  // A channel named `name` (or after `label`, when no name is given), made by this person. `people`: closed, read
  // only by them and its maker; none, open to everyone who sees channels. Returns its id, once it committed.
  // `agentIds`: the agents fixed there, of those the maker sees, not set aside and released to the team; any other is left out.
  async createChannel(who: Pick<Person, 'id'>, p: { name: string; label?: string; topic?: string; threads?: boolean; people?: string[]; agentIds?: string[] }, now = Date.now()): Promise<string> {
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
  // itself, topic and reply preference commit together with the name.
  async renameChannel(who: Pick<Person, 'id'>, p: { id: string; name: string; label?: string; topic?: string; threads?: boolean }): Promise<void> {
    return this.edit(who.id, p.id, 'channel', async (c, conv, at) => {
      const typed = p.label?.trim()
      const explicit = channelName(p.name)
      const asked = explicit || channelName(typed ?? '')
      if (!asked) throw new Refusal(L('core.index.giveTheChannelAName'))
      const rest = changed(textChange(conv, 'label', typed), textChange(conv, 'topic', p.topic), threadsChange(conv, p.threads))
      if (asked === conv.name) return rest
      await c.query('SELECT pg_advisory_xact_lock($1)', [CHANNEL_NAMES_LOCK])
      const name = await freeName(c, at, asked, !explicit, conv.id)
      return name === conv.name ? rest : { name, ...rest }
    })
  }

  setTopic(who: Pick<Person, 'id'>, p: { id: string; topic: string }): Promise<void> {
    return this.edit(who.id, p.id, 'channel', async (_c, conv) => textChange(conv, 'topic', p.topic))
  }

  setThreads(who: Pick<Person, 'id'>, p: { conversationId: string; on: boolean }): Promise<void> {
    return this.edit(who.id, p.conversationId, 'reply-location', async (_c, conv) => threadsChange(conv, p.on))
  }

  // The agents fixed in a channel, by whoever may edit it: who comes in and who goes out, over whoever is there once
  // the channel is locked, or the whole list. Only of the agents the caller sees, not set aside and released: any other
  // stays as it was, so someone shown only some agents never takes away one they don't know of, and a pinned, archived
  // one, absent from the picker, keeps its place for restoration.
  setChannelMembers(who: Pick<Person, 'id'>, p: { id: string } & ({ agentIds: string[] } | AgentsChange)): Promise<void> {
    return this.edit(who.id, p.id, 'channel', async (c, conv, at) => {
      if (conv.pair) return undefined
      const active = new Set((await releasedAgents(c)).map((a) => a.id))
      const may = (id: string): boolean => active.has(id) && seesAgent(at.person, [], id)
      const all = 'agentIds' in p
        ? [...new Set(p.agentIds.filter(may)), ...conv.members.filter((id) => !may(id))]
        : agentsAfter(conv.members, p, may)
      // Without its lead, the channel goes back to answering only who is mentioned.
      const leadGone = conv.lead !== undefined && !all.includes(conv.lead)
      return sameList(all, conv.members) ? undefined : { agentIds: all, ...(leadGone ? { answers: 'mention', leadAgentId: null } : {}) }
    })
  }

  // Who answers a message that mentions no one (channel-routing.ts), by whoever may edit the channel: no agent, the one
  // the AI chooses, or the lead, one of the agents fixed there that the caller sees, not set aside and released.
  async setChannelAnswers(who: Pick<Person, 'id'>, p: { id: string; answers: NonNullable<Conversation['answers']>; agentId?: string }): Promise<void> {
    await this.edit(who.id, p.id, 'channel', async (c, conv, at) => {
      if (p.answers !== 'lead') {
        return conv.answers === p.answers ? undefined : { answers: p.answers, leadAgentId: null }
      }
      const lead = p.agentId
      const released = await releasedAgents(c)
      if (lead === undefined || !conv.members.includes(lead) || !seesAgent(at.person, [], lead) || !released.some((a) => a.id === lead)) {
        throw new Refusal(L('core.postgresChannels.chooseALead'))
      }
      return conv.lead === lead ? undefined : { answers: 'lead', leadAgentId: lead }
    })
  }

  // Out of a closed channel the caller is in (channel-keeping.ts). Whoever looks after it names who does next (`to`),
  // said in the channel; its only person sets it aside instead, and keeps reading it, unless someone suspended is in
  // it too and the keeper is another. Whoever leaves hears the line
  // naming the next keeper, then that it is gone; the others hear the channel as it is now.
  leaveChannel(who: Pick<Person, 'id'>, p: { id: string; to?: string }, now = Date.now()): Promise<void> {
    return this.chat.changeMembership(p.id, async (c, revoke) => {
      await shareAdministration(c)
      const conv = await conversationAt(c, p.id, 'FOR NO KEY UPDATE')
      const at = await present(c, who.id)
      const waiting = await suspendedAmong(c, conv?.people?.map((q) => q.id) ?? [])
      const plan = leaving(currentGroup(conv, at), at.person.id, p.to, at.ownerId, waiting.length > 0)
      if (plan.kind === 'nothing') return []
      const id = conv!.id
      if (plan.kind === 'set-aside') {
        await c.query('UPDATE conversations SET archived = true WHERE id = $1', [id])
        return madeFor(c, at, id)
      }
      const said: ChatDelivery[] = []
      if (plan.keeper) {
        const line = L('core.index.nameLeftTheGroupPersonnamed', { name: at.person.name, personNamed: nameOf(at, plan.keeper) })
        const message = await keepChannel(c, id, plan.keeper, line, now)
        said.push(...[at.person.id, ...plan.stay].map((to): ChatDelivery => ({ to, event: { type: 'message', message } })))
      }
      await c.query('DELETE FROM conversation_people WHERE conversation_id = $1 AND person_id = $2', [id, at.person.id])
      const gone: ChatDelivery = { to: at.person.id, event: { type: 'conversation_removed', id, for: at.person.id } }
      const events = [...said, gone, ...(await madeFor(c, at, id))]
      // Last before the commit: recorded where a copy restored later finds it.
      const members = [...plan.stay, ...waiting]
      await revoke({ conversationId: id, removed: [at.person.id], members, ...(plan.keeper ? { keeper: plan.keeper } : {}), at: now })
      return events
    })
  }

  // A closed channel handed by whoever looks after it to someone else in it, said in the channel.
  passChannel(who: Pick<Person, 'id'>, p: { id: string; to: string }, now = Date.now()): Promise<void> {
    return this.chat.changeMembership(p.id, async (c, revoke) => {
      await shareAdministration(c)
      const conv = await conversationAt(c, p.id, 'FOR NO KEY UPDATE')
      const at = await present(c, who.id)
      const to = passing(at.person, currentGroup(conv, at), p.to, at.ownerId, !!conv && sees(at.person, conv, at.ownerId))
      if (!to) return []
      const message = await keepChannel(c, conv!.id, to, L('core.index.personnamedLooksAfterThis', { personNamed: nameOf(at, to) }), now)
      const after = await madeFor(c, at, conv!.id)
      // Last before the commit: a copy restored later must not give the channel back to whoever handed it on.
      await revoke({ conversationId: conv!.id, removed: [], members: conv!.people!.map((q) => q.id), keeper: to, at: now })
      return [...after.map((d): ChatDelivery => ({ to: d.to, event: { type: 'message', message } })), ...after]
    })
  }

  // A channel set aside comes back, by one of its people; anything else changes nothing and says nothing.
  restoreChannel(who: Pick<Person, 'id'>, p: { id: string }): Promise<void> {
    return this.chat.changeChannel(p.id, async (c) => {
      await shareAdministration(c)
      const conv = await conversationAt(c, p.id, 'FOR NO KEY UPDATE')
      const at = await present(c, who.id)
      if (!restoring(conv, at.person.id)) return []
      await c.query('UPDATE conversations SET archived = false WHERE id = $1', [conv!.id])
      return madeFor(c, at, conv!.id)
    })
  }

  private async edit(
    personId: string,
    id: string,
    field: 'channel' | 'reply-location',
    patch: (c: PoolClient, conv: Conversation, at: People) => Promise<ChannelChange | undefined>
  ): Promise<void> {
    let ended: Ended[] = []
    await this.chat.changeChannel(id, async (c) => {
      await shareAdministration(c)
      const conv = await conversationAt(c, id, 'FOR NO KEY UPDATE')
      const at = await present(c, personId)
      // Only the participant sees a DM. The only setting it has is where its agent replies.
      if (!conv || !sees(at.person, conv, at.ownerId) || (conv.kind === 'dm' && field !== 'reply-location')) throw new Refusal(L('core.accessPolicy.thatChannelIsntAvailable'))
      if (conv.kind === 'channel' && !mayEditChannel(at.person, conv, at.ownerId)) throw new Refusal(channelEditError())
      const changes = await patch(c, conv, at)
      if (!changes) return []
      const { agentIds, answers } = changes
      const left = agentIds ? conv.members.filter((agent) => !agentIds.includes(agent)) : []
      // Once another way of answering is chosen, anyone there may lose their turn, and not only who left.
      const standing = await standingIn(c, id, answers ? 'any' : left)
      await drizzleOn(c).update(conversations).set(changes).where(eq(conversations.id, id))
      ended = [...(left.length > 0 ? await endWhereLeft(c, id, left) : []), ...(await endLost(c, standing))]
      return madeFor(c, at, id)
    })
    if (ended.length > 0) {
      this.agentsLeft?.(ended)
    }
  }
}

// createChannel's whole rule, in the caller's transaction (`c`, from `transaction`): what it locks and checks, the
// channel and its people written, and the events to announce once that transaction committed. An approved proposal
// (tool-approvals.ts) makes its channel through this, in the decision's own transaction.
export async function makeChannel(c: PoolClient, who: Pick<Person, 'id'>, p: { name: string; label?: string; topic?: string; threads?: boolean; people?: string[]; agentIds?: string[] }, now: number): Promise<{ id: string; events: ChatDelivery[] }> {
  const typed = p.label?.trim()
  const explicit = channelName(p.name)
  const asked = explicit || channelName(typed ?? '')
  await shareAdministration(c)
  // The names' turn first, then who the maker is: a channel made just before by the same person (and added to
  // their picked channels) is one they read, so its #name is refused rather than numbered.
  await c.query('SELECT pg_advisory_xact_lock($1)', [CHANNEL_NAMES_LOCK])
  const at = await present(c, who.id)
  if (!(await permissionsIn(c, at.person.id)).includes('create_channels')) throw new Refusal(L('core.postgresChannels.youCantCreateChannels'))
  if (!asked) throw new Refusal(L('core.index.giveTheChannelAName'))
  const name = await freeName(c, at, asked, !explicit)
  const known = new Set(at.everyone.map((q) => q.id))
  const people = p.people ? [...new Set([at.person.id, ...p.people.filter((id) => known.has(id))])] : undefined
  const id = randomUUID()
  let agentIds: string[] = []
  if (p.agentIds?.length) {
    const active = new Set((await releasedAgents(c)).map((a) => a.id))
    agentIds = [...new Set(p.agentIds)].filter((a) => active.has(a) && seesAgent(at.person, [], a))
  }
  await drizzleOn(c).insert(conversations).values({ id, kind: 'channel', name, agentIds, label: typed || null, topic: p.topic?.trim() || null, threads: !!p.threads, closed: !!people, createdBy: at.person.id, createdAt: now })
  if (people) await join(c, id, people, now)
  // As grantOwnChannel on SQLite, open or closed: someone who sees only the channels picked for them keeps the one
  // they made if it opens later. An administrator's selection waits, with no effect, for the day they are a member
  // again (setBaseRole in administration.ts), so it gets the channel too: the change of role doesn't take it from them.
  // Appended to the row as it is when written, so two channels made at once both stay.
  const granted = await c.query(
    `UPDATE people SET access = jsonb_set(access, '{channels}', (CASE WHEN jsonb_typeof(access->'channels') = 'array' THEN access->'channels' ELSE '[]'::jsonb END) || to_jsonb($2::text))
      WHERE id = $1 AND access->>'mode' = 'picked'`,
    [at.person.id, id]
  )
  return { id, events: await madeFor(c, granted.rowCount ? await reread(c, at) : at, id) }
}

// A closed channel's new keeper, from `now`, and the line that says so in the channel. No one counts it unread, as on
// SQLite; whoever reads the channel hears it.
async function keepChannel(c: PoolClient, id: string, to: string, text: string, now: number): Promise<Message> {
  await c.query('UPDATE conversations SET created_by = $2, kept_at = $3 WHERE id = $1', [id, to, now])
  return systemLine(c, id, text, now)
}

function currentGroup(conv: Conversation | undefined, at: People): Conversation | undefined {
  return conv && activeMembers(conv, new Set(at.everyone.map(p => p.id)))
}

// A person's name as a line in a channel says it: someone no longer here is "someone else".
const nameOf = (at: People, id: string): string => at.everyone.find((q) => q.id === id)?.name ?? L('core.index.someoneElse')

const sameList = (a: string[], b: string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i])

// The caller, while they have access, and everyone who has.
async function present(c: PoolClient, personId: string): Promise<People> {
  const everyone = (await c.query<{ id: string; name: string; role: Role; about: string; access: PersonAccess | null }>('SELECT id, name, role, about, effective_access(id, access) AS access FROM people WHERE active ORDER BY created_at, name')).rows.map(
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
async function freeName(c: PoolClient, at: People, asked: string, fromLabel: boolean, except?: string): Promise<string> {
  const names = (await c.query<{ id: string; name: string }>(`SELECT id, name FROM conversations WHERE kind = 'channel'`)).rows.filter((r) => r.id !== except)
  const clash = names.filter((r) => r.name === asked)
  if (!clash.length) return asked
  if (!fromLabel) {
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
