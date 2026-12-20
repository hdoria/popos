// Talking in a conversation of an installation whose data lives in PostgreSQL (docs/postgres-proof.md): who
// reads a closed channel, writing there, marking it read and the conversation a person's page has open, with
// the rules, answers and events of the SQLite core (setChannelPeople, sendMessage, markRead and the page's
// `viewing` in src/core/index.ts, Runner.send in src/core/runs.ts, Db.recordActivity in src/core/db.ts), made
// asynchronous.
//
// Each change is one transaction that first locks the conversation's row, so the change and the membership it
// was allowed by are the same: a send waits for a change of people in progress, and the next send sees it.
// Sends to one conversation take turns, so each one's unread counts include the one before. Who the caller is
// comes from the database, never from the caller: only their id is taken. Events are handed to `deliver` only
// once the transaction committed, each addressed to the one person it is for, as the SQLite core's Hub
// (People.eventFor) would pass it: a message to whoever reads the conversation, a conversation with that
// person's own unread count, and a removal to whoever was taken out. No one else hears of it.
//
// One PostgresChat serves an installation (one server runs it). The changes it makes to one conversation take
// turns in the process too: each waits for the one before to commit, or fail, and to queue its events. So a
// page's opening is in place before the next message is written there, and an unread count is never read
// while another change to it is uncommitted, even between two readers' FOR SHARE locks. Each conversation's
// events reach `deliver` in the order its changes committed, one batch at a time. Changes to other
// conversations, and their events, go on meanwhile. A call returns once its change committed and its events
// were queued, without waiting for the listener: a slow listener delays only the later events of the same
// conversation. `idle` waits for everything queued.
//
// Each change that takes someone out of a channel is written to the installation's revocation registry
// (src/core/postgres/revocations.ts) and, by the same id, to channel_revocations, before it commits: a
// registry that can't be written, or that isn't this installation's, refuses the change. A restored copy takes
// away again what the registry holds and the copy doesn't (docs/postgres-restore.md).
//
// Someone taken out of a closed channel loses it with the change's commit: what is written there afterwards,
// and its counts, are never addressed to them, and the conversation their page had open there is dropped, so
// coming back later doesn't count them as watching it. Their pages, threads and search (src/core/postgres/
// history.ts) refuse it from that commit on. What was queued for them before the commit still arrives first,
// followed by the removal.
//
// Writing takes `post`, read in the same transaction after a shared hold on administration
// (shareAdministration), so a change of who may do what waits for the sends in progress and the next send sees it.
//
// Agents plug in through `agents` (src/core/postgres/agent-replies.ts, docs/postgres-agents.md): each person's
// message is shown to them inside its transaction, so a call that may not happen refuses the message, and a
// reply is queued with it or not at all. An agent's answer goes through agentMessage, in the conversation's turn,
// after `gate` checked again that it may still go there. Agents' messages never reach `agents`: no agent calls
// another.
//
// Making a channel or a conversation between two people is src/core/postgres/channels.ts; it hands its events here
// (announce). Not here yet, and refused or left out rather than guessed: pictures and files, routines, archived
// channels and the inbox.
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { AdministrationRefusal } from '../../shared/administration'
import type { AgentServiceState } from '../../shared/agents'
import { L } from '../../shared/lang'
import type { CoreEvent } from '../../shared/rpc'
import type { ChannelPerson, Conversation, Message, MessageHit, Person, PersonAccess, Role } from '../../shared/types'
import { withoutGoal } from '../jobs'
import { channelEditError, mayEditChannel } from '../people'
import { permissionsIn, shareAdministration } from './administration'
import { olderMessages, searchMessages, threadMessages } from './history'
import { historyLimit, openingFor, pairLabel, sees, toConversation, unreadCounts, type ConversationRow, type Opening } from './opening'
import type { ChannelRevocation, RevocationLog } from './revocations'
import { transaction } from './transaction'
import { Refusal } from './refusal'

// One event for one person.
export interface ChatDelivery {
  to: string
  event: CoreEvent
}

