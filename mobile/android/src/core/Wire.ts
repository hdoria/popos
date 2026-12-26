import { AgentAccess } from './AgentAccess'
import {
  type Decodable,
  type DecodableLike,
  type JSON,
  Agent as AgentModel,
  Approval as ApprovalModel,
  Artifact as ArtifactModel,
  at,
  Connector as ConnectorModel,
  Conversation as ConversationModel,
  DecodingError,
  decoder,
  encodeJSON,
  Inbox as InboxModel,
  listOf,
  Memory as MemoryModel,
  Message as MessageModel,
  num,
  obj,
  parseJSON,
  Person,
  plain,
  Routine as RoutineModel,
  Settings as SettingsModel,
  str,
} from './Models'
import { isSpaceSeparator } from './Markdown'
import { AgentReply } from './Replies'

/** The server's event stream (src/server: GET /events), line by line, into whole events. */
export class SSEParser {
  private event = ''
  private readonly data: string[] = []

  /** A line without its newline. Returns an event when a blank line ends one. */
  feed(line: string): SSEParser.Item | null {
    if (line.length === 0) {
      const item = this.data.length === 0 && this.event.length === 0 ? null : new SSEParser.Item(this.event.length > 0 ? this.event : 'message', this.data.join('\n'))
      this.event = ''
      this.data.length = 0
      return item
    }
    if (line.startsWith(':')) return null // a comment
    const colon = line.indexOf(':')
    const field = colon < 0 ? line : line.slice(0, colon)
    let value = colon < 0 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') this.event = value
    else if (field === 'data') this.data.push(value)
    return null
  }
}

export namespace SSEParser {
  export class Item {
    constructor(
      readonly event: string,
      readonly data: string,
    ) {}
  }
}

/** What comes down the stream. */
export type Incoming =
  /** The connection's id, for the requests that go up. */
  | { readonly kind: 'hello'; readonly client: string }
  /** The server is still there (every 25 s). */
  | { readonly kind: 'ping' }
  | { readonly kind: 'response'; readonly id: number; readonly result: JSON | null; readonly error: string | null; readonly code?: string }
  | { readonly kind: 'event'; readonly event: Event }
  | { readonly kind: 'notify'; readonly title: string; readonly body: string; readonly conversationId: string | null }
  /** The line didn't open, or broke: the link tries again by itself (Link.run). */
  | { readonly kind: 'down' }
  /**
   * A snapshot's answer passed, in the stream's order: what came before it is in the snapshot,
   * what comes after isn't. Made by Link, never sent by the server.
   */
  | { readonly kind: 'synced' }

/** What was trimmed off a hello: spaces, tabs and the other space separators. */
function trimHello(s: string): string {
  const skip = (c: string) => c === ' ' || c === '\t' || isSpaceSeparator(c)
  let start = 0
  let end = s.length
  while (start < end && skip(s[start])) start++
  while (end > start && skip(s[end - 1])) end--
  return s.slice(start, end)
}

export const Incoming = {
  Hello: (client: string): Incoming => ({ kind: 'hello', client }),
  Ping: { kind: 'ping' } as Incoming,
  Response: (id: number, result: JSON | null, error: string | null): Incoming => ({ kind: 'response', id, result, error }),
  Event: (event: Event): Incoming => ({ kind: 'event', event }),
  Notify: (title: string, body: string, conversationId: string | null): Incoming => ({ kind: 'notify', title, body, conversationId }),
  Down: { kind: 'down' } as Incoming,
  Synced: { kind: 'synced' } as Incoming,

  parse(event: string, data: string): Incoming | null {
    switch (event) {
      case 'hello':
        return { kind: 'hello', client: trimHello(data) }
      case 'ping':
        return { kind: 'ping' }
    }
    let parsed: JSON | null = null
    try {
      parsed = parseJSON(data)
    } catch {
      parsed = null
    }
    const o = obj(parsed)
    if (o === undefined) return null
    const n = obj(at(o, 'notify'))
    if (n !== undefined) {
      return { kind: 'notify', title: plain(at(n, 'title')) ?? '', body: plain(at(n, 'body')) ?? '', conversationId: plain(at(n, 'conversationId')) ?? null }
    }
    const e = at(o, 'event')
    if (obj(e) !== undefined) {
      const ev = Event.decode(e!)
      if (ev !== null) return { kind: 'event', event: ev }
    }
    const id = at(o, 'id')
    if (typeof id === 'number') {
      const error = at(o, 'error')
      if (typeof error === 'string') {
        const code = at(o, 'code')
        return { kind: 'response', id: Math.trunc(id), result: null, error, ...(typeof code === 'string' && { code }) }
      }
      return { kind: 'response', id: Math.trunc(id), result: at(o, 'result') ?? null, error: null }
    }
    return null
  },
}

