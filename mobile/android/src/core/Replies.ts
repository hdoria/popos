import { type JSON, Author, type Conversation, Decodable, type Message, arr, at, keyed, listOf, obj, str } from './Models'
import { ToolProposal } from './Proposals'

/** Whether agents answer on this server, and whether someone paused them. */
export interface ReplyAccess {
  readonly available: boolean
  readonly paused: boolean
}

export type Attempt = 'retry' | 'continue'

/** Why the server cancelled a reply: the routine it ran for changed, someone's access did, or a reason this app doesn't know. */
export type Refusal = 'routine' | 'access' | 'unknown'

/** The failures that stay until someone sees to the AI service (src/shared/agents.ts LASTING_FAILURES). */
const LASTING = new Set([
  'not-configured', 'rejected', 'provider-unavailable', 'signed-out', 'plan-limit', 'program-missing', 'account-managed', 'account-private', 'spending-limit',
])

/** An agent at work on something this person asked, wherever it is, as a header or a list says it. */
export interface AtWork {
  readonly agentId: string
  readonly conversationId: string
  readonly threadId: string | null
  /** Looking on the web right now. */
  readonly searching: boolean
}

/**
 * Who is at work when the line opens (src/shared/rpc.ts Snapshot.postgres): the replies to the messages it brought,
 * then the direct conversations with one still on its way to an older message. Until each conversation's own news.
 */
export function atWorkAtOpening(postgres: JSON | undefined, conversations: readonly Conversation[]): AtWork[] {
  const o = obj(postgres)
  const known: AtWork[] = (arr(at(o, 'boardReplies')) ?? []).flatMap((json) => {
    const r = obj(json)
    const agentId = str(at(r, 'agentId'))
    const conversationId = str(at(r, 'conversationId'))
    const status = str(at(r, 'status'))
    // Nobody named the one that was picked: it may end without a word.
    if (agentId === undefined || conversationId === undefined || str(at(r, 'picked')) !== undefined || (status !== 'pending' && status !== 'running')) return []
    return [{ agentId, conversationId, threadId: str(at(r, 'threadId')) ?? null, searching: false }]
  })
  const others = (arr(at(o, 'pendingDms')) ?? []).flatMap((id) => {
    const dm = conversations.find((c) => c.id === id && !c.isChannel)
    return dm === undefined || known.some((w) => w.conversationId === dm.id) ? [] : [{ agentId: dm.name, conversationId: dm.id, threadId: null, searching: false }]
  })
  return [...known, ...others]
}

/** A reply this person asked an agent for (src/shared/agents.ts AgentReplyView). Stopping it or asking again goes by its id, not the message's. */
export class AgentReply {
  private constructor(
    readonly id: string,
    readonly agentId: string,
    readonly conversationId: string,
    /** The message that asked for it: each agent it called has a reply of its own. */
    readonly requestId: string,
    readonly threadId: string | null,
    /** The agent's message, once written. */
    readonly answerId: string | null,
    /** pending | running | done | failed | refused | cancelled */
    readonly status: string,
    /** lead | auto | choosing: who answers a message that named no agent; "choosing" is the choice itself. */
    readonly picked: string | null,
    readonly reason: string | null,
    /** An agent still deciding whether it answers. */
    readonly considering: boolean,
    /** Why the channel's lead stayed out, not a reply of its own. */
    readonly leadOut: boolean,
    /** Its words so far, only while it is written. */
    readonly draft: string | null,
    /** Looking on the web right now. */
    readonly searching: boolean,
    private readonly truncated: boolean,
    private readonly unavailable: boolean,
    /** What its answer proposed, for this person to decide. */
    readonly proposal: ToolProposal | null,
    /** What it is reading or writing now, and all the rest of it, as they came: only to tell news apart. */
    readonly now: string,
    readonly rest: string,
  ) {}

  with(p: { readonly draft?: string; readonly status?: string; readonly proposal?: null }): AgentReply {
    return new AgentReply(
      this.id, this.agentId, this.conversationId, this.requestId, this.threadId, this.answerId, p.status ?? this.status, this.picked, this.reason,
      this.considering, this.leadOut, p.draft ?? this.draft, this.searching, this.truncated, this.unavailable,
      p.proposal === undefined ? this.proposal : p.proposal, this.now, this.rest,
    )
  }

  get choosing(): boolean {
    return this.picked === 'choosing'
  }

  get going(): boolean {
    return !this.leadOut && (this.status === 'pending' || this.status === 'running')
  }

  /** Nothing the person does in the conversation helps: someone has to see to the AI service. */
  get lasting(): boolean {
    return this.reason !== null && LASTING.has(this.reason)
  }

