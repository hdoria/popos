import type { ToolProposal } from './Proposals'

/** How a read of a conversation's replies came out. `overtaken`: something newer came first, and its answer was dropped. */
export type Reading = 'taken' | 'overtaken' | 'failed'

/** The reads of one decision, and how many of them may still find it waiting after the server took it. */
const READS = 30
const STALE = 3

/**
 * Reads how a proposal is once its decision went up, until what is here is from after it: a read is dropped when
 * another decision or news of the conversation comes first, and that news may be from before this decision.
 * `accepted`: the server took it, so one still waiting is an older state. (Decision.swift)
 */
export async function readBack(accepted: boolean, read: () => Promise<Reading>, now: () => ToolProposal | null): Promise<{ readonly known: boolean; readonly proposal: ToolProposal | null }> {
  let stale = 0
  for (let i = 0; i < READS; i++) {
    const reading = await read()
    const proposal = now()
    if (reading === 'failed' || proposal?.waits === false) return { known: reading !== 'failed', proposal }
    const older = accepted && proposal !== null
    if (older && ++stale === STALE) break
    if (reading === 'taken' && !older) return { known: true, proposal }
  }
  return { known: false, proposal: now() }
}

/**
 * What a bar says of the decisions that ended. The last one takes the place of the one before, but one whose answer
 * was lost is told only once: while it shows, the others join it. (Decision.swift)
 */
export class Told {
  private last: string | null = null
  private lost = false

  /** `shown`: what the bar has now, which may be of something else. */
  next(shown: string | null, words: string, lost: boolean): string {
    const joins = shown !== null && shown === this.last && (lost || this.lost)
    this.lost = lost || joins
    this.last = !joins ? words : shown.includes(words) ? shown : `${shown} ${words}`
    return this.last
  }
}
