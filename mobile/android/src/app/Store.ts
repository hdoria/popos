import { Offline, eraseOffline, type MediaDraft, type PendingSend } from './Offline'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createContext, useContext, useSyncExternalStore } from 'react'
import { delay } from '../core/L'
import { Link } from '../core/Link'
import { comesBack, contentOf, conversationOf, filesWithout, revives, withoutManaging } from '../core/Access'
import { History } from '../core/History'
import { pushHandle } from '../core/Push'
import { Outgoing } from '../core/Outgoing'
import {
  Agent,
  Approval,
  WaitingDocument,
  Artifact,
  Author,
  Connector,
  Conversation,
  type DecodableLike,
  DecodingError,
  decodeWith,
  Inbox,
  type JSON,
  Memory,
  Message,
  Person,
  Question,
  Routine,
  Settings,
  type Skill,
  type SkillVersion,
  Snapshot,
  WikiChange,
  WikiHit,
  WikiIndex,
  WikiPage,
  num,
  obj,
  plain,
  str,
} from '../core/Models'
import type { Answer } from '../core/Questions'
import type { OwnTexts, ToolProposal } from '../core/Proposals'
import { type Reading, Told, readBack } from '../core/Decision'
import { AgentReply, type AtWork, ReplyBook } from '../core/Replies'
import { type Arrival, type FirstSetup, type Look, type OpeningStep, Picks, type ProfileChange, lacksFirstAgent, lookOf, openingKept, openingLeaves, partsOf, profileHas } from '../core/Preferences'
import { ComputerBook, type ComputerChange } from '../core/Computers'
import { Elapsed } from '../core/Elapsed'
import { InboxBook } from '../core/InboxBook'
import { Reread } from '../core/Reread'
import { turned } from '../core/RoutineForm'
import type { SourcesShelf } from '../core/RoutineSources'
import { type Area, Served } from '../core/Served'
import { nameTaken } from '../core/SignInDesk'
import { SkillBook, type SkillChange, SkillDesk, SkillLibrary } from '../core/Skills'
import { ChannelSummary, OpenSummary } from '../core/Summaries'
import { Turns } from '../core/Turns'
import { WikiDesk } from '../core/WikiDesk'
import { AgentAccess } from '../core/AgentAccess'
import { type AttachedFile, type FileLeave, type FileOffer, calledBy, fileOffer, leaveParams, sameAgents } from '../core/AgentFiles'
import type { MemoryShelf } from '../core/AgentMemories'
import { type AgentFields, JobDraft, type LostCreation, changes, channelChanges, creation, editsChannel, inTest, madeAfterAll, mayBeMade, newAgent, unseen } from '../core/AgentForm'
import { AgentReleases } from '../core/AgentRelease'
import { AiHere, type AiReach, type Audience, type Subscription } from '../core/AiAccounts'
import { type AiChoice, AiOptions, choiceKey, decodeChoice } from '../core/AiOptions'
import {
  type AskedOfConnections, type Connection, type ConnectionLevel, Connections, ConnectionTool, ConnectionWork, type ConnectOutcome, type RefusedSignIn,
  type ServiceTarget, type SignInEnd, type SignInReturn, type Typed,
  askedToConnect, connectOutcome, connectParams, howItWent, refusedSignIn,
} from '../core/Connections'
import type { Event, Incoming } from '../core/Wire'
import { wikiTakes } from '../core/WikiMessages'
import { L10n, t } from '../ui/L10n'
import { endingWords, endsWell } from '../ui/ProposalEnding'
import { Route } from './Nav'
import { Notifications } from './Notifications'
import type { Server } from './Servers'

/** What the server answered when it said no, in its own words, for a form to show. */
export class Refusal extends Error {
  /** `offline`: no answer came. `code`: which refusal it is, when the app does something about it. */
  constructor(readonly why: string, readonly offline: boolean = false, readonly code: string | null = null) {
    super(why)
    this.name = 'Refusal'
  }
}

/** The refusal is of an agent's name or handle: the form says it next to them. */
export class NameTaken extends Refusal {
  constructor(why: string) {
    super(why, false, 'name-taken')
    this.name = 'NameTaken'
  }
}

/** One reply's words while it is written: the row that shows them follows this, and nothing else redraws. */
export class LiveText {
  private _text: string
  private listeners = new Set<() => void>()
  constructor(text: string) {
    this._text = text
  }
  get text(): string {
    return this._text
  }
  set text(v: string) {
    if (v === this._text) return
    this._text = v
    for (const l of [...this.listeners]) l()
  }
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l)
    return () => this.listeners.delete(l)
  }
  getText = (): string => this._text
}

/** The words so far of a reply being written (only this component redraws as they arrive). */
export function useLive(live: LiveText): string {
  return useSyncExternalStore(live.subscribe, live.getText)
}

export type Phase = 'connecting' | 'live' | 'offline' | 'signedOut'

/** What an agent answers through, as the count of who chose each account sees it. */
const aiOf = (a: Agent | null): string => (a === null || a.archived ? '' : choiceKey(decodeChoice(a.raw.ai)))

function upsert<T>(list: readonly T[], item: T, id: (t: T) => string): T[] {
  const i = list.findIndex((x) => id(x) === id(item))
  if (i >= 0) {
    const copy = list.slice()
    copy[i] = item
    return copy
  }
  return [...list, item]
}

function isCancel(e: unknown): boolean {
  return e instanceof Error && e.name === 'AbortError'
}

/**
 * One Tucano, live: the snapshot it sends when the line opens, kept current by its events.
 * Everything the screens show comes from here, and every action goes through here. (Store.swift)
 *
 * Observable: `useStore()` re-renders a component when anything here changes, as Compose state
 * does; the words of a reply being written change only its own LiveText (`useLive`).
 */
export class Store {
  static readonly Phase = { Connecting: 'connecting', Live: 'live', Offline: 'offline', SignedOut: 'signedOut' } as const

  private readonly link: Link
  private stopIncoming: (() => void) | null = null
  private closed = false

  // MARK: observation
  private listeners = new Set<() => void>()
  private version = 0
  private notifying = false
  subscribe = (l: () => void): (() => void) => {
    this.listeners.add(l)
    return () => this.listeners.delete(l)
  }
  getVersion = (): number => this.version
  /** Something the screens read changed: they redraw (once per tick, however many changes). */
  private changed(): void {
    this.version++
    if (this.notifying) return
    this.notifying = true
    queueMicrotask(() => {
      this.notifying = false
      for (const l of [...this.listeners]) l()
    })
  }

  private s = {
    phase: 'connecting' as Phase,
    settings: new Settings({}),
    served: new Served(), // the methods this Tucano answers
    agentAccess: new AgentAccess(), // what this person may do with agents
    firstSetup: null as FirstSetup | null, // what the installation still lacks, for its owner
    arrival: null as Arrival | null, // what receives who an invite just brought
    agents: [] as Agent[],
    conversations: [] as Conversation[],
    approvals: [] as Approval[],
    routines: [] as Routine[],
    memories: [] as Memory[],
    connectors: [] as Connector[],
    connections: null as Connections | null, // the services connected here, for who manages them; null until read
    connectionsUnread: false, // the last read of them failed
    refusedSignIn: null as RefusedSignIn | null, // the last one the server refused to finish, for the form that waits for it
    ai: null as AiHere | null, // the accounts agents answer through that this person reaches; null until read
    aiUnread: false, // the last read of them failed
    changingAi: new Set<string>() as ReadonlySet<string>, // what is being done to them now
    artifacts: [] as Artifact[],
    // People: who has access, who this phone is, and what waits on them. An older server sends none of this.
    people: [] as Person[],
    former: [] as Person[],
    you: null as string | null,
    needsName: false,
    inbox: null as Inbox | null,
    route: null as Route | null, // a screen to open from anywhere; the open tab takes it
    wikiRevision: 0,
    invitesRevision: 0,
    aiRevision: 0, // goes up when what agents may answer through changed
    problem: null as string | null, // an action that didn't go through, for a banner
    notice: null as string | null, // something that went well, for a moment
    page: null as string | null, // a page of the server's to open in the app
    revision: 0,
  }

  private set<K extends keyof Store['s']>(k: K, v: Store['s'][K]): void {
    if (this.s[k] === v) return
    this.s[k] = v
    this.changed()
  }

  get phase(): Phase { return this.s.phase }
  set phase(v: Phase) {
    this.set('phase', v)
    if (v === 'signedOut') {
      eraseOffline(this.server.id)
      this.offline.reset()
      this.chatPins = new Set()
      this.favorites = []
      this.muted = []
      this.pushJob?.abort()
      this.registeredToken = null
      this.s.settings = new Settings({})
      this.picks = new Picks()
      this.s.firstSetup = null
      this.s.arrival = null
      this.s.needsName = false
      this.s.former = []
      this.inboxBook.left()
      this.s.inbox = null
      this.timeInbox()
      this.s.agentAccess = new AgentAccess()
      this.lostCreation = null
      this.agentReleases.forget()
      this.s.approvals = []
      this.s.agents = []
      this.s.conversations = []
      this.s.routines = []
      this.s.memories = []
      this.skillBook.left()
      this.computers.left()
      this.s.people = []
      this.s.connectors = []
      this.forgetConnections(true)
      this.forgetAi()
      this.s.artifacts = []
      this.s.revision++
      this.replyBook.left()
      this.toldWell = new Told()
      this.toldBadly = new Told()
      this.ownWords.clear()
      this.typedWords.clear()
      this.visit++
      for (const shelf of this.shelves) shelf.forget()
      for (const shelf of this.sources) shelf.forget()
      this.loaded = false
      this.history.clear()
      this.drafts.clear()
    }
  }
  get settings(): Settings { return this.s.settings }
  set settings(v: Settings) { this.set('settings', v) }
  /** What the person picked here and the server hasn't confirmed yet. */
  private picks = new Picks()
  get theme(): string { return str(this.picks.shown('theme', this.settings.theme)) ?? 'system' }
  get language(): string | null { return str(this.picks.shown('language', this.settings.raw.language ?? null)) ?? null }
  /** No agent starts to work, for the whole installation. */
  get paused(): boolean { return this.picks.shown('paused', this.settings.raw.paused ?? false) === true }
  get firstSetup(): FirstSetup | null { return this.s.firstSetup }
  get arrival(): Arrival | null { return this.s.arrival }
  /** The installation's first agent is still to be made, by this person. */
  get lacksFirstAgent(): boolean { return lacksFirstAgent(this.firstSetup, this.team) }
  get agents(): Agent[] { return this.s.agents }
  set agents(v: Agent[]) { this.set('agents', v) }
  get conversations(): Conversation[] { return this.s.conversations }
  set conversations(v: Conversation[]) { this.set('conversations', v) }
  get approvals(): Approval[] { return this.s.approvals }
  set approvals(v: Approval[]) { this.set('approvals', v) }
  get routines(): Routine[] { return this.s.routines }
  set routines(v: Routine[]) { this.set('routines', v) }
  get memories(): Memory[] { return this.s.memories }
  set memories(v: Memory[]) { this.set('memories', v) }
  get connectors(): Connector[] { return this.s.connectors }
  set connectors(v: Connector[]) { this.set('connectors', v) }
  get connections(): Connections | null { return this.s.connections }
  get connectionsUnread(): boolean { return this.s.connectionsUnread }
  get ai(): AiHere | null { return this.s.ai }
  get aiUnread(): boolean { return this.s.aiUnread }
  get refusedSignIn(): RefusedSignIn | null { return this.s.refusedSignIn }
  get people(): Person[] { return this.s.people }
  set people(v: Person[]) { this.set('people', v) }
  get former(): Person[] { return this.s.former }
  set former(v: Person[]) { this.set('former', v) }
  get you(): string | null { return this.s.you }
  set you(v: string | null) { this.set('you', v) }
  get needsName(): boolean { return this.s.needsName }
  set needsName(v: boolean) { this.set('needsName', v) }
  get inbox(): Inbox | null { return this.s.inbox }
  get route(): Route | null { return this.s.route }
  set route(v: Route | null) { this.set('route', v) }
  get wikiRevision(): number { return this.s.wikiRevision }
  set wikiRevision(v: number) { this.set('wikiRevision', v) }
  /** Goes up when the open invites changed, or may have (a new snapshot). */
  get invitesRevision(): number { return this.s.invitesRevision }
  get aiRevision(): number { return this.s.aiRevision }
  get problem(): string | null { return this.s.problem }
  set problem(v: string | null) { this.set('problem', v) }
  get notice(): string | null { return this.s.notice }
  set notice(v: string | null) { this.set('notice', v) }
  get page(): string | null { return this.s.page }
  set page(v: string | null) { this.set('page', v) }
  /** Conversations whose whole history is here (the snapshot brings only the latest). */
  get wholeHistory(): ReadonlySet<string> { return this.history.whole }
  /** Bumped when messages change (not while a reply is written: that's its LiveText). */
  get revision(): number { return this.s.revision }
  private bumpRevision(): void { this.set('revision', this.s.revision + 1) }

