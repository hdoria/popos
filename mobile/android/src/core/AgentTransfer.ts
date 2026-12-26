import { type InviteLine, refused } from './InviteDesk'
import { Agent, DecodingError, type JSON, obj, randomUUID, str, utf8Decode } from './Models'

/**
 * What a file of agents may hold (the server's AGENT_FILE): agents, and text as JavaScript counts
 * it. `bytes`: the most that text takes in UTF-8, to refuse a file before reading it.
 */
export const AGENT_FILE = { agents: 40, text: 1_000_000, bytes: 4_000_000 } as const

/** Who asks the server, and the team as this person sees it (the Store). */
export interface TransferLine extends InviteLine {
  readonly agents: readonly Agent[]
  reload(): Promise<unknown>
}

/** What the server found in the file for the person to look at first, its secrets already masked. */
export interface Finding {
  readonly kind: string
  readonly text: string
  readonly where: string
}

/** What comes in no log and no JSON.stringify: the words of the file. */
function hide(o: object, words: Record<string, unknown>): void {
  for (const [name, value] of Object.entries(words)) Object.defineProperty(o, name, { value, enumerable: false })
}

function rows(json: JSON | undefined): Record<string, JSON>[] {
  if (!Array.isArray(json)) throw new DecodingError('not a list')
  return json.map((v) => {
    const o = obj(v)
    if (o === undefined) throw new DecodingError('not an object')
    return o
  })
}

function word(json: JSON | undefined): string {
  const s = str(json)
  if (s === undefined) throw new DecodingError('not a text')
  return s
}

function words(json: JSON | undefined): string[] {
  if (!Array.isArray(json)) throw new DecodingError('not a list')
  return json.map(word)
}

/** The name the file goes by, as the page has it. The handle is only used when it can't be a path. */
export function exportName(handles: readonly string[]): string {
  const [one] = handles
  return handles.length === 1 && /^[\p{L}\p{N}_-]{1,64}$/u.test(one) ? `agent-${one}.json` : 'agents.json'
}

/** The file the server wrote, to be read before it is shared. */
export class AgentFile {
  readonly text!: string
  readonly findings!: readonly Finding[]

  constructor(
    readonly name: string,
    /** The names of the agents in it. */
    readonly agents: readonly string[],
    readonly skills: readonly string[],
    /** The findings stopped at the limit. */
    readonly more: boolean,
    text: string,
    findings: readonly Finding[],
  ) {
    hide(this, { text, findings })
  }

  static decode(json: JSON | null, name: string): AgentFile {
    const o = obj(json)
    if (o === undefined) throw new DecodingError('not an object')
    const findings = rows(o.findings).map((f) => ({ kind: word(f.kind), text: word(f.text), where: word(f.where) }))
    return new AgentFile(name, words(o.agents), words(o.skills), o.more === true, word(o.text), findings)
  }
}

/** Choosing the agents and having the server write the file. What is chosen and what is written are always the same. */
export class ExportDesk {
  file: AgentFile | null = null
  preparing = false
  private chosen: ReadonlySet<string>
  /** Goes up at each choice: an answer to the one before is no one's. */
  private turn = 0
  private closed = false

  constructor(private readonly line: TransferLine, first: string, private readonly changed: () => void = () => {}) {
    this.chosen = new Set([first])
  }

  /** The agents that may go: an archived one isn't exported. */
  get choices(): readonly Agent[] {
    return this.line.agents.filter((a) => !a.archived && !a.deleted)
  }

  has(id: string): boolean {
    return this.chosen.has(id)
  }

  /** Why the file can't be made yet. */
  get blocked(): 'none' | 'many' | null {
    const n = this.going.length
    if (n === 0) return 'none'
    return n > AGENT_FILE.agents ? 'many' : null
  }

  toggle(id: string): void {
    const next = new Set(this.chosen)
    if (!next.delete(id)) next.add(id)
    this.chosen = next
    this.back()
  }

  /** To the choice again: the file made goes, and one on its way comes to nothing. */
  back(): void {
    this.turn += 1
    this.file = null
    this.preparing = false
    this.changed()
  }

  /** Has the file written, now in `file`. Throws the server's no, or that there was no answer. */
  async prepare(): Promise<void> {
    if (this.closed || this.preparing || this.blocked !== null) return
    const agents = this.going
    this.back()
    const { turn } = this
    this.preparing = true
    this.changed()
    try {
      const answer = await this.line.request('exportAgents', { agentIds: agents.map((a) => a.id) })
      if (turn !== this.turn) return
      this.file = AgentFile.decode(answer, exportName(agents.map((a) => a.handle)))
    } catch (e) {
      if (turn === this.turn) throw e
    } finally {
      if (turn === this.turn) {
        this.preparing = false
        this.changed()
      }
    }
  }

  /** Signed out, or no longer allowed: nothing stays. */
  close(): void {
    this.closed = true
    this.back()
  }

