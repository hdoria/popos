// Talking in a conversation of an installation whose data lives in PostgreSQL (docs/postgres-proof.md): who
// reads a closed channel, writing there, marking it read and the conversation a person's page has open, with
// the rules, answers and events of the SQLite core (setChannelPeople, sendMessage, markRead and the page's
// `viewing` in src/core/index.ts, Runner.send in src/core/runs.ts, Db.recordActivity in src/core/db.ts), made
// asynchronous. One exception: a read is told only to whoever read, where the SQLite core told every reader.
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
// Each change that takes someone out of a channel, closes one, hands a closed one on or deletes an agent goes to the
// installation's registry (src/core/postgres/revocations.ts) and, by the same id, to channel_revocations or
// agent_revocations before it commits. A registry that can't be written, or that isn't this installation's, refuses the change. A restored copy takes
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
// A person's message and an agent's are written the same way (`write`): the same locks in the same order, the
// rules of message-routing.ts for the thread, the unread rows and who hears of it, and one insert (message-store.ts).
//
// Making a channel or a conversation between two people is src/core/postgres/channels.ts; it hands its events here
// (announce). Leaving a closed channel, passing it on and bringing one back that was set aside are there too; a
// change that takes someone out, or hands a channel on, goes through changeMembership, so it is recorded, and dropped
// from the pages of whoever left, as setChannelPeople's is. Nothing is written in a channel set aside, by a person or
// an agent, until it comes back.
// A person's pictures and files (attachments.ts) are written with their message, in its transaction, and
// its readers get their details on it; agents get them only when the person asked for it on the message that calls them
// (`shareFiles`, src/shared/agent-files.ts, checked by agent-replies.ts).
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import { AdministrationRefusal } from '../../shared/administration'
import type { AgentServiceState } from '../../shared/agents'
import { L } from '../../shared/lang'
import type { CoreEvent } from '../../shared/rpc'
import type { ChannelPerson, Conversation, Message, MessageHit, Person, PersonAccess, Role } from '../../shared/types'
import { withoutGoal } from '../job-goal'
import { channelEditError, mayEditChannel } from '../people-rules'
import { afterChange } from '../../shared/channel-change'
import type { AddRemove } from '../../shared/channel-change'
import { permissionsIn, shareAdministration } from './administration'
import { refuseWhilePaused } from './agent-pause'
import { attachmentDetails, attachmentFile, attachmentText, olderMessages, searchMessages, threadMessages } from './history'
import type { AttachmentDetails, AttachmentFile } from './history'
import type { Answer } from '../../shared/questions'
import { cardSend, closed, questionDm, questionFor, type QuestionAnswer } from './agent-questions'
import { contentHash, isClientId, resend, type SentContent } from './message-receipts'
import { insertMessage, insertReceipt, messageById, messageReceipt, storedMessage } from './message-store'
import { addressees, visibleAt, type NewMessage, replyThread, threadIn, threadOf } from '../message-routing'
import { insertAttachments, withAttachments } from './attachment-store'
import { insertNotices, seeConversation } from './notices'
import { withReactions } from './reaction-store'
import { type NewAttachment, toArtifact } from './attachments'
import { callNews } from './call-store'
import { setAsideError } from './channel-keeping'
import { activeMembers, historyLimit, threadSummaryColumn, openingFor, forReader, sees, toConversation, unreadCounts, type ConversationRow, type Opening } from './opening'
import type { Arrival } from './push'
import type { ChannelRevocation, Revocation, RevocationLog } from './revocations'
import { transaction } from './transaction'
import { Refusal } from './refusal'
import { destination, takeRoutine } from './routine-dispatch'
import { takeTask } from './tasks'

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
  question?: QuestionAnswer
  // Chosen by the to-do owner. Text in its notes must never address other agents.
  taskAgentId?: string
  routineAgentId?: string
  // Where an answer will appear, decided when the user sends the message.
  team: boolean
  replyThreadId: string | undefined
  ownerId: string
  // The person asked to send this message's pictures and PDFs to the agents it calls.
  shareFiles?: boolean
  // And every other file of it, to a computer all of them have (docs/agent-computers.md).
  shareAnyFile?: boolean
  sharePersonalDocs?: boolean
  // They let it search the web for this answer (web-search.ts).
  searchWeb?: boolean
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
  notify?: ReadonlySet<string>
  // The addresses of the web pages to show under it, as `allowed` leaves them.
  webPages?: readonly string[]
  // What the answer searched the web for, shown under it too.
  webSearches?: readonly string[]
  allowed(c: PoolClient, conversation: Conversation, ownerId: string): Promise<boolean>
  written(c: PoolClient, message: Message): Promise<void>
}