  // The messages, read only through `revision`: a reply being written changes its own
  // LiveText, not every screen that lists messages; the other changes come together at most ten
  // times a second (bump). The screens stay still while agents write.
  private readonly history = new History()
  private get index(): History['here'] { return this.history.here }
  private get stored(): ReadonlyMap<string, Message> { return this.history.messages }
  get messages(): ReadonlyMap<string, Message> { return this.stored }
  private lives = new Map<string, { readonly conversationId: string; readonly words: LiveText }>()
  private bumping = false
  private lastBump = 0
  /** The snapshot on its way, if there is one. */
  private reloading: Promise<boolean> | null = null
  /** A snapshot came: what is here isn't from the cache. */
  loaded = false

  /** The conversations on screen, the top one last: quiet notifications, read on the server. */
  private _onScreen: string[] = []
  get onScreen(): readonly string[] { return this._onScreen }
  get openConversation(): string | null { return this._onScreen[this._onScreen.length - 1] ?? null }

  private readonly prefsKey: string
  private drafts = new Map<string, string>()

  constructor(readonly server: Server, token: string) {
    this.offline = new Offline(server.id)
    this.chatPins = this.offline.chatPins()
    this.favorites = this.offline.favorites()
    this.muted = this.offline.muted()
    this.link = new Link(server.origin, token, server.pin)
    const cached = this.offline.recent()
    if (cached) {
      this.s.agents = cached.agents
      this.s.conversations = cached.conversations
      this.s.people = cached.people
      this.s.you = cached.you
      this.s.served = cached.served
      this.history.restore(cached.messages)
    }
    this.prefsKey = `store-${server.id}`
    void this.loadDrafts()
  }

  readonly offline: Offline
  private flushingQueue = false
  enqueue(chat:string,thread:string|null,text:string,media:MediaDraft,leave:FileLeave|null=null):boolean {
    if (this.phase === 'signedOut' || this.history.gone(chat)) return false
    try {
      this.offline.enqueue(chat,thread,text,media,leave)
      this.changed()
      void this.flushQueue()
      return true
    } catch {
      this.problem=t('Não consegui guardar o envio neste aparelho.')
      return false
    }
  }
  retryPending(item:PendingSend) {
    if(item.state!=='failed') return
    try {this.offline.setState(item,'queued')} catch {this.problem=t('Não consegui guardar o envio neste aparelho.');return}
    this.changed()
    void this.flushQueue()
  }
  removePending(item:PendingSend) {
    if(item.state==='sending') return
    try {this.offline.discard(item)} catch {this.problem=t('Não consegui remover o envio.');return}
    this.changed()
  }
  private async flushQueue() {
    if(this.flushingQueue || this.closed) return
    this.flushingQueue=true
    try {
      let checked:string|null=null
      while(this.phase==='live' && !this.closed) {
        const item=this.offline.pending.find(p=>p.state==='queued')
        if(!item) break
        if(!this.conversation(item.conversation)){
          this.offline.setState(item,'failed')
          this.changed()
          continue
        }
        // While it waited, a channel's agents or its people may have changed: its files go to no one else.
        if(item.leave && !sameAgents(item.leave, this.calledBy(item.text,item.conversation))){
          this.offline.setState(item,'failed')
          this.problem=t('A mensagem agora chama outros agentes. Confira se ela já está na conversa. Se não estiver, edite-a para escolher de novo se eles recebem os arquivos.')
          this.changed()
          continue
        }
        this.offline.setState(item,'sending')
        this.changed()
        const ok=await this.send(item.text,item.conversation,item.thread,
          item.images.map(({name,mime,data})=>({name,mime,data})),item.docs.map(({name,data})=>({name,data})),{clientId:item.id,...leaveParams(item.leave??null)})
        if(this.closed || !this.offline.pending.includes(item)) return
        if(ok || this.history.gone(item.conversation)) this.offline.discard(item)
        else if(ok===null && checked!==item.id){
          checked=item.id
          this.offline.setState(item,'queued')
          await this.reload()
          continue
        } else {
          if(ok===null) this.problem=t('Não consegui enviar a mensagem.')
          this.offline.setState(item,'failed')
        }
        this.changed()
      }
    } catch {this.problem=t('Não consegui guardar o envio neste aparelho.')}
    finally {this.flushingQueue=false}
  }

  draftsLoaded = false
  /** Lost before the drafts were read, also one that came back. */
  private readonly lostUnread = new Set<string>()
  private async loadDrafts(): Promise<void> {
    try {
      const text = await AsyncStorage.getItem(`${this.prefsKey}:drafts`)
      if (!text || this.closed || this.phase === 'signedOut') return
      const saved = JSON.parse(text) as Record<string, string>
      let lost = false
      for (const [k, v] of Object.entries(saved)) {
        const id = conversationOf(k)
        // Lost while these were being read, or while the app was closed.
        if (this.lostUnread.has(id) || (this.loaded && this.conversation(id) === null)) lost = true
        else if (!this.drafts.has(k)) this.drafts.set(k, v)
      }
      if (lost) this.saveDrafts()
    } catch {} finally {
      this.draftsLoaded = true
      this.changed()
    }
  }

  draft(conversationId: string, thread: string | null): string {
    return this.drafts.get(`${conversationId}|${thread ?? ''}`) ?? ''
  }
  keepDraft(text: string, conversationId: string, thread: string | null): void {
    if (this.closed || this.phase === 'signedOut' || this.history.gone(conversationId)) return
    const key = `${conversationId}|${thread ?? ''}`
    const value = text.trim().length > 0 ? text : null
    if ((this.drafts.get(key) ?? null) === value) return
    if (value === null) this.drafts.delete(key)
    else this.drafts.set(key, value)
    this.saveDrafts()
  }
  /** The photos and files of a draft. */
  keepMedia(conversationId: string, thread: string | null, media: MediaDraft): void {
    if (this.closed || this.phase === 'signedOut' || this.history.gone(conversationId)) return
    try { this.offline.saveDraft(conversationId, thread, media) } catch { this.problem = t('Não consegui guardar os anexos neste aparelho.') }
  }
  private saveDrafts(): void {
    void AsyncStorage.setItem(`${this.prefsKey}:drafts`, JSON.stringify(Object.fromEntries(this.drafts))).catch(() => {})
  }

  start(): void {
    if (this.stopIncoming !== null || this.closed) return
    this.stopTokens = Notifications.watchToken((token) => this.registerPush(token))
    this.stopIncoming = this.link.incoming((i) => this.handle(i))
  }

  stop(): void {
    this.stopTokens?.()
    this.stopTokens = null
    this.pushJob?.abort()
    this.pushJob = null
    if (Notifications.liveServer === this.server.id) Notifications.liveServer = null
    this.stopIncoming?.()
    this.stopIncoming = null
    this.timeInbox()
    this.link.stop()
  }

  close(): void {
    this.stop()
    this.closed = true
  }

  private foreground = true

  /** A conversation came on screen, or went: its notifications quiet, read on the server. */
  opened(conversationId: string): void {
    this._onScreen = [...this._onScreen, conversationId]
    this.tellViewing()
    void this.loadReplies(conversationId)
  }
  closedConversation(conversationId: string): void {
    const i = this._onScreen.lastIndexOf(conversationId)
    if (i >= 0) this._onScreen = [...this._onScreen.slice(0, i), ...this._onScreen.slice(i + 1)]
    this.tellViewing()
  }

  private tellViewing(): void {
    const top = this.openConversation
    if (top !== null && this.foreground) this.markRead(top)
    void this.link.viewing(this.foreground ? top : null).catch(() => {})
  }

  markRead(conversationId: string): void {
    if ((this.conversation(conversationId)?.unread ?? 0) <= 0) return
    this.conversations = this.conversations.map((c) => (c.id === conversationId ? c.copy({ unread: 0 }) : c))
    void this.link.call('markRead', { conversationId }).catch(() => {})
  }

  private pausedAt: number | null = null

  /**
   * The app came back: after more than a moment away the line is likely dead (the system froze
   * it, and a quiet line says nothing either way for up to 25 s), so a new one now. After a moment
   * only, the open conversation counts as seen again, and a server that doesn't take that has
   * lost the line too.
   */
  resume(): void {
    this.foreground = true
    const away = this.pausedAt !== null ? (Date.now() - this.pausedAt) / 1000 : 0
    this.pausedAt = null
    this.elapsed.back()
    if (this.phase !== 'live') {
      this.lookAtInbox()
      this.launch(() => this.catchUp())
      return
    }
    this.registerPush()
    const stale = Link.stale(away, this.link.quiet())
    if (stale) this.startOver()
    this.lookAtInbox() // after that: nothing is read through a line that is likely dead
    if (stale) return
    void (async () => {
      const top = this.openConversation
      if (top !== null) this.markRead(top)
      if (!(await this.link.viewing(top, true))) this.startOver()
    })()
  }

  /** A new line. What is here may be old until its state comes: nothing waiting goes before that. */
  private startOver(): void {
    if (this.phase === 'live') this.phase = 'connecting'
    this.link.reconnect()
  }

  /** The app went away: nothing is on screen for the server. */
  pause(): void {
    this.foreground = false
    if (Notifications.liveServer === this.server.id) Notifications.liveServer = null
    this.pausedAt = Date.now()
    this.elapsed.away()
    void this.link.viewing(null).catch(() => {})
  }

  private async handle(incoming: Incoming): Promise<void> {
    switch (incoming.kind) {
      case 'hello':
        this.phase = 'connecting'
        // One asked while there was no line may have given up as this one came: then one of its own.
        if (this.reloading !== null) await this.reloading
        if (this.phase === 'connecting' || this.phase === 'offline') await this.catchUp()
        this.tellViewing()
        break
      case 'ping':
        // The line is there and the snapshot failed: once more, also with one from before. Without it
        // the app would go on with what it had, and miss what came meanwhile.
        if (this.phase === 'offline') await this.catchUp()
        break
      case 'down':
        if (Notifications.liveServer === this.server.id) Notifications.liveServer = null
        if (this.phase !== 'signedOut') this.phase = 'offline'
        break
      case 'event':
        this.apply(incoming.event)
        break
      case 'notify':
        if (incoming.body === 'signed-out') {
          this.phase = 'signedOut'
          return
        }
        if (!this.foreground && this.registeredToken != null) return
        if (incoming.conversationId && (this.silenced(incoming.conversationId) || this.history.gone(incoming.conversationId))) return
        void Notifications.post(this.server, incoming.title, incoming.body, incoming.conversationId, this.openConversation, this.foreground)
        break
      case 'response':
        break
      case 'synced':
        // What comes behind the snapshot is newer than it: it waits for the snapshot to be in place.
        await this.reloading
        break
    }
  }

  /** The whole state again, as it is from now on, and whether it came: one already on its way may be from before. */
  async reload(): Promise<boolean> {
    await this.reloading
    return this.catchUp()
  }

  /**
   * The whole state, for a line that opens or comes back: the one on its way serves. One at a time:
   * with two, the failure of one would undo what the other brought.
   */
  private catchUp(): Promise<boolean> {
    this.reloading ??= this.takeSnapshot().finally(() => { this.reloading = null })
    return this.reloading
  }

