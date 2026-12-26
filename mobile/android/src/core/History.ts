import { MessageIndex } from './MessageIndex'
import type { Conversation, Message, Snapshot } from './Models'

/** A page of older messages on its way. `asked` is when it was asked for: what happened since is newer than it. */
export interface OlderPage {
  readonly conversationId: string
  readonly before: number
  readonly asked: number
}

/**
 * The messages this person may read, and how far back each conversation goes here. What was asked for before a
 * conversation went, or before a message changed, may come after it: it never undoes either (store.ts loadOlder).
 */
export class History {
  private index = new MessageIndex()
  /** From when each conversation is here without holes. */
  private cursors = new Map<string, number>()
  private complete = new Set<string>()
  // One clock for all of it, and it never starts over: a read from another session would pass for a later one.
  private clock = 0
  private opened = 0
  /** When this person last lost each conversation, also one that came back. */
  private readonly left = new Map<string, number>()
  private readonly out = new Set<string>()
  private readonly direct = new Set<string>()
  /** What changed since the snapshot, here or not. Null: deleted for good. */
  private readonly changes = new Map<string, { readonly at: number; readonly message: Message | null }>()
  /** The latest summary of each thread since the snapshot, its first message here or not. */
  private readonly summaries = new Map<string, { readonly at: number; readonly text: string; readonly written: number }>()
  private floor = 0

  get messages(): ReadonlyMap<string, Message> { return this.index.messages }
  /** Read what is here; it changes only through this. */
  get here(): Omit<MessageIndex, 'put' | 'remove'> { return this.index }
  /** Conversations whose whole history is here (the snapshot brings only the latest). */
  get whole(): ReadonlySet<string> { return this.complete }

  /** This person lost it, and it hasn't come back. */
  gone(conversationId: string | null): boolean { return conversationId !== null && this.out.has(conversationId) }

  /** Nothing here, and nothing on its way counts. */
  clear(): void {
    this.index = new MessageIndex()
    this.cursors = new Map()
    this.complete = new Set()
    this.forgetNews(Number.POSITIVE_INFINITY)
    this.floor = 0
    this.opened = ++this.clock
  }

  /** The copy kept on the phone, until the snapshot comes. */
  restore(messages: readonly Message[]): void { this.index = new MessageIndex(new Map(messages.map((m) => [m.id, m]))) }

  /** Taken when a snapshot is asked for; `open` gives it back with the answer. */
  asking(): number { return ++this.clock }

  /**
   * The snapshot takes the place of what is here. `keep`: what is here came from the server too, and the pages before
   * the snapshot's stay. A conversation lost while it was on its way stays out.
   */
  open(snap: Snapshot, asked: number, keep: boolean): void {
    this.forgetNews(asked)
    this.opened = ++this.clock
    this.floor = snap.summaryFloor
    for (const c of snap.conversations) this.name(c)
    const fresh = new Map<string, Message>()
    for (const old of snap.messages) {
      const m = this.asNow(old, asked)
      if (m !== null && !this.gone(m.conversationId)) fresh.set(m.id, this.visible(m))
    }
    // Only the continuous window is a cursor. Older active threads are outliers.
    const bounds = new Map(Object.entries(snap.since ?? {}))
    if (!snap.since) for (const m of snap.messages) bounds.set(m.conversationId, Math.min(bounds.get(m.conversationId) ?? Infinity, m.at))
    for (const id of this.out) bounds.delete(id)
    if (keep) for (const m of this.messages.values()) if (!fresh.has(m.id) && m.at < (bounds.get(m.conversationId) ?? -Infinity)) fresh.set(m.id, this.visible(m))
    const complete = new Set(snap.since ? snap.conversations.map((c) => c.id).filter((id) => !bounds.has(id) && !this.gone(id)) : [])
    // Preserve previously loaded pages only with evidence that both continuous windows overlap.
    if (keep && snap.since) for (const m of snap.messages) {
      const chat = m.conversationId
      const start = bounds.get(chat)
      if (start == null || m.at < start || !this.messages.has(m.id)) continue
      const prior = this.cursors.get(chat)
      if (this.complete.has(chat)) complete.add(chat)
      else if (prior != null && m.at >= prior) bounds.set(chat, Math.min(start, prior))
    }
    this.cursors = bounds
    this.complete = complete
    this.index = new MessageIndex(fresh)
  }

  private forgetNews(before: number): void {
    for (const [id, at] of this.left) if (at < before) {
      this.left.delete(id)
      this.out.delete(id)
    }
    for (const [id, change] of this.changes) if (change.at < before) this.changes.delete(id)
    for (const [id, summary] of this.summaries) if (summary.at < before) this.summaries.delete(id)
    this.direct.clear()
  }

