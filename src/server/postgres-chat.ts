// The chat of an installation on PostgreSQL as the web server serves it to a signed-in page (#21): the same
// /events, /rpc and /viewing the bridge uses on SQLite (src/server/index.ts, WEB), answered from the database
// instead of the core. Nothing here reaches the SQLite core.
//
// - /events: the page's line. It opens with `hello` and the line's id, then carries each answer to the page's
//   calls and each event for its person, as `data: <Wire>`. It connects the page to ChatSessions
//   (src/core/postgres/sessions.ts), so the chat's events, handed over only once their change committed, reach
//   every page of their person connected before them. The opening is read as the line opens and is the answer
//   to the page's first `snapshot` (the bridge's first call), so the page's first answer is its opening, read
//   once. The events of changes committed meanwhile wait on the line and follow the opening, in order: none is
//   lost between the connection and the opening, and none arrives before an opening that would undo it. An
//   opening never goes out with a conversation its person lost before it was sent: taken out of a channel (at
//   the commit), the opening is read again and what the line held of that channel goes; the removal follows.
//   Closing the line disconnects the page and what it had open.
// - /rpc?c=<line>: one call of the page, `{ id, method, params }`, answered on that line. Only the person's own
//   line takes it (410 otherwise), only from this server's pages (403), up to RPC_MAX_BODY (413).
// - /viewing?c=<line>: the conversation the page has open, for ChatSessions.viewing: its person's latest page wins.
//
// A call is answered by the method registered for it: the chat's (answerRpc, src/core/postgres/server-messages.ts)
// unless another module registers more (`register`). The opening (`snapshot`) is the whole Snapshot the app reads,
// with nothing made up: the person, the people and the conversations from the database, the settings the page needs
// to open on the chat (no local setup to run), and every part PostgreSQL doesn't have yet empty. `postgres.methods`
// tells the app which methods answer, so it offers nothing else. Any other method is refused with a Refusal the
// page shows. A failure of the database is logged here and reaches the page only as a plain "try again": never
// its error, SQL, hosts or files.
//
// Its chat is built once, with the installation's agents (agentChat): the same instance answers the chat's methods,
// the agents' (postgres-agents.ts) and their replies, and its onLeave keeps the lines' openings honest. `start`
// takes back the replies a stopped server left, once, before the server listens; without an AI service people
// talk and agents don't answer.
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { agentChat } from '../core/postgres/agent-chat'
import type { AgentReplies } from '../core/postgres/agent-replies'
import type { PostgresChat } from '../core/postgres/chat'
import type { AgentService } from '../core/postgres/openai-responses'
import type { Opening } from '../core/postgres/opening'
import { Refusal } from '../core/postgres/refusal'
import type { RevocationLog } from '../core/postgres/revocations'
import { answerRpc, CHAT_METHODS } from '../core/postgres/server-messages'
import { ChatSessions, type ChatSession } from '../core/postgres/sessions'
import { AgentRefusal, type AgentLimits } from '../shared/agents'
import { AdministrationRefusal } from '../shared/administration'
import { isLang, L, lang, type Lang } from '../shared/lang'
import { paramsError } from '../shared/rpc-shapes'
import type { AgentAccess, CoreEvent, Method, Snapshot, Wire } from '../shared/rpc'
import { ENGINE_IDS, type EngineId, type EngineStatus, type Person, type PersonAccess, type Role, type Settings } from '../shared/types'
import { peopleFor } from '../core/access-policy'
import { openEventStream } from './event-stream'
import { agentRefusalText, PostgresAgentPages } from './postgres-agents'
import { BASE_HEADERS, body, sameOrigin } from './guard'

// A call's body: a message's text is at most 1 MB of characters (src/shared/rpc-shapes.ts), and nothing else
// the methods here take comes near it. Pictures and files are refused on PostgreSQL.
export const RPC_MAX_BODY = 8 * 1024 * 1024
const VIEWING_MAX_BODY = 4 * 1024
const BEAT_MS = 25_000
// How long the opening read at connection waits for the page's first `snapshot` before it is let go, and the
// events held for it go out.
const OPENING_WAIT_MS = 20_000