  private async takeSnapshot(): Promise<boolean> {
    this.newsMeanwhile = false
    this.accessMeanwhile = null
    this.withdrawn.clear()
    this.inboxBook.asking()
    const asked = this.history.asking()
    try {
      const snap = await this.link.call('snapshot', Snapshot)
      if (this.closed || this.phase === 'signedOut') return false
      this.s.settings = snap.settings
      this.picks.opened(snap.settings.raw)
      this.s.firstSetup = snap.firstSetup
      this.s.arrival = snap.arrival
      this.s.served = snap.served
      this.history.open(snap, asked, this.loaded)
      this.s.agentAccess = this.accessMeanwhile ?? snap.agentAccess
      this.s.agents = snap.agents
      const before = this.conversations
      this.s.conversations = snap.conversations.filter((c) => !this.history.gone(c.id))
      this.s.approvals = snap.approvals
      this.s.memories = snap.memories
      this.s.connectors = snap.connectors
      this.skillBook.opened(snap.skills)
      this.s.artifacts = snap.artifacts.filter((a) => !this.history.gone(a.conversationId))
      this.s.people = snap.people
      this.s.former = snap.former
      this.s.you = snap.you
      this.s.needsName = snap.needsName
      this.inboxBook.opened(snap.you === null ? null : (snap.inbox ?? new Inbox({})), this.elapsed.now())
      this.s.inbox = this.inboxBook.shown
      this.timeInbox()
      this.serverZone = snap.serverZone
      this.routineReads.told()
      // What an access took while this was on its way stays out: this may be from before it.
      if (!this.withdrawn.has(this.routineReads)) {
        this.s.routines = snap.routines
        this.unsure.delete(this.routineReads)
      }
      this.replyBook.open({ ...snap.replies, available: this.s.agentAccess.answers }, snap.atWork.filter((w) => !this.history.gone(w.conversationId)))
      this.lives.clear()
      // What an access took goes from the phone too: while this was on its way, while there was no line, or with the app
      // closed, when all that says so is what was left here.
      for (const id of new Set([...before.map((c) => c.id), ...[...this.drafts.keys()].map(conversationOf), ...this.offline.conversations()])) {
        if (this.conversation(id) !== null) continue
        this.history.leave(id)
        this.clearPhone(id)
      }
      void Notifications.leave(this.server, (id) => this.conversation(id) === null)
      if (this.accessMeanwhile !== null && !this.s.agentAccess.manage) this.stopManaging()
      this.s.revision++
      this.s.invitesRevision++
      this.loaded = true
      this.s.phase = 'live'
      this.changed()
      this.computers.doubt()
      this.loadOpenReplies(snap.proposedIn)
      if (this.managesConnections) void this.readConnections()
      else this.forgetConnections()
      this.followAi(true)
      for (const shelf of this.sources) void shelf.load()
      if (this.newsMeanwhile) {
        void this.readInbox()
        void this.readRoutines()
      }
      this.keepCopy()
      void this.flushQueue()
      this.registerPush()
      return true
    } catch (e) {
      if (e instanceof Link.Failure.SignedOut) {
        this.phase = 'signedOut'
        return false
      }
      // A key taken off stays said: the snapshot can't come without one (only a hello clears it).
      if (this.phase !== 'signedOut') this.phase = 'offline'
      return false
    }
  }

  private apply(e: Event): void {
    // Late news: neither an agent deleted for good nor what is in a conversation this person lost comes back.
    if (this.history.gone(contentOf(e)) || (e.kind === 'agent' && this.onPostgres && revives(this.agent(e.agent.id), e.agent))) return
    this.skillBook.heard(e, e.kind === 'agent' ? this.agent(e.agent.id) : null)
    for (const shelf of this.sources) shelf.heard(e, e.kind === 'conversation' ? this.conversation(e.conversation.id) : null)
    switch (e.kind) {
      case 'message': {
        const m = e.message
        this.take(m)
        if (this.replyBook.answered(m)) {
          this.repliesChanged(m.conversationId)
          void this.loadReplies(m.conversationId)
        }
        break
      }
      case 'messageChanged': {
        const m = e.message
        // What an agent asked for on a message taken back is nobody's to decide any more.
        if (m.deleted) {
          this.artifacts = this.artifacts.filter((a) => a.messageId !== m.id)
          void this.readInbox()
        }
        if (this.history.changed(m)) this.bump()
        break
      }
      case 'threadSummary': if (this.history.summed(e.rootId, e.text, e.at)) this.bump(); break
      case 'agent': {
        const before = this.agent(e.agent.id)
        this.agents = upsert(this.agents, e.agent, (x) => x.id)
        // Deleted, it leaves its channels, and nothing else says so.
        if (e.agent.deleted) this.conversations = this.conversations.map((c) => (c.isChannel && c.members.includes(e.agent.id) ? c.copy({ members: c.members.filter((id) => id !== e.agent.id) }) : c))
        if (before === null || before.archived !== e.agent.archived || before.deleted !== e.agent.deleted) {
          if (e.agent.archived || e.agent.deleted) this.withdrawRoutines((r) => r.agentId === e.agent.id)
          else void this.readRoutines()
        }
        if (before !== null && before.archived !== e.agent.archived) this.loadOpenReplies()
        // How many agents chose each account is in the list too.
        if (aiOf(before) !== aiOf(e.agent)) void this.readAi()
        break
      }
      case 'conversation': {
        const before = this.conversation(e.conversation.id)
        this.history.told(e.conversation)
        this.conversations = upsert(this.conversations, e.conversation, (x) => x.id)
        if (comesBack(before, e.conversation)) {
          void this.readInbox()
          void this.loadOlder(e.conversation.id) // its messages went with it, and only the conversation comes back
        }
        // This comes with every message and every read: only a change in who answers is worth another read.
        if (before?.answersLike(e.conversation) !== true && this._onScreen.includes(e.conversation.id)) void this.loadReplies(e.conversation.id)
        if (before?.audienceLike(e.conversation) !== true) this.withdrawRoutines((r) => r.conversationId === e.conversation.id)
        break
      }
      case 'conversationRemoved':
        this.lose(e.id)
        this.keepCopy()
        this.withdrawRoutines((r) => r.conversationId === e.id)
        this.withdrawInbox()
        break
      case 'messagesRemoved':
        this.history.removed(e.ids)
        this.bump()
        break
      case 'approval': this.approvals = upsert(this.approvals, e.approval, (x) => x.id); break
      case 'routine': this.routines = upsert(this.routines, e.routine, (x) => x.id); break
      case 'routineRemoved': this.routines = this.routines.filter((r) => r.id !== e.id); break
      case 'routinesChanged':
        void this.readRoutines()
        this.loadOpenReplies() // a run can't be tried again once its routine is another one, and nothing else says so
        break
      case 'memory': this.memories = upsert(this.memories, e.memory, (x) => x.id); break
      case 'memoryRemoved': this.memories = this.memories.filter((m) => m.id !== e.id); break
      case 'connector': this.connectors = upsert(this.connectors, e.connector, (x) => x.id); break
      case 'connectorRemoved': this.connectors = this.connectors.filter((c) => c.id !== e.id); break
      case 'artifact': this.s.artifacts = upsert(this.s.artifacts, e.artifact, (x) => x.id); this.changed(); break
      case 'agentComputers': this.computers.news(); break
      case 'settings':
        for (const key of Object.keys(e.settings.raw)) this.picks.heard(key)
        this.settings = e.settings.after(this.settings)
        break
      case 'workspacePicture': this.settings = this.settings.having('workspacePicture', e.picture); break
      case 'docs': void this.readInbox(); break
      case 'wiki': this.wikiRevision = this.wikiRevision + 1; break
      case 'invites':
        if (e.summaryFloor !== null) {
          this.history.invited(e.summaryFloor)
          this.bump()
        }
        this.set('invitesRevision', this.s.invitesRevision + 1)
        break
      case 'people':
        this.people = e.people
        if (e.former.length > 0) this.former = e.former
        if ((this.me?.name ?? '').length > 0) this.needsName = false
        this.withdrawRoutines(() => true)
        this.withdrawInbox()
        // A role that changed says so only here.
        if (!this.managesConnections) this.forgetConnections()
        else if (this.connections === null) void this.readConnections()
        this.followAi(false)
        this.computers.doubt()
        break
      case 'personPicture': this.people = this.people.map((p) => (p.id === e.id ? p.copy({ picture: e.picture }) : p)); break
      case 'inbox':
        if (e.inbox === null) void this.readInbox()
        else {
          this.inboxBook.told(e.inbox, this.elapsed.now())
          this.showInbox()
        }
        break
      case 'ai':
        this.set('aiRevision', this.aiRevision + 1)
        void this.readAi()
        break
      case 'connections': void this.readConnections(); break // the open routine's sources heard it too
      case 'agentReplies':
        // A question asked, answered or closed says so only here: the server sends no inbox with it.
        if (this.replyBook.heard(e.conversationId, e.replies)) void this.readInbox()
        this.repliesChanged(e.conversationId)
        break
      case 'agentDraft':
        // Only the row that shows the words redraws.
        if (this.replyBook.wrote(e.conversationId, e.replyId, e.draft)) this.showWords(e.conversationId)
        break
      case 'agentAccess':
        this.accessMeanwhile = e.access
        this.s.agentAccess = e.access
        if (!e.access.manage) {
          this.stopManaging()
          this.keepCopy()
        }
        this.replyBook.available(e.access.answers)
        this.changed()
        this.loadOpenReplies()
        this.withdrawRoutines(() => true)
        this.withdrawInbox()
        break
      case 'agentsPaused':
        this.picks.heard('paused')
        this.settle('paused', e.paused)
        this.computers.doubt()
        break
      case 'skillsChanged': break // the SkillBook heard it
      case 'other': break
    }
  }

  private take(m: Message): void {
    this.history.heard(m)
    this.bump()
  }

  /** What an access took while a snapshot was on its way, which may be from before it. */
  private accessMeanwhile: AgentAccess | null = null

  /** This person no longer reads a conversation: nothing of it stays on the screens. */
  private lose(id: string): void {
    const messages = this.history.leave(id)
    this.conversations = this.conversations.filter((c) => c.id !== id)
    const files = filesWithout(this.artifacts, id, messages)
    for (const a of this.artifacts) if (!files.includes(a)) this.fetched.delete(a.path)
    this.artifacts = files
    this.clearPhone(id)
    void Notifications.leave(this.server, (shown) => shown === id)
    this.showWords(id)
    for (const [reply, l] of this.lives) if (l.conversationId === id) this.lives.delete(reply)
    this.bumpRevision()
  }

  /** …nor anything else of it: its replies and proposals, what a screen read of its memories, what was being written there and what waited to go. */
  private clearPhone(id: string): void {
    for (const proposal of this.replyBook.forget(id)) {
      this.ownWords.delete(proposal)
      this.typedWords.delete(proposal)
    }
    if (this.serves('agentMemories')) for (const shelf of this.shelves) void shelf.left(id)
    if (!this.draftsLoaded) this.lostUnread.add(id)
    let had = false
    for (const key of [...this.drafts.keys()]) if (conversationOf(key) === id) had = this.drafts.delete(key)
    if (had) this.saveDrafts()
    try { this.offline.leave(id) } catch { this.problem = t('Não consegui remover o envio.') }
  }

  /** Without managing agents: the ones in test go, and of the others what only a manager reads. */
  private stopManaging(): void {
    if (!this.onPostgres) return
    const { agents, lost } = withoutManaging(this.agents, this.conversations)
    this.agents = agents
    for (const id of lost) this.lose(id)
  }

  /** What is here now, for the next time the app opens without a line. */
  private keepCopy(): void {
    try {
      this.offline.cache({ you: this.you, people: this.people, agents: this.agents, conversations: this.conversations, served: this.s.served, messages: this.stored.values() })
    } catch { /* The connection remains usable without the disk. */ }
  }

  // MARK: what the screens read

  /** The person this phone is, on a server with people. */
  get me(): Person | null { return this.person(this.you) }
  person(id: string | null | undefined): Person | null {
    if (id == null) return null
    return this.people.find((p) => p.id === id) ?? this.former.find((p) => p.id === id) ?? null
  }
  /** Several people share this Tucano: names start to matter. */
  get isShared(): boolean { return this.people.length > 1 }
  /** May change the Tucano itself: an admin, or anyone on an older server, where the one person is the owner. */
  get isAdmin(): boolean { return this.you === null || this.me?.isAdmin === true }
  get isOwner(): boolean { return this.you === null || this.me?.role === 'owner' }

  /** This Tucano answers every one of these methods: an entry that leads to another isn't shown. */
  serves(...need: string[]): boolean { return this.s.served.all(...need) }
  silenced(conversationId: string): boolean { return this.s.served.silences(conversationId, this.muted) }
  /** The wiki, the memory, the skills or the routines are on this Tucano: without them, nothing leads there. */
  has(area: Area): boolean { return this.s.served.has(area) }

  /** On PostgreSQL: it lists what it answers, and says that some things changed without sending them. */
  private get onPostgres(): boolean { return this.s.served.methods !== null }