  /** What the server takes on it now that it ended, by the page's rule (ReplyRows.tsx canAttempt). */
  get attempt(): Attempt | null {
    if (this.unavailable) return null
    if (this.status === 'done') return this.truncated ? 'continue' : null
    if (this.status === 'cancelled' || (this.status === 'failed' && this.reason !== 'revoked')) return 'retry'
    return null
  }

  /** Null: the server didn't cancel it. By the page's rule (PostgresAgents.tsx said), but for a reason it doesn't know. */
  get refusal(): Refusal | null {
    if (this.status !== 'refused') return null
    if (this.reason === 'interrupted') return 'routine'
    return this.reason === 'revoked' ? 'access' : 'unknown'
  }

  static decode(json: JSON): AgentReply {
    const c = keyed(json)
    const { step, draft, ...rest } = c.o
    return new AgentReply(
      c.need('id', Decodable.string),
      c.str('agentId', ''),
      c.str('conversationId', ''),
      c.str('requestId', ''),
      c.str('threadId'),
      c.str('answerId'),
      c.str('status', ''),
      c.str('picked'),
      c.str('reason'),
      c.bool('reading', false),
      c.bool('leadOut', false),
      c.str('draft'),
      str(at(obj(c.maybe('step', Decodable.json)), 'kind')) === 'web',
      c.bool('truncated', false),
      c.bool('attemptUnavailable', false),
      c.maybe('proposal', ToolProposal),
      JSON.stringify([step, draft]),
      JSON.stringify(rest),
    )
  }

  static list: Decodable<AgentReply[]> = (json) => listOf(AgentReply)(json)
}

/** The replies this person asked for, by conversation, newest first as the server sends them. */
export class ReplyBook {
  private access: ReplyAccess = { available: false, paused: false }
  private readonly lists = new Map<string, readonly AgentReply[]>()
  private clock = 0
  private opened = 0
  /** When what's here of each conversation was said or asked for. */
  private readonly told = new Map<string, number>()
  /** The last news of each conversation. */
  private readonly news = new Map<string, readonly AgentReply[]>()
  private atOpening: readonly AtWork[] = []
  // The last words heard of each reply, by conversation. News of them comes in order, and what a read brings may be older.
  private readonly heardWords = new Map<string, Map<string, string>>()
  // The proposals seen waiting, until their end was read.
  private readonly watched = new Set<string>()
  // The decisions whose end this phone hasn't said: the proposal of each, and its conversation.
  private readonly doubts = new Map<string, string>()
  // Where each proposal seen here was made.
  private readonly places = new Map<string, string>()

  /** A new snapshot: what was here is from before it. */
  open(access: ReplyAccess, atWork: readonly AtWork[] = []): void {
    this.access = access
    this.atOpening = atWork
    this.heardWords.clear()
    this.lists.clear()
    this.told.clear()
    this.news.clear()
    this.opened = ++this.clock
  }

  /** This phone was signed out: nothing of who left stays. */
  left(): void {
    this.open({ available: false, paused: false })
    this.watched.clear()
    this.places.clear()
    this.doubts.clear()
  }

  available(available: boolean): void {
    this.access = { ...this.access, available }
  }

  paused(paused: boolean): void {
    this.access = { ...this.access, paused }
  }

  /** News of a conversation. False when all it says is what a reply went to read or wrote so far, as on the page (onlyStepsMoved). */
  heard(conversationId: string, list: readonly AgentReply[]): boolean {
    const last = this.news.get(conversationId)
    this.told.set(conversationId, ++this.clock)
    this.news.set(conversationId, list)
    if (!list.some((r) => r.status === 'running')) this.heardWords.delete(conversationId)
    this.keep(conversationId, list)
    if (last === undefined || last.length !== list.length) return true
    return last.some((r, i) => r.rest !== list[i]?.rest) || last.every((r, i) => r.now === list[i]?.now)
  }

  private keep(conversationId: string, list: readonly AgentReply[]): void {
    const heard = this.heardWords.get(conversationId)
    for (const { proposal } of list) {
      if (proposal === null) continue
      this.places.set(proposal.id, conversationId)
      if (proposal.waits) this.watched.add(proposal.id)
    }
    // One without words may be from after this person lost them: it is taken as it came.
    this.lists.set(conversationId, list.map((r) => (r.draft === null ? r : r.with({ draft: heard?.get(r.id) }))))
  }

