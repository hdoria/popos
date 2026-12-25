import { type JSON, Decodable, keyed, listOf } from './Models'

/** Whether agents answer on this server, and whether someone paused them. */
export interface ReplyAccess {
  readonly available: boolean
  readonly paused: boolean
}

export type Attempt = 'retry' | 'continue'

/** The failures that stay until someone sees to the AI service (src/shared/agents.ts LASTING_FAILURES). */
const LASTING = new Set([
  'not-configured', 'rejected', 'provider-unavailable', 'signed-out', 'plan-limit', 'program-missing', 'account-managed', 'account-private', 'spending-limit',
])

/** A reply this person asked an agent for (src/shared/agents.ts AgentReplyView). Stopping it or asking again goes by its id, not the message's. */
export class AgentReply {
  private constructor(
    readonly id: string,
    readonly agentId: string,
    readonly conversationId: string,
    /** The message that asked for it: each agent it called has a reply of its own. */
    readonly requestId: string,
    readonly threadId: string | null,
    /** pending | running | done | failed | refused | cancelled */
    readonly status: string,
    /** lead | auto | choosing: who answers a message that named no agent; "choosing" is the choice itself. */
    readonly picked: string | null,
    readonly reason: string | null,
    /** An agent still deciding whether it answers. */
    readonly considering: boolean,
    /** Why the channel's lead stayed out, not a reply of its own. */
    readonly leadOut: boolean,
    private readonly truncated: boolean,
    private readonly unavailable: boolean,
    /** What it is reading or writing now, and all the rest of it, as they came: only to tell news apart. */
    readonly now: string,
    readonly rest: string,
  ) {}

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

  static decode(json: JSON): AgentReply {
    const c = keyed(json)
    const { step, draft, ...rest } = c.o
    return new AgentReply(
      c.need('id', Decodable.string),
      c.str('agentId', ''),
      c.str('conversationId', ''),
      c.str('requestId', ''),
      c.str('threadId'),
      c.str('status', ''),
      c.str('picked'),
      c.str('reason'),
      c.bool('reading', false),
      c.bool('leadOut', false),
      c.bool('truncated', false),
      c.bool('attemptUnavailable', false),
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

  /** A new snapshot: what was here is from before it. */
  open(access: ReplyAccess): void {
    this.access = access
    this.lists.clear()
    this.told.clear()
    this.news.clear()
    this.opened = ++this.clock
  }

  available(available: boolean): void {
    this.access = { ...this.access, available }
  }

  paused(paused: boolean): void {
    this.access = { ...this.access, paused }
  }

  get answers(): boolean {
    return this.access.available
  }

  /** News of a conversation. False when all it says is what a reply went to read or wrote so far, as on the page (onlyStepsMoved). */
  heard(conversationId: string, list: readonly AgentReply[]): boolean {
    const last = this.news.get(conversationId)
    this.told.set(conversationId, ++this.clock)
    this.lists.set(conversationId, list)
    this.news.set(conversationId, list)
    if (last === undefined || last.length !== list.length) return true
    return last.some((r, i) => r.rest !== list[i]?.rest) || last.every((r, i) => r.now === list[i]?.now)
  }

  forget(conversationId: string): void {
    this.told.set(conversationId, ++this.clock)
    this.lists.delete(conversationId)
    this.news.delete(conversationId)
  }

  /** Taken when a read goes out; `read` gives it back with the answer. */
  reading(): number {
    return ++this.clock
  }

  /** A read's answer, dropped (false) when news of the conversation, or a later read's answer, came first. */
  read(conversationId: string, since: number, list: readonly AgentReply[]): boolean {
    if (since < Math.max(this.opened, this.told.get(conversationId) ?? 0)) return false
    this.told.set(conversationId, since)
    this.lists.set(conversationId, list)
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

  /** The latest one, when it ended badly and there is nothing to try: only said, by the page's rule (PostgresAgents.tsx ReplyLines). */
  over(conversationId: string, threadId: string | null, archived: (agentId: string) => boolean): AgentReply | null {
    const last = this.shown(conversationId).find((r) => !r.leadOut && !r.considering)
    if (last === undefined || (threadId !== null && last.threadId !== threadId)) return null
    // The server cancelled it. One nobody asked for isn't said.
    if (last.status === 'refused') return last.picked === null ? last : null
    if (last.status !== 'failed' || last.reason === null || last.reason === 'revoked') return null
    return this.attempts(conversationId, threadId, archived).includes(last) ? null : last
  }

  /** The server would refuse another go at this one: it was repeated already, here or on another device, or can't be any more. */
  gone(reply: AgentReply): boolean {
    const list = this.lists.get(reply.conversationId)
    return list !== undefined && !list.some((r) => r.id === reply.id && r.attempt !== null)
  }

  private shown(conversationId: string): readonly AgentReply[] {
    return this.access.available && !this.access.paused ? (this.lists.get(conversationId) ?? []) : []
  }
}