  /** It says what a routine can look up. An older server lists nothing, and refuses to say. */
  get servesSources(): boolean { return this.onPostgres && this.serves('routineSources') }

  /** Written by this phone's person. */
  isMine(a: Author): boolean {
    if (a.kind === 'me') return true
    if (a.kind === 'person') return a.id === this.you
    return false
  }

  /** A person's name as a chat shows it: "Você" for me, the first name otherwise. */
  name(ofPerson: string | null | undefined): string {
    if (ofPerson == null) return t('Alguém')
    if (ofPerson === this.you) return t('Você')
    const p = this.person(ofPerson)
    if (p === null) return t('Alguém que saiu')
    return p.firstName.length > 0 ? p.firstName : t('Alguém')
  }

  get team(): Agent[] { return this.agents.filter((a) => a.isTeam) }
  agent(id: string | null | undefined): Agent | null {
    if (id == null) return null
    return this.agents.find((a) => a.id === id) ?? null
  }
  conversation(id: string): Conversation | null { return this.conversations.find((c) => c.id === id) ?? null }
  messageById(id: string): Message | null { return this.stored.get(id) ?? null }

  /** The lists, told that messages changed: at once when it's been a while, else once the burst settles. */
  private bump(): void {
    const now = Date.now()
    if (!this.bumping && now - this.lastBump > 100) {
      this.lastBump = now
      this.bumpRevision()
      return
    }
    if (this.bumping) return
    this.bumping = true
    setTimeout(() => {
      this.bumping = false
      this.lastBump = Date.now()
      this.bumpRevision()
    }, 100)
  }

  /** A channel's name, or the agent's for a DM. */
  title(c: Conversation): string {
    return c.isChannel ? c.name : (this.agent(c.name)?.name ?? t('Conversa'))
  }

  /** A conversation, as it reads: a DM in one line (thread replies in place), a channel with its threads folded. */
  timeline(conversationId: string): Message[] {
    const flat = this.conversation(conversationId)?.isChannel === false
    return this.index.timeline(conversationId, flat)
  }

  /** The latest reply in a thread, for the chip that opens it. */
  lastReply(rootId: string): Message | null { return this.index.lastReply(rootId) }
  thread(rootId: string): Message[] { return this.index.thread(rootId) }
  replies(rootId: string): number { return this.index.replies(rootId) }
  last(conversationId: string): Message | null { return this.index.last(conversationId) }

  /** Conversations, the most recent first. */
  get recentConversations(): Conversation[] {
    return [...this.conversations].sort((a, b) => this.index.lastAt(b.id) - this.index.lastAt(a.id))
  }

  /** The approvals this person can decide now. */
  get pendingApprovals(): Approval[] {
    return (this.inbox?.approvals ?? this.approvals).filter((a) => a.isPending).sort((a, b) => b.createdAt - a.createdAt)
  }

  /**
   * Whether this person may decide it (the buttons on its card), as the core does: on a lent
   * computer only its person; elsewhere, what's in their inbox (see Approval.decidable).
   */
  canDecide(a: Approval): boolean {
    return a.decidable(this.you, this.inbox)
  }

  /** Questions agents asked this person. */
  get asked(): Question[] {
    return (this.inbox?.questions ?? []).filter((q) => q.state === 'open').sort((a, b) => b.createdAt - a.createdAt)
  }

  /** Documents waiting for this person's yes (servers from 0.2.49), oldest first: the longest waiting. */
  get waitingDocuments(): WaitingDocument[] {
    return [...(this.inbox?.documents ?? [])].sort((a, b) => a.updatedAt - b.updatedAt)
  }

  /** Everything that waits on this person. */
  get waitingCount(): number { return this.pendingApprovals.length + this.asked.length + this.waitingDocuments.length + this.proposals().length }

  /** Who is at work on what this person asked. Without the line, nobody knows. */
  get working(): AtWork[] {
    return this.phase === 'live' ? this.replyBook.working : []
  }

  /** The agents at work in a conversation, each one once. */
  workingIn(conversationId: string): string[] {
    return [...new Set(this.working.filter((w) => w.conversationId === conversationId).map((w) => w.agentId))]
  }

  get upcomingRoutines(): Routine[] {
    if (!this.has('routines')) return []
    return this.routines.filter((r) => r.enabled && r.nextAt !== null).sort((a, b) => (a.nextAt ?? 0) - (b.nextAt ?? 0))
  }

  isWorking(agentId: string): boolean {
    return this.working.some((w) => w.agentId === agentId)
  }

  // MARK: actions

  /**
   * True once the server has it. A line that broke mid-way may have delivered it anyway: then it
   * shows up in the conversation in a few seconds, and that counts as sent (no double).
   * `more`: the send's own id, and the leave for the agents to have the files (leaveParams). With a leave, null when the
   * line went before the message did: nothing was written, and who it calls has to be checked again.
   */
  async send(text: string, conversationId: string, thread: string | null = null, images: Record<string, JSON>[] = [], files: Record<string, JSON>[] = [], more: Record<string, JSON> = {}): Promise<boolean | null> {
    const p: Record<string, JSON> = { conversationId, text, ...more }
    if (thread !== null) p.threadId = thread
    if (images.length > 0) p.images = images
    // Files that aren't photos go with the message: the server keeps them with it and reads them for the agents.
    if (files.length > 0) p.files = files
    const outgoing = new Outgoing(conversationId, thread, text, this.stored.values())
    try {
      await this.link.call('sendMessage', p)
      return true
    } catch (e) {
      if (e instanceof Link.Failure.Refused) {
        this.problem = t('Não consegui enviar a mensagem.') + ' ' + e.why
        return false
      }
      if (more.shareFiles === true && e instanceof Link.Failure.Gone) return null
      for (let i = 0; i < 20; i++) {
        for (const m of this.stored.values()) if (outgoing.matches(m) && this.isMine(m.author)) return true
        await delay(500)
      }
      this.problem = t('Envio sem confirmação. Confira a conversa antes de repetir.')
      return false
    }
  }

  private calledBy(text: string, conversationId: string): Agent[] {
    return calledBy(text, this.conversation(conversationId), this.agents, this.isShared)
  }

  /** The option to send a message's files to the agents it calls: only once the server said that they answer. */
  fileOffer(text: string, conversationId: string, files: readonly AttachedFile[]): FileOffer | null {
    if (!this.loaded || !this.replyBook.active) return null
    return fileOffer(text, files, this.calledBy(text, conversationId), (a) => !this.computers.lost && this.computers.standing(a) === 'ready')
  }

  /** Earlier messages of a conversation, from the server, before what's here. False when there are none. */
  async loadOlder(conversationId: string, through?: string): Promise<boolean> {
    const asked = this.history.older(conversationId)
    if (asked === null) return false
    try {
      const o = obj(await this.link.call('olderMessages', { conversationId, before: asked.before, ...(through ? { through } : {}) }))
      if (!this.history.counts(asked)) return false
      if (!Array.isArray(o?.messages)) throw new Error('Invalid history')
      const page = Message.list(o.messages)
      this.history.join(asked, page, num(o.since) ?? null)
      this.bumpRevision()
      return page.length > 0
    } catch (e) {
      if (isCancel(e)) throw e
      if (this.history.counts(asked)) this.problem = t('Não consegui trazer as mensagens anteriores.')
      return false
    }
  }

  // The replies this person asked for, by conversation: read when it opens, then kept by the server's news.
  private readonly replyBook = new ReplyBook()

  /** Waiting or being written. */
  goingReplies(conversationId: string, threadId: string | null): AgentReply[] {
    return this.phase === 'live' ? this.replyBook.going(conversationId, threadId) : []
  }

  /** Ended without a whole answer, with another go. */
  replyAttempts(conversationId: string, threadId: string | null): AgentReply[] {
    if (this.phase !== 'live') return []
    return this.replyBook
      .attempts(conversationId, threadId, (id) => this.agent(id)?.archived === true)
      .filter((r) => (r.attempt === 'continue' ? this.serves('continueAgentReply') : this.serves('retryAgentReply')))
  }

  /** Ended badly, with nothing to try. */
  replyOver(conversationId: string, threadId: string | null): AgentReply | null {
    return this.phase === 'live' ? this.replyBook.over(conversationId, threadId, (id) => this.agent(id)?.archived === true) : null
  }

  /** Agents are paused, and this conversation says so over its field. */
  pausedOver(conversationId: string, threadId: string | null): boolean {
    const c = this.conversation(conversationId)
    return this.replyBook.pausedOver(conversationId, threadId, c !== null && !c.isChannel && this.agent(c.name) !== null)
  }

  /** Another go at it would be refused: it was repeated already, here or on another device. */
  attemptGone(reply: AgentReply): boolean {
    return this.phase === 'live' && this.replyBook.gone(reply)
  }

  /** The words of a reply being written: only the views that show them follow them (`useLive`). */
  live(reply: AgentReply): LiveText {
    let l = this.lives.get(reply.id)
    if (!l) {
      l = { conversationId: reply.conversationId, words: new LiveText(this.replyBook.words(reply.conversationId, reply.id)) }
      this.lives.set(reply.id, l)
    }
    return l.words
  }

  private showWords(conversationId: string): void {
    for (const [id, l] of this.lives) if (l.conversationId === conversationId) l.words.text = this.replyBook.words(conversationId, id)
  }

  private repliesChanged(conversationId: string): void {
    this.showWords(conversationId)
    this.tellCleared()
    this.changed()
  }

  /** Decisions whose answer was lost: how they ended, now that it is here. */
  private tellCleared(): void {
    const ended = this.replyBook.cleared()
    for (const p of ended) this.ownWords.delete(p.id)
    const endings = [...new Set(ended.map((p) => p.ending ?? 'unseen'))]
    const [well, badly] = [true, false].map((asAsked) => endings.filter((e) => endsWell(e) === asAsked).map(endingWords).join(' '))
    if (well) this.tell(well, true, true)
    if (badly) this.tell(badly, false, true)
  }

  private toldWell = new Told()
  private toldBadly = new Told()
  /** Says how a decision ended, over what was said of another unless that one's answer was `lost`. */
  tell(words: string, well: boolean, lost = false): void {
    if (well) this.notice = this.toldWell.next(this.notice, words, lost)
    else this.problem = this.toldBadly.next(this.problem, words, lost)
  }

  /** With the AI service out too: what waits for this person can still be decided. */
  private async loadReplies(conversationId: string): Promise<Reading> {
    if (this.phase !== 'live' || !this.serves('agentReplies') || this.history.gone(conversationId)) return 'failed'
    const since = this.replyBook.reading()
    try {
      const list = await this.link.call('agentReplies', { conversationId }, AgentReply.list)
      if (!this.replyBook.read(conversationId, since, list)) return 'overtaken'
      this.repliesChanged(conversationId)
      return 'taken'
    } catch { // The news of each reply still comes down the stream.
      return 'failed'
    }
  }

  private loadOpenReplies(others: readonly string[] = []): void {
    for (const id of new Set([...this._onScreen, ...others, ...this.replyBook.doubtful])) void this.loadReplies(id)
  }

  private readonly inboxBook = new InboxBook()
  private inboxTimer: ReturnType<typeof setTimeout> | undefined
  private readonly elapsed = new Elapsed()
  private readonly routineReads = new Reread()
  /** What an access that changed may have taken from this person, until it is read again. */
  private readonly unsure = new Set<Reread>()
  /** What an access took since the last snapshot was asked for. */
  private readonly withdrawn = new Set<Reread>()
  /** The server said something changed while a snapshot was on its way, which may be from before it. */
  private newsMeanwhile = false

  /** The inbox again, when the server only says it changed. */
  private async readInbox(): Promise<void> {
    this.newsMeanwhile = true
    if (this.phase !== 'live' || !this.serves('inbox')) return
    const asked = this.inboxBook.ask()
    if (asked === null) return
    let read: Inbox | null = null
    try {
      read = await this.link.call('inbox', Inbox)
    } catch { /* What's here stays, and the book says when to try again. */ }
    const next = this.inboxBook.ended(asked, read, this.elapsed.now(), !this.closed && this.phase === 'live')
    this.showInbox()
    if (next === 'again') void this.readInbox()
    else if (next === 'whole') void this.reload()
  }

  /** What the book says goes on screen, and its timer runs for what comes next. */
  private showInbox(): void {
    this.set('inbox', this.inboxBook.shown)
    this.timeInbox()
  }