  private get going(): readonly Agent[] {
    return this.choices.filter((a) => this.chosen.has(a.id))
  }
}

/** An agent as it comes in: its words are the file's, and never the app's. */
export class FileAgent {
  readonly instructions!: string
  /** Its face. */
  readonly face: Agent

  constructor(
    readonly name: string,
    readonly handle: string,
    readonly role: string,
    readonly effort: string,
    readonly skills: readonly string[],
    /** Its name in the file, when that one is taken here. */
    readonly was: string | null,
    look: Record<string, JSON>,
    instructions: string,
  ) {
    this.face = new Agent({ id: handle, name, color: str(look.color), customColor: str(look.customColor), avatar: look.avatar })
    hide(this, { instructions })
  }
}

export class FileSkill {
  readonly description!: string
  readonly body!: string

  constructor(readonly name: string, readonly was: string | null, description: string, body: string) {
    hide(this, { description, body })
  }
}

/** What a file brings, before anything is saved. */
export class FilePreview {
  constructor(
    readonly agents: readonly FileAgent[],
    readonly skills: readonly FileSkill[],
    /** What is in the file and stays out. */
    readonly left: readonly string[],
    /** The server knows an import asked again, and makes nothing twice. One from before that doesn't say so. */
    readonly once: boolean,
  ) {}

  static decode(json: JSON | null): FilePreview {
    const o = obj(json)
    if (o === undefined) throw new DecodingError('not an object')
    return new FilePreview(
      rows(o.agents).map(
        (a) => new FileAgent(word(a.name), word(a.handle), word(a.role), word(a.effort), words(a.skills), str(a.was) ?? null, obj(a.look) ?? {}, word(a.instructions)),
      ),
      rows(o.skills).map((s) => new FileSkill(word(s.name), str(s.was) ?? null, word(s.description), word(s.body))),
      words(o.left),
      o.once === true,
    )
  }
}

export interface Imported {
  readonly id: string
  readonly name: string
}

/** A file picked, not read yet. `size` in bytes; null when no one knows it, and then it isn't read: it could be of any size. */
export interface FileSource {
  readonly size: number | null
  bytes(): Promise<Uint8Array>
}

/** The phone's own no: too much text, or a file it couldn't read. */
export class FileProblem extends Error {
  constructor(readonly problem: 'long' | 'unread') {
    super(problem)
    this.name = 'FileProblem'
  }
}

async function textOf(source: FileSource): Promise<string> {
  if (source.size === null) throw new FileProblem('unread')
  if (source.size > AGENT_FILE.bytes) throw new FileProblem('long')
  let bytes: Uint8Array
  try {
    bytes = await source.bytes()
  } catch {
    throw new FileProblem('unread')
  }
  if (bytes.length > AGENT_FILE.bytes) throw new FileProblem('long')
  const text = utf8Decode(bytes).replace(/^\uFEFF/, '')
  if (text.length > AGENT_FILE.text) throw new FileProblem('long')
  return text
}

/**
 * The server's no, explained: nothing was saved. One that failed (FAILED in src/shared/rpc.ts) answers too, and
 * doesn't know how far it went: that is a doubt, as when no answer comes.
 */
const explained = (e: unknown): boolean => refused(e) && !(e instanceof Error && 'code' in e && e.code === 'failed')

/** An import sent: the same file, asked again with the same `clientId`, comes in once. */
interface Sent {
  readonly clientId: string
  readonly text: string
  readonly names: string
}

/** Who a preview brings, to tell it from another of the same file. */
const namesIn = (p: FilePreview): string => JSON.stringify(p.agents.map((a) => [a.handle, a.name]))

/** Reading a file, showing what it brings and, only when the person says so, saving exactly that. */
export class ImportDesk {
  preview: FilePreview | null = null
  /** A file, or its preview, is on its way. */
  reading = false
  sending = false
  /**
   * No one knows if the import was done. The same one can be asked again (`confirm`) where the server makes nothing
   * twice (`repeats`). On any other, nothing is sent until a new preview (`recheck`). The team may show them first (`look`).
   */
  unsure = false
  /** Who came in. The first one is the page to open. */
  done: readonly Imported[] | null = null

  /** The text of `preview`: what goes up is what was seen. */
  private readonly text!: string | null
  /** The last import sent. */
  private readonly sent!: Sent | null
  /** The team before the import. */
  private before: ReadonlySet<string> = new Set()
  /** Goes up at each file: only the last one picked counts. */
  private turn = 0
  private closed = false

  constructor(private readonly line: TransferLine, private readonly changed: () => void = () => {}) {
    this.keep(null)
    this.asked(null)
  }

  /** Whether asking for the import again is safe. */
  get repeats(): boolean {
    return this.preview?.once === true
  }