// A person's message as the chat wrote it, in its transaction: who wrote it, where, and who else reads it now.
export interface SentMessage {
  person: Person
  conversation: Conversation
  message: Message
  ownerId: string
}

// What agents need of the chat (src/core/postgres/agent-replies.ts).
export interface ChatAgents {
  // Whether agents can answer on this server now; the opening says so.
  service(): AgentServiceState
  // Inside the transaction of a person's message, once it is written: throwing refuses the message (nothing is
  // written); what it writes commits with the message.
  sent(c: PoolClient, sent: SentMessage, now: number): Promise<void>
  // After that message committed and its events were queued. Must not wait for the conversation's turn.
  committed(message: Message): void
}

// Whether an agent's message may still go where it was asked for, decided inside its transaction after the
// conversation's row is locked; and what to record with it once written.
export interface AgentGate {
  allowed(c: PoolClient, conversation: Conversation, ownerId: string): Promise<boolean>
  written(c: PoolClient, message: Message): Promise<void>
}

export interface PostgresChatOptions {
  // The installation's revocation registry: each change that takes someone out of a channel is recorded there
  // before it commits. There is no default, so no chat takes anyone out without one.
  revocations: RevocationLog
  // A committed change's events, once, after its commit; never for a change that did not commit. No connection
  // or transaction is held while it runs. The next batch of the same conversation waits for it to return (or
  // its promise to settle), so it must not wait for `idle`. A listener that fails undoes nothing. It may call
  // this chat again: what it changes is delivered after the batch it is handling. `batch` numbers the batches
  // in the order their changes were queued, across conversations: one numbered at most `posted` was queued
  // before `posted` was read.
  deliver?: (out: ChatDelivery[], batch: number) => void | Promise<void>
  // Agents that answer in its conversations; unset, people talk and no agent answers.
  agents?: ChatAgents
}

// The queue of events that belong to no conversation (an agent made or changed): never a conversation's id.
const ANNOUNCEMENTS = '\u0000announcements'

// The people with access now, the caller among them (unless they were removed), and the conversation.
interface Place {
  person?: Person
  everyone: Person[]
  ownerId: string
  conversation?: Conversation
}

type Lock = 'FOR NO KEY UPDATE' | 'FOR SHARE'

export class PostgresChat {
  // The conversation each person has open on a page, as the SQLite core keeps it: what arrives there is read
  // already. The process's own, as on SQLite: one server runs each installation.
  private readonly viewing = new Map<string, string>()
  // What a page says it has open takes effect in the order it was said, not in the order it commits. Each call
  // gets the next number; a person's entry lives only while an opening of theirs is in progress, and holds how
  // many are, and the number of the latest word that took effect (an opening done, a refusal or a close).
  private said = 0
  private readonly pages = new Map<string, { pending: number; latest: number }>()
  // Per conversation: the change in progress there, and the events waiting for the listener. Each entry goes
  // once nothing waits on it.
  private readonly turns = new Map<string, Promise<void>>()
  private readonly outbox = new Map<string, Promise<void>>()
  private batches = 0
  // Told at the commit of a change that took someone out of a conversation (onLeave).
  private readonly leaving = new Set<(personId: string, conversationId: string) => void>()

  constructor(
    private readonly pool: Pool,
    private readonly options: PostgresChatOptions
  ) {}

  // What this person's chat opens with (openingFor, src/core/postgres/opening.ts).
  snapshot(who: Pick<Person, 'id'>): Promise<Opening> {
    const agents = this.options.agents
    return agents ? openingFor(this.pool, who).then((o) => ({ ...o, agentService: agents.service() })) : openingFor(this.pool, who)
  }

  // A page further back, a thread whole and the message search, in what the person reads now
  // (src/core/postgres/history.ts). They change nothing, so they don't wait for the conversation's turn.
  olderMessages(who: Pick<Person, 'id'>, p: { conversationId: string; before: number; through?: string }): Promise<{ messages: Message[]; since: number }> {
    return olderMessages(this.pool, who, p)
  }

