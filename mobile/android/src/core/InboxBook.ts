import { Inbox } from './Models'
import { Reread } from './Reread'

/** How long until a read that failed is tried again, twice as long each time, up to the last. */
const FIRST_WAIT = 2_000
const LAST_WAIT = 60_000
/** No timer is set for longer: one that says too soon that it's over only looks, and is set again. */
const LONGEST_TIMER = 3_600_000

/** What follows a read: nothing now, another one, or the whole state. */
export type AfterRead = 'over' | 'again' | 'whole'

/**
 * What waits on this person, and when to read it again: the server only says it changed. `now` is a clock that only
 * goes forward, in milliseconds, never the phone's own (Elapsed). The Store asks, keeps the one timer (`wait`, then
 * `tick`) and shows it. (InboxBook.swift)
 */
export class InboxBook {
  private inbox: Inbox | null = null
  private readonly reads = new Reread()
  /** The session: what was asked for before signing out says nothing of the next one. */
  private visit = 0
  private came = 0
  private unsure = false
  private withdrawn = false
  /** Closed from here: a read from before that would bring them back. */
  private readonly closed = new Set<string>()
  private delay = FIRST_WAIT
  private retryAt: number | null = null

  /** null: an older server, or nobody signed in. */
  get shown(): Inbox | null { return this.inbox }

  /** What's here is what this person may see now. False: an access changed, and it is empty until it is read again. */
  get known(): boolean { return !this.unsure }

  /** A whole state was asked for. */
  asking(): void { this.withdrawn = false }

  /** The whole state came. What an access took while it was on its way stays out: it may be from before that. */
  opened(inbox: Inbox | null, now: number): void {
    this.reads.told()
    if (this.withdrawn) return
    this.unsure = false
    this.take(inbox, now)
  }

  /** The server sent the inbox itself. */
  told(inbox: Inbox, now: number): void {
    this.reads.told()
    this.take(inbox, now)
  }

  /** An access changed: it empties now, as on the page, and has to be read again. */
  withdraw(): void {
    if (this.inbox === null) return
    this.unsure = this.withdrawn = true
    this.inbox = new Inbox({})
    this.reads.told()
  }

  /** The server closed this question for the person. */
  dismissed(id: string): void {
    this.closed.add(id)
    this.inbox = this.without((q) => q === id)
  }

  /** Asks for a read, which goes back to `ended`. null: there is nothing to read, or another one follows the one on its way. */
  ask(): number | null {
    if (this.inbox === null || !this.reads.ask()) return null
    this.retryAt = null
    return this.visit
  }

  /** The read ended: `read` is null when it failed. Not `live`, the line went, and the whole state comes with the next. */
  ended(visit: number, read: Inbox | null, now: number, live: boolean): AfterRead {
    if (visit !== this.visit) return 'over'
    const { keep, again } = this.reads.ended()
    if (!live) return 'over'
    if (read !== null && keep) {
      this.unsure = false
      this.take(read, now)
    }
    if (again) return 'again'
    if (this.unsure) return 'whole'
    if (read === null) {
      this.retryAt = now + this.delay
      this.delay = Math.min(LAST_WAIT, this.delay * 2)
    }
    return 'over'
  }

  /** How long until `tick` has something to do, for the timer. null: nothing to wait for. */
  wait(now: number): number | null {
    const ends = (this.inbox?.questions ?? []).flatMap((q) => this.endOf(q.deadlineAt) ?? [])
    const next = Math.min(this.retryAt ?? Infinity, ...ends)
    return next === Infinity ? null : Math.min(LONGEST_TIMER, Math.max(0, next - now))
  }

  /** The questions whose time is over leave. True: it has to be read again. */
  tick(now: number): boolean {
    const over = new Set((this.inbox?.questions ?? []).filter((q) => (this.endOf(q.deadlineAt) ?? Infinity) <= now).map((q) => q.id))
    if (over.size > 0) this.inbox = this.without((id) => over.has(id))
    const retry = this.retryAt !== null && this.retryAt <= now
    if (retry) this.retryAt = null
    return retry || over.size > 0
  }

  /** Signed out: nothing of it stays, not even what is on its way or waits for its turn. */
  left(): void {
    this.visit++
    this.reads.ended()
    this.inbox = null
    this.unsure = this.withdrawn = false
    this.closed.clear()
    this.delay = FIRST_WAIT
    this.retryAt = null
  }

  private take(inbox: Inbox | null, now: number): void {
    this.inbox = inbox
    this.inbox = this.without((id) => this.closed.has(id))
    this.came = now
    this.delay = FIRST_WAIT
    this.retryAt = null
  }

  private without(gone: (id: string) => boolean): Inbox | null {
    if (this.inbox?.questions.some((q) => gone(q.id)) !== true) return this.inbox
    return this.inbox.copy({ questions: this.inbox.questions.filter((q) => !gone(q.id)) })
  }

  /** When a deadline of the server's comes here, by what was left of it when the inbox came. */
  private endOf(deadline: number): number | null {
    const from = this.inbox?.serverNow ?? null
    return from === null || deadline <= 0 ? null : this.came + deadline - from
  }
}