  private timeInbox(): void {
    clearTimeout(this.inboxTimer)
    const wait = this.stopIncoming === null ? null : this.inboxBook.wait(this.elapsed.now())
    this.inboxTimer = wait === null ? undefined : setTimeout(() => this.lookAtInbox(), wait)
  }

  /** A question's time may be over, or a read that failed may be due again. */
  private lookAtInbox(): void {
    const read = this.inboxBook.tick(this.elapsed.now())
    this.showInbox()
    if (read) void this.readInbox()
  }

  /** What's in the inbox is what this person may see now. False: an access changed, and it is empty until it is read again. */
  get inboxKnown(): boolean { return this.inboxBook.known }

  /** An access changed: the inbox empties now, as on the page, and is read again. */
  private withdrawInbox(): void {
    if (!this.onPostgres || !this.serves('inbox')) return
    this.inboxBook.withdraw()
    this.showInbox()
    void this.readInbox()
  }

  /** The routines again: the server only says they changed. */
  private async readRoutines(): Promise<void> {
    this.newsMeanwhile = true
    if (this.phase !== 'live' || !this.onPostgres || !this.serves('listRoutines') || !this.routineReads.ask()) return
    let read: Routine[] | null = null
    try {
      read = await this.link.call('listRoutines', Routine.list)
    } catch { /* What's here stays: the next news, or the next snapshot, brings them. */ }
    const { keep, again } = this.routineReads.ended()
    if (this.closed || this.phase !== 'live') return
    if (read !== null && keep) {
      this.routines = read
      this.unsure.delete(this.routineReads)
    }
    if (again) void this.readRoutines()
    else if (this.unsure.has(this.routineReads)) void this.reload()
  }

  /** An access changed: the routines it may have taken leave now, as on the page, and all are read again. */
  private withdrawRoutines(lost: (r: Routine) => boolean): void {
    if (!this.onPostgres || !this.serves('listRoutines')) return
    if (this.routines.some(lost)) this.routines = this.routines.filter((r) => !lost(r))
    this.unsure.add(this.routineReads)
    this.withdrawn.add(this.routineReads)
    this.routineReads.told()
    void this.readRoutines()
  }

  async stopReply(reply: AgentReply): Promise<void> {
    await this.act('cancelAgentReply', { id: reply.id }, t('Não consegui parar.'))
    await this.loadReplies(reply.conversationId)
  }

  /** Another go at a reply, from the start (with a direction, if any) or from where it was cut. Throws what the server refused. */
  async attemptReply(reply: AgentReply, direction: string): Promise<void> {
    const note = direction.trim()
    try {
      if (reply.attempt === 'continue') await this.request('continueAgentReply', { id: reply.id })
      else await this.request('retryAgentReply', { id: reply.id, ...(note.length > 0 ? { note } : {}) })
    } finally {
      void this.loadReplies(reply.conversationId)
    }
  }

  /** The time zone a proposed routine's times are in. */
  serverZone: string | null = null

  private get showsProposals(): boolean { return this.phase === 'live' && this.serves('decideApproval') }

  /** What agents propose, waiting for this person: in a conversation, in a thread, or everywhere. */
  proposals(conversationId: string | null = null, threadId: string | null = null): AgentReply[] {
    return this.showsProposals ? this.replyBook.proposed(conversationId, threadId) : []
  }

  waitsOver(messageId: string): boolean { return this.showsProposals && this.replyBook.waitsOver(messageId) }

  /** The latest one in a conversation that ended while this phone had it waiting, until it is closed. */
  endedProposal(conversationId: string, threadId: string | null): AgentReply | null {
    return this.showsProposals ? this.replyBook.ended(conversationId, threadId) : null
  }

  closeProposal(id: string): void {
    this.replyBook.close(id)
    this.changed()
  }

  /** How the ones of the conversations read so far ended, the newest first. */
  endedProposals(): AgentReply[] {
    return this.showsProposals ? this.replyBook.allEnded() : []
  }

  // What this person wrote over a proposal and hasn't approved, by proposal: every card of it shows the same.
  private readonly ownWords = new Map<string, OwnTexts>()
  wordsOver(id: string): OwnTexts | null { return this.ownWords.get(id) ?? null }
  writeOver(id: string, texts: OwnTexts | null): void {
    if (texts === null) this.ownWords.delete(id)
    else this.ownWords.set(id, texts)
    this.changed()
  }

  // What is still in the editor of each: the card, and the editor with it, go while the line is down.
  private readonly typedWords = new Map<string, OwnTexts>()
  wordsTyped(id: string): OwnTexts | null { return this.typedWords.get(id) ?? null }
  /** Redraws nothing: only the editor, which knows it already, shows it. */
  typeOver(id: string, texts: OwnTexts | null): void {
    if (texts === null) this.typedWords.delete(id)
    else this.typedWords.set(id, texts)
  }

  private readonly shelves = new Set<MemoryShelf>()
  /** A screen with agents' memories: what it read goes when this person may no longer read it. Returns how to end it. */
  shows(shelf: MemoryShelf): () => void {
    this.shelves.add(shelf)
    return () => { this.shelves.delete(shelf) }
  }

  private readonly sources = new Set<SourcesShelf>()
  /** The screen of a routine, with what it can look up: read now, or as soon as the line opens. Returns how to end it. */
  showsSources(shelf: SourcesShelf): () => void {
    this.sources.add(shelf)
    if (this.phase === 'live') void shelf.load()
    return () => { this.sources.delete(shelf) }
  }

  private readonly deciding = new Turns()
  private visit = 0 // goes up when this phone is signed out
  isDeciding(reply: AgentReply): boolean { return this.deciding.has(reply.proposal?.id ?? '') }

  /**
   * Approves or refuses what an agent proposed; `texts` are the words approved in place of the agent's, as the card
   * showed them. Returns the proposal as it ended, 'unconfirmed' when the server took it, or may have, but this phone
   * couldn't read how it ended (it is told once it is read: tellCleared), or null when there is nothing to say: it was
   * already deciding it, or was signed out or lost the conversation meanwhile. Throws what the server refused.
   */
  async decideProposal(reply: AgentReply, approve: boolean, texts: OwnTexts | null = null): Promise<ToolProposal | 'unconfirmed' | null> {
    const p = reply.proposal
    if (p === null || !p.decidable) return null
    const { visit } = this
    const left = (): boolean => visit !== this.visit || this.history.gone(reply.conversationId)
    try {
      return await this.deciding.run(p.id, async () => {
        this.changed()
        const doubted = this.replyBook.trust(p.id)
        const params: Record<string, JSON> = { id: p.id, decision: approve ? 'approved' : 'refused' }
        if (approve && texts !== null && Object.keys(texts).length > 0) params.texts = { ...texts }
        let failed: unknown = null
        try {
          await this.request('decideApproval', params)
        } catch (e) {
          failed = e
        }
        if (left()) return null
        this.replyBook.decided(reply.conversationId, failed === null ? reply.id : null)
        const { known, proposal: now } = await readBack(
          failed === null,
          async () => (left() ? 'failed' : this.loadReplies(reply.conversationId)),
          () => this.replyBook.proposal(reply.conversationId, p.id),
        )
        if (left()) return null
        const lost = failed instanceof Refusal && failed.offline
        // The answer to this one was lost, or to one before it: it may have been decided, and how it is now says so.
        if (now?.waits === false && (failed === null || lost || doubted)) {
          this.ownWords.delete(p.id)
          return now
        }
        if (failed === null || lost || doubted) this.replyBook.doubt(reply.conversationId, p.id)
        if (failed !== null && (!lost || (known && now?.waits === true))) throw failed
        if (failed === null) this.ownWords.delete(p.id)
        return 'unconfirmed'
      })
    } finally {
      this.changed()
    }
  }

  async decide(a: Approval, approve: boolean, reason: string | null = null, always = false): Promise<void> {
    const p: Record<string, JSON> = { id: a.id, decision: approve ? 'approved' : 'refused' }
    if (always) p.always = true
    if (reason) p.reason = reason
    await this.request('decideApproval', p)
  }

  /**
   * Approves a document, or sends it back with what to change (`note`, required then). The version
   * seen goes along: a newer one that arrived meanwhile is refused, never approved unseen.
   */
  async decideDocument(d: WaitingDocument, approve: boolean, note: string | null = null): Promise<void> {
    if (this.waitingDocuments.find(item => item.id === d.id)?.version !== d.version) throw new Refusal(t('Confira a versão mais recente.'))
    const p: Record<string, JSON> = { id: d.id, ok: approve, version: d.version }
    if (note != null && note.length > 0) p.note = note
    await this.request('docDecide', p)
    this.notice = approve ? t('Documento aprovado') : t('Ajustes solicitados')
    await this.reload()
  }

  setEnabled(r: Routine, on: boolean): Promise<void> {
    return this.act('saveRoutine', turned(r, on), on ? t('Não consegui ligar a rotina.') : t('Não consegui desligar a rotina.'))
  }

  run(r: Routine): Promise<void> { return this.act('runRoutine', { id: r.id }, t('Não consegui rodar a rotina.')) }

  // people
  async answer(q: Question, text: string): Promise<void> { await this.request('answerQuestion', { id: q.id, text }) }
  /** Closes the question without an answer: the agent isn't woken. */
  dismissQuestion(q: Question): Promise<void> {
    const dismissing = this.dismissing.get(q.id) ?? this.closeQuestion(q.id).finally(() => this.dismissing.delete(q.id))
    this.dismissing.set(q.id, dismissing)
    return dismissing
  }
  /** On their way: a second tap waits for the first, and hears how it ended. */
  private readonly dismissing = new Map<string, Promise<void>>()
  private async closeQuestion(id: string): Promise<void> {
    await this.request('cancelQuestion', { messageId: id })
    this.inboxBook.dismissed(id)
    this.showInbox()
  }
  // A question with decisions (ask_user's options), answered on its card: each answer is kept on
  // the asking message as it's given (null clears it), and sending turns them into my message.
  answerDecision(messageId: string, index: number, answer: Answer | null): Promise<void> {
    return this.act('answerDecision', { messageId, index, answer: answer?.json ?? null }, t('Não consegui guardar a resposta.'))
  }
  submitDecisions(messageId: string): Promise<void> { return this.act('submitDecisions', { messageId }, t('Não consegui enviar as respostas.')) }
  /** Without `about`, what they said they do stays as it is. */
  async setMyName(name: string, about?: string): Promise<void> {
    await this.saveProfile('setMyName', { name, ...(about !== undefined && { about }) })
    this.needsName = false
  }
  /** What someone said they do when they joined, saved behind the screens: a banner when it fails. */
  async tellAbout(name: string, about: string): Promise<void> {
    const picks = this.picks
    try {
      await this.saveProfile('setMyName', { name, about })
    } catch (e) {
      if (picks !== this.picks || this.closed || !(e instanceof Refusal)) return
      this.problem = e.offline ? e.why : `${t('Não consegui salvar o que você faz.')} ${e.why}`
    }
  }
  /** Null takes it off. */
  setMyPicture(picture: string | null): Promise<void> { return this.saveProfile('setMyPicture', { picture }) }
  private saveProfile(method: string, sent: ProfileChange): Promise<void> {
    return this.saving(() => this.request(method, { ...sent }), () => profileHas(this.me, sent), t('A resposta do servidor não chegou, e não deu para saber se o perfil foi salvo. Confira quando a conexão voltar.'))
  }
  /** Without an answer it may have been saved: the whole state, read again, says so (`has`), and else nobody knows (`unsure`). */
  private async saving(write: () => Promise<unknown>, has: () => boolean, unsure: string): Promise<void> {
    const picks = this.picks
    try {
      await write()
    } catch (e) {
      if (!(e instanceof Refusal) || !e.offline || picks !== this.picks || this.closed) throw e
      const read = await this.reload()
      if (picks !== this.picks || this.closed) throw e
      if (read && has()) return
      throw new Refusal(unsure, true)
    }
  }
  /** Leaving this Tucano for good. */
  async leave(): Promise<void> { await this.request('leave') }
  async removePerson(id: string): Promise<void> { await this.request('removePerson', { id }) }
  watch(r: Routine, on: boolean): Promise<void> { return this.act('watchRoutine', { id: r.id, on }, t('Não consegui mudar o aviso.')) }
  /** May change this routine: admins any; a member their own. */
  canEdit(r: Routine): boolean { return this.isAdmin || (!r.isTeams && (r.owner === null || r.owner === this.you)) }
  forget(m: Memory): Promise<void> { return this.act('forgetMemory', { id: m.id }, t('Não consegui esquecer.')) }

