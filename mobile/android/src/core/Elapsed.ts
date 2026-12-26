/**
 * The time that goes by, in milliseconds, for a wait that has to end when it should. React Native's clock (`run`) never
 * jumps, but stops while the phone sleeps. The phone's date (`wall`) goes on, and may be wrong or be set right at any
 * moment: only how far it went while the app was away counts. The iPhone's ContinuousClock does all this by itself.
 */
export class Elapsed {
  private asleep = 0
  private left: { readonly run: number; readonly wall: number } | null = null

  constructor(
    private readonly run: () => number = () => performance.now(),
    private readonly wall: () => number = () => Date.now(),
  ) {}

  now(): number { return this.run() + this.asleep }

  /** The app went away. */
  away(): void { this.left ??= { run: this.run(), wall: this.wall() } }

  /** The app is back. */
  back(): void {
    if (this.left === null) return
    this.asleep += Math.max(0, this.wall() - this.left.wall - (this.run() - this.left.run))
    this.left = null
  }
}
