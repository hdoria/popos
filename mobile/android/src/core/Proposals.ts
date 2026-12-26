import { Decodable, type JSON, arr, at, keyed, obj, str } from './Models'

/** What an agent's answer proposed, for whoever asked to decide (src/shared/tool-approvals.ts ToolProposalView). */
export class ToolProposal {
  private constructor(
    readonly id: string,
    /** remember | create_task | create_channel | … This phone shows only the first. */
    readonly tool: string,
    /** pending | done | refused | expired | revoked | failed, and more for other tools. */
    readonly status: string,
    /** Of a memory: exactly what the agent would keep. */
    readonly text: string,
    readonly createdAt: number,
  ) {}

  /** A memory that waits for this person's yes. */
  get remembers(): boolean {
    return this.tool === 'remember' && this.status === 'pending'
  }

  static decode(json: JSON): ToolProposal {
    const c = keyed(json)
    return new ToolProposal(
      c.need('id', Decodable.string),
      c.str('tool', ''),
      c.str('status', ''),
      c.str('text', ''),
      c.dbl('createdAt', 0),
    )
  }
}

/**
 * Whether all the words are in view, where a card leaves them only so much room. Not until they are measured: nobody
 * approves what they weren't shown.
 */
export function allInView(tall: number | null, room: number | undefined): boolean {
  return room === undefined || (tall !== null && tall <= room)
}

/** The conversations where a proposal waits for this person when the line opens (src/shared/rpc.ts Snapshot.postgres). */
export function proposedAtOpening(postgres: JSON | undefined): string[] {
  const ids = (arr(at(obj(postgres), 'boardReplies')) ?? []).flatMap((json) => {
    const r = obj(json)
    const id = str(at(r, 'conversationId'))
    return id === undefined || typeof at(r, 'approvalUntil') !== 'number' ? [] : [id]
  })
  return [...new Set(ids)]
}