  private name(c: Conversation): void {
    if (c.isChannel) this.direct.delete(c.id)
    else this.direct.add(c.id)
  }

  /** News of a conversation: one that was lost is this person's again, from here on. */
  told(c: Conversation): void {
    this.out.delete(c.id)
    this.name(c)
  }

  /** This person lost it. Returns the messages that went with it. */
  leave(conversationId: string): ReadonlySet<string> {
    this.left.set(conversationId, ++this.clock)
    this.out.add(conversationId)
    this.cursors.delete(conversationId)
    this.complete.delete(conversationId)
    for (const [id, change] of this.changes) if (change.message?.conversationId === conversationId) this.changes.delete(id)
    const lost = [...this.messages.values()].filter((m) => m.conversationId === conversationId).map((m) => m.id)
    this.index.remove(lost)
    return new Set(lost)
  }

  /** A message came. */
  heard(m: Message): void {
    if (!this.gone(m.conversationId)) this.index.put(this.visible(m))
  }

  /** A message changed. One from further back comes changed with its page. True when it is here. */
  changed(m: Message): boolean {
    if (this.gone(m.conversationId)) return false
    this.changes.set(m.id, { at: ++this.clock, message: m })
    this.summaries.delete(m.id) // it comes with the one it has now, or without one that was undone
    if (!this.messages.has(m.id)) return false
    this.index.put(this.visible(m))
    return true
  }

  /** Deleted for good. */
  removed(ids: readonly string[]): void {
    const at = ++this.clock
    for (const id of ids) this.changes.set(id, { at, message: null })
    this.index.remove(ids)
  }

  /** A thread's summary, newer than the one here. True when it changed something. */
  summed(rootId: string, text: string, at: number): boolean {
    this.summaries.set(rootId, { at: ++this.clock, text, written: at })
    const root = this.messages.get(rootId)
    if (!root || at <= root.threadSummaryAt || this.hidesSummary(root)) return false
    this.index.put(root.copy({ threadSummary: text, threadSummaryAt: at }))
    return true
  }

  /**
   * To ask for the page before what is here: from the end, whatever this phone's clock says, when nothing is. Null: the
   * whole conversation is here.
   */
  older(conversationId: string): OlderPage | null {
    if (this.complete.has(conversationId)) return null
    return { conversationId, before: this.cursors.get(conversationId) ?? Number.MAX_SAFE_INTEGER, asked: ++this.clock }
  }

  /** The page still counts: this person didn't lose the conversation since, even for a moment, and no snapshot came. */
  counts(page: OlderPage): boolean {
    return page.asked > Math.max(this.opened, this.left.get(page.conversationId) ?? 0)
  }

  /** The page came. `since`: from when the server has more, 0 for none. Throws when it doesn't go further back. */
  join(page: OlderPage, messages: readonly Message[], since: number | null): void {
    const next = since ?? (messages.length > 0 ? messages.reduce((a, m) => Math.min(a, m.at), page.before) : 0)
    if (next !== 0 && next >= page.before) throw new Error('Invalid cursor')
    if (next === 0) this.complete.add(page.conversationId)
    else this.cursors.set(page.conversationId, next)
    for (const old of messages) {
      if (this.messages.has(old.id)) continue
      const m = this.asNow(old, page.asked)
      if (m !== null) this.index.put(this.visible(m))
    }
  }

  /** One that was read, with what changed since it was asked for. Null: deleted for good. */
  private asNow(read: Message, asked: number): Message | null {
    const change = this.changes.get(read.id)
    const m = change !== undefined && change.at > asked ? change.message : read
    const summary = this.summaries.get(read.id)
    if (m === null || summary === undefined || summary.at <= asked || summary.written <= m.threadSummaryAt) return m
    return m.copy({ threadSummary: summary.text, threadSummaryAt: summary.written })
  }

  /** People came in: what a channel's threads covered before then is not said (store.ts visibleSummary). */
  invited(floor: number): void {
    this.floor = floor
    for (const m of [...this.messages.values()]) if (m.threadSummary !== null) this.index.put(this.visible(m))
  }

  /** From before people came in: its thread's summary is for no one to read. */
  hidesSummary(m: Message): boolean { return m.at < this.floor && !this.direct.has(m.conversationId) }

  private visible(m: Message): Message {
    return m.threadSummary !== null && this.hidesSummary(m) ? m.copy({ threadSummary: null, threadSummaryAt: 0 }) : m
  }
}