  threadMessages(who: Pick<Person, 'id'>, p: { rootId: string }): Promise<Message[]> {
    return threadMessages(this.pool, who, p)
  }

  searchMessages(who: Pick<Person, 'id'>, p: { q: string; conversationId?: string }, now = Date.now()): Promise<MessageHit[]> {
    return searchMessages(this.pool, who, p, now)
  }

  // Who reads a channel: exactly these people (whoever looks after it always stays), which closes it; null
  // opens it to everyone again, while no one else was ever in it. Only whoever looks after a channel changes
  // a closed one, and only while they still read it. A DM, a pair or a channel that isn't there: nothing.
  setChannelPeople(who: Pick<Person, 'id'>, p: { id: string; people: string[] | null }, now = Date.now()): Promise<void> {
    return this.inTurn(p.id, async () => {
      const out = await transaction(this.pool, async (c) => {
        const at = await place(c, who.id, p.id, 'FOR NO KEY UPDATE')
        const conv = at.conversation
        if (conv?.kind !== 'channel' || conv.pair) return []
        const person = present(at)
        if (!mayEditChannel(person, conv, at.ownerId)) throw new Refusal(channelEditError())
        if (!sees(person, conv, at.ownerId)) throw new Refusal(L('core.accessPolicy.thatChannelIsntAvailable'))
        // Whoever looks after it: its maker while they are here; one whose maker left is taken by whoever closes it now.
        const known = new Set(at.everyone.map((q) => q.id))
        const made = conv.createdBy ?? at.ownerId
        const keeper = known.has(made) ? made : person.id
        if (p.people === null) {
          if (!conv.people) return []
          // What was said there was said to its people: it doesn't become everyone's afterwards.
          if (conv.people.length > 1 || (await othersWrote(c, conv.id, keeper))) throw new Refusal(L('core.index.closedGroupThatHadOtherPeople'))
          await c.query('DELETE FROM conversation_people WHERE conversation_id = $1', [conv.id])
          await c.query('UPDATE conversations SET closed = false WHERE id = $1', [conv.id])
          const opened = (await conversationAt(c, conv.id))!
          return conversationEvents(c, opened, readers(at, opened))
        }
        const next = [...new Set([keeper, ...p.people.filter((id) => known.has(id))])]
        const before = conv.people ? conv.people.map((q) => q.id) : [...known]
        await c.query('DELETE FROM conversation_people WHERE conversation_id = $1 AND NOT person_id = ANY($2)', [conv.id, next])
        // Everyone gets the same context boundary on closure. Only continuing readers keep earlier calls.
        const continuing = conv.people ? [] : readers(at, conv).map((q) => q.id)
        await c.query(
          `INSERT INTO conversation_people (conversation_id, person_id, joined_at, joined_after_seq, kept_access)
           SELECT $1, member, $3, COALESCE((SELECT max(seq) FROM messages WHERE conversation_id = $1), 0), member = ANY($4::text[])
           FROM unnest($2::text[]) AS member
           ON CONFLICT DO NOTHING`,
          [conv.id, next, now, continuing]
        )
        await c.query('UPDATE conversations SET closed = true WHERE id = $1', [conv.id])
        if (keeper !== made) await c.query('UPDATE conversations SET created_by = $2 WHERE id = $1', [conv.id, keeper])
        const after = (await conversationAt(c, conv.id))!
        // Whoever read it and is left out drops it, as one that was deleted.
        const removed = before.filter((id) => !next.includes(id))
        const left = removed.map((id): ChatDelivery => ({ to: id, event: { type: 'conversation_removed', id: conv.id, for: id } }))
        const events = [...left, ...(await conversationEvents(c, after, readers(at, after)))]
        // Last before the commit: recorded where a copy restored later finds it.
        if (removed.length) await revoke(c, this.options.revocations, { id: randomUUID(), conversationId: conv.id, removed, members: next, at: now })
        return events
      })
      // Whoever was taken out no longer has it open, from the commit on, however late its events reach them: let
      // back in later, what is written there is news to them.
      for (const d of out) {
        if (d.event.type !== 'conversation_removed') continue
        if (this.viewing.get(d.to) === p.id) this.viewing.delete(d.to)
        for (const told of this.leaving) {
          try {
            told(d.to, p.id)
          } catch {
            // Committed: the change stands whatever a listener does.
          }
        }
      }
      this.post(p.id, out)
    })
  }

