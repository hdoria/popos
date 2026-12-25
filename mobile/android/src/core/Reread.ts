/**
 * When to read again something the server only says has changed: one read at a time, and however
 * much news comes while it is on its way, a single other one at the end. (Reread.swift)
 */
export class Reread {
  private going = false
  private again = false
  private older = false

  /** News asks for a read. False: one is on its way, and another follows it. */
  ask(): boolean {
    if (this.going) {
      this.again = true
      return false
    }
    this.going = true
    return true
  }

  /** The thing itself came another way: the read on its way may be from before it, or from after. */
  told(): void {
    if (this.going) this.again = this.older = true
  }

  /** The read ended. `keep`: its answer may replace what's here. `again`: ask for another now. */
  ended(): { readonly keep: boolean; readonly again: boolean } {
    const end = { keep: !this.older, again: this.again }
    this.going = this.again = this.older = false
    return end
  }
}