/** The core's events the app follows (src/shared/rpc.ts CoreEvent); the rest come as `other`. */
export type Event =
  | { readonly kind: 'message'; readonly message: MessageModel }
  /** One already here changed: edited, or taken back by whoever wrote it. */
  | { readonly kind: 'messageChanged'; readonly message: MessageModel }
  | { readonly kind: 'threadSummary'; readonly rootId: string; readonly text: string; readonly at: number }
  | { readonly kind: 'agent'; readonly agent: AgentModel }
  | { readonly kind: 'conversation'; readonly conversation: ConversationModel }
  | { readonly kind: 'conversationRemoved'; readonly id: string }
  | { readonly kind: 'messagesRemoved'; readonly ids: readonly string[] }
  | { readonly kind: 'approval'; readonly approval: ApprovalModel }
  | { readonly kind: 'routine'; readonly routine: RoutineModel }
  | { readonly kind: 'routineRemoved'; readonly id: string }
  /** They changed, and the list has to be read again. */
  | { readonly kind: 'routinesChanged' }
  | { readonly kind: 'memory'; readonly memory: MemoryModel }
  | { readonly kind: 'memoryRemoved'; readonly id: string }
  | { readonly kind: 'connector'; readonly connector: ConnectorModel }
  | { readonly kind: 'connectorRemoved'; readonly id: string }
  /** The library changed. It says no more: each person reads their own again (`listSkills`). */
  | { readonly kind: 'skillsChanged' }
  | { readonly kind: 'artifact'; readonly artifact: ArtifactModel }
  /** A computer came, went or changed, or which agents may use one. It says no more: whoever shows them reads them again. */
  | { readonly kind: 'agentComputers' }
  | { readonly kind: 'settings'; readonly settings: SettingsModel }
  /** The company's picture; null: taken off. */
  | { readonly kind: 'workspacePicture'; readonly picture: string | null }
  | { readonly kind: 'wiki' }
  /** A document changed: what waits for a yes may have. */
  | { readonly kind: 'docs' }
  /** Someone joined, left or changed their name. */
  | { readonly kind: 'people'; readonly people: Person[]; readonly former: Person[] }
  | { readonly kind: 'personPicture'; readonly id: string; readonly picture: string | null }
  /** An invite was made, taken back, renewed or used. The first one says from when summaries may be read (Snapshot.summaryFloor). */
  | { readonly kind: 'invites'; readonly summaryFloor: number | null }
  /** What waits on this person changed; null: it only says so, and the inbox has to be read again. */
  | { readonly kind: 'inbox'; readonly inbox: InboxModel | null }
  /** The work handed down the tree, as this person sees it now. */
  /** What this person may do with agents changed. */
  | { readonly kind: 'agentAccess'; readonly access: AgentAccess }
  /** What is connected for agents to answer through changed (`aiOptions`). */
  | { readonly kind: 'ai' }
  /** The connected services, or what some agent may do with them, changed (`connections`). */
  | { readonly kind: 'connections' }
  /** The replies this person asked for in a conversation, all of them again. */
  | { readonly kind: 'agentReplies'; readonly conversationId: string; readonly replies: AgentReply[] }
  /** All the words so far of a reply being written, in place of the ones before. */
  | { readonly kind: 'agentDraft'; readonly conversationId: string; readonly replyId: string; readonly draft: string }
  | { readonly kind: 'agentsPaused'; readonly paused: boolean }
  | { readonly kind: 'other'; readonly type: string }

