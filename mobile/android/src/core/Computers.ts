import { type InviteLine, refused } from './InviteDesk'
import { type Agent, type JSON, Decodable, keyed, listOf } from './Models'
import { Reread } from './Reread'

// Where agents run code (docs/agent-computers.md), as the web page shows it (AgentComputers.tsx): the
// computers connected to this server and the agents that may use one. The server decides again on every call.

/** A computer connected to this server, with its isolated environments by how the last check went. */
export class Runner {
  constructor(
    readonly id: string,
    readonly name: string,
    readonly connected: boolean,
    /** Isolated: the only ones used. */
    readonly ready: number,
    /** Reaching something they shouldn't. */
    readonly refused: number,
    readonly silent: number
  ) {}

  static decode(json: JSON): Runner {
    const c = keyed(json)
    const count = (name: string): number => c.need(name, Decodable.int)
    return new Runner(
      c.need('id', Decodable.string), c.need('name', Decodable.string), c.need('connected', Decodable.bool),
      count('ready'), count('refused'), count('silent')
    )
  }

  get standing(): 'on' | 'off' | 'refused' {
    if (!this.connected) return 'off'
    return this.ready > 0 || this.refused === 0 ? 'on' : 'refused'
  }

  /** An agent could use it now. */
  get well(): boolean {
    return this.connected && this.ready > 0
  }
}

/** What the owner and administrators see. An answer without one of its lists can't be read: it isn't an empty one. */
export class ComputersView {
  constructor(readonly runners: readonly Runner[], readonly agents: readonly string[]) {}

  static decode(json: JSON): ComputersView {
    const c = keyed(json)
    return new ComputersView(c.need('runners', listOf(Runner)), c.need('agents', listOf(Decodable.string)))
  }
}

/** The agents a switch is shown for. Not the Store's `team`: the page leaves out only the archived ones. */
export const mayBeGiven = (agents: readonly Agent[]): Agent[] => agents.filter((a) => !a.archived)

/** The computer of an agent that was given one: ready, or why it isn't (none connected, none isolated, none that answers). */
export type ComputerStanding = 'ready' | 'off' | 'refused' | 'empty'

/** What came of a change. Busy: it wasn't sent. Stale: the person signed out meanwhile, and there is no one to tell. */
export type ComputerChange =
  | { readonly kind: 'done' | 'busy' | 'stale' }
  | { readonly kind: 'failed'; readonly error: unknown }

/** Who asks the server, and for whom (the Store). */
export interface ComputerLine extends InviteLine {
  readonly isAdmin: boolean
  serves(...need: string[]): boolean
}

/** Everything, for an administrator. For anyone else, the ids of the agents they could have use one now. */
type Said = ComputersView | readonly string[]

/**
 * The agents' computers as the server last said them, and the changes to who may use one. (Computers.swift)
 */
export class ComputerBook {
  /** The last reading failed: what was said before stays, unless the server refused it. */
  lost = false

  private said: Said | null = null
  /** A screen asked: from then on the news brings it again. */
  private wanted = false
  private reads = new Reread()
  private reading: Promise<void> = Promise.resolve()
  /** The changes on their way, by agent: what each asks for. */
  private changing = new Map<string, boolean>()
  /** Goes up when the person signs out: an answer asked before is no one's. */
  private session = 0

  constructor(private readonly line: ComputerLine, private readonly changed: () => void) {}

  /** null until the server says, and for whoever isn't an administrator now. */
  get view(): ComputersView | null {
    return this.line.isAdmin && this.said instanceof ComputersView ? this.said : null
  }

  allows(agentId: string): boolean {
    return this.changing.get(agentId) ?? this.view?.agents.includes(agentId) ?? false
  }

  /** A change to this agent is on its way. */
  holds(agentId: string): boolean {
    return this.changing.has(agentId)
  }

  /** null: this agent has none, or nobody said. */
  standing(a: Agent): ComputerStanding | null {
    if (a.archived || this.said === null) return null
    if (!(this.said instanceof ComputersView)) return !this.line.isAdmin && this.said.includes(a.id) ? 'ready' : null
    if (this.view === null || !this.view.agents.includes(a.id)) return null
    const here = this.view.runners.filter((r) => r.connected)
    if (here.length === 0) return 'off'
    if (here.some((r) => r.well)) return 'ready'
    return here.some((r) => r.standing === 'refused') ? 'refused' : 'empty'
  }

  /** A screen shows them. It ends when what is here is from after it was asked for. */
  read(): Promise<void> {
    this.wanted = true
    if (this.reads.ask()) this.reading = this.take()
    return this.reading
  }

  /** The server says that something changed, and no more than that. */
  news(): void {
    if (this.wanted) void this.read()
  }

  /** What this person may see may have changed (a snapshot came, the people or a pause did): an answer from before doesn't count. */
  doubt(): void {
    this.reads.told()
    // An administrator's stays while they are one (`view`). The rest hangs on a permission nobody says here.
    if (this.said !== null && this.view === null) {
      this.said = null
      this.changed()
    }
    this.news()
  }

  /** Signed out: nothing stays, nor what is still on its way. */
  left(): void {
    this.session += 1
    this.said = null
    this.lost = this.wanted = false
    this.reads = new Reread()
    this.changing = new Map()
    this.changed()
  }

  /** One at a time for each agent. */
  async allow(agentId: string, allowed: boolean): Promise<ComputerChange> {
    const { changing, session } = this
    if (this.view === null || changing.has(agentId)) return { kind: 'busy' }
    changing.set(agentId, allowed)
    this.changed()
    let end: ComputerChange = { kind: 'done' }
    try {
      await this.line.request('setComputerAccess', { agentId, allowed })
    } catch (error) {
      end = { kind: 'failed', error }
    }
    if (session !== this.session) return { kind: 'stale' }
    changing.delete(agentId)
    if (end.kind === 'failed') void this.read() // without an answer, it may have been done
    else this.keep(agentId, allowed)
    this.changed()
    return end
  }

  /** Done, whatever a reading asked before it says. */
  private keep(agentId: string, allowed: boolean): void {
    this.reads.told()
    if (!(this.said instanceof ComputersView)) return
    const others = this.said.agents.filter((id) => id !== agentId)
    this.said = new ComputersView(this.said.runners, allowed ? [...others, agentId] : others)
  }

  private async take(): Promise<void> {
    const { session } = this
    for (;;) {
      let found: Said | null = null
      let failure: unknown = null
      try {
        found = await this.ask()
      } catch (e) {
        failure = e ?? new Error()
      }
      if (session !== this.session) return
      const { keep, again } = this.reads.ended()
      if (keep) {
        this.lost = failure !== null
        if (failure === null || refused(failure)) this.said = found
        this.changed()
      }
      if (!again || !this.reads.ask()) return
    }
  }

  /** null: this server has no computers for agents. */
  private async ask(): Promise<Said | null> {
    const { line } = this
    if (line.isAdmin) return line.serves('agentComputers') ? ComputersView.decode(await line.request('agentComputers', {})) : null
    return line.serves('agentsWithComputer') ? listOf(Decodable.string)(await line.request('agentsWithComputer', {})) : null
  }
}
