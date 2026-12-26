import { type JSON, arr, obj, str } from './Models'

/**
 * The methods the server answers, as its snapshot lists them (`postgres.methods`). The apps offer
 * only what is in it, as the web page does (src/renderer/src/served.ts). An older server sends no
 * list, and answers everything.
 */
export class Served {
  constructor(readonly methods: ReadonlySet<string> | null = null) {}

  /** What the snapshot's `postgres` says. There with no list that can be read, nothing is answered. */
  static decode(postgres: JSON): Served {
    const list = arr(obj(postgres)?.methods) ?? []
    return new Served(new Set(list.map(str).filter((name) => name !== undefined)))
  }

  /** Every one of them is answered. */
  all(...need: string[]): boolean {
    return this.methods === null || need.every((name) => this.methods?.has(name))
  }

  /**
   * The person silenced this conversation, and that does something here. Where the server takes no push, it sends no
   * notice to silence, and the way to undo it isn't there: nothing shows it. The choice is kept for one that does.
   */
  silences(conversationId: string, muted: readonly string[]): boolean {
    return this.all('setPush') && muted.includes(conversationId)
  }
}