  async dm(agent: Agent): Promise<string | null> {
    const known = this.conversations.find((c) => !c.isChannel && c.name === agent.id)
    if (known) return known.id
    let id: string | null = null
    try { id = plain(await this.link.call('openDm', { agentId: agent.id })) ?? null } catch {}
    if (id !== null) return id
    this.problem = t('Não consegui abrir a conversa com %@.', agent.name)
    return null
  }

  private readonly keeping = new Turns()
  /** The wiki takes this message: elsewhere the server always says no. */
  keepsInWiki(m: Message): boolean { return this.serves('wikiKeepMessage') && wikiTakes(m, this.conversation(m.conversationId)) }
  /** Copies a message's text to the wiki, for everyone. False when it is on its way already. Throws what the server refused. */
  async keepInWiki(m: Message): Promise<boolean> {
    const visit = this.visit
    const kept = await this.keeping.run(m.id, async () => {
      // The answer counts the pages it changed: always none, for the text alone is kept.
      await this.request('wikiKeepMessage', { messageId: m.id })
      if (visit === this.visit) this.notice = t('Mensagem guardada na wiki')
      return true
    })
    return kept === true
  }
  wiki(): Promise<WikiIndex> { return this.request('wiki', {}, WikiIndex) }
  wikiPage(title: string): Promise<WikiPage> { return this.request('wikiPage', { title }, WikiPage) }
  async wikiSearch(q: string): Promise<WikiHit[]> { return this.has('wiki') ? this.request('wikiSearch', { q }, WikiHit.list) : [] }

  focusMessage: string | null = null
  openResult(m: Message): void {
    this.focusMessage = m.id
    this.go(m.threadId ? Route.Thread(m.conversationId, m.threadId) : Route.Chat(m.conversationId))
  }
  async openHit(conversationId: string, id: string): Promise<void> {
    if (!this.messages.has(id)) await this.loadOlder(conversationId, id)
    const m = this.messages.get(id)
    if (m) this.openResult(m)
    else this.problem = t('Mensagem indisponível. Atualize a conversa.')
  }
  go(r: Route): void { this.route = r }

  /** What an agent showed with a message (or, without one, all of them). */
  get artifacts(): Artifact[] { return this.s.artifacts }
  set artifacts(v: Artifact[]) { this.set('artifacts', v) }
  artifactsOf(messageId: string): Artifact[] { return this.s.artifacts.filter((a) => a.messageId === messageId) }

  /** A file of the server's, signed in; pictures are kept while the app runs. */
  private fetched = new Map<string, Uint8Array>()
  async fetch(path: string): Promise<Uint8Array> {
    const kept = this.fetched.get(path)
    if (kept) return kept
    const d = await this.link.fetch(path)
    if (d.length < 8_000_000) this.fetched.set(path, d)
    return d
  }

  async upload(data: string | Uint8Array | Blob, name: string): Promise<string> {
    try {
      return await this.link.upload(data, name, true)
    } catch (e) {
      if (e instanceof Link.Failure.Refused) throw new Refusal(e.why)
      throw new Refusal(t('Não consegui enviar o arquivo.'))
    }
  }

  // MARK: what the "Tucano completo" did, now here: the same calls its page makes

  /** A call whose refusal the form shows: it throws the server's own words. */
  async request(method: string, params?: Record<string, JSON>, type?: undefined, late?: string): Promise<JSON | null>
  /** `late`: what to say when the answer takes too long, for a call that may. */
  async request<T>(method: string, params: Record<string, JSON>, type: DecodableLike<T>, late?: string): Promise<T>
  async request<T>(method: string, params: Record<string, JSON> = {}, type?: DecodableLike<T>, late?: string): Promise<JSON | null | T> {
    let json: JSON | null
    try {
      json = await this.link.call(method, params)
    } catch (e) {
      if (e instanceof Link.Failure.Refused) throw new Refusal(e.why, false, e.code)
      if (late !== undefined && e instanceof Link.Failure.Timeout) throw new Refusal(late)
      throw new Refusal(t('Sem conexão com o seu Tucano.'), true)
    }
    if (type === undefined) return json
    if (json === null) throw new Refusal(t('Resposta vazia do servidor.'))
    try {
      return decodeWith(json, type)
    } catch (e) {
      if (e instanceof DecodingError) throw new Refusal(t('Resposta inesperada do servidor.'))
      throw e
    }
  }

  /** Fire and forget, with a banner when it fails. */
  perform(method: string, params: Record<string, JSON> = {}, failed: string): Promise<void> { return this.act(method, params, failed) }

  // the wiki's pending changes
  wikiChanges(state = 'pending'): Promise<WikiChange[]> { return this.request('wikiChanges', { state }, WikiChange.list) }
  applyWikiChange(id: string): Promise<WikiChange> { return this.request('wikiApplyChange', { id }, WikiChange) }
  async refuseWikiChange(id: string): Promise<void> { await this.request('wikiRefuseChange', { id }) }
  saveWikiPage(title: string, body: string, kind: string | null, expectedHash: string | null): Promise<WikiPage> {
    const p: Record<string, JSON> = { title, body }
    if (kind) p.kind = kind
    if (expectedHash) p.expectedHash = expectedHash
    return this.request('wikiSave', p, WikiPage)
  }
  undoWikiChange(id: string): Promise<void> { return this.act('wikiUndoChange', { id }, t('Não consegui desfazer.')) }
  async redoWikiChange(id: string): Promise<void> { await this.request('wikiRedoChange', { id }) }

  // the wiki's pages, what it is made from and its review
  readonly wikiDesk = new WikiDesk(this)
  async saveWikiSchema(text: string): Promise<void> { await this.request('wikiSaveSchema', { text }) }
  async addWikiNote(text: string, title: string): Promise<void> { await this.request('wikiAddNote', { text, ...(title.length > 0 && { title }) }) }
  async addWikiLink(url: string): Promise<void> { await this.request('wikiAddLink', { url }) }
  async addWikiFile(name: string, data: string): Promise<void> { await this.request('wikiAddFile', { name, data }) }
  ingestAgain(source: string): Promise<void> { return this.act('wikiIngestAgain', { id: source }, t('Não consegui.')) }
  runWikiReview(): Promise<void> { return this.act('wikiRunReview', {}, t('Não consegui começar a revisão.')) }
  dismissFinding(id: string): Promise<void> { return this.act('wikiDismissFinding', { id }, t('Não consegui.')) }

  // agents
  /** The pause is why no agent answers now: said to everyone, where the page says it. */
  get saysPaused(): boolean { return this.s.agentAccess.saysPaused(this.paused) }
  /** May create agents and change them: the server says who, whatever their role. */
  get managesAgents(): boolean { return this.s.agentAccess.manage && this.serves('createAgent', 'updateAgent') }
  /** May take agents out in a file, and bring them in from one: who manages them, as the page has it. */
  get exportsAgents(): boolean { return this.s.agentAccess.manage && this.serves('exportAgents') }
  get importsAgents(): boolean { return this.s.agentAccess.manage && this.serves('previewAgentFile', 'importAgentFile') }
  /** An AI service can write what a new agent does, from a few words. */
  get draftsAgents(): boolean { return this.managesAgents && this.s.agentAccess.answers && this.serves('draftAgent') }
  /** What may be done to this agent: its form, bringing it back, or nothing. */
  offers(a: Agent): 'edit' | 'restore' | null { return this.managesAgents ? this.s.agentAccess.offers(a) : null }
  /** A new agent may start in test, seen only by who manages agents. `first`: the first of all, which never does. */
  testsAgents(first = false): boolean { return this.managesAgents && this.serves('releaseAgent') && this.s.agentAccess.testsFirst(this.me, this.people, first) }
  private readonly agentReleases = new AgentReleases(this, () => this.changed())
  /** May give this agent in test to the team. */
  releases(a: Agent): boolean { return this.serves('releaseAgent') && this.s.agentAccess.releases(a) }
  releasing(id: string): boolean { return this.agentReleases.going(id) }
  /** True once the team has it; false when there is nothing to say. */
  releaseAgent(id: string): Promise<boolean> { return this.agentReleases.release(id) }
  editsChannel(c: Conversation): boolean { return editsChannel(c, this.you, this.people) }
  /**
   * Makes the agent and puts it in its channels: its id, or null when this person doesn't see it.
   * Made, it stays, even when a channel doesn't take it.
   */
  async createAgent(form: AgentFields, handleTyped: boolean, first = false): Promise<string | null> {
    const { visit } = this
    const f = { ...form, testing: form.testing && this.testsAgents(first) }
    const id = await this.makeAgent(f, handleTyped, first)
    if (id === null || visit !== this.visit) return null
    if (first) this.set('firstSetup', { agentId: id, later: false })
    const read = this.agent(id) !== null || (await this.reload())
    if (visit !== this.visit) return null
    if (this.agent(id) === null) {
      const why = unseen(f, read)
      // The server would leave it out of the channels too, and say nothing.
      this.problem = why === 'no-access'
        ? t('%@ foi criado, mas você ainda não vê esse agente. Peça acesso ao dono ou a um administrador.', f.name.trim())
        : t('%@ foi criado, mas o app perdeu contato com o servidor e ainda não mostra esse agente. Confira a lista quando a conexão voltar.', f.name.trim())
          + (why === 'not-read-nor-placed' ? ` ${t('Ele ainda não entrou nos canais que você escolheu.')}` : '')
      return null
    }
    if (inTest(this.agent(id)!)) return id
    if (f.testing) this.problem = t('%@ já está disponível para a equipe.', f.name.trim())
    const left: string[] = []
    for (const c of channelChanges(id, newAgent, f, this.conversations)) {
      try { await this.setMembers(c.id, c.agentIds) } catch { left.push(`#${this.conversation(c.id)?.name ?? ''}`) }
      if (visit !== this.visit) return null
    }
    if (left.length > 0) this.problem = t('%@ foi criado, mas não entrou em %@.', f.name.trim(), left.join(', '))
    return id
  }
  private lostCreation: LostCreation | null = null
  /** The agent with this name that a creation made though its answer never came. */
  madeBefore(name: string): Agent | null { return madeAfterAll(this.lostCreation, name, this.agents) }
  /** Tells the refusal of a name apart from the others. */
  private async naming<T>(call: Promise<T>): Promise<T> {
    try { return await call } catch (e) { throw e instanceof Refusal && nameTaken(e) ? new NameTaken(e.why) : e }
  }
  /**
   * Makes the agent; asked again after an answer that never came, goes on with the one it made. Null when this phone was
   * signed out meanwhile: nothing more is sent, since it would go as whoever comes next.
   */
  private async makeAgent(f: AgentFields, handleTyped: boolean, first: boolean): Promise<string | null> {
    const { visit } = this
    const lost = this.lostCreation
    const read = lost === null || this.madeBefore(f.name) !== null || (await this.reload())
    if (visit !== this.visit) return null
    const made = this.madeBefore(f.name)
    if (lost !== null && made !== null) {
      const p = changes(made.id, { ...lost.asked, name: made.name, handle: handleTyped ? made.handle : f.handle }, f)
      if (p !== null) await this.naming(this.request('updateAgent', p))
      if (visit !== this.visit) return null
      if (lost.asked.testing && !f.testing) {
        await this.request('releaseAgent', { id: made.id })
        await this.reload()
        if (visit !== this.visit) return null
      }
      this.lostCreation = null
      return made.id
    }
    const before = new Set(this.agents.map((a) => a.id))
    try {
      return (await this.naming(this.request('createAgent', { ...creation(f, handleTyped), ...(first && { first }) }, Agent))).id
    } catch (e) {
      if (e instanceof NameTaken && mayBeMade(lost, f.name, this.me, read)) {
        throw new NameTaken(t('Esse nome já está em uso, talvez pelo agente que você acabou de criar e ainda não vê. Confirme com o dono ou um administrador antes de criar outro.'))
      }
      if (e instanceof Refusal && e.offline && visit === this.visit) this.lostCreation = { asked: f, before }
      throw e
    }
  }
  /**
   * Sends what changed of an agent since its form opened (`was`), then the channels it goes into or leaves. `mayBeSaved`:
   * the server took the change, or its answer never came. Not called for one it refused.
   */
  async updateAgent(a: Agent, was: AgentFields, now: AgentFields, mayBeSaved: () => void = () => {}): Promise<void> {
    const p = changes(a.id, was, now)
    if (p !== null) {
      try {
        await this.naming(this.request('updateAgent', p))
      } catch (e) {
        if (e instanceof Refusal && e.offline) mayBeSaved()
        throw e
      }
      mayBeSaved()
    }
    for (const c of channelChanges(a.id, was, now, this.conversations)) await this.setMembers(c.id, c.agentIds)
  }
  /** What an agent for this job would be told. Nothing is saved. */
  draftAgent(job: string, ai: AiChoice | null): Promise<JobDraft> {
    return this.request('draftAgent', { job: job.trim(), ...(ai !== null && { ai: { ...ai } }) }, JobDraft, t('O rascunho está demorando demais. Tente de novo daqui a pouco.'))
  }
  /** What is connected here for an agent to answer through. */
  aiOptions(): Promise<AiOptions> { return this.request('aiOptions', {}, AiOptions) }
  /** Opens where an agent is at work. */
  openWork(w: AtWork): void {
    if (w.threadId !== null) this.openAt(w.conversationId, w.threadId)
    else this.go(Route.Chat(w.conversationId))
  }
  private openAt(conversationId: string, root: string): void {
    const c = this.conversation(conversationId)
    if (!c) return
    this.go(c.isChannel ? Route.Thread(conversationId, root) : Route.Chat(conversationId))
  }
  async archiveAgent(id: string, archived: boolean): Promise<void> { await this.request('archiveAgent', { id, archived }) }

