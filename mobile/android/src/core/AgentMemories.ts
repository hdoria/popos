import { Decodable, type JSON, keyed, listOf } from './Models'
import { briefOf } from './Proposals'
import { Reread } from './Reread'
import { Turns } from './Turns'

/** What the server takes of a memory's words (src/shared/agent-memories.ts AGENT_MEMORY_LIMITS.text). */
export const AGENT_MEMORY_LIMIT = 500

/** What an agent keeps of a conversation this person reads (src/shared/agent-memories.ts AgentMemoryView). */
export class AgentMemory {
  private constructor(
    readonly id: string,
    readonly agentId: string,
    /** Where it was said, and the only place where it is used. */
    readonly conversationId: string,
    readonly text: string,
    /** Whether someone changed it since it was approved. */
    readonly edited: boolean,
    /** Who changed it last, or who approved it, and when. */
    readonly by: string,
    readonly at: number,
    /** The agent goes by it: everyone who reads the conversation now could read it then. */
    readonly used: boolean,
    /** This person may change it or delete it. The server says so of each one. */
    readonly canEdit: boolean,
  ) {}

  /** Its words on one line, to tell it from another by ear. */
  get brief(): string {
    return briefOf(this.text)
  }

  /** As the server has it once this person saved these words: in use again, for whoever reads the conversation now. */
  saved(text: string, you: string | null): AgentMemory {
    return new AgentMemory(this.id, this.agentId, this.conversationId, text, true, you ?? this.by, Date.now(), true, this.canEdit)
  }

  static decode(json: JSON): AgentMemory {
    const c = keyed(json)
    const editedBy = c.str('editedBy')
    return new AgentMemory(
      c.need('id', Decodable.string),
      c.str('agentId', ''),
      c.str('conversationId', ''),
      c.str('text', ''),
      editedBy !== null,
      editedBy ?? c.str('keptBy', ''),
      c.dbl('editedAt') ?? c.dbl('keptAt', 0),
      c.bool('used', true),
      c.bool('canEdit', false),
    )
  }
}

export interface AgentMemoryList {
  readonly memories: readonly AgentMemory[]
  /** There are older ones than these. */
  readonly more: boolean
}

function decodeList(json: JSON): AgentMemoryList {
  const c = keyed(json)
  return { memories: c.need('memories', listOf(AgentMemory)), more: c.bool('more', false) }
}

export interface MemoryServer {
  /** The person this phone is. */
  readonly you: string | null
  request(method: string, params?: Record<string, JSON>): Promise<JSON | null>
}

/**
 * The memories a screen shows, of every agent or of one: read from the server, changed there and read again. Kept only
 * while the screen is open, never on the phone's disk.
 */
export class MemoryShelf {
  /** Null until the first read. */
  list: AgentMemoryList | null = null
  /** The last read didn't come: what shows may be old. */
  failed = false
  private readonly turns = new Turns()
  private reads = new Reread()
  private open: { readonly editing?: AgentMemory; readonly removing?: AgentMemory } = {}
  private reading = Promise.resolve()
  private version = 0
  private readonly listeners = new Set<() => void>()

  constructor(private readonly server: MemoryServer, private readonly agentId: string | null = null) {}

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l)
    return () => { this.listeners.delete(l) }
  }
  getVersion = (): number => this.version
  private changed(): void {
    this.version++
    for (const l of [...this.listeners]) l()
  }

  /** That one has a change on its way. */
  busy(id: string): boolean {
    return this.turns.has(id)
  }

  /** The one whose words are being changed. */
  get editing(): AgentMemory | null { return this.open.editing ?? null }
  set editing(memory: AgentMemory | null) {
    this.open = memory === null ? {} : { editing: memory }
    this.changed()
  }

  /** The one asked about before it goes for good. */
  get removing(): AgentMemory | null { return this.open.removing ?? null }
  set removing(memory: AgentMemory | null) {
    this.open = memory === null ? {} : { removing: memory }
    this.changed()
  }

  /** This phone was signed out: nothing read stays, nor comes in with an answer still on its way. */
  forget(): void {
    this.reads = new Reread()
    this.list = null
    this.failed = false
    this.open = {}
    this.changed()
  }

  /** This person reads that conversation no more: what is from there goes at once, and the server says what is left. */
  left(conversationId: string): Promise<void> {
    const kept = (m: AgentMemory | undefined): boolean => m?.conversationId !== conversationId
    if (!kept(this.open.editing ?? this.open.removing)) this.open = {}
    if (this.list !== null) this.list = { ...this.list, memories: this.list.memories.filter(kept) }
    this.changed()
    this.reads.told()
    return this.load()
  }

  /** Read from the server: over when nothing is left to read, for everyone who asked meanwhile. */
  load(): Promise<void> {
    if (this.reads.ask()) this.reading = this.read()
    return this.reading
  }

  private async read(): Promise<void> {
    const { reads } = this
    let list: AgentMemoryList | null
    try {
      list = decodeList(await this.server.request('agentMemories', { agentId: this.agentId }))
    } catch {
      list = null
    }
    if (reads !== this.reads) return
    const { keep, again } = reads.ended()
    if (keep && list !== null) this.list = list
    if (!again) this.failed = list === null
    this.changed()
    if (again && reads.ask()) await this.read()
  }

  /** New words for it: from then on it is for whoever reads the conversation now. */
  edit(memory: AgentMemory, text: string): Promise<boolean> {
    return this.change(memory.id, () => this.server.request('editAgentMemory', { id: memory.id, text }), (all) => all.map((m) => (m.id === memory.id ? m.saved(text, this.server.you) : m)))
  }

  /** Gone for good. */
  remove(memory: AgentMemory): Promise<boolean> {
    return this.change(memory.id, () => this.server.request('removeAgentMemory', { id: memory.id }), (all) => all.filter((m) => m.id !== memory.id))
  }

  /**
   * False when that one has a change on its way already. What the server refused is thrown. Either way the list is read
   * again before it lets go.
   */
  private async change(id: string, ask: () => Promise<unknown>, done: (all: readonly AgentMemory[]) => readonly AgentMemory[]): Promise<boolean> {
    try {
      const went = await this.turns.run(id, async () => {
        const { reads } = this
        this.changed()
        try {
          await ask()
          if (this.list !== null) this.list = { ...this.list, memories: done(this.list.memories) }
        } finally {
          if (reads === this.reads) {
            reads.told()
            await this.load()
          }
        }
        return true
      })
      return went === true
    } finally {
      this.changed()
    }
  }
}