export interface PostgresChatOptions {
  // The registry must record removals from conversations and agent deletions before they commit.
  revocations: RevocationLog
  // A committed change's events, once, after its commit; never for a change that did not commit. No connection
  // or transaction is held while it runs. The next batch of the same conversation waits for it to return (or
  // its promise to settle), so it must not wait for `idle`. A listener that fails undoes nothing. It may call
  // this chat again: what it changes is delivered after the batch it is handling. `batch` numbers the batches
  // in the order their changes were queued, across conversations: one numbered at most `posted` was queued
  // before `posted` was read.
  deliver?: (out: ChatDelivery[], batch: number) => void | Promise<void>
  // A message was written, after its commit, and who is looking at its conversation. It must not throw, and nothing
  // waits for it (push.ts).
  arrived?: (arrival: Arrival) => void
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

// What a message's transaction decided to write, and by whom: a person, whose message `agents` see, or an agent,
// through its gate. A person's send with an id of the page's own leaves its receipt with it.
type Writing = { conversation: Conversation; text: string; threadId?: string } & ({ by: 'person'; person: Person; attachments: NewAttachment[]; shareFiles: boolean; shareAnyFile?: boolean; sharePersonalDocs?: boolean; searchWeb?: boolean; question?: QuestionAnswer; task?: { newDm: boolean; agentId: string }; receipt?: { clientId: string; contentHash: string } } | { by: 'routine'; shared: boolean; agentId: string; person: Person; id: string; run: NonNullable<Message['routine']>; revision: number } | { by: 'agent'; agentId: string; attachments: NewAttachment[]; gate: AgentGate; picked?: Message['picked']; pickedWhy?: string; failed?: boolean; asked?: boolean })

// A send whose id found the receipt of one already written: what it wrote, and nothing is written now.
interface SentBefore {
  by: 'sent-before'
  message: Message | undefined
}

// What a person's send carries.
export type SendParams = SentContent & { conversationId: string; clientId?: string }

type Lock = 'FOR UPDATE' | 'FOR NO KEY UPDATE' | 'FOR SHARE'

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

  // One attachment's file, and a text attachment's text, for whoever reads its message now (history.ts): asked of
  // the database each time, so taking someone out counts from its commit.
  attachmentFile(who: Pick<Person, 'id'>, id: string): Promise<AttachmentFile | undefined> {
    return attachmentFile(this.pool, who, id)
  }

  async attachmentDetails(who: Pick<Person, 'id'>, id: string): Promise<AttachmentDetails | undefined> {
    return await attachmentDetails(this.pool, who, id)
  }

  attachmentText(who: Pick<Person, 'id'>, id: string): Promise<string | null> {
    return attachmentText(this.pool, who, id)
  }