  /** Reads this file and asks for its preview. Throws a FileProblem, the server's reason, or that there was no answer. */
  async pick(source: FileSource): Promise<void> {
    if (this.closed || this.sending || this.done !== null) return
    this.preview = null
    this.keep(null)
    this.unsure = false
    await this.read(() => textOf(source))
  }

  /** The preview of the same file again, for who doesn't know if it came in: what is here by now shows in it. */
  async recheck(): Promise<void> {
    const { text } = this
    if (this.closed || this.reading || this.sending || text === null) return
    await this.read(async () => text)
  }

  /** Saves what the preview shows, or asks again for the import in doubt. Throws the server's no: this time it saved nothing. */
  async confirm(): Promise<void> {
    const { preview, text, turn, unsure } = this
    if (preview === null || text === null || this.reading || this.sending || this.done !== null || (unsure && !this.repeats)) return
    this.sending = true
    if (!unsure) this.before = new Set(this.line.agents.map((a) => a.id))
    const names = namesIn(preview)
    // The same file with the same names is the import in doubt. Were they here by now, the names would be others.
    const clientId = this.sent !== null && this.sent.text === text && this.sent.names === names ? this.sent.clientId : randomUUID()
    this.asked({ clientId, text, names })
    this.changed()
    try {
      const answer = await this.line.request('importAgentFile', { clientId, text })
      if (turn !== this.turn) return
      this.finish(rows(obj(answer)?.agents).map((a) => ({ id: word(a.id), name: word(a.name) })))
    } catch (e) {
      if (turn !== this.turn) return
      if (explained(e)) {
        // Said of this try alone: in doubt over one before it, the doubt stays, and so does the id.
        this.sending = false
        this.changed()
        throw e
      }
      this.unsure = true
      await this.line.reload().catch(() => {})
      if (turn !== this.turn) return
      this.sending = false
      this.look()
      this.changed()
    }
  }

  /** The team changed: with everyone of the preview in it, and none from before, the import whose answer was lost is done. */
  look(): void {
    if (!this.unsure || this.sending || this.preview === null) return
    const came = this.preview.agents.map((f) => this.line.agents.find((a) => a.handle === f.handle && a.name === f.name && !this.before.has(a.id)))
    if (came.length > 0 && came.every((a) => a !== undefined)) this.finish(came.map((a) => ({ id: a.id, name: a.name })))
  }

  /** Signed out, or no longer allowed: nothing stays, and what is on its way comes to nothing. */
  close(): void {
    this.closed = true
    this.turn += 1
    this.preview = null
    this.keep(null)
    this.asked(null)
    this.reading = this.sending = this.unsure = false
    this.changed()
  }

  private async read(textIt: () => Promise<string>): Promise<void> {
    const turn = (this.turn += 1)
    this.reading = true
    this.changed()
    try {
      const text = await textIt()
      if (turn !== this.turn) return
      const preview = FilePreview.decode(await this.line.request('previewAgentFile', { text }))
      if (turn !== this.turn || this.done !== null) return
      this.preview = preview
      this.keep(text)
      this.unsure = false
    } catch (e) {
      if (turn === this.turn) throw e
    } finally {
      if (turn === this.turn) {
        this.reading = false
        this.changed()
      }
    }
  }

  private finish(agents: readonly Imported[]): void {
    this.sending = this.unsure = false
    this.asked(null)
    this.done = agents
    this.changed()
  }

  private keep(text: string | null): void {
    Object.defineProperty(this, 'text', { value: text, enumerable: false, configurable: true })
  }

  private asked(sent: Sent | null): void {
    Object.defineProperty(this, 'sent', { value: sent, enumerable: false, configurable: true })
  }
}

/** A name or a role on one line: with line breaks it could pass for something the app says. */
export function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

/** Not between the two halves of a character. */
function whole(text: string, at: number): number {
  const code = text.charCodeAt(at - 1)
  return at < text.length && code >= 0xd800 && code <= 0xdbff ? at - 1 : at
}

/** The start of a long text, and whether there is more to open. */
export function excerpt(text: string, lines = 12, length = 700): { readonly text: string; readonly more: boolean } {
  let end = whole(text, Math.min(length, text.length))
  let from = 0
  for (let n = 0; n < lines; n += 1) {
    const at = text.indexOf('\n', from)
    if (at < 0 || at >= end) return { text: text.slice(0, end), more: end < text.length }
    from = at + 1
  }
  end = from - 1
  return { text: text.slice(0, end), more: end < text.length }
}

/** A text in parts a list can draw one at a time, cut at a line or a word where it can. */
export function pieces(text: string, size = 2000): string[] {
  const parts: string[] = []
  let from = 0
  while (from < text.length) {
    let to = whole(text, Math.min(from + size, text.length))
    if (to < text.length) {
      const part = text.slice(from, to)
      const cut = Math.max(part.lastIndexOf('\n'), part.lastIndexOf(' '))
      if (cut > size / 2) to = from + cut + 1
    }
    parts.push(text.slice(from, to))
    from = to
  }
  return parts
}