// One method a page may call: its answer for this person (signed in, as the database has them now), or a Refusal.
export type PostgresMethod = (call: { person: Person; params: unknown; now: number }) => Promise<unknown>

interface Line {
  person: string
  session: ChatSession
  send: (wire: Wire) => void
  end: () => void
  // The opening read as the line opened, until the page's first `snapshot` takes it (or it is let go).
  opening?: Promise<Read>
  // How many times its person lost a conversation since the line opened (the chat's onLeave, at the commit): an
  // opening read before the latest of them is read again before it goes out.
  access: number
  // How many openings are on their way to the page, and the events held until the last of them was sent.
  holding: number
  held: CoreEvent[]
}

// An opening, and the line's `access` when its read began.
interface Read {
  access: number
  value: unknown
}

// How many times an opening is read again while its person keeps losing conversations meanwhile.
const OPENING_TRIES = 5

export class PostgresChatPages {
  readonly chat: PostgresChat
  readonly sessions: ChatSessions
  readonly replies: AgentReplies
  private readonly agentPages: PostgresAgentPages
  private readonly lines = new Map<string, Line>()
  private readonly methods = new Map<Method, PostgresMethod>()
  // People removed while this server ran (closePerson): a request whose sign-in was checked just before the removal
  // committed opens no line and gets no answer. Their keys are refused at sign-in from the commit on.
  private readonly gone = new Set<string>()
  private accessRevision = 0
  private staleAgentsThrough = 0

  constructor(
    private readonly pool: Pool,
    revocations: RevocationLog,
    // agents: the AI service its agents answer through (unset: they don't), and limits for tests.
    private readonly o: { installation: { name: string }; log?: (line: string) => void; agents?: { service?: AgentService; limits?: Partial<AgentLimits> } }
  ) {
    let sessions: ChatSessions | undefined
    let agentPages: PostgresAgentPages | undefined
    const built = agentChat(pool, {
      revocations,
      // A permissions change supersedes agent details still in the chat queue, even for a page
      // that has already opened. The refresh publishes current details to each person.
      deliver: (out, batch) => {
        if (batch <= this.staleAgentsThrough) out = out.filter(({ event }) => event.type !== 'agent' && event.type !== 'agent_access')
        sessions?.deliver(out, batch)
      },
      ...(o.agents?.service ? { service: o.agents.service } : {}),
      ...(o.agents?.limits ? { limits: o.agents.limits } : {}),
      changed: (personId, conversationId) => agentPages?.changed(personId, conversationId)
    })
    this.chat = built.chat
    this.replies = built.replies
    this.agentPages = agentPages = new PostgresAgentPages(pool, { ...built, log: (what, error) => this.log(what, error) })
    this.sessions = sessions = new ChatSessions(this.chat)
    for (const method of CHAT_METHODS) this.methods.set(method, ({ person, params, now }) => answerRpc(this.chat, person, method, params, now))
    for (const [method, answer] of this.agentPages.methods()) this.methods.set(method, answer)
    this.methods.set('snapshot', async ({ person, params, now }) => this.snapshot(person, (await answerRpc(this.chat, person, 'snapshot', params, now)) as Opening))
    // Someone taken out of a conversation, from its commit on: an opening of theirs read before is read again, and
    // what their lines still hold of that conversation (queued before the commit, waiting for an opening) goes.
    // The removal itself comes after, in its own batch.
    this.chat.onLeave((personId, conversationId) => {
      for (const line of this.lines.values()) {
        if (line.person !== personId) continue
        line.access++
        line.held = line.held.filter((e) => !about(e, conversationId))
      }
    })
  }

