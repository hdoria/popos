/** Keeps a list at its end while what's below grows (a reply, a picture that loads), only for whoever is reading there. */
export class FollowsEnd {
  /** The end is on screen, or near enough. */
  atEnd = true
  private content = 0
  private viewport = 0
  private offset = 0

  constructor(
    private readonly toEnd: () => void,
    private readonly nextFrame: (then: () => void) => void,
  ) {}

  scrolled(content: number, viewport: number, offset: number): void {
    this.content = content
    this.viewport = viewport
    this.offset = offset
    this.atEnd = offset >= content - viewport - 60
  }

  /** The room changed: the keyboard came up, or went. */
  resized(viewport: number): void {
    this.viewport = viewport
    if (this.atEnd) this.nextFrame(this.toEnd)
  }

  grew(content: number): void {
    this.content = content
    // Not now: the list learns how tall its footer is only after it says it grew, and would stop short of the end.
    if (this.atEnd && this.offset < this.content - this.viewport) this.nextFrame(this.toEnd)
  }
}