  private hear(conversationId: string, replyId: string, words: string): void {
    const heard = this.heardWords.get(conversationId) ?? new Map<string, string>()
    this.heardWords.set(conversationId, heard.set(replyId, words))
  }

  /** All the words of a reply so far, in place of the ones before. True when it is here to show them. */
  wrote(conversationId: string, replyId: string, words: string): boolean {
    this.hear(conversationId, replyId, words)
    const list = this.lists.get(conversationId)
    if (!list?.some((r) => r.id === replyId && r.status === 'running')) return false
    this.lists.set(conversationId, list.map((r) => (r.id === replyId ? r.with({ draft: words }) : r)))
    return true
  }

  /** What a reply being written says so far: empty until its first words. */
  words(conversationId: string, replyId: string): string {
    return this.lists.get(conversationId)?.find((r) => r.id === replyId)?.draft ?? ''
  }

  /**
   * An agent's message comes before the news that its reply ended: that reply goes at once, so the two never show
   * together. True when one went. The message may answer someone else, so whoever calls reads the replies again.
   */
  answered(m: Message): boolean {
    const list = this.lists.get(m.conversationId)
    const agentId = Author.agentId(m.author)
    if (list === undefined || agentId === null) return false
    const here = list.filter((r) => r.agentId === agentId && r.threadId === m.threadId && !r.choosing && m.text.startsWith((r.draft ?? '').trimEnd())).reverse()
    const running = here.filter((r) => r.status === 'running')
    // The one whose words it goes on from, before an older one still at work.
    const ended = running.find((r) => r.draft) ?? running[0] ?? here.find((r) => r.status === 'pending')
    if (ended === undefined) return false
    if (ended.draft) this.hear(m.conversationId, ended.id, '')
    this.lists.set(m.conversationId, list.map((r) => (r === ended ? r.with({ status: 'done' }) : r)))
    this.told.set(m.conversationId, ++this.clock)
    return true
  }

  /** This person reads that conversation no more. Returns the proposals that went with it, for what was written over them to go too. */
  forget(conversationId: string): string[] {
    const proposals = [...this.places].filter(([, place]) => place === conversationId).map(([id]) => id)
    for (const id of proposals) {
      this.places.delete(id)
      this.watched.delete(id)
    }
    this.told.set(conversationId, ++this.clock)
    this.lists.delete(conversationId)
    this.news.delete(conversationId)
    this.heardWords.delete(conversationId)
    this.atOpening = this.atOpening.filter((w) => w.conversationId !== conversationId)
    for (const [proposal, place] of this.doubts) if (place === conversationId) this.doubts.delete(proposal)
    return proposals
  }

  /** Taken when a read goes out; `read` gives it back with the answer. */
  reading(): number {
    return ++this.clock
  }

  /** A read's answer, dropped (false) when news of the conversation, or a later read's answer, came first. */
  read(conversationId: string, since: number, list: readonly AgentReply[]): boolean {
    if (since < Math.max(this.opened, this.told.get(conversationId) ?? 0)) return false
    this.told.set(conversationId, since)
    this.keep(conversationId, list)
    return true
  }

  /** What can be stopped, the latest last. In a thread, only its own. */
  going(conversationId: string, threadId: string | null): AgentReply[] {
    return this.shown(conversationId)
      .filter((r) => r.going && (threadId === null || r.threadId === threadId))
      .reverse()
  }

  /** What can be tried again or continued: only from the latest message that asked, as on the page. */
  attempts(conversationId: string, threadId: string | null, archived: (agentId: string) => boolean): AgentReply[] {
    const own = this.shown(conversationId).filter((r) => !r.leadOut)
    const last = own.find((r) => !r.considering)
    return own.filter((r) => r.requestId === last?.requestId && r.attempt !== null && (r.choosing || !archived(r.agentId)) && (threadId === null || r.threadId === threadId))
  }

  /**
   * What agents propose and this person hasn't decided, the oldest first: of a conversation, of a thread, or everywhere.
   * Agents paused or not, each can still be refused.
   */
  proposed(conversationId: string | null = null, threadId: string | null = null): AgentReply[] {
    const lists = conversationId === null ? [...this.lists.values()] : [this.lists.get(conversationId) ?? []]
    return lists
      .flat()
      .filter((r) => r.proposal?.waits === true && (threadId === null || r.threadId === threadId))
      .reverse()
      .sort((a, b) => (a.proposal?.createdAt ?? 0) - (b.proposal?.createdAt ?? 0))
  }

  /** Whether what an agent proposed with this message still waits for this person. */
  waitsOver(messageId: string): boolean {
    return this.proposed().some((r) => r.answerId === messageId)
  }