  // A person's message in a conversation they read. Blank text writes nothing. `threadId`: a reply in the
  // thread that message started, when it is a message of this conversation the person reads. Returns the
  // message written.
  sendMessage(who: Pick<Person, 'id'>, p: { conversationId: string; text: string; threadId?: string }, now = Date.now()): Promise<Message | undefined> {
    const typed = withoutGoal(p.text.trim())
    return this.inTurn(p.conversationId, async () => {
      const out = await transaction(this.pool, async (c) => {
        await shareAdministration(c)
        const at = await place(c, who.id, p.conversationId, 'FOR NO KEY UPDATE')
        const [person, conv] = reach(at)
        if (!typed) return undefined
        if (!(await permissionsIn(c, person.id)).includes('post')) throw new AdministrationRefusal('not-allowed', L('core.postgresChannels.youCantSendMessages'))
        const limit = await historyLimit(c)
        // As People.visibleAt: before the history limit, a channel's messages are the owner's.
        const reads = (q: Person, when: number): boolean => q.role === 'owner' || !limit || when >= limit || conv.kind !== 'channel'
        const root = p.threadId ? (await c.query<{ conversation_id: string; thread_id: string | null; at: string }>('SELECT conversation_id, thread_id, at FROM messages WHERE id = $1', [p.threadId])).rows[0] : undefined
        const thread = root && root.conversation_id === conv.id && reads(person, Number(root.at)) ? (root.thread_id ?? p.threadId) : undefined
        const message: Message = { id: randomUUID(), conversationId: conv.id, author: { kind: 'person', id: person.id }, text: typed, at: now, ...(thread ? { threadId: thread } : {}) }
        await c.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES ($1, $2, 'person', $3, $4, $5, $6)`, [message.id, conv.id, person.id, typed, now, thread ?? null])
        await this.options.agents?.sent(c, { person, conversation: conv, message, ownerId: at.ownerId }, now)
        // News to the others who read it there, but not to whoever has it open on a page: read already.
        const all = readers(at, conv)
        const told = all.filter((q) => q.id !== person.id && this.viewing.get(q.id) !== conv.id).map((q) => q.id)
        if (told.length) await c.query('INSERT INTO unread (person_id, message_id) SELECT unnest($1::text[]), $2', [told, message.id])
        const events = all.filter((q) => reads(q, now)).map((q): ChatDelivery => ({ to: q.id, event: { type: 'message', message } }))
        // Someone's count went up: everyone who reads it gets the conversation with their own count.
        if (told.length) events.push(...(await conversationEvents(c, conv, all)))
        return { message, events }
      })
      if (!out) return undefined
      this.post(p.conversationId, out.events)
      this.options.agents?.committed(out.message)
      return out.message
    })
  }

  // An agent's message in a conversation, in the conversation's turn, as a person's is written: news to whoever
  // reads it there and doesn't have it open, and the conversation with their own count. `gate` decides in the
  // transaction whether it may still go there; nothing is written, and no one hears of it, otherwise. Never shown
  // to `agents`. Returns the message written.
  agentMessage(p: { conversationId: string; agentId: string; text: string; threadId?: string }, gate: AgentGate, now = Date.now()): Promise<Message | undefined> {
    return this.inTurn(p.conversationId, async () => {
      const out = await transaction(this.pool, async (c) => {
        await shareAdministration(c)
        const at = await place(c, '', p.conversationId, 'FOR NO KEY UPDATE')
        const conv = at.conversation
        if (!conv || !(await gate.allowed(c, conv, at.ownerId))) return undefined
        const message: Message = { id: randomUUID(), conversationId: conv.id, author: { kind: 'agent', id: p.agentId }, text: p.text, at: now, ...(p.threadId ? { threadId: p.threadId } : {}) }
        await c.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES ($1, $2, 'agent', $3, $4, $5, $6)`, [message.id, conv.id, p.agentId, p.text, now, p.threadId ?? null])
        const all = readers(at, conv)
        const told = all.filter((q) => this.viewing.get(q.id) !== conv.id).map((q) => q.id)
        if (told.length) await c.query('INSERT INTO unread (person_id, message_id) SELECT unnest($1::text[]), $2', [told, message.id])
        await gate.written(c, message)
        const events = all.map((q): ChatDelivery => ({ to: q.id, event: { type: 'message', message } }))
        if (told.length) events.push(...(await conversationEvents(c, conv, all)))
        return { message, events }
      })
      if (!out) return undefined
      this.post(p.conversationId, out.events)
      return out.message
    })
  }

  // Events that belong to no change of a conversation (an agent made or changed), or to one made elsewhere (a DM
  // opened), queued after what was queued before for the same conversation: each to its one person.
  announce(out: ChatDelivery[], conversationId?: string): void {
    this.post(conversationId ?? ANNOUNCEMENTS, out)
  }

  // Everything in a conversation the person reads is read now. Twice is the same as once.
  markRead(who: Pick<Person, 'id'>, p: { conversationId: string }, now = Date.now()): Promise<void> {
    return this.inTurn(p.conversationId, async () => {
      const out = await transaction(this.pool, async (c) => {
        const at = await place(c, who.id, p.conversationId, 'FOR SHARE')
        const [person, conv] = reach(at)
        return markRead(c, person.id, conv, readers(at, conv), now)
      })
      this.post(p.conversationId, out)
    })
  }

  // The conversation a person's page has open, or null for none: what arrives there from now on is read
  // already, and what was there is read now. One they don't read counts as none, without a word, as on SQLite.
  // A new selection counts as watched once marking it read commits, before any later change there. The
  // latest word that took effect wins, in the order the page said them: an opening that answers after a later
  // opening, refusal or close changes nothing, and one that fails in the database changes nothing either, so
  // the page keeps what it last opened. Closing takes effect at once. Resolves to whether the person reads the
  // conversation named, so a page refused one has nothing open. Check that the selection is still active
  // before opening, after getting access and before counting the person as watching the conversation.
  view(who: Pick<Person, 'id'>, conversationId: string | null, now = Date.now(), selection?: { kind: 'open' | 'restore'; live: () => boolean }): Promise<boolean> {
    const mine = ++this.said
    const live = () => selection?.live() ?? true
    const page = this.pages.get(who.id)
    if (conversationId === null) {
      if (page) page.latest = mine
      this.viewing.delete(who.id)
      return Promise.resolve(false)
    }
    if (page) page.pending++
    else this.pages.set(who.id, { pending: 1, latest: 0 })
    return this.inTurn(conversationId, async () => {
      const current = this.pages.get(who.id)!
      const watch = (open: string | undefined): void => {
        if (mine <= current.latest || !live()) return
        current.latest = mine
        if (open) this.viewing.set(who.id, open)
        else this.viewing.delete(who.id)
      }
      try {
        if (!live()) return false
        const out = await transaction(this.pool, async (c) => {
          const at = await place(c, who.id, conversationId, 'FOR SHARE')
          const conv = at.conversation
          // Gone while it waited for the conversation: it reads nothing there.
          if (!at.person || !live()) return undefined
          if (!conv || !sees(at.person, conv, at.ownerId)) return { open: undefined, events: [] }
          return { open: conv.id, events: await markRead(c, at.person.id, conv, readers(at, conv), now) }
        })
        if (!out) return false
        watch(out.open)
        this.post(conversationId, out.events)
        return out.open !== undefined
      } catch (error) {
        // The remaining page already opened this conversation. A failed read rolls back its old counts,
        // but new messages must still see that page before the next send gets its turn.
        if (selection?.kind === 'restore') watch(conversationId)
        throw error
      } finally {
        if (--current.pending === 0) this.pages.delete(who.id)
      }
    })
  }

  // A page that had this conversation open closed: from now on, what arrives there is news to the person,
  // unless they look at it from another word. Not a word itself: one said before it still takes effect when it
  // answers.
  unview(who: Pick<Person, 'id'>, conversationId: string): void {
    if (this.viewing.get(who.id) === conversationId) this.viewing.delete(who.id)
  }

  // `fn` hears, at the commit of each change that takes someone out of a conversation and before any later
  // change there, who and from where. Returns how to stop.
  onLeave(fn: (personId: string, conversationId: string) => void): () => void {
    this.leaving.add(fn)
    return () => void this.leaving.delete(fn)
  }

  // How many batches of events were queued so far: a page connected now hears only later ones, since what
  // was queued before it is already in what it opens with.
  get posted(): number {
    return this.batches
  }

  // Resolves once every change started so far settled and every event queued so far was delivered.
  async idle(): Promise<void> {
    while (this.turns.size || this.outbox.size) await Promise.all([...this.turns.values(), ...this.outbox.values()])
  }

  // `fn` once the conversation's change before it settled. Its result, or its failure, is the caller's; the next
  // change runs either way.
  private inTurn<T>(conversationId: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.turns.get(conversationId) ?? Promise.resolve()).then(fn)
    this.chain(this.turns, conversationId, run)
    return run
  }

  // A committed change's events, after the conversation's earlier ones. Called within the change's turn, so the
  // queue's order is the commit order.
  private post(conversationId: string, out: ChatDelivery[]): void {
    if (!out.length) return
    const batch = ++this.batches
    const sent = (this.outbox.get(conversationId) ?? Promise.resolve()).then(async () => {
      try {
        await this.options.deliver?.(out, batch)
      } catch {
        // Committed: the change stands whatever a listener does.
      }
    })
    this.chain(this.outbox, conversationId, sent)
  }

  // Makes `next` the last of a conversation's queue, and drops the entry once it settled with nothing after it.
  private chain(queue: Map<string, Promise<void>>, conversationId: string, next: Promise<unknown>): void {
    const settled = next.then(
      () => undefined,
      () => undefined
    )
    queue.set(conversationId, settled)
    void settled.then(() => {
      if (queue.get(conversationId) === settled) queue.delete(conversationId)
    })
  }
}

