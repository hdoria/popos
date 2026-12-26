import { type Conversation, Decodable, type JSON, type Routine, keyed, listOf } from './Models'
import { Reread } from './Reread'
import type { Event } from './Wire'

/** What a routine can look up by itself (src/shared/types.ts RoutineSources): kinds, never which page or folder. */
export class RoutineSources {
  constructor(
    /** In the server's order, with those this app doesn't know. */
    readonly kinds: readonly string[],
    /** The names of the services among them, only for whoever already reads those. */
    readonly services: readonly string[] | null,
    /** Whoever saved it last can't run it any more: nothing is looked up until it is reviewed and saved. */
    readonly review: boolean,
  ) {}

  static decode(json: JSON): RoutineSources {
    const c = keyed(json)
    return new RoutineSources(c.need('kinds', listOf(Decodable.string)), c.maybe('services', listOf(Decodable.string)), c.bool('review', false))
  }
}

type Language = 'pt' | 'en'
type Say = (key: string, ...args: unknown[]) => string

const LAST = { pt: { and: ' e ', or: ' ou ' }, en: { and: ' and ', or: ' or ' } }

/** "a, b e c", as the page's Intl.ListFormat writes it: Hermes doesn't have one. */
export function listed(words: readonly string[], type: 'and' | 'or', language: Language): string {
  if (words.length < 2) return words.join('')
  const comma = language === 'en' && words.length > 2 ? ',' : ''
  return `${words.slice(0, -1).join(', ')}${comma}${LAST[language][type]}${words[words.length - 1]}`
}

const OWN: ReadonlyMap<string, string> = new Map([
  ['wiki', 'a wiki'],
  ['documents', 'documentos'],
  ['skills', 'skills'],
  ['threads', 'threads anteriores daqui'],
])
const UNKNOWN = 'outra fonte que este app ainda não conhece'

/** What a routine can look up, in the page's words (RoutineSources.tsx). */
export function saySources({ kinds, services, review }: RoutineSources, shared: boolean, say: Say, language: Language): { readonly text: string; readonly note: string | null } {
  if (review) {
    return {
      text: shared
        ? say('Quem salvou esta rotina por último não pode mais rodá-la. Um administrador precisa revisar e salvar.')
        : say('Você não tem mais permissão para chamar este agente aqui, e a rotina não roda sem ela.'),
      note: null,
    }
  }
  if (kinds.length === 0) return { text: say('Ela não tem nenhuma fonte para consultar sozinha.'), note: null }
  const service = (): string => {
    if (services === null || services.length === 0) return say('um serviço conectado')
    const names = listed(services, 'and', language)
    return services.length === 1 ? say('o serviço %@', names) : say('um dos serviços %@', names)
  }
  // A run reads the team's own sources or one service, never both.
  const own = [...new Set(kinds.filter((kind) => kind !== 'services').map((kind) => OWN.get(kind) ?? UNKNOWN))]
  const either = [
    ...(own.length > 0 ? [listed(own.map((key) => say(key)), 'and', language)] : []),
    ...(kinds.includes('services') ? [service()] : []),
  ]
  return { text: say('Sozinha, ela pode consultar %@.', listed(either, 'or', language)), note: say('Só lê, e o acesso é conferido a cada execução.') }
}

export interface SourcesServer {
  readonly routines: readonly Routine[]
  serves(...need: string[]): boolean
  request(method: string, params?: Record<string, JSON>): Promise<JSON | null>
}

/**
 * What the routine on screen can look up: read when it opens, and again when the server says that something it depends
 * on changed. Kept only while the screen is open, never on the phone's disk.
 */
export class SourcesShelf {
  /** Null until an answer comes, and while what was read may no longer be this person's to see. */
  sources: RoutineSources | null = null
  /** The last read didn't come, or was refused: nothing is known of its sources now. */
  failed = false
  private reads = new Reread()
  private reading: Promise<void> = Promise.resolve()
  private version = 0
  private readonly listeners = new Set<() => void>()

  constructor(private readonly server: SourcesServer, private last: Routine) {}

  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l)
    return () => { this.listeners.delete(l) }
  }
  getVersion = (): number => this.version

  private show(sources: RoutineSources | null, failed: boolean): void {
    this.sources = sources
    this.failed = failed
    this.version++
    for (const l of [...this.listeners]) l()
  }

  /** As the list has it now, or had it last. */
  private get routine(): Routine {
    this.last = this.server.routines.find((r) => r.id === this.last.id) ?? this.last
    return this.last
  }

  /** The team's, and not one person's own: another one reviews it. */
  get shared(): boolean { return this.routine.isTeams }

  /** Read from now on, without waiting for a read from before: it opened, the line came back, or someone tries again. */
  load(): Promise<void> {
    this.reads = new Reread()
    // No longer in this person's list: they may have lost it while the line was down.
    if (!this.server.routines.some((r) => r.id === this.last.id)) this.show(null, false)
    return this.again()
  }

  /** This phone was signed out: nothing read stays, nor comes in with an answer still on its way. */
  forget(): void {
    this.reads = new Reread()
    this.show(null, false)
  }

  /** The server's news. `before`: the conversation it brings, as it was here. Goes before the Store takes it in. */
  heard(e: Event, before: Conversation | null): void {
    const { id, agentId, conversationId } = this.routine
    switch (e.kind) {
      case 'people':
      case 'agentAccess': return this.withdraw()
      case 'conversation':
        // This comes with every message and every read: only a change of who reads it counts.
        if (e.conversation.id === conversationId && before?.audienceLike(e.conversation) !== true) this.withdraw()
        return
      case 'conversationRemoved': return e.id === conversationId ? this.withdraw() : undefined
      case 'routineRemoved': return e.id === id ? this.withdraw() : undefined
      case 'agent':
        if (e.agent.id !== agentId) return
        if (e.agent.archived || e.agent.deleted) return this.withdraw()
        return void this.again()
      case 'routine':
        if (e.routine.id === id) void this.again()
        return
      case 'routinesChanged':
      case 'connections':
      case 'docs':
      case 'skillsChanged': return void this.again()
    }
  }

  /** This person may no longer see it: what was read goes at once, and the server says what is left. */
  private withdraw(): void {
    this.show(null, false)
    void this.again()
  }

  private again(): Promise<void> {
    if (this.server.serves('routineSources') && this.reads.ask()) this.reading = this.read()
    return this.reading
  }

  private async read(): Promise<void> {
    const { reads } = this
    let found: RoutineSources | null = null
    try {
      found = RoutineSources.decode((await this.server.request('routineSources', { id: this.last.id })) ?? null)
    } catch { /* Said by `failed`: a refusal and no answer look the same, as on the page. */ }
    if (reads !== this.reads) return
    // News came meanwhile: this answer may be from before it.
    if (reads.ended().again) return this.again()
    this.show(found, found === null)
  }
}
