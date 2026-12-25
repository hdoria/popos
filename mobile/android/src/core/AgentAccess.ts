import { type JSON, obj } from './Models'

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

  static decode(json: JSON): AgentAccess {
    const o = obj(json)
    return new AgentAccess(o?.manage === true, o?.service === 'available')
  }
}
