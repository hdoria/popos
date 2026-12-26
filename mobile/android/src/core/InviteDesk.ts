import { type InviteChoices, type InviteDraft, type InviteMail, type InviteRights, type InviteSummary, NewInvite, OpenInvite, inviteLink } from './Invites'
import type { JSON } from './Models'
import { Reread } from './Reread'

/** Who asks the server (the Store). What it throws says in `offline` whether the answer never came: only then may the thing have been done. */
export interface InviteLine {
  request(method: string, params: Record<string, JSON>): Promise<JSON | null>
}

/** The server's no: what was asked wasn't done. Anything else (no answer, or one that can't be read) leaves it in doubt. */
export const refused = (e: unknown): boolean => e instanceof Error && 'offline' in e && e.offline === false

/** An invite just made or renewed, for the sheet that sends it. Its link lives only there. */
export class MadeInvite {
  readonly link!: string

  constructor(
    /** Its own on this desk: two may wait to be sent. */
    readonly id: number,
    link: string,
    readonly name: string,
    readonly email: string,
    readonly mail: InviteMail | null,
    readonly summary: InviteSummary,
  ) {
    // The code is in it: out of what a log or JSON.stringify writes.
    Object.defineProperty(this, 'link', { value: link, enumerable: false })
  }
}

/**
 * Making, renewing and taking back invites, and the list of the ones open: what goes to the server,
 * and when. The screens draw what it says; `changed` tells them to.
 */
export class InviteDesk {
  /** The open invites as last read; null until they come, or when the server says no. */
  list: readonly OpenInvite[] | null = null
  /** The invites whose link is still to be sent, the oldest first: the screen shows one at a time, and `sent` brings the next. */
  ready: readonly MadeInvite[] = []
  /** One is on its way, or made: this desk makes one. */
  sending = false
  /** The answer to the last one never came: it may have been made. Nothing goes until the person says they looked (`checked`). */
  unsure = false

  /** The invites with something asked, and whether the answer (or the failure) came. */
  private readonly held = new Map<string, boolean>()
  private reads = new Reread()
  private reading: Promise<void> = Promise.resolve()
  /** What the last reading failed with. */
  private failure: { readonly error: unknown } | null = null
  private count = 0
  /** Goes up when the person signs out: an answer asked before is no one's. */
  private session = 0

  constructor(private readonly line: InviteLine, private readonly origin: string, private readonly changed: () => void = () => {}) {}

  /** The last reading failed. */
  get lost(): boolean {
    return this.failure !== null
  }

  /** Why this draft can't go: what was picked is gone, or the rights aren't the ones the form opened with. */
  blocked(draft: InviteDraft, opened: InviteRights, now: InviteRights | null, here: InviteChoices): 'choices' | 'rights' | null {
    if (now === null || now.role !== opened.role || !now.issues) return 'rights'
    return draft.asksAccess(opened) && draft.stale(here) ? 'choices' : null
  }

  /** The invite, now in `ready`, or null when nothing was sent or no one knows if it was made (`unsure`). Throws the server's no. */
  async make(draft: InviteDraft, opened: InviteRights, now: InviteRights | null, here: InviteChoices): Promise<MadeInvite | null> {
    if (this.sending || this.unsure || this.blocked(draft, opened, now, here) !== null) return null
    const { session } = this
    this.sending = true
    this.changed()
    try {
      const answer = await this.line.request('invitePerson', draft.params(opened))
      return this.made(session, answer, draft.name.trim(), draft.email.trim(), draft.summary(opened, here.teams))
    } catch (e) {
      if (session !== this.session) return null
      if (!refused(e)) {
        this.unsure = true
        await this.read()
        if (session !== this.session) return null
      }
      this.sending = false
      this.changed()
      if (refused(e)) throw e
      return null
    }
  }

  /** The first of `ready` was sent, or closed. */
  sent(): void {
    this.ready = this.ready.slice(1)
    this.changed()
  }

  /** Signed out: nothing of the invites stays, and what is on its way comes to nothing. */
  close(): void {
    this.session += 1
    this.list = null
    this.ready = []
    this.failure = null
    this.sending = this.unsure = false
    this.held.clear()
    this.reads = new Reread()
    this.changed()
  }

  /** The person looked at the list, and the invite isn't there. */
  checked(): void {
    if (this.sending || this.list === null || this.lost) return
    this.unsure = false
    this.changed()
  }

  /** Something was asked of it, and the list doesn't say yet what became of it. */
  holds(id: string): boolean {
    return this.held.has(id)
  }

  /** Another link for it, now in `ready`. null when it is held. */
  async renew(i: OpenInvite): Promise<MadeInvite | null> {
    if (!this.take(i)) return null
    const { session } = this
    try {
      return this.made(session, await this.line.request('renewInvite', { id: i.id }), i.name?.trim() ?? '', i.email ?? '', i.summary)
    } catch (e) {
      if (session !== this.session) return null
      throw e
    } finally {
      this.answered(i, session)
    }
  }

  /**
   * Takes it back. 'gone': it is no longer open (used, cancelled, or with another link by now), and nothing
   * was asked, for the server takes an old id in silence. null when it is held. Throws when it can't look.
   */
  async revoke(i: OpenInvite): Promise<'done' | 'gone' | null> {
    if (!this.take(i)) return null
    const { session } = this
    await this.read()
    if (session !== this.session) return null
    if (this.failure !== null || !this.list?.some((x) => x.id === i.id)) {
      this.held.delete(i.id)
      this.changed()
      if (this.failure !== null) throw this.failure.error
      return 'gone'
    }
    try {
      await this.line.request('revokeInvite', { id: i.id })
      return 'done'
    } catch (e) {
      if (session !== this.session) return null
      throw e
    } finally {
      this.answered(i, session)
    }
  }

  /** The list again, one reading at a time. Ends with one asked after this. */
  read(): Promise<void> {
    if (this.reads.ask()) this.reading = this.readOnce()
    return this.reading
  }

  private async readOnce(): Promise<void> {
    const { session } = this
    // Another link gives an invite another id, and taking back the old one does nothing, in silence.
    // So a row waits for a list asked after its answer, or after its failure, which may be only the answer's.
    const answered = [...this.held].filter(([, done]) => done).map(([id]) => id)
    try {
      const list = OpenInvite.list(await this.line.request('openInvites', {}))
      if (session !== this.session) return
      this.list = list
      this.failure = null
      for (const id of answered) this.held.delete(id)
    } catch (error) {
      if (session !== this.session) return
      if (refused(error)) this.list = null
      this.failure = { error }
    }
    const { again } = this.reads.ended()
    this.changed()
    if (again && this.reads.ask()) await this.readOnce()
  }

  private take(i: OpenInvite): boolean {
    if (this.held.has(i.id)) return false
    this.held.set(i.id, false)
    this.changed()
    return true
  }

  private answered(i: OpenInvite, session: number): void {
    if (session !== this.session) return
    this.held.set(i.id, true)
    void this.read()
  }

  private made(session: number, answer: JSON | null, name: string, email: string, summary: InviteSummary): MadeInvite | null {
    if (session !== this.session) return null
    const invite = NewInvite.decode(answer)
    const link = inviteLink(this.origin, invite.code)
    if (link === null) throw new Error('no link')
    const made = new MadeInvite((this.count += 1), link, name, email, invite.mail, summary)
    this.ready = [...this.ready, made]
    this.changed()
    return made
  }
}