  // channels
  async createChannel(name: string): Promise<string | null> { return plain(await this.request('createChannel', { name })) ?? null }
  async renameChannel(id: string, name: string): Promise<void> { await this.request('renameChannel', { id, name }) }
  async setTopic(id: string, topic: string): Promise<void> { await this.request('setTopic', { id, topic }) }
  async setMembers(id: string, agents: string[]): Promise<void> { await this.request('setChannelMembers', { id, agentIds: agents }) }
  async deleteConversation(id: string): Promise<void> { await this.request('deleteConversation', { id }) }

  // summaries
  /** A thread's summary isn't this person's to read: what it covers is from before people came in. */
  hidesSummary(rootId: string): boolean {
    const root = this.messageById(rootId)
    return root !== null && this.history.hidesSummary(root)
  }
  /** What the agents remember of a conversation's older part, or of a thread's, as it is now. */
  async openSummary(conversationId: string, root: Message | null): Promise<OpenSummary> {
    if (root !== null) {
      const now = this.messageById(root.id) ?? root
      return OpenSummary.thread(now.id, now.threadSummary ?? '', now.threadSummaryAt)
    }
    const c = this.conversation(conversationId)
    if (c?.isChannel && this.onPostgres && this.serves('channelSummary')) return OpenSummary.channel(conversationId, await this.request('channelSummary', { conversationId }, ChannelSummary))
    return OpenSummary.direct(conversationId, c?.summary ?? '')
  }
  async saveSummary(s: OpenSummary, text: string): Promise<void> {
    if (s.isThread) await this.request('editThreadSummary', s.changed(text))
    else await this.request('editSummary', s.changed(text))
  }
  async redoSummary(s: OpenSummary): Promise<void> {
    if (s.isThread) await this.request('summarizeThreadNow', s.redone)
    else await this.request('summarizeNow', s.redone)
  }

  // routines
  async removeRoutine(id: string): Promise<void> { await this.request('removeRoutine', { id }) }
  async checkTrigger(trigger: JSON): Promise<string> { return plain(await this.request('checkTrigger', { trigger })) ?? '' }

  // the connected services
  /** Sees and changes them: an admin, once the app knows who this is. */
  get managesConnections(): boolean { return this.you !== null && this.isAdmin && this.serves('connections') }

  private readonly connectionWork = new ConnectionWork()
  /** Nothing read before this counts any more: an answer to it is let go. */
  private forgetConnections(left = false): void {
    this.connectionWork.forget({ left })
    this.set('connections', null)
    this.set('connectionsUnread', false)
    this.set('refusedSignIn', null)
    this.changed()
  }

  /** The services as they are now. The news of them says nothing else. */
  async readConnections(): Promise<void> {
    if (this.phase !== 'live' || !this.managesConnections || !this.connectionWork.read()) return
    const { session } = this.connectionWork
    await this.askConnections()
    if (this.connectionWork.ended(session) === true && !this.closed) void this.readConnections()
  }

  /** What the server has now, shown unless something asked for after it already is. Null: there was no answer. */
  private async askConnections(): Promise<Connections | 'refused' | null> {
    const { session } = this.connectionWork
    const turn = this.connectionWork.turn()
    let read: Connections | 'refused' | null = null
    try {
      read = await this.link.call('connections', Connections)
    } catch (e) {
      // Without an answer, what's here stays, and the screen says that it may be old. A no is about who asks: nothing stays.
      if (e instanceof Link.Failure.Refused) read = 'refused'
    }
    if (this.closed || session !== this.connectionWork.session || !this.connectionWork.stands(turn)) return read
    this.set('connectionsUnread', !(read instanceof Connections))
    if (read !== null) this.set('connections', read === 'refused' ? null : read)
    return read
  }

  /** Being changed now: the service itself, or what one agent may do with it. */
  changingConnection(id: string, agentId?: string): boolean { return this.connectionWork.isChanging(agentId === undefined ? id : `${id} ${agentId}`) }

  /**
   * Once at a time for each thing changed, from the first tap and not from the next drawing. Null: it is on its way
   * already, or whoever asked has since lost the right or left. When the answer is lost, what the server has now says
   * whether it went through (`went`), and `doubt` is said when that can't be told either.
   */
  private async changeConnection<T>(key: string, asked: AskedOfConnections, went: T, doubt: string, change: () => Promise<T>): Promise<T | null> {
    const work = this.connectionWork
    if (!work.change(key)) return null
    this.changed()
    const { session } = work
    try {
      const done = await change()
      return session === work.session ? done : null
    } catch (e) {
      if (session !== work.session) return null
      if (!(e instanceof Refusal) || !e.offline) throw e
      const has = await this.askConnections()
      if (session !== work.session || has === 'refused') return null
      const how = howItWent(asked, has)
      if (how === 'done') return went
      throw how === 'undone' ? new Refusal(e.why) : new Refusal(doubt, true)
    } finally {
      // One of an older session holds nothing back any more, and the same thing may be under way in this one.
      if (work.changed(key, session)) this.changed()
    }
  }

  /** The same, with a banner when it fails or nobody can tell: whether it went through. */
  private async tryChange(key: string, asked: AskedOfConnections, failed: string, change: () => Promise<unknown>): Promise<boolean> {
    const doubt = t('A resposta do servidor não chegou, e não deu para saber se deu certo. Veja como está o conector antes de tentar de novo.')
    try {
      return (await this.changeConnection(key, asked, true, doubt, async () => { await change(); return true })) === true
    } catch (e) {
      const why = e instanceof Refusal ? e : null
      if (this.phase !== 'signedOut') this.problem = why?.offline ? why.why : why ? `${failed} ${why.why}` : failed
      return false
    }
  }

  /** Connects a service, or signs in again to one; what was typed goes up and is kept nowhere. Null: one is on its way already. */
  connect(target: ServiceTarget, typed: Typed): Promise<ConnectOutcome | null> {
    const doubt = t('Não sei se o serviço foi conectado. Confira a lista antes de tentar de novo.')
    const p = connectParams(target, typed)
    const asked = askedToConnect(target, typed, this.connections)
    const went: ConnectOutcome = { kind: 'connected' }
    if (target.kind !== 'again') return this.changeConnection('', asked, went, doubt, () => this.request('connectService', p, connectOutcome))
    return this.changeConnection(target.connection.id, asked, went, doubt, () => this.request('reconnectService', p, connectOutcome))
  }
  connectionTools(id: string): Promise<ConnectionTool[]> { return this.request('connectionTools', { id }, ConnectionTool.list) }
  async checkConnection(c: Connection): Promise<boolean> {
    const since = this.connections?.find(c.id)?.checkedAt ?? c.checkedAt
    const done = await this.tryChange(c.id, { kind: 'check', id: c.id, since }, t('Não consegui conferir.'), () => this.request('checkConnection', { id: c.id }))
    if (done) this.notice = t('%@ respondeu e as ferramentas estão atualizadas.', c.name)
    return done
  }
  renameConnection(c: Connection, name: string): Promise<boolean> {
    return this.tryChange(c.id, { kind: 'rename', id: c.id, name }, t('Não consegui mudar o nome.'), () => this.request('renameConnection', { id: c.id, name: name.trim() }))
  }
  removeConnection(c: Connection): Promise<boolean> {
    return this.tryChange(c.id, { kind: 'remove', id: c.id }, t('Não consegui remover.'), () => this.request('removeConnection', { id: c.id }))
  }
  setConnectionAccess(c: Connection, agentId: string, level: ConnectionLevel): Promise<boolean> {
    return this.tryChange(`${c.id} ${agentId}`, { kind: 'access', id: c.id, agentId, level }, t('Não consegui mudar o acesso.'), () => this.request('setConnectionAccess', { id: c.id, agentId, level }))
  }
  /**
   * Ends a sign-in whose page sent the person back to the app (SignInReturn). Gives what the server said, even to who
   * has left; and to the same link come twice at once, a doubt with nothing said: the first says how it ended.
   */
  async finishSignIn(back: SignInReturn): Promise<SignInEnd> {
    const work = this.connectionWork
    if (!work.finish(back.state)) return { kind: 'inDoubt' }
    const hearer = work.hearer
    const session = this.managesConnections ? work.session : null
    const end = await this.link.finishSignIn(back, L10n.isEnglish ? 'en' : 'pt-BR').finally(() => work.finished(back.state))
    if (this.closed || this.phase === 'signedOut' || hearer !== work.hearer || (session !== null && session !== work.session)) return end
    if (end.kind === 'signedOut') {
      this.phase = 'signedOut'
      return end
    }
    if (end.kind === 'connected') this.notice = t('%@ foi conectado.', end.name)
    else if (end.kind === 'refused') {
      const no = refusedSignIn(this.refusedSignIn, back.state, end.why)
      this.problem = no.why
      this.set('refusedSignIn', no)
    } else this.problem = t('Não sei se o serviço foi conectado. Confira a lista antes de tentar de novo.')
    void this.readConnections()
    return end
  }

  // the AI accounts
  /** What this person reaches of them, once the app knows who this is: all, for who runs the installation, or only their own. */
  get aiReach(): AiReach | null {
    if (this.you === null) return null
    if (this.isAdmin) return this.serves('aiSettings') ? 'installation' : null
    return this.serves('myAiAccounts') ? 'own' : null
  }

  /** A new one with each session and each reach: an answer to an older one is let go. */
  private aiReads = new Reread()
  private aiFor: AiReach | null = null
  private forgetAi(): void {
    this.aiReads = new Reread()
    this.aiFor = null
    this.set('ai', null)
    this.set('aiUnread', false)
    this.set('changingAi', new Set())
  }
  /** What was read belongs to who could read it: a role that changed starts over. */
  private followAi(again: boolean): void {
    const reach = this.aiReach
    const changed = reach !== this.aiFor
    if (changed) this.forgetAi()
    this.aiFor = reach
    if (again || changed) void this.readAi()
  }

  /** The accounts as they are now. The news of them says nothing else. */
  async readAi(): Promise<void> {
    const [reach, reads] = [this.aiReach, this.aiReads]
    if (this.phase !== 'live' || reach === null || reach !== this.aiFor || !reads.ask()) return
    let read: AiHere | null = null
    try {
      read = reach === 'installation' ? await this.link.call('aiSettings', AiHere.installation) : await this.link.call('myAiAccounts', AiHere.own)
    } catch (e) {
      // Refused, it isn't this person's to see. With no answer, what's here stays, and the screen says that it may be old.
      if (e instanceof Link.Failure.Refused && reads === this.aiReads) this.set('ai', null)
    }
    const { again } = reads.ended()
    if (this.closed || reads !== this.aiReads) return
    this.set('aiUnread', read === null)
    if (read !== null) this.set('ai', read)
    if (again) void this.readAi()
  }

