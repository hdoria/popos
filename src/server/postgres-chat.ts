// The chat of an installation on PostgreSQL as the web server serves it to a signed-in page (#21): the same
// /events, /rpc and /viewing the bridge uses on SQLite (src/server/index.ts, WEB), answered from the database
// instead of the core. Nothing here reaches the SQLite core.
//
// - /events: the page's line. It opens with `hello` and the line's id, then carries each answer to the page's
//   calls and each event for its person, as `data: <Wire>`. It connects the page to ChatSessions
//   (src/core/postgres/sessions.ts), so the chat's events, handed over only once their change committed, reach
//   every page of their person connected before them. Read the opening when the bridge asks for its first
//   snapshot: permissions may have changed since hello. Events wait on the line and follow it in order: none is
//   lost between the connection and the opening, and none arrives before an opening that would undo it. An
//   opening never goes out with a conversation its person lost before it was sent: taken out of a channel (at
//   the commit), the opening is read again and what the line held of that channel goes; the removal follows.
//   Closing the line disconnects the page and what it had open.
// - /rpc?c=<line>: one call of the page, `{ id, method, params }`, answered on that line. Only the person's own
//   line takes it (410 otherwise), only from this server's pages (403), up to what the call may carry (413, rpc-body.ts).
// - /viewing?c=<line>: the conversation the page has open, for ChatSessions.viewing: its person's latest page wins. Or
//   that the page went out of sight (`hidden`), when it has none. `word` counts what a page said: two of its requests
//   may arrive in the other order, and the older one no longer counts.
// - /artifact/<id>/<name>: a picture or a file a person attached, for whoever reads its message now
//   (postgres-attachments.ts).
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
import { documentReader, linkReader, readersWaitOn, serverReadings } from './document-reader'
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Pool } from 'pg'
import { paramsError } from '../shared/rpc-shapes'
import { expireQuestions } from '../core/postgres/agent-questions'
import { dismissJoinedNotice, inboxFor } from '../core/postgres/inbox'
import { readNotices } from '../core/postgres/notices-to-read'
import { agentChat } from '../core/postgres/agent-chat'
import type { AgentReplies } from '../core/postgres/agent-replies'
import type { PostgresChat, PostgresChatOptions } from '../core/postgres/chat'
import type { AiSource } from '../core/postgres/ai-services'
import type { PostgresComputers } from '../core/postgres/computers'
import type { PostgresConnectors } from '../core/postgres/connectors'
import type { ToolApprovals } from '../core/postgres/tool-approvals'
import type { PostgresWebSearch } from '../core/postgres/web-search'
import type { ReadPage } from '../core/postgres/web-use'
import { firstSetup } from '../core/postgres/first-setup'
import { type FormerName, formerNames } from '../core/postgres/former-names'
import { pruneMade } from '../core/postgres/made-once'
import { pruneReceipts } from '../core/postgres/message-store'
import { readProfiles, type Opening } from '../core/postgres/opening'
import type { Stopped } from '../core/postgres/person-suspension'
import { readersOfTeams } from '../core/postgres/teams'
import { transaction } from '../core/postgres/transaction'
import { Refusal } from '../core/postgres/refusal'
import type { RevocationLog } from '../core/postgres/revocations'
import { answerRpc, CHAT_METHODS } from '../core/postgres/server-messages'
import { ChatSessions, type ChatSession } from '../core/postgres/sessions'
import { AgentRefusal, type AgentLimits } from '../shared/agents'
import { guestOf } from '../shared/arrival'
import { AdministrationRefusal } from '../shared/administration'
import { isLang, L, lang, type Lang } from '../shared/lang'
import { isPersonalFold } from '../shared/people-view'
import { isPersonPictureContent } from '../shared/person-picture'
import { isSkin } from '../shared/skins'
import { FAILED } from '../shared/rpc'
import type { AgentAccess, CoreEvent, Method, Params, Snapshot, Wire } from '../shared/rpc'
import { ENGINE_IDS, type EngineId, type EngineStatus, type Person, type Settings } from '../shared/types'
import { isPage, openEventStream } from './event-stream'
import { serveAgentDrafts } from './postgres-agent-drafts'
import { serveAgentTransfer } from './postgres-agent-transfer'
import { agentRefusalText, PostgresAgentPages } from './postgres-agents'
import { BASE_HEADERS, body, sameOrigin } from './guard'
import { serveSkills } from './postgres-skills'
import { serveReports } from './postgres-reports'
import { RoutineClock, serveRoutines } from './postgres-routines'
import { restricted, seesAgent } from '../shared/access'
import { isDocumentPath, serveDocument, serveDocuments } from './postgres-documents'
import { isAttachmentPath, serveAttachment } from './postgres-attachments'
import { letOn, mayOpen, mayRead, OPENING_ROOM, stallFor, whenLess } from './opening-room'
import type { Room } from './opening-room'
import { turns } from './opening-turns'
import type { Turns } from './opening-turns'
import { RPC_TEXT_BODY, rpcBodyLimit } from './rpc-body'
import { refuseTooLarge } from './too-large'

const VIEWING_MAX_BODY = 4 * 1024
const BEAT_MS = 25_000
// How long to hold events for a page that never asks for the first snapshot.
const OPENING_WAIT_MS = 20_000

// One method a page may call: its answer for this person (signed in, as the database has them now), or a Refusal.
// `device`: the device the page signed in with (src/core/postgres/devices.ts deviceIdOf), when the server said it.
// `stopped`: aborted when the server stops. A method that may take long lets go then of what it has not begun to save.
export type PostgresMethod = (call: { person: Person; params: unknown; now: number; device?: string; stopped?: AbortSignal }) => Promise<unknown>