export const Event = {
  Wiki: { kind: 'wiki' } as Event,

  decode(json: JSON): Event | null {
    const o = obj(json)
    if (o === undefined) return null
    const type = at(o, 'type')
    if (typeof type !== 'string') return null
    function field<T>(name: string, d: DecodableLike<T>): T | null {
      const v = at(o, name)
      if (v === undefined) return null
      try {
        return decoder(d)(v)
      } catch (e) {
        if (e instanceof DecodingError) return null
        throw e
      }
    }
    const id = () => plain(at(o, 'id')) ?? ''
    const peopleList: Decodable<Person[]> = listOf(Person)
    switch (type) {
      case 'message': {
        const message = field('message', MessageModel)
        return message === null ? null : { kind: 'message', message }
      }
      case 'message_changed': {
        const message = field('message', MessageModel)
        return message === null ? null : { kind: 'messageChanged', message }
      }
      case 'thread_summary': {
        const summary = obj(at(o, 'summary'))
        const written = num(at(summary, 'at'))
        return written === undefined ? null : { kind: 'threadSummary', rootId: plain(at(o, 'rootId')) ?? '', text: plain(at(summary, 'text')) ?? '', at: written }
      }
      case 'agent': {
        const agent = field('agent', AgentModel)
        return agent === null ? null : { kind: 'agent', agent }
      }
      case 'conversation': {
        const conversation = field('conversation', ConversationModel)
        return conversation === null ? null : { kind: 'conversation', conversation }
      }
      case 'conversation_removed':
        return { kind: 'conversationRemoved', id: id() }
      case 'messages_removed':
        return { kind: 'messagesRemoved', ids: ((v): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []))(at(o, 'ids')) }
      case 'approval': {
        const approval = field('approval', ApprovalModel)
        return approval === null ? null : { kind: 'approval', approval }
      }
      case 'routine': {
        const routine = field('routine', RoutineModel)
        return routine === null ? null : { kind: 'routine', routine }
      }
      case 'routine_removed':
        return { kind: 'routineRemoved', id: id() }
      case 'routines_changed':
        return { kind: 'routinesChanged' }
      case 'memory': {
        const memory = field('memory', MemoryModel)
        return memory === null ? null : { kind: 'memory', memory }
      }
      case 'memory_removed':
        return { kind: 'memoryRemoved', id: id() }
      case 'connector': {
        const connector = field('connector', ConnectorModel)
        return connector === null ? null : { kind: 'connector', connector }
      }
      case 'connector_removed':
        return { kind: 'connectorRemoved', id: id() }
      case 'skills_changed':
        return { kind: 'skillsChanged' }
      case 'artifact': {
        const artifact = field('artifact', ArtifactModel)
        return artifact === null ? null : { kind: 'artifact', artifact }
      }
      case 'agent_computers': return { kind: 'agentComputers' }
      case 'settings': {
        const settings = field('settings', SettingsModel)
        return settings === null ? null : { kind: 'settings', settings }
      }
      case 'workspace_picture':
        return { kind: 'workspacePicture', picture: str(at(o, 'picture')) ?? null }
      case 'wiki':
        return { kind: 'wiki' }
      case 'docs':
        return { kind: 'docs' }
      case 'invites':
        return { kind: 'invites', summaryFloor: num(at(o, 'summaryFloor')) ?? null }
      case 'people':
        return { kind: 'people', people: field('people', peopleList) ?? [], former: field('former', peopleList) ?? [] }
      case 'person_picture':
        return { kind: 'personPicture', id: id(), picture: str(at(o, 'picture')) ?? null }
      case 'inbox':
        return { kind: 'inbox', inbox: field('inbox', InboxModel) }
      case 'agent_access':
        return { kind: 'agentAccess', access: AgentAccess.decode(at(o, 'access') ?? null) }
      case 'ai':
        return { kind: 'ai' }
      case 'connections':
        return { kind: 'connections' }
      case 'agent_replies': {
        const replies = field('replies', AgentReply.list)
        return replies === null ? null : { kind: 'agentReplies', conversationId: plain(at(o, 'conversationId')) ?? '', replies }
      }
      case 'agent_draft': {
        const [conversationId, replyId, draft] = [at(o, 'conversationId'), at(o, 'replyId'), at(o, 'draft')]
        if (typeof conversationId !== 'string' || typeof replyId !== 'string' || typeof draft !== 'string') return null
        return { kind: 'agentDraft', conversationId, replyId, draft }
      }
      case 'agents_paused':
        return { kind: 'agentsPaused', paused: at(o, 'paused') === true }
      default:
        return { kind: 'other', type }
    }
  },
}

/** A request going up (POST /rpc?c=<client>): { id, method, params }. */
export class Request {
  constructor(
    readonly id: number,
    readonly method: string,
    readonly params: JSON | null,
  ) {}

  get json(): JSON {
    const o: Record<string, JSON> = { id: this.id, method: this.method }
    if (this.params !== null) o.params = this.params
    return o
  }

  encode(): string {
    return encodeJSON(this.json)
  }
}
