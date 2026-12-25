import { type InviteChoices, type InviteDraft, type InviteMail, type InviteRights, NewInvite, OpenInvite, inviteLink } from './Invites'
import type { JSON } from './Models'
import { Reread } from './Reread'

/** Who asks the server (the Store). What it throws says in `offline` whether the answer never came: only then may the thing have been done. */
export interface InviteLine {
  request(method: string, params: Record<string, JSON>): Promise<JSON | null>
}

/** The server's no: what was asked wasn't done. Anything else (no answer, or one that can't be read) leaves it in doubt. */
const refused = (e: unknown): boolean => e instanceof Error && 'offline' in e && e.offline === false

/** An invite just made or renewed, for the sheet that sends it. Its link lives only there. */
export class MadeInvite {
  readonly link!: string

  constructor(link: string, readonly name: string, readonly email: string, readonly mail: InviteMail | null) {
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
  /** The last reading failed. */
  lost = false
  /** One is on its way, or made: this desk makes one. */
  sending = false
  /** The answer to the last one never came: it may have been made. Nothing goes until the person says they looked (`checked`). */
  unsure = false

  /** The invites with something asked, and whether the answer (or the failure) came. */
  private readonly held = new Map<string, boolean>()
  private readonly reads = new Reread()
  private reading: Promise<void> = Promise.resolve()

  constructor(private readonly line: InviteLine, private readonly origin: string, private readonly changed: () => void = () => {}) {}

  /** Why this draft can't go: what was picked is gone, or the rights aren't the ones the form opened with. */
  blocked(draft: InviteDraft, opened: InviteRights, now: InviteRights | null, here: InviteChoices): 'choices' | 'rights' | null {
    if (now === null || now.role !== opened.role || !now.issues) return 'rights'
    return draft.asksAccess(opened) && draft.stale(here) ? 'choices' : null
  }

  /** The invite, or null when nothing was sent or no one knows if it was made (`unsure`). Throws the server's no. */
  async make(draft: InviteDraft, opened: InviteRights, now: InviteRights | null, here: InviteChoices): Promise<MadeInvite | null> {
    if (this.sending || this.unsure || this.blocked(draft, opened, now, here) !== null) return null
    this.sending = true
    this.changed()
    try {
      return this.made(await this.line.request('invitePerson', draft.params(opened)), draft.name.trim(), draft.email.trim())
    } catch (e) {
      if (!refused(e)) {
        this.unsure = true
        await this.read()
      }
      this.sending = false
      this.changed()
      if (refused(e)) throw e
      return null
    }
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

  /** Another link for it. null when it is held. */
  renew(i: OpenInvite): Promise<MadeInvite | null> {
    return this.change(i, async () => this.made(await this.line.request('renewInvite', { id: i.id }), i.name?.trim() ?? '', i.email ?? ''))
  }

  async revoke(i: OpenInvite): Promise<void> {
    await this.change(i, () => this.line.request('revokeInvite', { id: i.id }))
  }

  /** The list again, one reading at a time. Ends with one asked after this. */
  read(): Promise<void> {
    if (this.reads.ask()) this.reading = this.readOnce()
    return this.reading
  }

  private async readOnce(): Promise<void> {
    // Another link gives an invite another id, and taking back the old one does nothing, in silence.
    // So a row waits for a list asked after its answer, or after its failure, which may be only the answer's.
    const answered = [...this.held].filter(([, done]) => done).map(([id]) => id)
    try {
      const list = OpenInvite.list(await this.line.request('openInvites', {}))
      this.list = list
      this.lost = false
      for (const id of answered) this.held.delete(id)
    } catch (e) {
      if (refused(e)) this.list = null
      this.lost = true
    }
    const { again } = this.reads.ended()
    this.changed()
    if (again && this.reads.ask()) await this.readOnce()
  }

  private async change<T>(i: OpenInvite, work: () => Promise<T>): Promise<T | null> {
    if (this.held.has(i.id)) return null
    this.held.set(i.id, false)
    this.changed()
    try {
      return await work()
    } finally {
      this.held.set(i.id, true)
      void this.read()
    }
  }

  private made(answer: JSON | null, name: string, email: string): MadeInvite {
    const invite = NewInvite.decode(answer)
    const link = inviteLink(this.origin, invite.code)
    if (link === null) throw new Error('no link')
    return new MadeInvite(link, name, email, invite.mail)
  }
}