interface Line {
  person: string
  // The device it signed in with, when the server said it, and whether that device was disconnected since: a
  // disconnected device's line hears nothing more, and ends once the answer on its way went out (closeDevice).
  device?: string
  muted: boolean
  session: ChatSession
  // `ready`: told once, when the answer is ready to leave or the line closed before that (event-stream.ts).
  send: (wire: Wire, ready?: () => void) => void
  reopen: () => void
  end: () => void
  waiting: boolean
  // The latest word its page said on /viewing.
  word: number
  // How many times its person lost a conversation since the line opened (the chat's onLeave, at the commit): an
  // opening read before the latest of them is read again before it goes out.
  access: number
  // How many openings are on their way to the page, and the events held until the last of them was sent.
  holding: number
  held: CoreEvent[]
  // The one opening of this line: the call whose opening waits for its turn, whether one is being read now, and the
  // call that came while it was and is read after it. A line never has two in line, nor two being read.
  asking?: Asked
  reading: boolean
  next?: Asked
  // Whether the line ended.
  ended: boolean
  // The bytes it has ready and not yet sent, how many of its calls run, and those that wait for some of it to leave
  // (opening-room.ts: whenLess). `open`: whether its socket is.
  unsent: () => number
  running: number
  less: (() => void)[]
  lessBytes: number
  open: () => boolean
  // Whether a phone app reads it, not a page.
  phone: boolean
  // Who its page was last told has no access any more, by id (former-names.ts).
  former: string
  // Whether its page was last told its person manages agents.
  manages: boolean
}

// A page's call for its opening.
interface Asked {
  // When it came.
  at: number
  id: number
  params: unknown
}

// A call replaced by a newer one on its line: answered at once with a plain "try again", and no longer one the line's
// events wait for. The newer call still is, so nothing is let go here.
const turnAway = (line: Line, call: Asked): void => {
  if (!line.muted) {
    line.send({ id: call.id, error: L('server.postgresChat.couldntAnswerTryAgain') })
  }
  line.holding -= 1
}

// What a call is answered, unless its line was muted meanwhile. `done`: told once, when the answer is counted in the
// line's unsent bytes, or at once when it never will be.
const reply = (line: Line, wire: Wire, done: () => void, thoughMuted = false): void => {
  if (line.muted && !thoughMuted) {
    done()
    return
  }
  line.send(wire, done)
}

// Whether a call was turned down, rather than failed: asking again changes nothing. A permission the database refused
// (post, create_channels) is one too: its words are the catalog's.
const isRefusal = (error: unknown): error is Refusal | AdministrationRefusal | AgentRefusal =>
  error instanceof Refusal || error instanceof AdministrationRefusal || error instanceof AgentRefusal

// Which refusal it was, when it says, or that it wasn't one.
const codeOf = (error: unknown): { code?: string } => {
  if (!isRefusal(error)) {
    return { code: FAILED }
  }
  return (error instanceof Refusal || error instanceof AgentRefusal) && error.code ? { code: error.code } : {}
}

// Calls that end a session or a device: they run whatever their line holds.
const NEVER_WAITS = new Set(['leave', 'removeDevice'])

// An opening, and the line's `access` when its read began.
interface Read {
  access: number
  value: unknown
}

// Calls that change which agents are active or in test, which channels are open or a member's own channels and agents:
// with them, what a team gives and what each person sees, which their pages read again on the 'people' event.
// Restoring a channel isn't one: only a closed channel is ever set aside, and no team gives those.
const CHANGES_WHO_SEES: ReadonlySet<string> = new Set<Method>(['archiveAgent', 'deleteAgent', 'releaseAgent', 'createChannel', 'importAgentFile', 'setChannelPeople', 'deleteConversation'])

// After these an agent answers nobody, or fewer people: whoever is in a call with it may have to leave.
const SILENCES_AGENTS: ReadonlySet<string> = new Set<Method>(['archiveAgent', 'deleteAgent', 'pauseAgents'])

// Of CHANGES_WHO_SEES, the ones that add to the caller's own selection. From whoever sees everything they change nothing a page shows.
const ADDS_TO_OWN: ReadonlySet<string> = new Set<Method>(['createChannel', 'importAgentFile'])

// Whose own access a call changed, for their page says who sees each agent, themself among them: an import adds to the
// caller's, and a release gives the agent back to whoever imported it and no longer manages agents.
function ownAccess(method: string, person: Person, params: unknown): ((viewer: Person) => boolean) | undefined {
  if (method === 'importAgentFile') {
    return (viewer) => viewer.id === person.id
  }
  if (method !== 'releaseAgent' || typeof params !== 'object' || params === null || !('id' in params)) {
    return undefined
  }
  const { id } = params
  return (viewer) => typeof id === 'string' && restricted(viewer) && seesAgent(viewer, [], id)
}

// Calls after which someone may read what a person without access left there, and so need their name.
const SHOWS_OTHERS: ReadonlySet<string> = new Set<Method>(['setChannelPeople', 'docFolderSave', 'docFolderRemove', 'docMove'])

// How many times an opening is read again while its person keeps losing conversations meanwhile.
const OPENING_TRIES = 5

// How many openings are read at a time, for the whole server. One opening holds everything its person may read in
// memory while it is read, written out and compressed, so the memory the server needs grows with how many are read
// together. Two keep it within the default container when many pages open together (a restart, a network that came
// back); the rest wait their turn, one person after another (opening-turns.ts, docs/server.md).
const OPENINGS_AT_ONCE = 2
// How long one opening may keep its turn. Past it the turn goes to the next one and the late opening still arrives
// if it can: a read the database never answers must not stop everyone else. About as long as a page waits for an
// opening on its way: it starts over at its third beat, 50 to 75 s later.
const OPENING_TURN_MS = 60_000
// How long a phone app's opening may wait for its turn before its line is ended. The app gives up on any call after
// 60 s, does not know `wait`, and an app that already had conversations would go on without asking again: it would miss
// what was said meanwhile. A line that ends makes every version of it come back and ask, and its person keeps their
// place. The rest of the 60 s is for the opening to be read and to arrive.
const PHONE_WAIT_MS = 40_000
// How long a line whose calls still run is kept when the server stops: what is cut short is answered in far less. A
// call that goes on after it is waited for, and its page hears nothing more.
const LAST_ANSWERS_MS = 2000