  // Who reads a channel: exactly these people (whoever looks after it always stays), which closes it; null
  // opens it to everyone again, while no one else was ever in it. Only whoever looks after a channel changes
  // a closed one, and only while they still read it. A DM, a pair or a channel that isn't there: nothing.
  // Or, in a closed one, who comes in and who goes out, over whoever is in it once the channel is locked: whoever left
  // meanwhile stays out. That neither opens a channel nor closes it.
  setChannelPeople(who: Pick<Person, 'id'>, p: { id: string; people?: string[] | null } & AddRemove, now = Date.now()): Promise<void> {
    return this.changeMembership(p.id, async (c, revoke) => {
      await shareAdministration(c)
      const at = await place(c, who.id, p.id, 'FOR NO KEY UPDATE')
      const conv = at.conversation
      if (conv?.kind !== 'channel' || conv.pair) return []
      const person = present(at)
      if (!mayEditChannel(person, conv, at.ownerId)) throw new Refusal(channelEditError())
      if (!sees(person, conv, at.ownerId)) throw new Refusal(L('core.accessPolicy.thatChannelIsntAvailable'))
      // Whoever looks after it: its maker while they are here; one whose maker left is taken by whoever closes it now.
      const known = new Set(at.everyone.map((q) => q.id))
      if (conv.archived) throw new Refusal(setAsideError())
      const made = conv.createdBy ?? at.ownerId
      const inside = (conv.people ?? []).map((q) => q.id)
      // Someone suspended keeps their place in a closed channel, which whoever edits the list can't see.
      const suspended = await suspendedAmong(c, inside)
      const keeper = known.has(made) || suspended.includes(made) ? made : person.id
      if (p.people === null) {
        if (!conv.people) return []
        // What was said there was said to its people: it doesn't become everyone's afterwards.
        if (conv.people.length > 1 || (await othersWrote(c, conv.id, keeper))) throw new Refusal(L('core.index.closedGroupThatHadOtherPeople'))
        await c.query('DELETE FROM conversation_people WHERE conversation_id = $1', [conv.id])
        await c.query('UPDATE conversations SET closed = false WHERE id = $1', [conv.id])
        const opened = (await conversationAt(c, conv.id))!
        // Read the people again: a team's grant of this channel counts from here on.
        const everyone = readers(await place(c, who.id, conv.id, 'FOR NO KEY UPDATE'), opened)
        return [...(await conversationEvents(c, opened, everyone)), ...(await callNews(c, conv.id, everyone))]
      }
      if (!p.people && !conv.people) {
        throw new Refusal(L('core.index.channelOpenToEveryone'))
      }
      const picked = p.people ? p.people.filter((id) => known.has(id)) : afterChange(inside, p, (id) => known.has(id))
      const next = [...new Set([keeper, ...suspended, ...picked])]
      // Who comes in is there and who goes out isn't: nothing changed, and nobody hears of it.
      if (!p.people && next.length === inside.length && next.every((id) => inside.includes(id))) {
        return []
      }
      const before = conv.people ? inside : [...known]
      await c.query('DELETE FROM conversation_people WHERE conversation_id = $1 AND NOT person_id = ANY($2)', [conv.id, next])
      // Everyone gets the same context boundary on closure. Only continuing readers keep earlier calls.
      const continuing = conv.people ? [] : readers(at, conv).map((q) => q.id)
      // What an agent keeps and someone changed before this was for whoever read it then (agent-memories.ts), even when
      // this was asked for first: nobody comes in at an earlier hour than that change.
      await c.query(
        `INSERT INTO conversation_people (conversation_id, person_id, joined_at, joined_after_seq, kept_access)
         SELECT $1, member, GREATEST($3::bigint, (SELECT max(read_at) FROM agent_memories WHERE conversation_id = $1)), COALESCE((SELECT max(seq) FROM messages WHERE conversation_id = $1), 0), member = ANY($4::text[])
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
      const staying = readers(at, after)
      const events = [...left, ...(await conversationEvents(c, after, staying)), ...(await callNews(c, conv.id, staying))]
      // Last before the commit: recorded where a copy restored later finds it.
      // Closed with everyone still in it takes no one out now, but whoever comes later never reads it.
      if (removed.length || !conv.people || keeper !== made) {
        await revoke({ conversationId: conv.id, removed, members: next, ...(keeper === made ? {} : { keeper }), ...(removed.length || conv.people ? {} : { closed: true }), at: now })
      }
      return events
    })
  }

  // Last operation before the agent deletion commits, in that same transaction.
  recordAgentDeletion(c: PoolClient, id: string, now: number): Promise<void> {
    return revoke(c, this.options.revocations, { id: randomUUID(), agentId: id, at: now })
  }

  // A change of who reads a conversation, in its turn and one transaction: `change` returns its events, a
  // `conversation_removed` for each person taken out, and calls `revoke` for that change before returning, so it is
  // in the revocation registry before it commits (a registry that refuses it rolls the change back). From the
  // commit on, whoever was taken out no longer has it open, however late its events reach them: let back in
  // later, what is written there is news to them. Leaving a channel (channels.ts) goes through here too.
  changeMembership(id: string, change: (c: PoolClient, revoke: (r: Omit<ChannelRevocation, 'id'>) => Promise<void>) => Promise<ChatDelivery[]>): Promise<void> {
    return this.inTurn(id, async () => {
      const out = await transaction(this.pool, (c) => change(c, (r) => revoke(c, this.options.revocations, { id: randomUUID(), ...r })))
      for (const d of out) {
        if (d.event.type !== 'conversation_removed') continue
        if (this.viewing.get(d.to) === id) this.viewing.delete(d.to)
        for (const told of this.leaving) {
          try {
            told(d.to, id)
          } catch {
            // Committed: the change stands whatever a listener does.
          }
        }
      }
      this.post(id, out)
    })
  }

  // A person's message in a conversation they read. Blank text without attachments writes nothing. `threadId`: a reply in the
  // thread that message started, when it is a message of this conversation the person reads. Returns the
  // message written.
  //
  // `clientId`, the page's own id for this send, makes asking again safe (message-receipts.ts): once the person's
  // access to the conversation is confirmed again, a send of the same person, conversation and id answers with the
  // message the first one wrote, and writes, tells and asks nothing more; with other content it is refused. Two of
  // them at once take turns on the conversation's row, so only one writes. Without it, each send writes.
  sendMessage(who: Pick<Person, 'id'>, p: SendParams, now = Date.now()): Promise<Message | undefined> {
    if (p.clientId !== undefined && !isClientId(p.clientId)) return Promise.reject(new Refusal(L('shared.rpcShapes.invalidRequestField', { field: 'clientId' })))
    return this.send(who, p, now)
  }

  async answerQuestion(personId: string, messageId: string, submitted?: string | (Answer | null)[], now = Date.now()): Promise<void> {
    if (!this.options.agents) return closed()
    const conversationId = await questionDm(this.pool, personId, messageId)
    await this.send({ id: personId }, { conversationId, text: '' }, now, { messageId, submitted })
  }

  private send(who: Pick<Person, 'id'>, params: SendParams, now: number, card?: { messageId: string; submitted: string | (Answer | null)[] | undefined }): Promise<Message | undefined> {
    return this.write(params.conversationId, who.id, now, async (c, at, limit): Promise<Writing | SentBefore | undefined> => {
      const [person, conversation] = reach(at)
      const p = card ? { ...params, ...await cardSend(c, person.id, conversation.id, card.messageId, card.submitted) } : params
      const attachments = p.attachments ?? []
      const typed = withoutGoal(p.text.trim())
      if (card && !typed) return closed()
      const hash = p.clientId !== undefined ? contentHash(p) : undefined
      const receipt = p.clientId !== undefined && hash ? { clientId: p.clientId, contentHash: hash } : undefined
      if (receipt) {
        const before = resend(await messageReceipt(c, { personId: person.id, conversationId: conversation.id, clientId: receipt.clientId }), receipt.contentHash)
        if (before.kind === 'conflict') throw new Refusal(L('core.postgresChat.sendConflict'))
        if (before.kind === 'sent') {
          const message = before.messageId ? await messageById(c, before.messageId) : undefined
          return { by: 'sent-before', message: message ? (await withReactions(c, await withAttachments(c, [message])))[0] : undefined }
        }
      }
      // Set aside by its last person: nothing is written there until they bring it back.
      if (conversation.archived) throw new Refusal(setAsideError())
      if (p.sharePersonalDocs && (!typed || conversation.kind !== 'dm' || this.options.agents?.service() !== 'available')) {
        throw new Refusal(L('core.agentKnowledge.dmOnly'))
      }
      if (!typed && !attachments.length) return undefined
      if (!(await permissionsIn(c, person.id)).includes('post')) throw new AdministrationRefusal('not-allowed', L('core.postgresChannels.youCantSendMessages'))
      // Between two people nothing calls an agent. Anywhere else, agent-replies.ts knows whom the message calls.
      if (p.shareFiles && (conversation.pair === true || this.options.agents === undefined)) throw new Refusal(L('core.postgresAgentFiles.notCalled'))
      const target = p.threadId ? threadOf(person, conversation, p.threadId, await storedMessage(c, p.threadId), limit) : undefined
      const question = this.options.agents ? await questionFor(c, conversation, person.id, typed, now, p.clientId, target) : undefined
      const threadId = target ?? question?.threadId
      return { by: 'person', person, conversation, text: typed, attachments, shareFiles: !!p.shareFiles, shareAnyFile: p.shareAnyFile === true, sharePersonalDocs: !!p.sharePersonalDocs, searchWeb: p.searchWeb === true, ...(question ? { question } : {}), ...(threadId ? { threadId } : {}), ...(receipt ? { receipt } : {}) }
    })
  }

  async runRoutine(who: Pick<Person, 'id'>, id: string, now = Date.now(), due?: number): Promise<Message | undefined> {
    const conversationId = await destination(this.pool, id)
    return this.write(conversationId, who.id, now, async (c, at) => {
      const conversation = at.conversation
      if (!conversation || !at.person) throw new Refusal(L('core.index.thatRoutineNoLongerExists'))
      if (this.options.agents?.service() !== 'available') throw new Refusal(L('core.postgresTasks.offline'))
      await refuseWhilePaused(c)
      const next = await takeRoutine(c, at.person, conversation, at.ownerId, id, now, due)
      if (!next) return
      return { by: 'routine', shared: next.shared, conversation, person: at.person, agentId: next.agentId, id, run: next.run, revision: next.revision, text: next.prompt }
    })
  }

  // New DMs take the proposed id. If there is already a DM, or the to-do goes to a channel, release the provisional
  // turn without writing, then check the task again in that conversation's own turn. Never hold two turns.
  async startTask(who: Pick<Person, 'id'>, taskId: string, now = Date.now()): Promise<{ conversationId: string }> {
    let conversationId: string = randomUUID()
    for (let attempt = 0; attempt < 2; attempt++) {
      const turn = conversationId
      await this.write(turn, who.id, now, async (c, at) => {
        const person = present(at)
        if (attempt && !at.conversation) throw new Refusal(L('core.index.thatTaskNoLongerExists'))
        const task = await takeTask(c, person, at.ownerId, taskId, at.conversation ?? turn, now, this.options.agents?.service() === 'available')
        if (task.kind === 'existing') {
          conversationId = task.id
          return undefined
        }
        const conversation = at.conversation?.id === task.id ? at.conversation : await conversationAt(c, task.id)
        if (!conversation || !sees(person, conversation, at.ownerId)) throw new Refusal(L('core.index.thatTaskNoLongerExists'))
        if (task.kind === 'sent') {
          conversationId = task.id
          return { by: 'sent-before', message: undefined }
        }
        const receipt = { clientId: task.clientId, contentHash: contentHash(task) }
        return { by: 'person', person, conversation, text: task.text, attachments: [], shareFiles: false, receipt, task: { newDm: task.made, agentId: task.agentId } }
      })
      if (turn === conversationId) return { conversationId }
    }
    throw new Refusal(L('core.postgresTasks.changed'))
  }

  // An agent's message in a conversation, written as a person's is: blank text writes nothing, and a `threadId` that
  // isn't of this conversation starts no thread. `gate` decides in the transaction whether it may still go there;
  // nothing is written, and no one hears of it, otherwise. Never shown to `agents`. `picked`: why it was this agent, when
  // no one had mentioned it, and `pickedWhy` what the AI that chose it said. `failed`: it is the
  // note of an answer it couldn't finish. `asked`: it is a question. Returns the message written.
  agentMessage(p: { conversationId: string; agentId: string; text: string; attachments?: NewAttachment[]; threadId?: string; picked?: Message['picked']; pickedWhy?: string; failed?: boolean; asked?: boolean }, gate: AgentGate, now = Date.now()): Promise<Message | undefined> {
    return this.write(p.conversationId, '', now, async (c, at): Promise<Writing | undefined> => {
      const conversation = at.conversation
      if (!p.text.trim() || !conversation || conversation.archived || !(await gate.allowed(c, conversation, at.ownerId))) return undefined
      const threadId = p.threadId === undefined ? undefined : threadIn(conversation, p.threadId, await storedMessage(c, p.threadId))
      return { by: 'agent', agentId: p.agentId, attachments: p.attachments ?? [], gate, conversation, text: p.text, ...(threadId === undefined ? {} : { threadId }), ...(p.picked ? { picked: p.picked } : {}), ...(p.pickedWhy === undefined ? {} : { pickedWhy: p.pickedWhy }), failed: p.failed === true, asked: p.asked === true }
    })
  }

  refreshChannelSummary(id: string): Promise<void> {
    // Even the signal that a channel changed stays within its current audience.
    return this.changeChannel(id, async (c) => {
      await shareAdministration(c)
      const at = await place(c, '', id, 'FOR SHARE')
      if (!at.conversation) return []
      return readers(at, at.conversation).map((p): ChatDelivery => ({
        to: p.id, event: { type: 'channel_summary_changed', conversationId: id }
      }))
    })
  }

  refreshThreadSummary(id: string, rootId: string): Promise<void> {
    // A removal that commits before this turn must be reflected in its audience. Read the
    // current version here too, in case two saves finished before the first notification.
    return this.changeChannel(id, async (c) => {
      await shareAdministration(c)
      const at = await place(c, '', id, 'FOR SHARE')
      if (!at.conversation) return []
      const recipients = readers(at, at.conversation).map((p) => p.id)
      if (!recipients.length) return []
      const { rows } = await c.query<{ id: string; thread_summary: Message['threadSummary'] | null }>(
        `SELECT viewer.id, ${threadSummaryColumn('viewer.id', '$4')}
         FROM messages m CROSS JOIN unnest($3::text[]) viewer(id)
         WHERE m.id = $1 AND m.conversation_id = $2 AND m.thread_id IS NULL`,
        [rootId, id, recipients, await historyLimit(c)]
      )
      return rows.flatMap(({ id: to, thread_summary: summary }): ChatDelivery[] =>
        summary ? [{ to, event: { type: 'thread_summary', conversationId: id, rootId, summary } }] : [])
    })
  }

  // A member left the installation. Check the current audience in the channel's turn.
  refreshChannel(id: string, keeperMessageId?: string): Promise<void> {
    return this.changeChannel(id, async (c) => {
      await shareAdministration(c)
      const at = await place(c, '', id, 'FOR SHARE')
      const conv = at.conversation
      if (!conv?.people || conv.pair) return []
      const audience = readers(at, conv)
      const events = await conversationEvents(c, conv, audience)
      if (!keeperMessageId || !audience.length) return events
      // A person may have joined (or rejoined) between the departure and this refresh,
      // even in the same millisecond. Only send the line to readers present at the time.
      const { rows } = await c.query<{ text: string; at: string; recipients: string[] }>(
        `SELECT m.text, m.at, ARRAY(
           SELECT cp.person_id FROM conversation_people cp WHERE cp.conversation_id = m.conversation_id
             AND m.at >= cp.joined_at
             AND CASE WHEN cp.joined_after_seq IS NULL THEN m.at > cp.joined_at ELSE m.seq > cp.joined_after_seq END
         ) AS recipients FROM messages m
         WHERE m.conversation_id = $1 AND m.id = $2 AND m.author_kind = 'system'`, [id, keeperMessageId]
      )
      const line = rows[0]
      if (!line) return events
      const message: Message = { id: keeperMessageId, conversationId: id, author: { kind: 'system' }, text: line.text, at: Number(line.at) }
      const limit = await historyLimit(c)
      const present = new Set(line.recipients)
      for (const person of audience) {
        if (present.has(person.id) && visibleAt(person, conv, message.at, limit)) events.push({ to: person.id, event: { type: 'message', message } })
      }
      return events
    })
  }

  // A channel edit must publish within the same turn as its commit. A removal waiting on
  // this conversation cannot otherwise keep the edit from arriving after the removal.
  changeChannel(id: string, change: (c: PoolClient) => Promise<ChatDelivery[]>): Promise<void> {
    return this.inTurn(id, async () => {
      const events = await transaction(this.pool, change)
      this.post(id, events)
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
        await shareAdministration(c)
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
          await shareAdministration(c)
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

  // Whether what arrives in this conversation now is read already by this person.
  watches(personId: string, conversationId: string): boolean {
    return this.viewing.get(personId) === conversationId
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

  // The one way a message is written, a person's or an agent's: in the conversation's turn, one transaction that
  // takes a shared hold on administration, then locks the conversation's row and reads who has access; `admit`
  // decides there what to write, or nothing. The message and its unread rows go in (message-store.ts), then what
  // its author's kind asks for in the same transaction: a person's is shown to `agents`, an agent's is recorded by
  // its gate; either may refuse it, and then nothing of it stays. Its events are queued once it committed, and
  // only then are `agents` told of a person's. A person's send that was written before (SentBefore) changes
  // nothing and tells no one: it only answers with that message.
  private write(conversationId: string, callerId: string, now: number, admit: (c: PoolClient, at: Place, limit: number) => Promise<Writing | SentBefore | undefined>): Promise<Message | undefined> {
    return this.inTurn(conversationId, async () => {
      const out = await transaction(this.pool, async (c) => {
        await shareAdministration(c)
        const at = await place(c, callerId, conversationId, 'FOR NO KEY UPDATE')
        const limit = await historyLimit(c)
        const w = await admit(c, at, limit)
        if (!w) return undefined
        if (w.by === 'sent-before') return { message: w.message, events: [], by: w.by }
        const conv = w.conversation
        const author = w.by === 'routine' ? { kind: 'routine' as const, id: w.id } : w.by === 'person' ? { kind: 'person' as const, id: w.person.id } : { kind: 'agent' as const, id: w.agentId }
        const message: NewMessage = { id: randomUUID(), conversationId: conv.id, author, text: w.text, at: now, ...(w.threadId ? { threadId: w.threadId } : {}) }
        const audience = readers(at, conv)
        const to = addressees(message, conv, audience, (id) => this.viewing.get(id) === conv.id, limit)
        if (w.by === 'routine') {
          message.routine = w.run
          to.unread = []
        }
        if (w.by === 'agent' && w.picked) {
          message.picked = w.picked
          if (w.pickedWhy !== undefined) {
            message.pickedWhy = w.pickedWhy
          }
        }
        if (w.by === 'agent' && w.gate.webPages !== undefined && w.gate.webPages.length > 0) {
          message.webPages = [...w.gate.webPages]
        }
        if (w.by === 'agent' && w.gate.webSearches !== undefined && w.gate.webSearches.length > 0) {
          message.webSearches = [...w.gate.webSearches]
        }
        if (w.by === 'agent' && w.failed === true) {
          message.failed = true
        }
        if (w.by === 'agent' && w.asked === true) {
          message.asked = true
        }
        if (w.by === 'agent' && w.gate.notify) to.unread = to.unread.filter(id => w.gate.notify!.has(id))
        await insertMessage(c, message, to.unread, w.by === 'routine' ? w.revision : undefined)
        const told = w.by === 'agent' ? w.gate.notify : undefined
        const noticed = w.by === 'routine' ? [] : await insertNotices(c, message, conv, {
          everyone: at.everyone, shown: told === undefined ? to.shown : to.shown.filter((q) => told.has(q.id)), viewing: (id) => this.viewing.get(id) === conv.id
        })
        if (w.by !== 'routine') {
          const kept = await insertAttachments(c, message, w.attachments)
          if (kept.length) message.attachments = kept.map(toArtifact)
        }
        if (w.by === 'person') {
          if (w.receipt) await insertReceipt(c, { personId: w.person.id, conversationId: conv.id, clientId: w.receipt.clientId }, message.id, w.receipt.contentHash, now)
          // File-only DMs still require permission to talk privately to that agent. Files asked to go need someone to go to.
          if (message.text || conv.kind === 'dm' || w.shareFiles) {
            const team = at.everyone.length > 1
            const replyThreadId = replyThread(conv, message, team)
            await this.options.agents?.sent(c, { person: w.person, conversation: conv, message, team, replyThreadId, ...(w.task ? { taskAgentId: w.task.agentId } : {}), ...(w.question ? { question: w.question } : {}), ownerId: at.ownerId, ...(w.shareFiles ? { shareFiles: true, shareAnyFile: w.shareAnyFile === true } : {}), ...(w.sharePersonalDocs ? { sharePersonalDocs: true } : {}), ...(w.searchWeb === true ? { searchWeb: true } : {}) }, now)
          }
          // A to-do leaves the board only with its agent's request queued here: otherwise nothing of it stays.
          if (w.task && !(await c.query('SELECT 1 FROM agent_replies WHERE request_id = $1 AND agent_id = $2 AND parent_reply_id IS NULL', [message.id, w.task.agentId])).rows.length) {
            throw new Refusal(L('core.postgresTasks.changed'))
          }
        } else if (w.by === 'routine') {
          await this.options.agents!.sent(c, { person: w.person, conversation: conv, message, team: at.everyone.length > 1,
            routineAgentId: w.agentId, replyThreadId: message.id, ownerId: at.ownerId }, now)
          const queued = await c.query('SELECT 1 FROM agent_replies WHERE request_id = $1 AND agent_id = $2 AND parent_reply_id IS NULL', [message.id, w.agentId])
          if (!queued.rowCount) throw new Refusal(L('core.index.thatRoutineNoLongerExists'))
        } else await w.gate.written(c, message)
        const events = to.shown.map((q): ChatDelivery => ({ to: q.id, event: { type: 'message', message } }))
        // Someone's count went up: everyone it is shown to gets the conversation with their own count.
        if (w.by === 'routine') {
          for (const p of w.shared ? to.shown : [w.person]) events.push({ to: p.id, event: { type: 'routines_changed' } })
        }
        if (w.by === 'person' && w.task) {
          if (w.task.newDm) events.unshift(...(await conversationEvents(c, conv, [w.person])))
          events.push({ to: w.person.id, event: { type: 'tasks', for: w.person.id } })
        }
        if (to.unread.length) events.push(...(await conversationEvents(c, conv, audience, to.shown)))
        events.push(...noticed.map((id): ChatDelivery => ({ to: id, event: { type: 'inbox' } })))
        return { message, events, by: w.by }
      })
      if (!out) return undefined
      this.post(conversationId, out.events)
      if ((out.by === 'person' || out.by === 'routine') && out.message) this.options.agents?.committed(out.message)
      if (out.by !== 'sent-before') {
        this.options.arrived?.({ message: out.message, viewing: (id) => this.viewing.get(id) === conversationId })
      }
      return out.message
    })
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

// Record the change in its transaction by id in the corresponding table, then in the
// registry, forced to disk. Refused, and so rolled back, when the registry isn't the one this installation's
// database names, or can't be written. If the commit fails after this, the registry holds an entry the database
// doesn't. A restore repeats it: who it takes out loses access, and a handover makes the person named the keeper,
// unless the copy holds a later change of that channel.
async function revoke(c: PoolClient, log: RevocationLog, revocation: Revocation): Promise<void> {
  const own = (await c.query<{ id: string; key_fingerprint: string; registry: string | null }>('SELECT i.id, i.key_fingerprint, r.registry FROM meta.installation i LEFT JOIN meta.revocation_registry r ON true')).rows[0]
  if (own?.id !== log.identity.id || own.key_fingerprint !== log.identity.keyFingerprint || own.registry !== log.registry) {
    throw new Error(`The revocation registry ${log.path} is not this installation's; refusing to take anyone out of a channel, close one, hand one on or delete an agent`)
  }
  if ('agentId' in revocation) {
    await c.query('INSERT INTO agent_revocations (id, agent_id, at) VALUES ($1, $2, $3)', [revocation.id, revocation.agentId, revocation.at])
  } else {
    await c.query('INSERT INTO channel_revocations (id, conversation_id, at) VALUES ($1, $2, $3)', [revocation.id, revocation.conversationId, revocation.at])
  }
  log.record(revocation)
}

// The people with access now and the conversation, its row locked first so what follows reads it as it is
// once no other change to it is in progress. The caller, and whose DM it is, come with all they see; the others only with
// whether they see this conversation and which agents pinned in it (access_in in 0053_teams.sql): a send asks nothing else.
export async function place(c: PoolClient, personId: string, conversationId: string, lock: Lock): Promise<Place> {
  const conversation = await conversationAt(c, conversationId, lock)
  const everyone = (await c.query<{ id: string; name: string; role: Role; about: string; access: PersonAccess | null }>(`SELECT id, name, role, about, CASE WHEN id = ANY($1) THEN effective_access(id, access) ELSE access_in(id, access, $2) END AS access FROM people WHERE active`, [[personId, conversation?.owner ?? ''], conversationId])).rows.map(
    (r): Person => ({ id: r.id, name: r.name, role: r.role, about: r.about, ...(r.access ? { access: r.access } : {}) })
  )
  const person = everyone.find((q) => q.id === personId)
  return { ...(person ? { person } : {}), everyone, ownerId: everyone.find((q) => q.role === 'owner')?.id ?? '', ...(conversation ? { conversation } : {}) }
}

export async function conversationAt(c: PoolClient, id: string, lock?: Lock): Promise<Conversation | undefined> {
  const row = (await c.query<Omit<ConversationRow, 'people'>>(`SELECT id, kind, name, closed, label, topic, threads, pair, owner, created_by, created_at, archived, kept_at, agent_ids, answers, lead_agent_id, summary, summary_at FROM conversations WHERE id = $1 ${lock ?? ''}`, [id])).rows[0]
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
export function reach(at: Place): [Person, Conversation] {
  const person = present(at)
  if (!at.conversation) throw new Refusal(L('core.people.thatConversationNoLonger'))
  if (!sees(person, at.conversation, at.ownerId)) throw new Refusal(L('core.people.thatConversationBelongsTo'))
  return [person, at.conversation]
}

// Who reads a conversation now.
export const readers = (at: Place, conv: Conversation): Person[] => at.everyone.filter((q) => sees(q, conv, at.ownerId))

async function markRead(c: PoolClient, personId: string, conv: Conversation, all: Person[], now: number): Promise<ChatDelivery[]> {
  await c.query('DELETE FROM unread u USING messages m WHERE u.person_id = $1 AND m.id = u.message_id AND m.conversation_id = $2', [personId, conv.id])
  await c.query('INSERT INTO read_state (person_id, conversation_id, read_at) VALUES ($1, $2, $3) ON CONFLICT (person_id, conversation_id) DO UPDATE SET read_at = excluded.read_at', [personId, conv.id, now])
  const read = await seeConversation(c, personId, conv.id, now)
  // Only the reader's count changed, and it is 0: the conversation's lock keeps new messages out until the commit.
  const reader = all.filter((q) => q.id === personId)
  return [...(await conversationEvents(c, conv, all, reader, new Map())), ...(read ? [{ to: personId, event: { type: 'inbox' as const } }] : [])]
}

// Pass all readers even when the history limit narrows delivery to some of them.
// Each recipient gets the same membership and name as in their opening, and their own unread count.
export async function conversationEvents(c: PoolClient, conv: Conversation, all: Person[], recipients = all, known?: Map<string, number>): Promise<ChatDelivery[]> {
  if (conv.people && !conv.pair) conv = activeMembers(conv, new Set(all.map(p => p.id)))
  const counts = known ?? (await unreadCounts(c, [conv.id], recipients.map((q) => q.id)))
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
  return recipients.map((viewer) => {
    const { id } = viewer
    const conversation = { ...forReader(conv, viewer, names), unread: counts.get(`${id} ${conv.id}`) ?? 0 }
    return { to: id, event: { type: 'conversation', conversation } }
  })
}

// Of these people, the ones whose account is suspended now.
export async function suspendedAmong(c: PoolClient, ids: string[]): Promise<string[]> {
  return (await c.query<{ id: string }>('SELECT id FROM people WHERE id = ANY($1) AND suspended_at IS NOT NULL ORDER BY id', [ids])).rows.map((r) => r.id)
}

// Whether anyone but this person ever wrote in a conversation.
async function othersWrote(c: PoolClient, conversationId: string, personId: string): Promise<boolean> {
  const { rows } = await c.query(`SELECT 1 FROM messages WHERE conversation_id = $1 AND author_kind = 'person' AND author_id IS NOT NULL AND author_id <> $2 LIMIT 1`, [conversationId, personId])
  return rows.length > 0
}