// A change that takes people out of a channel, in its transaction: by its id in channel_revocations, then in the
// registry, forced to disk. Refused, and so rolled back, when the registry isn't the one this installation's
// database names, or can't be written. If the commit fails after this, the registry holds a revocation the
// database doesn't: a restore takes it away, which leaves less access, never more.
async function revoke(c: PoolClient, log: RevocationLog, revocation: ChannelRevocation): Promise<void> {
  const own = (await c.query<{ id: string; key_fingerprint: string; registry: string | null }>('SELECT i.id, i.key_fingerprint, r.registry FROM meta.installation i LEFT JOIN meta.revocation_registry r ON true')).rows[0]
  if (own?.id !== log.identity.id || own.key_fingerprint !== log.identity.keyFingerprint || own.registry !== log.registry) {
    throw new Error(`The revocation registry ${log.path} is not this installation's; refusing to take anyone out of a channel`)
  }
  await c.query('INSERT INTO channel_revocations (id, conversation_id, at) VALUES ($1, $2, $3)', [revocation.id, revocation.conversationId, revocation.at])
  log.record(revocation)
}

// The people with access now and the conversation, its row locked first so what follows reads it as it is
// once no other change to it is in progress.
async function place(c: PoolClient, personId: string, conversationId: string, lock: Lock): Promise<Place> {
  const conversation = await conversationAt(c, conversationId, lock)
  const everyone = (await c.query<{ id: string; name: string; role: Role; about: string; access: PersonAccess | null }>('SELECT id, name, role, about, access FROM people WHERE removed_at IS NULL')).rows.map(
    (r): Person => ({ id: r.id, name: r.name, role: r.role, about: r.about, ...(r.access ? { access: r.access } : {}) })
  )
  const person = everyone.find((q) => q.id === personId)
  return { ...(person ? { person } : {}), everyone, ownerId: everyone.find((q) => q.role === 'owner')?.id ?? '', ...(conversation ? { conversation } : {}) }
}