  /** Being changed now: an account, a provider's key, or the default model (`default`). */
  changingAi(id: string): boolean { return this.s.changingAi.has(id) }
  /** Null: one is on its way already, or how it ended is no longer this person's to know: they signed out, or lost the right. */
  private async changeAi(id: string, change: () => Promise<unknown>): Promise<true | null> {
    if (this.s.changingAi.has(id)) return null
    this.set('changingAi', new Set([...this.s.changingAi, id]))
    const reads = this.aiReads
    try {
      await change()
      return reads === this.aiReads ? true : null
    } catch (e) {
      if (reads !== this.aiReads) return null
      throw e
    } finally {
      // One of an older reach holds nothing back any more, and the same thing may be under way in this one.
      if (reads === this.aiReads) this.set('changingAi', new Set([...this.s.changingAi].filter((k) => k !== id)))
    }
  }
  /** The same, with a banner when it fails: whether it went through. */
  private async tryAi(id: string, failed: string, change: () => Promise<unknown>): Promise<boolean> {
    try {
      return (await this.changeAi(id, change)) === true
    } catch (e) {
      this.problem = e instanceof Refusal ? `${failed} ${e.why}` : failed
      return false
    }
  }

  renameAiAccount(a: Subscription, name: string): Promise<boolean> {
    return this.tryAi(a.id, t('Não consegui mudar o nome.'), () => this.request('renameAiAccount', { id: a.id, name: name.trim() }))
  }
  removeAiAccount(a: Subscription): Promise<boolean> {
    return this.tryAi(a.id, t('Não consegui remover.'), () => this.request('removeAiAccount', { id: a.id }))
  }
  setAiAudience(a: Subscription, audience: Audience): Promise<boolean> {
    return this.tryAi(a.id, t('Não consegui mudar para quem ela responde.'), () => this.request('setAiAccountAudience', { id: a.id, audience }))
  }
  /** The provider checks it, and it goes up and is kept nowhere. Throws why it wasn't taken; false: one is on its way already, or the person left. */
  async connectAiKey(provider: string, key: string): Promise<boolean> {
    const late = t('O provedor está demorando demais. Confira a lista antes de tentar de novo.')
    return (await this.changeAi(provider, () => this.request('connectAiProvider', { provider, key: key.trim() }, undefined, late))) === true
  }
  async checkAiKey(provider: string, name: string): Promise<boolean> {
    const done = await this.tryAi(provider, t('Não consegui conferir.'), () => this.request('checkAiProvider', { provider }))
    if (done) this.notice = t('%@ aceitou a chave.', name)
    return done
  }
  removeAiKey(provider: string): Promise<boolean> {
    return this.tryAi(provider, t('Não consegui remover.'), () => this.request('removeAiProvider', { provider }))
  }
  setAiDefault(choice: AiChoice | null): Promise<boolean> {
    return this.tryAi('default', t('Não consegui mudar o modelo padrão.'), () => this.request('setAiDefault', { choice: choice === null ? null : { ...choice } }))
  }

  // skills
  private readonly skillBook = new SkillBook((method, params) => this.request(method, params), () => this.changed())
  /** The skills as this person may see and change them. */
  get library(): SkillLibrary { return new SkillLibrary(this.skillBook.skills, this.isAdmin, this.skillBook.standing) }
  async readSkills(): Promise<void> { await this.skillBook.read() }
  /** A form for a skill, or for a new one. */
  skillDesk(existing: Skill | null, changed?: () => void): SkillDesk { return new SkillDesk(this.skillBook, existing, changed) }
  skillVersions(id: string): Promise<SkillVersion[]> { return this.skillBook.versions(id, this.isAdmin) }
  archiveSkill(s: Skill, archived: boolean): Promise<boolean> { return this.said(this.skillBook.archive(s, archived), t('Não consegui arquivar.')) }
  removeSkill(s: Skill): Promise<boolean> { return this.said(this.skillBook.remove(s), t('Não consegui apagar.')) }
  restoreSkill(s: Skill, v: SkillVersion): Promise<boolean> { return this.said(this.skillBook.restore(s, v), t('Não consegui voltar.')) }
  /** Whether it went through; what the server refused goes to the banner. */
  private async said(change: Promise<SkillChange | ComputerChange>, failed: string): Promise<boolean> {
    const end = await change
    if (end.kind === 'failed') this.problem = end.error instanceof Refusal && !end.error.offline ? `${failed} ${end.error.why}` : failed
    return end.kind === 'done'
  }

  // the agents' computers
  readonly computers = new ComputerBook(this, () => this.changed())
  /** Shows the computers, and changes which agents may use one. */
  get managesComputers(): boolean { return this.isAdmin && this.serves('agentComputers', 'setComputerAccess') }
  allowComputer(agentId: string, allowed: boolean): Promise<boolean> { return this.said(this.computers.allow(agentId, allowed), t('Não consegui mudar o acesso.')) }

  // settings
  /** The account's theme, as this phone draws it. `black`: how dark it was so far. */
  look(black: boolean): Look { return lookOf(this.theme, this.picks.own('theme') ?? black) }
  /** Light, dark, or as the phone, on every device. How dark is this phone's, kept with the theme it came with. */
  async setLook(look: Look, keepBlack: (black: boolean) => void): Promise<void> {
    const { black, theme } = partsOf(look)
    if (theme !== this.theme || this.picks.going('theme')) return this.choose('theme', theme, (value) => this.link.call('setMyTheme', { theme: value }), { own: black, keep: keepBlack })
    if (black !== undefined) keepBlack(black)
    this.changed()
  }
  setLanguage(language: string): Promise<void> { return this.choose('language', language, (value) => this.link.call('setMyLanguage', { language: value })) }
  setPaused(paused: boolean): Promise<void> { return this.choose('paused', paused, (value) => this.link.call('pauseAgents', { paused: value })) }

  /**
   * A preference picked here: it shows at once, the last pick stays, and one refused gives way to what was there.
   * One without an answer stays in view until the server says what it has.
   */
  private async choose(key: string, value: JSON, write: (value: JSON) => Promise<unknown>, here?: { own: boolean | undefined; keep: (own: boolean) => void }): Promise<void> {
    const picks = this.picks
    const now = picks.pick(key, value, here?.own)
    this.changed()
    let next: JSON | undefined = now ? value : undefined
    while (next !== undefined) {
      let refused: string | null = null
      try {
        await write(next)
      } catch (e) {
        refused = e instanceof Link.Failure.Refused ? e.why : ''
      }
      // A state asked for before this answer may be from before the change.
      await this.reloading
      if (picks === this.picks && !this.closed && refused === null && picks.landed(key)) await this.reload()
      if (picks !== this.picks || this.closed) return
      const end = picks.ended(key, refused === null, refused !== '')
      if (end.own !== undefined) here?.keep(end.own)
      if (end.keep !== undefined) this.settle(key, end.keep)
      if (end.failed) this.problem = `${t('Não consegui salvar a configuração.')} ${refused ?? ''}`.trim()
      this.changed()
      next = end.next
      if (end.lost !== true) continue
      await this.reload()
      if (picks !== this.picks || this.closed) return
      if (picks.unsure(key, this.settings.raw[key])) this.problem = this.unsureOfSetting
    }
  }

  private get unsureOfSetting(): string { return t('A resposta do servidor não chegou, e não deu para saber se a configuração foi salva. Confira quando a conexão voltar.') }

  /** The server's word on one of the settings. */
  private settle(key: string, value: JSON): void {
    this.settings = this.settings.having(key, value)
    if (key === 'paused') this.replyBook.paused(value === true)
    this.changed()
  }

  /** The app opens without what is missing. */
  putOffFirstSetup(): Promise<void> { return this.tellOpening('putOffFirstSetup', () => this.request('putOffFirstSetup', { later: true })) }
  /** The team was met: nothing receives this person again. */
  endArrival(): Promise<void> { return this.tellOpening('endArrival', () => this.request('endArrival', {})) }
  /** A failure is only said: nothing waits on it. */
  private async tellOpening(told: 'endArrival' | 'putOffFirstSetup', write: () => Promise<unknown>): Promise<void> {
    const picks = this.picks
    try {
      await this.saving(write, () => openingKept(told, { arrival: this.arrival, setup: this.firstSetup }), this.unsureOfSetting)
    } catch (e) {
      if (picks !== this.picks || this.closed || !(e instanceof Refusal)) return
      this.problem = e.offline ? e.why : `${t('Não consegui salvar a configuração.')} ${e.why}`
    }
  }

  /** A step of the first opening was left: what the server has to know of it. */
  async leftStep(step: OpeningStep, later = false): Promise<void> {
    const tells = openingLeaves(step, { lacksAgent: this.lacksFirstAgent, later })
    if (tells !== null) await this[tells]()
  }

  private async act(method: string, params: Record<string, JSON>, failed: string): Promise<void> {
    try {
      await this.link.call(method, params)
    } catch (e) {
      if (e instanceof Link.Failure.Refused) this.problem = `${failed} ${e.why}`
      else this.problem = failed
    }
  }

  /** Launch from a click: the screens' Task { … }. Errors that escape end up in the problem banner's silence (logged). */
  launch(block: () => Promise<unknown>): void {
    void block().catch((e) => {
      if (!this.closed) console.warn('store.launch', e)
    })
  }

  chatPins: ReadonlySet<string>
  toggleChatPin(chat: string) {
    const next = new Set(this.chatPins)
    if (!next.delete(chat)) next.add(chat)
    try { this.offline.saveChatPins(next) } catch { this.problem = t('Não consegui salvar a configuração.'); return }
    this.chatPins = next
    this.changed()
  }

  favorites: [string, string][]
  isFavorite(chat: string, id: string) {
    return this.favorites.some(([c, m]) => c === chat && m === id)
  }
  toggleFavorite(chat: string, id: string) {
    const next = this.favorites.filter(([c, m]) => c !== chat || m !== id)
    if (next.length === this.favorites.length) next.unshift([chat, id])
    try { this.offline.saveFavorites(next) } catch { this.problem = t('Não consegui salvar a configuração.'); return }
    this.favorites = next
    this.changed()
  }

  muted: string[]
  toggleMute(chat: string) {
    const ids = this.muted.includes(chat) ? this.muted.filter(id => id !== chat) : [...this.muted, chat]
    if (ids.length > 10) { this.problem = t('Você pode silenciar até 10 conversas por aparelho.'); return }
    try { this.offline.saveMuted(ids) } catch { this.problem = t('Não consegui salvar a configuração.'); return }
    this.muted = ids
    this.notice = t('Filtro local salvo. Confira o registro em Notificações.')
    this.renewPush()
  }
  get pushReady() { return this.registeredToken != null }
  renewPush() {
    this.pushJob?.abort()
    this.pushJob = null
    this.registeredToken = undefined
    this.changed()
    this.registerPush()
  }
  private stopTokens: (() => void) | null = null
  private registeredToken: string | null | undefined = undefined
  private pushJob: AbortController | null = null

  registerPush(refreshed?: string): void {
    if (this.closed || this.phase !== 'live' || !this.serves('setPush')) return
    if (this.foreground) Notifications.liveServer = this.server.id
    if (this.pushJob && !refreshed) return
    this.pushJob?.abort()
    const job = new AbortController()
    this.pushJob = job
    void this.syncPush(job.signal, refreshed).finally(() => {
      if (this.pushJob === job) this.pushJob = null
    })
  }

  private async syncPush(signal: AbortSignal, refreshed?: string): Promise<void> {
    for (const wait of [0, 5000, 30000, 120000]) {
      try {
        if (wait) await delay(wait, signal)
        if (this.phase !== 'live' || signal.aborted) return
        const token = await Notifications.token(refreshed)
        if (token === this.registeredToken || signal.aborted) return
        const handle = token === null ? null : await pushHandle(token, signal, this.muted)
        if (signal.aborted) return
        const result = await this.link.call('setPush', { handle, tag: this.server.id })
        if (!signal.aborted) {
          this.registeredToken = obj(result)?.on === true ? token : null
          this.changed()
        }
        return
      } catch (e) {
        if (signal.aborted || e instanceof Link.Failure.Refused || e instanceof Link.Failure.SignedOut) return
      }
    }
  }
}

/** The store of the Tucano on screen, for any view under the Root. (LocalStore) */
export const LocalStore = createContext<Store | null>(null)

/** The store, re-rendering the component when anything in it changes. */
export function useStore(): Store {
  const store = useContext(LocalStore)
  if (!store) throw new Error('no Store')
  useSyncExternalStore(store.subscribe, store.getVersion)
  return store
}

/** The store without following its changes (an action handler, a component that shows nothing of it). */
export function useStoreRef(): Store {
  const store = useContext(LocalStore)
  if (!store) throw new Error('no Store')
  return store
}
