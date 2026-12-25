import { type Agent, type JSON, obj } from './Models'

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

  static decode(json: JSON): AgentAccess {
    const o = obj(json)
    return new AgentAccess(o?.manage === true, o?.service === 'available')
  }
}