export async function conversationAt(c: PoolClient, id: string, lock?: Lock): Promise<Conversation | undefined> {
  const row = (await c.query<Omit<ConversationRow, 'people'>>(`SELECT id, kind, name, closed, pair, owner, created_by, created_at FROM conversations WHERE id = $1 ${lock ?? ''}`, [id])).rows[0]
  if (!row) return undefined
  const people = (await c.query<ChannelPerson>('SELECT person_id AS id, joined_at AS since FROM conversation_people WHERE conversation_id = $1 ORDER BY joined_at, person_id', [id])).rows
  return toConversation({ ...row, people })
}

// The caller, while they have access.
function present(at: Place): Person {
  if (!at.person) throw new Refusal(L('core.people.thatPersonIsNoLongerHere'))
  return at.person
}

// The caller and the conversation, when they read it; otherwise why not, as People.conversationError says it.
function reach(at: Place): [Person, Conversation] {
  const person = present(at)
  if (!at.conversation) throw new Refusal(L('core.people.thatConversationNoLonger'))
  if (!sees(person, at.conversation, at.ownerId)) throw new Refusal(L('core.people.thatConversationBelongsTo'))
  return [person, at.conversation]
}

// Who reads a conversation now.
const readers = (at: Place, conv: Conversation): Person[] => at.everyone.filter((q) => sees(q, conv, at.ownerId))

