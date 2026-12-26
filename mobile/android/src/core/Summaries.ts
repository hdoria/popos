import { type JSON, Decodable, keyed } from './Models'

/** A channel's summary as the server keeps it (src/shared/rpc.ts ChannelSummaryView). */
export class ChannelSummary {
  constructor(
    readonly text: string,
    /** When it was written, or last changed. null: there is none yet. */
    readonly updatedAt: number | null,
    readonly canEdit: boolean,
  ) {}

  static decode(json: JSON): ChannelSummary {
    const c = keyed(json)
    return new ChannelSummary(c.need('text', Decodable.string), c.dbl('updatedAt'), c.bool('canEdit', false))
  }
}

/**
 * A summary open on screen, and what a change of it sends. A channel's or a thread's goes with the
 * time it was read at: the server refuses one written over a newer one, or that doesn't say. (Summaries.swift)
 */
export class OpenSummary {
  private constructor(
    readonly text: string,
    readonly canEdit: boolean,
    private readonly of: Record<string, JSON>,
    private readonly seen: Record<string, JSON>,
  ) {}

  static thread(rootId: string, text: string, at: number): OpenSummary {
    return new OpenSummary(text, true, { rootId }, { expectedAt: at })
  }
  static channel(conversationId: string, summary: ChannelSummary): OpenSummary {
    return new OpenSummary(summary.text, summary.canEdit, { conversationId }, { expectedAt: summary.updatedAt ?? 0 })
  }
  /** A direct conversation's, which only one person reads and changes. */
  static direct(conversationId: string, text: string): OpenSummary {
    return new OpenSummary(text, true, { conversationId }, {})
  }

  get isThread(): boolean {
    return this.of.rootId !== undefined
  }
  changed(text: string): Record<string, JSON> {
    return { ...this.of, text, ...this.seen }
  }
  /** Having it redone now: a thread's takes nothing but the thread. */
  get redone(): Record<string, JSON> {
    return this.isThread ? this.of : { ...this.of, ...this.seen }
  }
}
