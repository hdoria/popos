import type { JSON } from './Models'
import { Turns } from './Turns'

export interface AgentServer {
  request(method: string, params: Record<string, JSON>): Promise<JSON | null>
}

/** Giving agents in test to the team, one call at a time for each. There is no way back to test. */
export class AgentReleases {
  private turns = new Turns()

  constructor(
    private readonly server: AgentServer,
    private readonly changed: () => void,
  ) {}

  /** That one is on its way to the team. */
  going(id: string): boolean {
    return this.turns.has(id)
  }

  /**
   * True once the team has it. False when there is nothing to say: that one was on its way already, or this phone was
   * signed out meanwhile. What the server refused is thrown.
   */
  async release(id: string): Promise<boolean> {
    const { turns } = this
    try {
      const done = await turns.run(id, async () => {
        this.changed()
        await this.server.request('releaseAgent', { id })
        return true
      })
      return done === true && turns === this.turns
    } catch (e) {
      if (turns !== this.turns) return false
      throw e
    } finally {
      this.changed()
    }
  }

  /** This phone was signed out: what is still on its way is no longer anyone's here. */
  forget(): void {
    this.turns = new Turns()
  }
}