  // Another module's method (administration, preferences): answered here from now on, and listed in the opening's
  // `postgres.methods`, so the app offers what it serves. A method is registered once; the chat's stay the chat's.
  register(method: Method, answer: PostgresMethod): void {
    if (this.methods.has(method)) throw new Error(`${method} already answers on PostgreSQL`)
    this.methods.set(method, answer)
  }

  // Once, before the server listens: replies a stopped server left with the service end as interrupted, and those
  // still waiting run.
  start(): Promise<void> {
    return this.replies.start()
  }

  // No more replies are taken, and the calls in progress end; they are taken back at the next start.
  stop(): Promise<void> {
    return this.replies.stop()
  }

  // The methods that answer, in a fixed order.
  available(): Method[] {
    return [...this.methods.keys()].sort()
  }

  handles(path: string): boolean {
    return path === '/events' || path === '/rpc' || path === '/viewing'
  }

  // A signed-in person's request to one of the paths `handles` says yes to.
  handle(req: IncomingMessage, res: ServerResponse, url: URL, person: Person): void {
    // Signed in, but asked from another site's page: a sibling subdomain shares the cookie's site.
    if (!sameOrigin(req)) return void res.writeHead(403, BASE_HEADERS).end()
    if (this.gone.has(person.id)) return void res.writeHead(401, BASE_HEADERS).end()
    if (url.pathname === '/events' && req.method === 'GET') return this.events(req, res, person)
    if (url.pathname === '/rpc' && req.method === 'POST') return this.rpc(req, res, url, person)
    if (url.pathname === '/viewing' && req.method === 'POST') return this.viewing(req, res, url, person)
    res.writeHead(405, BASE_HEADERS).end()
  }

  // Someone joined, or who may do what changed (PostgresPeople's notify, a role's change, after the commit): every
  // open page hears the people as its person may see them, and the agents as they may now see them (their
  // instructions only for whoever still manages agents), after the events it already had. A failure of the
  // database leaves the pages as they were.
  async peopleChanged(): Promise<void> {
    const revision = ++this.accessRevision
    const current = () => revision === this.accessRevision
    this.staleAgentsThrough = this.chat.posted
    // At once, before anything is read (a caller may not wait): an opening read before this change is read again
    // before it goes out, and what a line holds of agents' instructions and access goes. That opening, read again,
    // has them as they are now; the news below follows it.
    for (const line of this.lines.values()) {
      line.access++
      forgetAgentAccess(line)
    }
    try {
      const { rows } = await this.pool.query<{ id: string; name: string; role: Role; about: string; access: PersonAccess | null }>('SELECT id, name, role, about, access FROM people WHERE removed_at IS NULL ORDER BY created_at, name')
      if (!current()) return
      const everyone = rows.map((r): Person => ({ id: r.id, name: r.name, role: r.role, about: r.about, ...(r.access ? { access: r.access } : {}) }))
      for (const line of this.lines.values()) {
        const viewer = everyone.find((p) => p.id === line.person)
        if (viewer) tell(line, { type: 'people', people: peopleFor(viewer, everyone) })
      }
      await this.agentPages.refresh(everyone.filter((p) => [...this.lines.values()].some((line) => line.person === p.id)), current)
    } catch (error) {
      this.log('people', error)
    }
  }

  // An event for every open page, or only for one person's, after the events they already had: a change another
  // module committed (an invite made or taken back, a person's own settings).
  tell(event: CoreEvent, personId?: string): void {
    for (const line of this.lines.values()) if (!personId || line.person === personId) tell(line, event)
  }

  // This person's settings changed (their theme): each of their pages hears them as an opening would read them from
  // this row, the one the change wrote. Whoever calls sends them in the order the changes committed.
  sendSettings(personId: string, row: { name: string; prefs: Record<string, unknown> | null }): void {
    this.tell({ type: 'settings', settings: postgresSettings({ name: row.name, installation: this.o.installation.name, prefs: row.prefs ?? {} }) }, personId)
  }

  // Every line of this person ends now (they were removed): their pages start over, and sign-in refuses them. One
  // whose sign-in was checked before the removal committed opens nothing after this either.
  closePerson(personId: string): void {
    this.gone.add(personId)
    for (const line of [...this.lines.values()]) if (line.person === personId) line.end()
  }

