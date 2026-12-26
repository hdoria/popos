import type { InviteLine } from './InviteDesk'
import { InviteRights } from './Invites'
import { Reread } from './Reread'

/** Why there is no form to show yet: nothing to go on, the reading failed, or this person makes no invite. */
export type InviteWait = 'waiting' | 'lost' | 'refused'

/**
 * What this person may do about invites, as the server last said it, and when it stops counting:
 * with another role, or signed out. Never a guess. `changed` tells the screen to draw it again. (InviteAccess.swift)
 */
export class InviteAccess {
  /** The last reading failed: what was said before stays. */
  lost = false

  private said: InviteRights | null = null
  private reads = new Reread()
  private reading: Promise<void> = Promise.resolve()
  /** Goes up when the person signs out: an answer asked before is no one's. */
  private session = 0

  constructor(private readonly changed: () => void = () => {}) {}

  /** null until the server says, and while their role is not the one it said. */
  rights(me: { readonly role: string; readonly limited: boolean } | null): InviteRights | null {
    return me !== null && this.said?.role === me.role ? this.said.within(me.limited) : null
  }

  /**
   * The rights a form opens with, or why it doesn't. `loaded`: the agents and channels on screen are
   * the server's of now, and not the ones kept from last time.
   */
  form(me: { readonly role: string; readonly limited: boolean } | null, loaded: boolean): InviteRights | InviteWait {
    const rights = loaded ? this.rights(me) : null
    if (rights !== null) return rights.issues ? rights : 'refused'
    return this.lost ? 'lost' : 'waiting'
  }

  /** Asks again, one reading at a time: an answer from before the latest news is not shown. */
  read(line: InviteLine): Promise<void> {
    if (this.reads.ask()) this.reading = this.readOnce(line)
    else this.reads.told()
    return this.reading
  }

  /** Signed out. */
  close(): void {
    this.session += 1
    this.said = null
    this.lost = false
    this.reads = new Reread()
    this.changed()
  }

  private async readOnce(line: InviteLine): Promise<void> {
    const { session } = this
    let said: InviteRights | null = null
    try {
      said = InviteRights.decode(await line.request('myAccess', {}))
    } catch {
      // `lost` tells it.
    }
    if (session !== this.session) return
    const { keep, again } = this.reads.ended()
    if (keep) {
      this.lost = said === null
      this.said = said ?? this.said
      this.changed()
    }
    if (again && this.reads.ask()) await this.readOnce(line)
  }
}