  /** The latest one here that ended after this phone saw it wait, until it is closed: decided here or anywhere else, or out of time. */
  ended(conversationId: string, threadId: string | null = null): AgentReply | null {
    const last = this.lists.get(conversationId)?.find((r) => r.proposal !== null && (threadId === null || r.threadId === threadId))
    return last?.proposal != null && !last.proposal.waits && this.watched.has(last.proposal.id) ? last : null
  }

  close(proposalId: string): void {
    this.watched.delete(proposalId)
  }

  /** Every one that ended, of the conversations read so far, the newest first. */
  allEnded(): AgentReply[] {
    return [...this.lists.values()]
      .flat()
      .filter((r) => r.proposal?.waits === false)
      .sort((a, b) => (b.proposal?.createdAt ?? 0) - (a.proposal?.createdAt ?? 0))
  }

  /** The server took a decision, on this reply's proposal when it is given: a read already on its way is from before it. */
  decided(conversationId: string, replyId: string | null = null): void {
    this.told.set(conversationId, ++this.clock)
    const list = this.lists.get(conversationId)
    if (list !== undefined) this.lists.set(conversationId, list.map((r) => (r.id === replyId ? r.with({ proposal: null }) : r)))
  }

  /** A decision went up and how it ended couldn't be read: `cleared` says it once it is here. */
  doubt(conversationId: string, proposalId: string): void {
    this.doubts.set(proposalId, conversationId)
  }

  /** Nobody has to be told how that one ended any more. False when it wasn't in doubt. */
  trust(proposalId: string): boolean {
    return this.doubts.delete(proposalId)
  }

  /** The conversations with a decision in doubt: no opening names one with nothing else waiting. */
  get doubtful(): string[] {
    return [...new Set(this.doubts.values())]
  }

  /** The ones in doubt whose end is here now, each told once. */
  cleared(): ToolProposal[] {
    const ended = [...this.doubts].flatMap(([id, conversationId]) => {
      const p = this.proposal(conversationId, id)
      return p === null || p.waits || p.status === 'running' ? [] : [p]
    })
    for (const p of ended) this.doubts.delete(p.id)
    return ended
  }

  /** How a proposal is now, when it is here. */
  proposal(conversationId: string, id: string): ToolProposal | null {
    return this.lists.get(conversationId)?.find((r) => r.proposal?.id === id)?.proposal ?? null
  }

  /** The latest one, when it ended badly and there is nothing to try: only said, by the page's rule (PostgresAgents.tsx ReplyLines). */
  over(conversationId: string, threadId: string | null, archived: (agentId: string) => boolean): AgentReply | null {
    const last = this.shown(conversationId).find((r) => !r.leadOut && !r.considering)
    if (last === undefined || (threadId !== null && last.threadId !== threadId)) return null
    // The server cancelled it. One nobody asked for isn't said.
    if (last.status === 'refused') return last.picked === null ? last : null
    if (last.status !== 'failed' || last.reason === null || last.reason === 'revoked') return null
    return this.attempts(conversationId, threadId, archived).includes(last) ? null : last
  }

  /**
   * While agents are paused, whether to say it over the field, by the page's rule (PostgresAgents.tsx ReplyLines):
   * always to who talks to an agent alone, and in a channel only to who has a reply that the pause stopped there.
   */
  pausedOver(conversationId: string, threadId: string | null, alone: boolean): boolean {
    if (!this.access.paused || alone) return this.access.paused
    const own = (this.lists.get(conversationId) ?? []).filter((r) => !r.leadOut)
    return this.access.available && own.some((r) => r.requestId === own[0]?.requestId && r.attempt !== null && (threadId === null || r.threadId === threadId))
  }

  /** The server would refuse another go at this one: it was repeated already, here or on another device, or can't be any more. */
  gone(reply: AgentReply): boolean {
    const list = this.lists.get(reply.conversationId)
    return list !== undefined && !list.some((r) => r.id === reply.id && r.attempt !== null)
  }

  /** Who is at work, everywhere. Not one still choosing who answers, or whether it does. */
  get working(): AtWork[] {
    if (!this.active) return []
    const heard = [...this.lists.values()].flatMap((list) => list.filter((r) => r.going && !r.choosing && !r.considering))
    return [...heard, ...this.atOpening.filter((w) => !this.lists.has(w.conversationId))]
  }

  /** Agents answer now. */
  get active(): boolean {
    return this.access.available && !this.access.paused
  }

  private shown(conversationId: string): readonly AgentReply[] {
    return this.active ? (this.lists.get(conversationId) ?? []) : []
  }
}
