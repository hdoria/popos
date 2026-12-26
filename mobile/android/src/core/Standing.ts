/** How long a card stays as it is before it takes a decision, in milliseconds. */
const SETTLING = 600

/**
 * Whether a card has been where it is long enough to be the one a tap was meant for. When one is decided the next takes
 * its place at once, and a second quick tap would decide it unread.
 */
export class Standing {
  private among: string | null = null
  private since = 0

  /** It is on screen now, with these around it: any other than before may have moved it. */
  seen(among: string, now: number): void {
    if (among === this.among) return
    this.among = among
    this.since = now
  }

  takes(now: number): boolean {
    return this.among !== null && now - this.since >= SETTLING
  }
}