  private events(req: IncomingMessage, res: ServerResponse, person: Person): void {
    // Gone while signing in was being checked: its close has passed, so nothing below would ever be undone.
    if (req.destroyed || res.destroyed || res.closed) return
    const stream = openEventStream(res, { acceptEncoding: req.headers['accept-encoding'], userAgent: req.headers['user-agent'] }, { ...BASE_HEADERS, 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' })
    const id = randomUUID()
    let closed = false
    // Nothing more once the line ended: an opening or an answer still on its way when its person was removed.
    const send = (wire: Wire): void => void (closed || stream.write(`data: ${JSON.stringify(wire)}\n\n`))
    // Connected first, then the opening read: what commits from here on is either in it or follows it.
    const session = this.sessions.connect(person, (event: CoreEvent) => tell(line, event))
    const close = (): void => {
      if (closed) return
      closed = true
      clearInterval(beat)
      clearTimeout(letGo)
      this.lines.delete(id)
      stream.end()
      // What it had open stops counting as read; its person looks at what their latest page left has open.
      this.sessions.close(session).catch((e: unknown) => this.log('viewing', e))
    }
    const line: Line = { person: person.id, session, send, end: close, access: 0, holding: 1, held: [] }
    line.opening = this.read(line, person, {})
    line.opening.catch(() => undefined)
    this.lines.set(id, line)
    stream.write(`event: hello\ndata: ${id}\n\n`)
    // A page that never asks for its opening (not the bridge): the events go out without it after a while.
    const letGo = setTimeout(() => {
      if (!line.opening) return
      line.opening = undefined
      release(line)
    }, OPENING_WAIT_MS)
    // A beat the page can hear: it tells a dead line from a quiet one.
    const beat = setInterval(() => stream.write('event: ping\ndata: \n\n'), BEAT_MS)
    req.on('close', close)
  }

  // Only the person's own line: another's id opens nothing.
  private lineOf(url: URL, person: Person): Line | undefined {
    const line = this.lines.get(url.searchParams.get('c') ?? '')
    return line?.person === person.id ? line : undefined
  }

  private rpc(req: IncomingMessage, res: ServerResponse, url: URL, person: Person): void {
    const line = this.lineOf(url, person)
    if (!line) return void res.writeHead(410, BASE_HEADERS).end()
    body(req, RPC_MAX_BODY).then(
      (text) => {
        let call: { id?: unknown; method?: unknown; params?: unknown }
        try {
          call = JSON.parse(text) as typeof call
        } catch {
          return void res.writeHead(400, BASE_HEADERS).end()
        }
        if (!call || typeof call !== 'object' || typeof call.id !== 'number' || typeof call.method !== 'string') return void res.writeHead(400, BASE_HEADERS).end()
        res.writeHead(204, BASE_HEADERS).end()
        const id = call.id
        const method = call.method
        if (method === 'snapshot') {
          // The opening read as the line opened, when it's the first and asks for nothing else; another opening
          // holds the line's events until it was sent.
          const first = line.opening
          const read = first && !paramsError('snapshot', call.params) ? first : undefined
          line.opening = undefined
          // The connection already holds one slot for its first reply, even if the params were invalid.
          if (!first) line.holding++
          return void this.sendOpening(line, person, id, call.params, read)
        }
        void this.answer(person, method, call.params).then(
          (result) => line.send({ id, result }),
          (error: unknown) => line.send({ id, error: this.said(method, error) })
        )
      },
      () => {
        // Past the limit, the rest isn't read: the 413 goes out and the connection closes.
        res.once('finish', () => req.destroy())
        if (!res.headersSent) res.writeHead(413, { ...BASE_HEADERS, connection: 'close' }).end()
      }
    )
  }

  private viewing(req: IncomingMessage, res: ServerResponse, url: URL, person: Person): void {
    const line = this.lineOf(url, person)
    if (!line) return void res.writeHead(410, BASE_HEADERS).end()
    body(req, VIEWING_MAX_BODY).then(
      async (text) => {
        let conversationId: unknown
        try {
          conversationId = (JSON.parse(text) as { conversationId?: unknown } | null)?.conversationId
        } catch {
          return void res.writeHead(400, BASE_HEADERS).end()
        }
        try {
          await this.sessions.viewing(line.session, typeof conversationId === 'string' ? conversationId : null)
          res.writeHead(204, BASE_HEADERS).end()
        } catch (error) {
          // The page closed meanwhile: nothing to say. The database failed: the page keeps what it had open.
          if (!this.lines.has(url.searchParams.get('c') ?? '')) return void res.writeHead(410, BASE_HEADERS).end()
          this.log('viewing', error)
          res.writeHead(503, { ...BASE_HEADERS, 'retry-after': '5' }).end()
        }
      },
      () => {
        res.once('finish', () => req.destroy())
        if (!res.headersSent) res.writeHead(413, { ...BASE_HEADERS, connection: 'close' }).end()
      }
    )
  }

  // An opening for this line, with the line's `access` when its read began.
  private async read(line: Line, person: Person, params: unknown): Promise<Read> {
    const access = line.access
    return { access, value: await this.answer(person, 'snapshot', params) }
  }

  // Sends the page an opening read after the last change that took anything away from its person: one read before
  // (the line's, read as it opened, or one overtaken during its read) is read again. Checked as it is sent, in the
  // same step, so no change can come between. Then the events held for it follow.
  private async sendOpening(line: Line, person: Person, id: number, params: unknown, read?: Promise<Read>): Promise<void> {
    try {
      // One that failed (the database was down a moment) is read again now.
      let got = read ? await read.catch(() => undefined) : undefined
      for (let tries = 0; ; tries++) {
        if (got && got.access === line.access) return line.send({ id, result: got.value })
        if (tries >= OPENING_TRIES) throw new Error('The opening kept changing while it was read')
        got = await this.read(line, person, params)
      }
    } catch (error) {
      line.send({ id, error: this.said('snapshot', error) })
    } finally {
      release(line)
    }
  }

  private answer(person: Person, method: string, params: unknown): Promise<unknown> {
    const answer = this.methods.get(method as Method)
    if (!answer) return Promise.reject(new Refusal(`${method} is not available on PostgreSQL yet`))
    // A method that throws before its first await still answers the page.
    return Promise.resolve().then(() => answer({ person, params, now: Date.now() }))
  }

  // What a page hears of a call that failed: a refusal's own words; anything else, logged, as a plain "try again".
  private said(method: string, error: unknown): string {
    // A permission the database refused (post, create_channels) is said too: its words are the catalog's.
    if (error instanceof Refusal || error instanceof AdministrationRefusal) return error.message
    if (error instanceof AgentRefusal) return agentRefusalText(error)
    this.log(method, error)
    return L('server.postgresChat.couldntAnswerTryAgain')
  }

  // What failed, by its kind and code only (a database's SQLSTATE, a system's errno): an error's own words can
  // carry SQL, values, hosts or paths, and logs get kept and shared.
  private log(what: string, error: unknown): void {
    const kind = error instanceof Error ? error.name.replace(/[^\w]/g, '').slice(0, 40) : typeof error
    const code = (error as { code?: unknown } | null)?.code
    const line = `[server] postgres ${what.replace(/[^\w-]/g, '').slice(0, 40)} failed: ${kind}${typeof code === 'string' && /^[A-Z0-9_]{1,24}$/.test(code) ? ` ${code}` : ''}`
    if (this.o.log) this.o.log(line)
    else console.error(line)
  }

  // The whole opening the app reads, for this person.
  private async snapshot(person: Person, opening: Opening): Promise<Snapshot> {
    const prefs = (await this.pool.query<{ prefs: Record<string, unknown> | null }>('SELECT prefs FROM people WHERE id = $1', [person.id])).rows[0]?.prefs ?? {}
    const me = opening.people.find((p) => p.id === opening.you)
    const agents = await this.agentPages.access(person, opening.agentService)
    return postgresSnapshot(opening, { name: me?.name ?? person.name, installation: this.o.installation.name, prefs, methods: this.available(), agents })
  }
}

// Whether an event is about this conversation: a message there, or the conversation itself (not its removal).
const about = (e: CoreEvent, conversationId: string): boolean =>
  (e.type === 'message' && e.message.conversationId === conversationId) || (e.type === 'conversation' && e.conversation.id === conversationId) || (e.type === 'agent_replies' && e.conversationId === conversationId)

// What reaches a line, after the opening it waits for. News that its person no longer manages agents comes after
// everything queued before it: what the line still holds of their instructions, from before, goes with it.
function tell(line: Line, event: CoreEvent): void {
  if (event.type === 'agent_access' && !event.access.manage) forgetAgentAccess(line)
  if (line.holding) line.held.push(event)
  else line.send({ event })
}

// Held events that say what an agent's instructions are, or whether the person manages agents: an opening read
// again, or the news that follows, says it as it is now.
function forgetAgentAccess(line: Line): void {
  if (line.held.length) line.held = line.held.filter((e) => !(e.type === 'agent' && e.agent.instructions) && e.type !== 'agent_access')
}

// An opening went out (or was let go): once none is on its way, the events held for them follow, in order.
function release(line: Line): void {
  if (--line.holding > 0) return
  line.holding = 0
  const held = line.held.splice(0)
  for (const event of held) line.send({ event })
}

// No harness runs on PostgreSQL yet: each one, as off and not there, never as signed in.
const noEngines = (): Record<EngineId, EngineStatus> => Object.fromEntries(ENGINE_IDS.map((e) => [e, { installed: false, loggedIn: false, off: true }])) as Record<EngineId, EngineStatus>

// The settings a page opens with: the chat at once (Completo, the introduction done), named after the person and
// the installation, in the person's own language and theme when they chose one.
export function postgresSettings(o: { name: string; installation: string; prefs: Record<string, unknown> }): Settings {
  const language: Lang = isLang(o.prefs['language']) ? o.prefs['language'] : lang()
  const theme = o.prefs['theme'] === 'light' || o.prefs['theme'] === 'dark' ? o.prefs['theme'] : 'system'
  return {
    workspaceName: o.name,
    workspaceLabel: o.installation,
    context: '',
    engines: noEngines(),
    routerModel: '',
    memoryModel: '',
    memoryLearning: 'off',
    defaultLimit: 0,
    approvalTtlHours: 24,
    theme,
    language,
    viewMode: 'completo',
    onboarding: { done: true }
  }
}

// The opening as the app's Snapshot: the chat's parts as PostgreSQL has them, and every other part empty. The
// settings open the chat at once (Completo, the introduction done), named after the person and the installation,
// in the person's own language and theme when they chose one.
export function postgresSnapshot(opening: Opening, o: { name: string; installation: string; prefs: Record<string, unknown>; methods: Method[]; agents?: AgentAccess }): Snapshot {
  return {
    settings: postgresSettings(o),
    // The agents this person sees, as the chat read them: their instructions only for whoever manages agents.
    agents: opening.agents,
    conversations: opening.conversations,
    messages: opening.messages,
    ...(opening.since ? { since: opening.since } : {}),
    connectors: [],
    approvals: [],
    memories: [],
    artifacts: [],
    miniApps: [],
    computers: [],
    browsers: [],
    routines: [],
    skills: [],
    platform: 'linux',
    packaged: true,
    isolatedComputers: false,
    people: opening.people,
    you: opening.you,
    inbox: { approvals: [], questions: [] },
    delegations: [],
    leaves: [],
    postgres: { methods: o.methods, ...(o.agents ? { agents: o.agents } : {}) }
  }
}
