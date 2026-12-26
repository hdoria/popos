import { inTest } from './AgentForm'
import { type Agent, type JSON, type Person, obj } from './Models'

/**
 * What this person may do with agents, as the server says it (`postgres.agents`, and the
 * `agent_access` event when it changes). It isn't their role: a member may be let manage agents,
 * and the server is who decides. Unsaid, nothing is offered.
 */
export class AgentAccess {
  constructor(
    /** May create agents and change them. */
    readonly manage: boolean = false,
    /** An AI service answers here: a draft can be asked for. */
    readonly answers: boolean = false,
  ) {}

  /**
   * What this person may do to an agent from its page. The server doesn't edit an archived one: it
   * only comes back, and one deleted for good doesn't even that.
   */
  offers(a: Agent): 'edit' | 'restore' | null {
    if (!this.manage || a.deleted || a.kind === 'tuca') return null
    return a.archived ? 'restore' : 'edit'
  }

  /**
   * Whether a new agent may start in test: with someone here to keep it from, and for whoever sees every agent (no one
   * could show the others this one before its release). Not before the app knows who this person is, and never the `first`
   * agent of all: whoever is here already would find a team without one.
   */
  testsFirst(me: Person | null, people: readonly Person[], first = false): boolean {
    return !first && this.manage && me !== null && !me.limited && people.length > 1
  }

  /** May give this agent in test to the team. */
  releases(a: Agent): boolean {
    return this.manage && inTest(a) && !a.archived && !a.deleted
  }

  /** It is the pause that stops the agents: without an AI service none would answer after it either. */
  saysPaused(paused: boolean): boolean {
    return paused && this.answers
  }

  static decode(json: JSON): AgentAccess {
    const o = obj(json)
    return new AgentAccess(o?.manage === true, o?.service === 'available')
  }
}