export class PostgresChatPages {
  // Cap file parsing across documents and wiki uploads together.
  readonly extractDocument = documentReader()
  private readonly skills: ReturnType<typeof serveSkills>
  private readonly routines: ReturnType<typeof serveRoutines>
  private readonly clock: RoutineClock
  private readonly documents: ReturnType<typeof serveDocuments>
  readonly chat: PostgresChat
  readonly sessions: ChatSessions
  readonly replies: AgentReplies
  readonly tools: ToolApprovals
  private readonly agentPages: PostgresAgentPages
  private readonly stopped = new AbortController()
  private readonly active = new Set<Promise<unknown>>()
  private readonly lines = new Map<string, Line>()
  private readonly openings: Turns
  // The bytes lines have ready and not yet sent (outbox.ts), all together and for each person with any: fewer of
  // them may let the next opening start.
  private unsent = 0
  private readonly unsentOf = new Map<string, number>()
  // How many of them there may be before an opening waits, and how long a line may keep some (opening-room.ts).
  private readonly room: Room
  // Takes back what this server's page and file readers wait on.
  private readonly readersFree: () => void
  private readonly methods = new Map<Method, PostgresMethod>()
  // People removed or suspended while this server ran (closePerson): a request whose sign-in was checked just before the removal
  // committed opens no line and gets no answer. Their keys are refused at sign-in from the commit on.
  private readonly gone = new Set<string>()
  // Devices their person disconnected while this server ran (closeDevice), the same way: their keys are refused at
  // sign-in from the commit on.
  private readonly goneDevices = new Set<string>()
  // Told after each commit that may have taken someone's access away (onAccess).
  private readonly watching = new Set<() => void>()
  // Told of each conversation where a reply was queued, began or ended (onReplies).
  private readonly followingReplies = new Set<(conversationId: string) => void>()
  private agentVoice = false
  private accessRevision = 0
  // The latest news of access and of teams on their way out, so the older of the two never arrives last.
  private accessNews: Promise<void> = Promise.resolve()
  private teamNews: Promise<void> = Promise.resolve()
  private readonly pictureReads = new Map<string, object>()
  private picturesDuringRoster?: Map<string, string | null>
  private staleAgentsThrough = 0