async function markRead(c: PoolClient, personId: string, conv: Conversation, all: Person[], now: number): Promise<ChatDelivery[]> {
  await c.query('DELETE FROM unread u USING messages m WHERE u.person_id = $1 AND m.id = u.message_id AND m.conversation_id = $2', [personId, conv.id])
  await c.query('INSERT INTO read_state (person_id, conversation_id, read_at) VALUES ($1, $2, $3) ON CONFLICT (person_id, conversation_id) DO UPDATE SET read_at = excluded.read_at', [personId, conv.id, now])
  return conversationEvents(c, conv, all)
}

// Each reader gets the same name as in their opening, and their own unread count.
export async function conversationEvents(c: PoolClient, conv: Conversation, all: Person[]): Promise<ChatDelivery[]> {
  const counts = await unreadCounts(c, [conv.id], all.map((q) => q.id))
  const names = new Map<string, string>()
  if (conv.pair) {
    for (const q of all) names.set(q.id, q.name)
    // A former participant still names the pair, but must not be added to the recipients.
    const missing = (conv.people ?? []).map((p) => p.id).filter((id) => !names.has(id))
    if (missing.length) {
      const { rows } = await c.query<{ id: string; name: string }>('SELECT id, name FROM people WHERE id = ANY($1)', [missing])
      for (const row of rows) names.set(row.id, row.name)
    }
  }
  return all.map(({ id }) => {
    const conversation = { ...pairLabel(conv, id, names), unread: counts.get(`${id} ${conv.id}`) ?? 0 }
    return { to: id, event: { type: 'conversation', conversation } }
  })
}

// Whether anyone but this person ever wrote in a conversation.
async function othersWrote(c: PoolClient, conversationId: string, personId: string): Promise<boolean> {
  const { rows } = await c.query(`SELECT 1 FROM messages WHERE conversation_id = $1 AND author_kind = 'person' AND author_id IS NOT NULL AND author_id <> $2 LIMIT 1`, [conversationId, personId])
  return rows.length > 0
}