  constructor(
    private readonly pool: Pool,
    revocations: RevocationLog,
    // arrived: hears of each message once written (push.ts). agents: the AI service its agents answer through (unset:
    // they don't), and limits for tests.
    private readonly o: { installation: { name: string }; arrived?: PostgresChatOptions['arrived']; log?: (line: string) => void; agents?: { service?: AiSource; limits?: Partial<AgentLimits>; connectors?: PostgresConnectors; computers?: PostgresComputers; readPage?: ReadPage; search?: PostgresWebSearch }; openings?: { atOnce?: number; turnMs?: number; beatMs?: number; phoneWaitMs?: number; room?: Partial<Room> } }
  ) {
    this.room = { ...OPENING_ROOM, ...o.openings?.room }
    this.openings = turns(o.openings?.atOnce ?? OPENINGS_AT_ONCE, (who) => mayOpen(this.unsent, this.unsentOf.get(who) ?? 0, this.room))
    // A page or file is read in a process of its own that takes memory nothing here counts, so on the server a
    // reading takes a turn like an opening, one reading at a time, and starts only while little is unsent. A page is
    // downloaded before its turn, so a slow site holds up no file and no opening.
    this.readersFree = readersWaitOn(
      serverReadings(this.openings, { downloads: turns(this.room.downloadsAtOnce), room: (alone) => mayRead(this.unsentOf.values(), alone, this.room), turnMs: OPENING_TURN_MS, waitMs: this.room.readerWaitMs })
    )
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
      ...(o.arrived ? { arrived: o.arrived } : {}),
      ...(o.agents?.service ? { service: o.agents.service } : {}),
      ...(o.agents?.limits ? { limits: o.agents.limits } : {}),
      ...(o.agents?.connectors ? { connectors: o.agents.connectors } : {}),
      ...(o.agents?.computers ? { computers: o.agents.computers } : {}),
      // A reader of its own: the wiki's links and the pages agents open don't wait for each other.
      readPage: o.agents?.readPage ?? linkReader(),
      search: o.agents?.search,
      receiptFailed: (e) => this.log('reply-receipt', e),
      fileFailed: (e) => {
        this.log('made-file', e)
      },
      actionFailed: (e) => {
        this.log('service-action', e)
      },
      changed: (personId, conversationId) => {
        agentPages?.changed(personId, conversationId)
        for (const told of this.followingReplies) {
          told(conversationId)
        }
      },
      wikiChanged: () => {
        this.tell({ type: 'wiki' })
      },
      documentsChanged: (personIds) => {
        for (const id of personIds) {
          this.tell({ type: 'docs' }, id)
        }
      }
    })
    this.chat = built.chat
    serveReports(this, pool)
    this.skills = serveSkills(this, pool)
    serveAgentDrafts(this, pool, o.agents?.service)
    serveAgentTransfer(this, pool, built.agents)
    this.routines = serveRoutines(this, pool)
    this.clock = new RoutineClock(this, pool, (e) => this.log('routine-clock', e))
    this.documents = serveDocuments(this, pool, {
      cardGone: (personId, conversationId) => agentPages?.changed(personId, conversationId),
      extract: this.extractDocument,
      service: o.agents?.service
    })
    this.replies = built.replies
    this.tools = built.tools
    this.agentPages = agentPages = new PostgresAgentPages(pool, { ...built, reopen: (id) => this.reopenPerson(id), manages: (id) => { this.reopenPerson(id, true) }, tell: (event) => { this.tell(event) }, log: (what, error) => this.log(what, error) })
    this.sessions = sessions = new ChatSessions(this.chat)
    for (const method of CHAT_METHODS) this.methods.set(method, ({ person, params, now }) => answerRpc(this.chat, person, method, params, now))
    for (const [method, answer] of this.agentPages.methods()) this.methods.set(method, answer)
    this.methods.set('inbox', async ({ person, params, now }) => {
      const wrong = paramsError('inbox', params)
      if (wrong) throw new Refusal(wrong)
      return inboxFor(pool, this.documents, person.id, now)
    })
    this.methods.set('joinedNoticeSeen', async ({ person, params, now }) => {
      const wrong = paramsError('joinedNoticeSeen', params)
      if (wrong) throw new Refusal(wrong)
      if (await dismissJoinedNotice(pool, person.id, (params as Params<'joinedNoticeSeen'>).personId, now)) {
        this.tell({ type: 'inbox' }, person.id)
      }
    })
    this.methods.set('readNotices', async ({ person, params, now }) => {
      const wrong = paramsError('readNotices', params)
      if (wrong !== undefined) {
        throw new Refusal(wrong)
      }
      if (await readNotices(pool, person.id, params, now)) {
        this.tell({ type: 'inbox' }, person.id)
      }
    })
    this.methods.set('snapshot', async ({ person, params, now }) => this.snapshot(person, (await answerRpc(this.chat, person, 'snapshot', params, now)) as Opening))
    // Someone taken out of a conversation, from its commit on: an opening of theirs read before is read again, and
    // what their lines still hold of that conversation (queued before the commit, waiting for an opening) goes.
    // The removal itself comes after, in its own batch.
    this.chat.onLeave((personId, conversationId) => {
      this.accessMoved()
      this.agentPages.forget(personId, conversationId)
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

  // `fn` hears, at once, that who may be where or do what may have changed: someone taken out of a conversation, a
  // change of teams, roles or people, a removal, a suspension or a disconnected device. It asks the database what.
  onAccess(fn: () => void): void {
    this.watching.add(fn)
  }

  onReplies(fn: (conversationId: string) => void): void {
    this.followingReplies.add(fn)
  }

  private accessMoved(): void {
    for (const told of this.watching) {
      told()
    }
  }

  // Once, before the server listens: replies a stopped server left with the service end as interrupted, and those
  // still waiting run.
  private sweep?: NodeJS.Timeout
  private pruning?: NodeJS.Timeout

  async start(): Promise<void> {
    await expireQuestions(this.pool, Date.now())
    await this.forgetOldSends()
    await this.tools.start()
    await this.replies.start()
    if (this.replies.service() === 'available') this.clock.start()
    this.sweep = setInterval(() => {
      void expireQuestions(this.pool, Date.now()).catch((e) => this.log('question-expiry', e))
      void this.expireProposals()
    }, 60_000)
    this.sweep.unref()
    this.pruning = setInterval(() => {
      void this.forgetOldSends()
    }, 86_400_000)
    this.pruning.unref()
  }

  // A cleanup that fails is tried again the next day, and never keeps the server from starting.
  private async forgetOldSends(): Promise<void> {
    try {
      await pruneReceipts(this.pool, Date.now())
      await pruneMade(this.pool, Date.now())
    } catch (error) {
      this.log('receipt-expiry', error)
    }
  }

  // An AI provider was connected, checked or removed, or the default changed. Agents may answer now where nothing did:
  // the routines start, and every page reads whether agents answer again.
  aiChanged(): void {
    if (this.replies.service() === 'available') {
      this.clock.start()
    }
    this.tell({ type: 'ai' })
    void this.peopleChanged()
  }

  // What a call outside an agent's answer spent could not be kept. The answer went on.
  aiUsageFailed(error: unknown): void {
    this.log('ai-usage', error)
  }

  // A service agents may use was connected, changed or removed, or its sign-in ended.
  connectionsChanged(): void {
    this.tell({ type: 'connections' })
  }

  // A runner came, went or changed, or which agents use one.
  computersChanged(): void {
    this.tell({ type: 'agent_computers' })
  }

  // One that fails is tried again a minute later. A proposal past its time reads as expired meanwhile.
  private async expireProposals(): Promise<void> {
    try {
      await this.tools.expire(Date.now())
    } catch (error) {
      this.log('proposal-expiry', error)
    }
  }

  // No more replies are taken, and the calls in progress end; they are taken back at the next start.
  async stop(): Promise<void> {
    this.stopped.abort()
    this.readersFree()
    clearInterval(this.sweep)
    clearInterval(this.pruning)
    for (const line of this.lines.values()) {
      // The answer of a call that runs still goes out, as of a link just cut short (`answered`).
      if (line.running === 0) {
        line.end()
      } else {
        setTimeout(line.end, LAST_ANSWERS_MS).unref()
      }
    }
    await Promise.all([this.clock.stop(), this.replies.stop(), this.tools.stop(), Promise.allSettled(this.active)])
  }

  private get stopping(): boolean {
    return this.stopped.signal.aborted
  }

  // A line's call was answered. The last one of a server that stops ends the line.
  private answered(line: Line): void {
    if (this.stopping && line.running === 0) {
      line.end()
    }
  }

  // Agents have a voice in calls here (docs/adr/0019): every opening from now on says so.
  offerAgentVoice(): void {
    this.agentVoice = true
  }

  // The methods that answer, in a fixed order.
  available(): Method[] {
    return [...this.methods.keys()].sort()
  }

  handles(path: string): boolean {
    return path === '/events' || path === '/rpc' || path === '/viewing' || isAttachmentPath(path) || isDocumentPath(path)
  }

  // A signed-in person's request to one of the paths `handles` says yes to. `device`: the device its key is
  // (deviceIdOf), so a line knows it and ends when that device is disconnected.
  handle(req: IncomingMessage, res: ServerResponse, url: URL, person: Person, device?: string): void {
    // Signed in, but asked from another site's page: a sibling subdomain shares the cookie's site.
    if (!sameOrigin(req)) return void res.writeHead(403, BASE_HEADERS).end()
    const still = (): boolean => !this.gone.has(person.id) && (device === undefined || !this.goneDevices.has(device))
    if (!still()) return void res.writeHead(401, BASE_HEADERS).end()
    const events = url.pathname === '/events' && req.method === 'GET'
    if (this.stopping) {
      // Authentication may have started before server.close(). A non-200
      // ends EventSource permanently. Send a retry hint without opening a session.
      if (events) return void res.writeHead(200, { ...BASE_HEADERS, connection: 'close', 'content-type': 'text/event-stream', 'cache-control': 'no-store' }).end('retry: 1000\n\n')
      return void res.writeHead(503, { ...BASE_HEADERS, connection: 'close' }).end()
    }
    if (events) return this.events(req, res, person, device)
    if (url.pathname === '/rpc' && req.method === 'POST') return this.rpc(req, res, url, person, device)
    if (url.pathname === '/viewing' && req.method === 'POST') return this.viewing(req, res, url, person, device)
    if (isDocumentPath(url.pathname)) return serveDocument(this.documents, req, res, url, person, still, (error) => this.log('document', error))
    if (isAttachmentPath(url.pathname)) return serveAttachment(this.chat, req, res, url, person, still, (error) => this.log('attachment', error))
    res.writeHead(405, BASE_HEADERS).end()
  }

  // Someone joined, or who may do what changed (PostgresPeople's notify, a role's change, after the commit): every
  // open page hears the people as its person may see them, and the agents as they may now see them (their
  // instructions only for whoever still manages agents). If the refresh fails, withdraw management until
  // a fresh opening or another refresh confirms access.
  peopleChanged(): Promise<void> {
    this.accessMoved()
    return (this.accessNews = this.tellAccess())
  }

  private async tellAccess(): Promise<void> {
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
      const { everyone, formerFor, rosterFor } = await this.readRoster()
      if (!current()) return
      for (const line of this.lines.values()) {
        const viewer = everyone.find((p) => p.id === line.person)
        if (viewer) tellPeople(line, rosterFor(viewer), formerFor(viewer))
      }
      await this.agentPages.refresh(everyone.filter((p) => [...this.lines.values()].some((line) => line.person === p.id)), current)
    } catch (error) {
      if (current()) this.tell({ type: 'agent_access', access: { service: this.replies.service(), manage: false } })
      this.log('people', error)
    }
  }

  // What teams give changed with an agent or a channel, and nobody's rights did: only the pages of whoever reads teams
  // hear the people again. Everyone else hears of the agent or the channel itself, when they see it, and the people only
  // when it shows them something of someone who no longer has access. `toReaders`: false when nothing teams give changed.
  // `own`: whose own access changed, whose pages hear it too.
  private teamsChanged(toReaders = true, own?: (viewer: Person) => boolean): Promise<void> {
    return (this.teamNews = this.teamNews.then(async () => {
      // After any news of access under way, which may have read before this change.
      for (let news; news !== this.accessNews; ) await (news = this.accessNews)
      const revision = this.accessRevision
      // The roster last: only while it is read does it take in a picture changed meanwhile.
      const readers = toReaders ? await readersOfTeams(this.pool) : new Set<string>()
      const { everyone, formerFor, rosterFor } = await this.readRoster()
      if (revision !== this.accessRevision) return // the news of access that began meanwhile read later than this
      for (const line of this.lines.values()) {
        const viewer = everyone.find((p) => p.id === line.person)
        if (!viewer) continue
        const former = formerFor(viewer)
        if (readers.has(line.person) || own?.(viewer) === true || idsOf(former) !== line.former) tellPeople(line, rosterFor(viewer), former)
      }
    }).catch((error: unknown) => this.log('people', error)))
  }

  // The people, and who no longer has access for each of the people with a page open. Someone
  // suspended or reactivated between the two reads is told right by the news of that change, which comes after.
  private async readRoster(): Promise<Awaited<ReturnType<typeof readProfiles>> & { formerFor: (viewer: Person) => FormerName[] }> {
    const changed = this.picturesDuringRoster = new Map<string, string | null>()
    try {
      const profiles = await readProfiles(this.pool)
      const { everyone } = profiles
      const open = new Set([...this.lines.values()].map((line) => line.person))
      const ownerId = everyone.find((p) => p.role === 'owner')?.id ?? ''
      const formerFor = await transaction(this.pool, (c) => formerNames(c, everyone.filter((p) => open.has(p.id)), ownerId), 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      const read = { ...profiles, formerFor }
      // A picture event may have reached the page while this older roster was being read.
      for (const p of read.roster) {
        const picture = changed.get(p.id)
        if (picture === null) delete p.picture
        else if (picture !== undefined) p.picture = picture
      }
      return read
    } finally {
      if (this.picturesDuringRoster === changed) delete this.picturesDuringRoster
    }
  }

  // All current members appear in every roster. A photo has no effect on permissions.
  // Read after commit so two saves that return out of order cannot restore an old picture.
  async pictureChanged(id: string): Promise<void> {
    const read = {}
    this.pictureReads.set(id, read)
    try {
      const { rows } = await this.pool.query<{ picture: string | null }>('SELECT picture FROM people WHERE id = $1 AND active', [id])
      if (!rows[0] || this.pictureReads.get(id) !== read || this.gone.has(id)) return
      const { picture } = rows[0]
      this.picturesDuringRoster?.set(id, picture)
      this.tell({ type: 'person_picture', id, picture })
    } catch (error) {
      this.log('people', error)
    } finally {
      if (this.pictureReads.get(id) === read) this.pictureReads.delete(id)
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

  // Gaining or losing conversations invalidates the whole snapshot, including
  // held events. Reconnect every tab with its existing device key. `regained`: only the
  // tabs that don't know yet their person manages agents, whose DMs with agents in test come back.
  // One still opening stays: tellAccess has its opening read after the change.
  reopenPerson(personId: string, regained = false): void {
    for (const line of [...this.lines.values()]) {
      if (line.person === personId && !(regained && (line.manages || line.holding > 0))) line.reopen()
    }
  }

  // Every line of this person ends now (they were removed or suspended): their pages start over, and sign-in refuses
  // them. One whose sign-in was checked before that committed opens nothing after this either. `stopped`: the calls made
  // for them end too, and nothing asked with one of these devices is answered any more, even once a suspended account is
  // open again.
  closePerson(personId: string, { leaving = false, stopped }: { leaving?: boolean | undefined; stopped?: Stopped | undefined } = {}): void {
    for (const device of stopped?.devices ?? []) this.goneDevices.add(device)
    this.gone.add(personId)
    this.accessMoved()
    for (const line of [...this.lines.values()]) {
      if (line.person !== personId) continue
      line.muted = true
      // Only the acknowledgement of a voluntary departure may still go out.
      if (leaving) setImmediate(line.end)
      else line.end()
    }
    if (!stopped) {
      return
    }
    this.replies.archived(stopped.replies)
    if (stopped.routines) this.tell({ type: 'routines_changed' })
  }

  // Reactivated: requests of a new device are answered again.
  welcomeBack(personId: string): void {
    this.gone.delete(personId)
  }

  // One device of this person was disconnected (its key's removal committed): its lines hear nothing more from now
  // on and end right after, once an answer already on its way down them went out (the removal's own, when the page
  // disconnected the device it is on). Its requests are refused from now on, like a removed person's.
  closeDevice(personId: string, device: string): void {
    this.goneDevices.add(device)
    this.accessMoved()
    for (const line of [...this.lines.values()]) {
      if (line.person !== personId || line.device !== device) continue
      line.muted = true
      setImmediate(line.end)
    }
  }

  private events(req: IncomingMessage, res: ServerResponse, person: Person, device?: string): void {
    // Gone while signing in was being checked: its close has passed, so nothing below would ever be undone.
    if (req.destroyed || res.destroyed || res.closed) return
    // Keep the stream open until it ends, then retire its HTTP/1 socket.
    // Otherwise EventSource can keep reusing it after server.close().
    const stream = openEventStream(res, { acceptEncoding: req.headers['accept-encoding'], userAgent: req.headers['user-agent'] }, { ...BASE_HEADERS, connection: 'close', 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'x-accel-buffering': 'no' }, { count: (bytes) => { this.counted(person.id, bytes); if (bytes < 0) { letOn(line) } }, stallMs: () => stallFor(this.unsent, this.unsentOf.get(person.id) ?? 0, this.openings.waits(person.id), this.room) })
    const id = randomUUID()
    let closed = false
    // Nothing more once the line ended: an opening or an answer still on its way when its person was removed.
    const send = (wire: Wire, ready?: () => void): void => void (closed ? ready?.() : stream.write(`data: ${JSON.stringify(wire)}\n\n`, ready))
    // Connected first, then the opening read: what commits from here on is either in it or follows it.
    const session = this.sessions.connect(person, (event: CoreEvent) => tell(line, event))
    const close = (): void => {
      if (closed) return
      closed = true
      line.ended = true
      letOn(line)
      clearInterval(beat)
      clearTimeout(letGo)
      this.lines.delete(id)
      stream.end()
      // What it had open stops counting as read; its person looks at what their latest page left has open.
      this.sessions.close(session).catch((e: unknown) => this.log('viewing', e))
    }
    // Don't wait for EventSource's automatic retry. An old tab would keep
    // displaying the previous scope and making calls on a retired line.
    const reopen = (): void => {
      if (!closed) stream.write('event: reopen\ndata: \n\n')
      close()
    }
    const line: Line = { person: person.id, ...(device !== undefined ? { device } : {}), muted: false, session, send, reopen, end: close, access: 0, waiting: true, word: 0, holding: 1, held: [], reading: false, ended: false, unsent: stream.unsent, running: 0, less: [], lessBytes: 0, open: () => !res.destroyed && res.socket?.destroyed === false, phone: !isPage(req.headers['user-agent']), former: '', manages: false }
    this.lines.set(id, line)
    stream.write(`event: hello\ndata: ${id}\n\n`)
    // A page that never asks for its opening (not the bridge): the events go out without it after a while.
    const letGo = setTimeout(() => {
      if (!line.waiting) return
      line.waiting = false
      release(line)
    }, OPENING_WAIT_MS)
    // A beat the page can hear: it tells a dead line from a quiet one. While its opening waits for a turn the beat
    // says so: a page counts the beats after it asked, and starts over at the third without its opening.
    const beat = setInterval(() => stream.write(line.asking ? 'event: wait\ndata: \n\n' : 'event: ping\ndata: \n\n'), this.o.openings?.beatMs ?? BEAT_MS)
    req.on('close', close)
  }

  // Only the person's own line, of the device asking: another's id opens nothing.
  private lineOf(url: URL, person: Person, device?: string): Line | undefined {
    const line = this.lines.get(url.searchParams.get('c') ?? '')
    return line?.person === person.id && line.device === device && !line.muted ? line : undefined
  }

  private rpc(req: IncomingMessage, res: ServerResponse, url: URL, person: Person, device?: string): void {
    const line = this.lineOf(url, person, device)
    if (!line) return void res.writeHead(410, BASE_HEADERS).end()
    body(req, RPC_TEXT_BODY, rpcBodyLimit).then(
      (text) => {
        // Let in before the account was suspended or the device revoked: what arrives after that runs nothing, even once
        // the account is open again.
        if (line.muted) return void res.writeHead(401, BASE_HEADERS).end()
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
          // The connection already holds one slot for its first reply, even if the params were invalid.
          if (!line.waiting) line.holding++
          line.waiting = false
          this.askOpening(line, person, { at: Date.now(), id, params: call.params })
          return
        }
        // A line that already holds much to send has this call wait until some of it left: its answer would only
        // be more to hold. A line that ends first never gets it, as with any call its page did not see answered.
        // What waits is counted as its body came, a character for a byte: a file comes as text of one byte each.
        whenLess(line, this.room, {
          atOnce: NEVER_WAITS.has(method),
          size: text.length,
          go: (over) => {
            const done = (): void => {
              over()
              this.answered(line)
            }
            void this.answer(person, method, call.params, line.device).then(
              (result) => {
                reply(line, { id, result }, done, NEVER_WAITS.has(method))
              },
              (error: unknown) => {
                reply(line, { id, error: this.said(method, error), ...codeOf(error) }, done)
              }
            )
          },
          // It waited longer than a phone app waits for a call: not run behind its back.
          late: () => {
            if (!line.muted) {
              line.send({ id, error: L('server.postgresChat.couldntAnswerTryAgain') })
            }
          }
        })
      },
      () => {
        refuseTooLarge(req, res, BASE_HEADERS)
      }
    )
  }

  private viewing(req: IncomingMessage, res: ServerResponse, url: URL, person: Person, device?: string): void {
    const line = this.lineOf(url, person, device)
    if (!line) return void res.writeHead(410, BASE_HEADERS).end()
    body(req, VIEWING_MAX_BODY).then(
      async (text) => {
        if (line.muted) return void res.writeHead(401, BASE_HEADERS).end()
        let said: { conversationId?: unknown; hidden?: unknown; word?: unknown } | null
        try {
          said = JSON.parse(text) as typeof said
        } catch {
          return void res.writeHead(400, BASE_HEADERS).end()
        }
        if (typeof said?.word === 'number') {
          if (said.word < line.word) {
            res.writeHead(204, BASE_HEADERS).end()
            return
          }
          line.word = said.word
        }
        try {
          await (said?.hidden === true ? this.sessions.hide(line.session) : this.sessions.viewing(line.session, typeof said?.conversationId === 'string' ? said.conversationId : null))
          res.writeHead(204, BASE_HEADERS).end()
        } catch (error) {
          // The page closed meanwhile: nothing to say. The database failed: the page keeps what it had open.
          if (!this.lines.has(url.searchParams.get('c') ?? '')) return void res.writeHead(410, BASE_HEADERS).end()
          this.log('viewing', error)
          res.writeHead(503, { ...BASE_HEADERS, 'retry-after': '5' }).end()
        }
      },
      () => {
        refuseTooLarge(req, res, BASE_HEADERS)
      }
    )
  }

  // An opening for this line, with the line's `access` when its read began.
  private async read(line: Line, person: Person, params: unknown): Promise<Read> {
    const access = line.access
    return { access, value: await this.answer(person, 'snapshot', params) }
  }

  private counted(person: string, bytes: number): void {
    this.unsent += bytes
    const theirs = (this.unsentOf.get(person) ?? 0) + bytes
    if (theirs > 0) {
      this.unsentOf.set(person, theirs)
    } else {
      this.unsentOf.delete(person)
    }
    if (bytes < 0) {
      this.openings.wake()
    }
  }

  // One opening for each line. A call that comes while the line's opening waits for its turn takes that place in line,
  // and the call it replaces is answered with a plain "try again": a page that gave up waiting and asks again does
  // not go to the back, and no line stands in line twice. A call that comes while the opening is being read is read
  // after it, from the back of the line, and never beside it. Every call is answered once and lets go of the line's
  // events once (`holding`): the last of them when its opening went out.
  private askOpening(line: Line, person: Person, call: Asked): void {
    if (line.asking) {
      const replaced = line.asking
      this.standInLine(line, call)
      turnAway(line, replaced)
      return
    }
    if (line.reading) {
      if (line.next) {
        turnAway(line, line.next)
      }
      line.next = call
      return
    }
    this.standInLine(line, call)
    void this.sendOpening(line, person)
  }

  // The line's opening waits for its turn with this call. A phone app's line is ended when the call waited too long
  // (PHONE_WAIT_MS), counted from when it came. A call that comes during a read is only looked at once it is in line
  // itself, so it never cuts that read short.
  private standInLine(line: Line, call: Asked): void {
    line.asking = call
    if (!line.phone) {
      return
    }
    const left = call.at + (this.o.openings?.phoneWaitMs ?? PHONE_WAIT_MS) - Date.now()
    setTimeout(() => {
      if (!line.ended && line.asking === call) {
        line.end()
      }
    }, Math.max(left, 0)).unref()
  }

  // Whether an opening would go to nobody. Nor does one go to a line kept for a last answer while the server stops: it
  // is the largest answer there is, and its page starts over anyway.
  private opensNoMore(line: Line): boolean {
    return line.ended || line.muted || this.stopping
  }

  // Read, written out and compressed in its turn (OPENINGS_AT_ONCE), which it gives back once the opening is ready to
  // leave, whether or not the page took a byte of it (event-stream.ts). An opening whose line ended or was muted
  // while it waited, or that waited into the server's stop, reads nothing. The line's access is noted when the read
  // begins, after the wait, so what its person lost while waiting is never in it. A change of access during the read
  // invalidates it: check and send in the same step, then release events.
  private async sendOpening(line: Line, person: Person): Promise<void> {
    const done = await this.openings.take(person.id, this.o.openings?.turnMs ?? OPENING_TURN_MS)
    const call = line.asking
    line.asking = undefined
    line.reading = true
    let leaving = false
    let unused = false
    try {
      if (!call || this.opensNoMore(line)) {
        unused = true
        return
      }
      for (let tries = 0; tries < OPENING_TRIES; tries++) {
        const got = await this.read(line, person, call.params)
        if (this.opensNoMore(line)) return
        if (got.access === line.access) {
          const { former, postgres } = got.value as Pick<Snapshot, 'former' | 'postgres'>
          line.former = idsOf(former ?? [])
          line.manages = postgres?.agents?.manage === true
          line.send({ id: call.id, result: got.value }, done)
          leaving = true
          return
        }
      }
      throw new Error('The opening kept changing while it was read')
    } catch (error) {
      // Marked, unless it was refused: the page then starts over by itself (the bridge in src/server/index.ts).
      if (call && !line.muted) line.send({ id: call.id, error: this.said('snapshot', error), ...(isRefusal(error) ? {} : { passing: true }) })
    } finally {
      if (!leaving) {
        done(unused)
      }
      line.reading = false
      release(line)
      if (line.next) {
        this.standInLine(line, line.next)
        line.next = undefined
        void this.sendOpening(line, person)
      }
    }
  }

  private async answer(person: Person, method: string, params: unknown, device?: string): Promise<unknown> {
    if (this.stopping) throw new Error('Server shutting down')
    const answer = this.methods.get(method as Method)
    if (!answer) return Promise.reject(new Refusal(`${method} is not available on PostgreSQL yet`))
    // The HTTP call has already returned 204. Drain its work before releasing the database.
    const pending = Promise.resolve().then(() => answer({ person, params, now: Date.now(), stopped: this.stopped.signal, ...(device !== undefined ? { device } : {}) }))
    this.active.add(pending)
    try {
      const result = await pending
      const changesWhoSees = CHANGES_WHO_SEES.has(method) && (!ADDS_TO_OWN.has(method) || restricted(person))
      if (SILENCES_AGENTS.has(method)) {
        this.accessMoved()
      }
      if (changesWhoSees || SHOWS_OTHERS.has(method)) void this.teamsChanged(changesWhoSees, ownAccess(method, person, params))
      return result
    } finally {
      this.active.delete(pending)
    }
  }

  // What a page hears of a call that failed: a refusal's own words; anything else, logged, as a plain "try again".
  private said(method: string, error: unknown): string {
    if (isRefusal(error)) return error instanceof AgentRefusal ? agentRefusalText(error) : error.message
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
    const appearance = (await this.pool.query<{ prefs: Record<string, unknown> | null; picture: string | null; paused: boolean | null }>(
      'SELECT prefs, (SELECT picture FROM workspace_picture) AS picture, (SELECT paused_at IS NOT NULL FROM agent_pause) AS paused FROM people WHERE id = $1', [person.id])).rows[0]
    const prefs = appearance?.prefs ?? {}
    const me = opening.people.find((p) => p.id === opening.you)
    const agents = { service: opening.agentService ?? this.replies.service(), manage: opening.managesAgents }
    const snap = postgresSnapshot(opening, { name: me?.name ?? person.name, installation: this.o.installation.name, prefs, methods: this.available(), agents })
    if (isPersonPictureContent(appearance?.picture)) snap.settings.workspacePicture = appearance.picture
    if (appearance?.paused === true) {
      snap.settings.paused = true
    }
    if (me?.role === 'owner' && snap.postgres) {
      const setup = await firstSetup(this.pool, person.id, agents.service === 'available')
      if (setup) {
        snap.postgres.firstSetup = setup
      }
    }
    if (snap.postgres && this.agentVoice) {
      snap.postgres.agentVoice = true
    }
    if (snap.postgres && guestOf(prefs) !== null) {
      const received = await this.replies.arrival(person.id)
      if (received) {
        snap.postgres.arrival = received
      }
    }
    snap.skills = await this.skills.list(person.id)
    snap.routines = await this.routines.list(person.id)
    snap.inbox = await inboxFor(this.pool, this.documents, person.id)
    return snap
  }
}

// Whether an event is about this conversation: a message there, or the conversation itself (not its removal).
const about = (e: CoreEvent, conversationId: string): boolean =>
  ((e.type === 'message' || e.type === 'message_changed') && e.message.conversationId === conversationId) ||
  (e.type === 'conversation' && e.conversation.id === conversationId) ||
  ((e.type === 'agent_replies' || e.type === 'agent_draft' || e.type === 'thread_summary' || e.type === 'message_reactions' || e.type === 'call' || e.type === 'call_ended' || e.type === 'channel_summary_changed') && e.conversationId === conversationId)

// What reaches a line, after the opening it waits for. News that its person no longer manages agents comes after
// everything queued before it: what the line still holds of their instructions, from before, goes with it.
const idsOf = (people: Pick<Person, 'id'>[]): string => people.map((p) => p.id).sort().join(' ')

function tellPeople(line: Line, people: Person[], former: FormerName[]): void {
  line.former = idsOf(former)
  tell(line, { type: 'people', people, former })
}

function tell(line: Line, event: CoreEvent): void {
  // Its device was disconnected: the line ends in a moment and hears nothing more.
  if (line.muted) return
  // The first snapshot reads both fields together. Older details could reveal or erase instructions.
  if (line.waiting && (event.type === 'agent' || event.type === 'agent_access')) return
  if (event.type === 'agent_access') {
    line.manages = event.access.manage
    if (!line.manages) {
      forgetAgentAccess(line)
    }
  }
  // Who is writing is news for a few seconds only: kept for an opening on its way, it would come late.
  if (line.holding && event.type === 'typing') {
    return
  }
  if (line.holding) line.held.push(event)
  else line.send({ event })
}

// Held events that say what an agent's instructions are, or whether the person manages agents: an opening read
// again, or the news that follows, says it as it is now.
function forgetAgentAccess(line: Line): void {
  if (line.held.length) line.held = line.held.filter((e) => e.type !== 'agent' && e.type !== 'agent_access')
}

// An opening went out (or was let go): once none is on its way, the events held for them follow, in order.
function release(line: Line): void {
  if (--line.holding > 0) return
  line.holding = 0
  const held = line.held.splice(0)
  if (line.muted) return
  for (const event of held) line.send({ event })
}

// No harness runs on PostgreSQL yet: each one, as off and not there, never as signed in.
const noEngines = (): Record<EngineId, EngineStatus> => Object.fromEntries(ENGINE_IDS.map((e) => [e, { installed: false, loggedIn: false, off: true }])) as Record<EngineId, EngineStatus>

// The settings a page opens with: the chat at once (Completo, the introduction done), named after the person and
// the installation, in the person's own language, theme and look when they chose one.
export function postgresSettings(o: { name: string; installation: string; prefs: Record<string, unknown> }): Settings {
  const { typingHidden, skin } = o.prefs
  const saved = o.prefs['folded']
  const folded = Array.isArray(saved) ? [...new Set(saved.filter((k): k is string => typeof k === 'string' && isPersonalFold(k)))] : []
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
    ...(isSkin(skin) ? { skin } : {}),
    language,
    ...(folded.length ? { folded } : {}),
    ...(typingHidden === true ? { typingHidden } : {}),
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
    ...(opening.calls ? { calls: opening.calls } : {}),
    connectors: [],
    approvals: [],
    memories: opening.memories ?? [],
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
    ...(opening.former.length ? { former: opening.former } : {}),
    you: opening.you,
    inbox: { approvals: [], questions: [] },
    delegations: [],
    leaves: [],
    postgres: { methods: o.methods, ...(o.methods.some(m => m === 'listRoutines' || m === 'report' || m === 'usage' || m === 'executions') ? { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone } : {}), ...(opening.summaryFloor ? { summaryFloor: opening.summaryFloor } : {}), ...(o.agents ? { agents: o.agents, pendingDms: opening.pendingDms, boardReplies: opening.boardReplies } : {}) }
  }
}
