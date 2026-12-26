import { Offline, eraseOffline, type MediaDraft, type PendingSend } from './Offline'
import AsyncStorage from '@react-native-async-storage/async-storage'
import { createContext, useContext, useSyncExternalStore } from 'react'
import { delay } from '../core/L'
import { Link } from '../core/Link'
import { MessageIndex } from '../core/MessageIndex'
import { pushHandle } from '../core/Push'
import { Outgoing } from '../core/Outgoing'
import {
  Agent,
  Approval,
  WaitingDocument,
  Artifact,
  Author,
  BrowserView,
  ComputerInfo,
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
} from '../core/Models'
import type { Answer } from '../core/Questions'
import { AgentReply, type AtWork, ReplyBook } from '../core/Replies'
import { Reread } from '../core/Reread'
import { Served } from '../core/Served'
import { SkillBook, type SkillChange, type SkillForm, SkillLibrary } from '../core/Skills'
import { AgentAccess } from '../core/AgentAccess'
import { type AgentFields, JobDraft, type LostCreation, changes, channelChanges, creation, editsChannel, madeAfterAll, newAgent } from '../core/AgentForm'
import { AiHere, type AiReach, type Audience, type Subscription } from '../core/AiAccounts'
import { type AiChoice, AiOptions, choiceKey, decodeChoice } from '../core/AiOptions'
import {
  type Connection, type ConnectionLevel, Connections, ConnectionTool, type ConnectOutcome, type RefusedSignIn, type ServiceTarget,
  type SignInReturn, type Typed,
  connectOutcome, connectParams,
} from '../core/Connections'
import type { Event, Incoming } from '../core/Wire'
import { L10n, t } from '../ui/L10n'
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
    agents: [] as Agent[],
    conversations: [] as Conversation[],
    approvals: [] as Approval[],
    routines: [] as Routine[],
    memories: [] as Memory[],
    connectors: [] as Connector[],
    connections: null as Connections | null, // the services connected here, for who manages them; null until read
    connectionsUnread: false, // the last read of them failed
    refusedSignIn: null as RefusedSignIn | null, // the last one the server refused to finish, for the form that waits for it
    changingConnections: new Set<string>() as ReadonlySet<string>, // what is being done to them now
    ai: null as AiHere | null, // the accounts agents answer through that this person reaches; null until read
    aiUnread: false, // the last read of them failed
    changingAi: new Set<string>() as ReadonlySet<string>, // what is being done to them now
    artifacts: [] as Artifact[],
    computers: {} as Record<string, ComputerInfo>, // by agent
    browsers: {} as Record<string, BrowserView>, // by agent
    isolatedComputers: false,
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
    wholeHistory: new Set<string>() as ReadonlySet<string>,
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
      this.s.inbox = null
      this.s.approvals = []
      this.s.agents = []
      this.s.conversations = []
      this.s.routines = []
      this.s.memories = []
      this.skillBook.left()
      this.s.people = []
      this.s.connectors = []
      this.forgetConnections()
      this.forgetAi()
      this.s.artifacts = []
      this.s.revision++
      this.replyBook.open({ available: false, paused: false })
      this.loaded = false
      this.index=new MessageIndex()
      this.drafts.clear()
    }
  }
  get settings(): Settings { return this.s.settings }
  set settings(v: Settings) { this.set('settings', v) }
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
  get computers(): Record<string, ComputerInfo> { return this.s.computers }
  set computers(v: Record<string, ComputerInfo>) { this.set('computers', v) }
  get browsers(): Record<string, BrowserView> { return this.s.browsers }
  set browsers(v: Record<string, BrowserView>) { this.set('browsers', v) }
  get isolatedComputers(): boolean { return this.s.isolatedComputers }
  set isolatedComputers(v: boolean) { this.set('isolatedComputers', v) }
  get people(): Person[] { return this.s.people }
  set people(v: Person[]) { this.set('people', v) }
  get former(): Person[] { return this.s.former }
  set former(v: Person[]) { this.set('former', v) }
  get you(): string | null { return this.s.you }
  set you(v: string | null) { this.set('you', v) }
  get needsName(): boolean { return this.s.needsName }
  set needsName(v: boolean) { this.set('needsName', v) }
  get inbox(): Inbox | null { return this.s.inbox }
  set inbox(v: Inbox | null) { this.set('inbox', v) }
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
  private cursors = new Map<string, number>()
  get wholeHistory(): ReadonlySet<string> { return this.s.wholeHistory }
  /** Bumped when messages change (not while a reply is written: that's its LiveText). */
  get revision(): number { return this.s.revision }
  private bumpRevision(): void { this.set('revision', this.s.revision + 1) }

  // The messages, read only through `revision`: a reply being written changes its own
  // LiveText, not every screen that lists messages; the other changes come together at most ten
  // times a second (bump). The screens stay still while agents write.
  private index = new MessageIndex()
  private get stored(): ReadonlyMap<string, Message> { return this.index.messages }
  get messages(): ReadonlyMap<string, Message> { return this.stored }
  private lives = new Map<string, { readonly conversationId: string; readonly words: LiveText }>()
  private bumping = false
  private lastBump = 0
  /** The snapshot on its way, if there is one. */
  private reloading: Promise<void> | null = null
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
      this.index = new MessageIndex(new Map(cached.messages.map(m => [m.id, m])))
    }
    this.prefsKey = `store-${server.id}`
    void this.loadDrafts()
  }

  readonly offline: Offline
  private flushingQueue = false
  enqueue(chat:string,thread:string|null,text:string,media:MediaDraft):boolean {
    if (this.phase === 'signedOut') return false
    try {
      this.offline.enqueue(chat,thread,text,media)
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
      while(this.phase==='live' && !this.closed) {
        const item=this.offline.pending.find(p=>p.state==='queued')
        if(!item) break
        if(!this.conversation(item.conversation)){
          this.offline.setState(item,'failed')
          this.changed()
          continue
        }
        this.offline.setState(item,'sending')
        this.changed()
        const ok=await this.send(item.text,item.conversation,item.thread,
          item.images.map(({name,mime,data})=>({name,mime,data})),item.docs.map(({name,data})=>({name,data})))
        if(this.closed || !this.offline.pending.includes(item)) return
        if(ok) this.offline.discard(item)
        else this.offline.setState(item,'failed')
        this.changed()
      }
    } catch {this.problem=t('Não consegui guardar o envio neste aparelho.')}
    finally {this.flushingQueue=false}
  }

  draftsLoaded = false
  private async loadDrafts(): Promise<void> {
    try {
      const text = await AsyncStorage.getItem(`${this.prefsKey}:drafts`)
      if (!text || this.closed || this.phase === 'signedOut') return
      const saved = JSON.parse(text) as Record<string, string>
      for (const [k, v] of Object.entries(saved)) if (!this.drafts.has(k)) this.drafts.set(k, v)
    } catch {} finally {
      this.draftsLoaded = true
      this.changed()
    }
  }

  draft(conversationId: string, thread: string | null): string {
    return this.drafts.get(`${conversationId}|${thread ?? ''}`) ?? ''
  }
  keepDraft(text: string, conversationId: string, thread: string | null): void {
    if (this.closed || this.phase === 'signedOut') return
    const key = `${conversationId}|${thread ?? ''}`
    const value = text.trim().length > 0 ? text : null
    if ((this.drafts.get(key) ?? null) === value) return
    if (value === null) this.drafts.delete(key)
    else this.drafts.set(key, value)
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
    if (this.phase !== 'live') {
      this.launch(() => this.catchUp())
      return
    }
    this.registerPush()
    void (async () => {
      if (Link.stale(away, this.link.quiet())) return this.link.reconnect()
      const top = this.openConversation
      if (top !== null) this.markRead(top)
      if (!(await this.link.viewing(top, true))) this.link.reconnect()
    })()
  }

  /** The app went away: nothing is on screen for the server. */
  pause(): void {
    this.foreground = false
    if (Notifications.liveServer === this.server.id) Notifications.liveServer = null
    this.pausedAt = Date.now()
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
        if (incoming.conversationId && this.muted.includes(incoming.conversationId)) return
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

  /** The whole state again, as it is from now on: one already on its way may be from before. */
  async reload(): Promise<void> {
    await this.reloading
    await this.catchUp()
  }

  /**
   * The whole state, for a line that opens or comes back: the one on its way serves. One at a time:
   * with two, the failure of one would undo what the other brought.
   */
  private catchUp(): Promise<void> {
    this.reloading ??= this.takeSnapshot().finally(() => { this.reloading = null })
    return this.reloading
  }

  private async takeSnapshot(): Promise<void> {
    try {
      const snap = await this.link.call('snapshot', Snapshot)
      if (this.closed || this.phase === 'signedOut') return
      this.s.settings = snap.settings
      this.s.served = snap.served
      this.s.agentAccess = snap.agentAccess
      this.s.agents = snap.agents
      this.s.conversations = snap.conversations
      this.s.approvals = snap.approvals
      this.s.routines = snap.routines
      this.s.memories = snap.memories
      this.s.connectors = snap.connectors
      this.skillBook.opened(snap.skills)
      this.s.isolatedComputers = snap.isolatedComputers
      this.s.artifacts = snap.artifacts
      this.s.computers = Object.fromEntries(snap.computers.map((c) => [c.agentId, c]))
      this.s.browsers = Object.fromEntries(snap.browsers.map((b) => [b.agentId, b]))
      const fresh = new Map<string, Message>()
      for (const m of snap.messages) fresh.set(m.id, m)
      // Only the continuous window is a cursor. Older active threads are outliers.
      const bounds = new Map(Object.entries(snap.since ?? {}))
      if (!snap.since) for (const m of snap.messages) bounds.set(m.conversationId, Math.min(bounds.get(m.conversationId) ?? Infinity, m.at))
      if (this.loaded) for (const m of this.stored.values()) if (!fresh.has(m.id) && m.at < (bounds.get(m.conversationId) ?? -Infinity)) fresh.set(m.id, m)
      const complete = new Set(snap.since ? snap.conversations.map(c => c.id).filter(id => !bounds.has(id)) : [])
      // Preserve previously loaded pages only with evidence that both continuous windows overlap.
      if (this.loaded && snap.since) for (const m of snap.messages) {
        const chat = m.conversationId
        const start = bounds.get(chat)
        if (start == null || m.at < start || !this.stored.has(m.id)) continue
        const prior = this.cursors.get(chat)
        if (this.wholeHistory.has(chat)) complete.add(chat)
        else if (prior != null && m.at >= prior) bounds.set(chat, Math.min(start,prior))
      }
      this.cursors = bounds
      this.s.wholeHistory = complete
      this.index = new MessageIndex(fresh)
      this.s.people = snap.people
      this.s.former = snap.former
      this.s.you = snap.you
      this.s.needsName = snap.needsName
      this.inboxReads.told()
      this.s.inbox = snap.you === null ? null : (snap.inbox ?? new Inbox({}))
      this.replyBook.open(snap.replies, snap.atWork)
      this.lives.clear()
      this.s.revision++
      this.s.invitesRevision++
      this.loaded = true
      this.s.phase = 'live'
      this.changed()
      this.loadOpenReplies()
      if (this.managesConnections) void this.readConnections()
      else this.forgetConnections()
      this.followAi(true)
      try { this.offline.cache(snap) } catch { /* The connection remains usable without disk space. */ }
      void this.flushQueue()
      this.registerPush()
    } catch (e) {
      if (e instanceof Link.Failure.SignedOut) {
        this.phase = 'signedOut'
        return
      }
      // A key taken off stays said: the snapshot can't come without one (only a hello clears it).
      if (this.phase !== 'signedOut') this.phase = 'offline'
    }
  }

  private apply(e: Event): void {
    this.skillBook.heard(e, e.kind === 'agent' ? this.agent(e.agent.id) : null)
    switch (e.kind) {
      case 'message': {
        const m = e.message
        this.index.put(m)
        this.bump()
        if (this.replyBook.answered(m)) {
          this.repliesChanged(m.conversationId)
          void this.loadReplies(m.conversationId)
        }
        break
      }
      case 'agent': {
        const before = this.agent(e.agent.id)
        this.agents = upsert(this.agents, e.agent, (x) => x.id)
        if (before !== null && before.archived !== e.agent.archived) this.loadOpenReplies()
        // How many agents chose each account is in the list too.
        if (aiOf(before) !== aiOf(e.agent)) void this.readAi()
        break
      }
      case 'conversation': {
        const before = this.conversation(e.conversation.id)
        this.conversations = upsert(this.conversations, e.conversation, (x) => x.id)
        // This comes with every message and every read: only a change in who answers is worth another read.
        if (before?.answersLike(e.conversation) !== true && this._onScreen.includes(e.conversation.id)) void this.loadReplies(e.conversation.id)
        break
      }
      case 'conversationRemoved':
        this.conversations = this.conversations.filter((c) => c.id !== e.id)
        this.replyBook.forget(e.id)
        break
      case 'messagesRemoved':
        this.index.remove(e.ids)
        this.bump()
        break
      case 'approval': this.approvals = upsert(this.approvals, e.approval, (x) => x.id); break
      case 'routine': this.routines = upsert(this.routines, e.routine, (x) => x.id); break
      case 'routineRemoved': this.routines = this.routines.filter((r) => r.id !== e.id); break
      case 'memory': this.memories = upsert(this.memories, e.memory, (x) => x.id); break
      case 'memoryRemoved': this.memories = this.memories.filter((m) => m.id !== e.id); break
      case 'connector': this.connectors = upsert(this.connectors, e.connector, (x) => x.id); break
      case 'connectorRemoved': this.connectors = this.connectors.filter((c) => c.id !== e.id); break
      case 'artifact': this.s.artifacts = upsert(this.s.artifacts, e.artifact, (x) => x.id); this.changed(); break
      case 'computer': this.computers = { ...this.computers, [e.computer.agentId]: e.computer }; break
      case 'browser': this.browsers = { ...this.browsers, [e.view.agentId]: e.view }; break
      case 'settings': this.settings = e.settings; break
      case 'wiki': this.wikiRevision = this.wikiRevision + 1; break
      case 'invites': this.set('invitesRevision', this.s.invitesRevision + 1); break
      case 'people':
        this.people = e.people
        if (e.former.length > 0) this.former = e.former
        if ((this.me?.name ?? '').length > 0) this.needsName = false
        // A role that changed says so only here.
        if (!this.managesConnections) this.forgetConnections()
        else if (this.connections === null) void this.readConnections()
        this.followAi(false)
        break
      case 'inbox':
        if (e.inbox === null) void this.readInbox()
        else {
          this.inboxReads.told()
          this.inbox = e.inbox
        }
        break
      case 'ai':
        this.set('aiRevision', this.aiRevision + 1)
        void this.readAi()
        break
      case 'connections': void this.readConnections(); break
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
        this.s.agentAccess = e.access
        this.replyBook.available(e.access.answers)
        this.changed()
        this.loadOpenReplies()
        break
      case 'agentsPaused': this.replyBook.paused(e.paused); this.changed(); break
      case 'skillsChanged': break // the SkillBook heard it
      case 'other': break
    }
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
  get waitingCount(): number { return this.pendingApprovals.length + this.asked.length + this.waitingDocuments.length }

  /** Who is at work on what this person asked. Without the line, nobody knows. */
  get working(): AtWork[] {
    return this.phase === 'live' ? this.replyBook.working : []
  }

  /** The agents at work in a conversation, each one once. */
  workingIn(conversationId: string): string[] {
    return [...new Set(this.working.filter((w) => w.conversationId === conversationId).map((w) => w.agentId))]
  }

  get upcomingRoutines(): Routine[] {
    return this.routines.filter((r) => r.enabled && r.nextAt !== null).sort((a, b) => (a.nextAt ?? 0) - (b.nextAt ?? 0))
  }

  isWorking(agentId: string): boolean {
    return this.working.some((w) => w.agentId === agentId)
  }

  // MARK: actions

  /**
   * True once the server has it. A line that broke mid-way may have delivered it anyway: then it
   * shows up in the conversation in a few seconds, and that counts as sent (no double).
   */
  async send(text: string, conversationId: string, thread: string | null = null, images: Record<string, JSON>[] = [], files: Record<string, JSON>[] = []): Promise<boolean> {
    const p: Record<string, JSON> = { conversationId, text }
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
      for (let i = 0; i < 20; i++) {
        for (const m of this.stored.values()) if (outgoing.matches(m) && this.isMine(m.author)) return true
        await delay(500)
      }
      this.problem = t('Envio sem confirmação. Confira a conversa antes de repetir.')
      return false
    }
  }

  /** Earlier messages of a conversation, from the server, before what's here. False when there are none. */
  async loadOlder(conversationId: string, through?: string): Promise<boolean> {
    if (this.wholeHistory.has(conversationId)) return false
    const before = this.cursors.get(conversationId) ?? Date.now()
    try {
      const o = obj(await this.link.call('olderMessages', { conversationId, before, ...(through ? { through } : {}) }))
      if (!Array.isArray(o?.messages)) throw new Error('Invalid history')
      const page = Message.list(o.messages)
      const next = num(o.since) ?? (page.length ? page.reduce((a, m) => Math.min(a, m.at), before) : 0)
      if (next === 0) this.s.wholeHistory = new Set([...this.wholeHistory, conversationId])
      else if (next < before) this.cursors.set(conversationId, next)
      else throw new Error('Invalid cursor')
      for (const m of page) if (!this.stored.has(m.id)) this.index.put(m)
      this.bumpRevision()
      return page.length > 0
    } catch (e) {
      if (isCancel(e)) throw e
      this.problem = t('Não consegui trazer as mensagens anteriores.')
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
    this.changed()
  }

  private async loadReplies(conversationId: string): Promise<void> {
    if (this.phase !== 'live' || !this.replyBook.answers || !this.serves('agentReplies')) return
    const since = this.replyBook.reading()
    try {
      const list = await this.link.call('agentReplies', { conversationId }, AgentReply.list)
      if (this.replyBook.read(conversationId, since, list)) this.repliesChanged(conversationId)
    } catch { /* The news of each reply still comes down the stream. */ }
  }

  private loadOpenReplies(): void {
    for (const id of new Set(this._onScreen)) void this.loadReplies(id)
  }

  private readonly inboxReads = new Reread()

  /** The inbox again, when the server only says it changed. */
  private async readInbox(): Promise<void> {
    if (this.phase !== 'live' || this.inbox === null || !this.serves('inbox') || !this.inboxReads.ask()) return
    let read: Inbox | null = null
    try {
      read = await this.link.call('inbox', Inbox)
    } catch { /* What's here stays: the next news, or the next snapshot, brings it. */ }
    const { keep, again } = this.inboxReads.ended()
    if (this.closed || this.phase !== 'live') return
    if (read !== null && keep) this.inbox = read
    if (again) void this.readInbox()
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
    const routine: Record<string, JSON> = { id: r.id, name: r.name, agentId: r.agentId, conversationId: r.conversationId, prompt: r.prompt, enabled: on }
    if (r.schedule != null) routine.schedule = r.schedule
    if (r.trigger != null) routine.trigger = r.trigger
    return this.act('saveRoutine', { routine }, on ? t('Não consegui ligar a rotina.') : t('Não consegui desligar a rotina.'))
  }

  run(r: Routine): Promise<void> { return this.act('runRoutine', { id: r.id }, t('Não consegui rodar a rotina.')) }

  // people
  async answer(q: Question, text: string): Promise<void> { await this.request('answerQuestion', { id: q.id, text }) }
  /** Closes the question without an answer: the agent isn't woken. */
  async dismissQuestion(q: Question): Promise<void> { await this.request('cancelQuestion', { messageId: q.id }) }
  // A question with decisions (ask_user's options), answered on its card: each answer is kept on
  // the asking message as it's given (null clears it), and sending turns them into my message.
  answerDecision(messageId: string, index: number, answer: Answer | null): Promise<void> {
    return this.act('answerDecision', { messageId, index, answer: answer?.json ?? null }, t('Não consegui guardar a resposta.'))
  }
  submitDecisions(messageId: string): Promise<void> { return this.act('submitDecisions', { messageId }, t('Não consegui enviar as respostas.')) }
  async setMyName(name: string, about: string): Promise<void> {
    await this.request('setMyName', { name, about })
    this.needsName = false
  }
  /** Leaving this Tucano for good. */
  async leave(): Promise<void> { await this.request('leave') }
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

  wiki(): Promise<WikiIndex> { return this.request('wiki', {}, WikiIndex) }
  wikiPage(title: string): Promise<WikiPage> { return this.request('wikiPage', { title }, WikiPage) }
  wikiSearch(q: string): Promise<WikiHit[]> { return this.request('wikiSearch', { q }, WikiHit.list) }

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

  /** A page an agent serves on the server (http://127.0.0.1:<port>/…), at the address the phone reaches it by. */
  reachable(url: string): string | null {
    let u: URL
    try { u = new URL(url) } catch { return null }
    const port = Number(u.port)
    if (u.protocol !== 'http:' || (u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') || !(port > 0)) return null
    let path = u.pathname.length === 0 ? '/' : u.pathname
    if (u.search.length > 0) path += u.search
    return this.server.origin.replace(/\/+$/, '') + `/preview/${port}${path}`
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

  // agents
  /** May create agents and change them: the server says who, whatever their role. */
  get managesAgents(): boolean { return this.s.agentAccess.manage && this.serves('createAgent', 'updateAgent') }
  /** An AI service can write what a new agent does, from a few words. */
  get draftsAgents(): boolean { return this.managesAgents && this.s.agentAccess.answers && this.serves('draftAgent') }
  /** What may be done to this agent: its form, bringing it back, or nothing. */
  offers(a: Agent): 'edit' | 'restore' | null { return this.managesAgents ? this.s.agentAccess.offers(a) : null }
  editsChannel(c: Conversation): boolean { return editsChannel(c, this.you, this.people) }
  /**
   * Makes the agent and puts it in its channels: its id, or null when this person doesn't see it.
   * Made, it stays, even when a channel doesn't take it.
   */
  async createAgent(f: AgentFields, handleTyped: boolean): Promise<string | null> {
    const id = await this.makeAgent(f, handleTyped)
    if (this.agent(id) === null) await this.reload()
    if (this.agent(id) === null) {
      // The server would leave it out of the channels too, and say nothing.
      this.problem = t('%@ foi criado, mas você ainda não vê esse agente. Peça acesso ao dono ou a um administrador.', f.name.trim())
      return null
    }
    const left: string[] = []
    for (const c of channelChanges(id, newAgent, f, this.conversations)) {
      try { await this.setMembers(c.id, c.agentIds) } catch { left.push(`#${this.conversation(c.id)?.name ?? ''}`) }
    }
    if (left.length > 0) this.problem = t('%@ foi criado, mas não entrou em %@.', f.name.trim(), left.join(', '))
    return id
  }
  private lostCreation: LostCreation | null = null
  /** The agent with this name that a creation made though its answer never came. */
  madeBefore(name: string): Agent | null { return madeAfterAll(this.lostCreation, name, this.agents) }
  /** Makes the agent; asked again after an answer that never came, goes on with the one it made. */
  private async makeAgent(f: AgentFields, handleTyped: boolean): Promise<string> {
    const lost = this.lostCreation
    if (lost !== null && this.madeBefore(f.name) === null) await this.reload()
    const made = this.madeBefore(f.name)
    if (lost !== null && made !== null) {
      const p = changes(made.id, { ...lost.asked, name: made.name, handle: handleTyped ? made.handle : f.handle }, f)
      if (p !== null) await this.request('updateAgent', p)
      this.lostCreation = null
      return made.id
    }
    const before = new Set(this.agents.map((a) => a.id))
    try {
      return (await this.request('createAgent', creation(f, handleTyped), Agent)).id
    } catch (e) {
      if (e instanceof Refusal && e.offline) this.lostCreation = { asked: f, before }
      throw e
    }
  }
  /** Sends what changed of an agent since its form opened (`was`), then the channels it goes into or leaves. */
  async updateAgent(a: Agent, was: AgentFields, now: AgentFields): Promise<void> {
    const p = changes(a.id, was, now)
    if (p !== null) await this.request('updateAgent', p)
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

  // routines
  async saveRoutine(routine: Record<string, JSON>): Promise<void> { await this.request('saveRoutine', { routine }) }
  async removeRoutine(id: string): Promise<void> { await this.request('removeRoutine', { id }) }
  async checkTrigger(trigger: JSON): Promise<string> { return plain(await this.request('checkTrigger', { trigger })) ?? '' }

  // the connected services
  /** Sees and changes them: an admin, once the app knows who this is. */
  get managesConnections(): boolean { return this.you !== null && this.isAdmin && this.serves('connections') }

  /** A new one with each session and each time the right is lost: an answer to an older one is let go, and what it held back is free. */
  private connectionReads = new Reread()
  private forgetConnections(): void {
    this.connectionReads = new Reread()
    this.set('connections', null)
    this.set('connectionsUnread', false)
    this.set('refusedSignIn', null)
    this.set('changingConnections', new Set())
  }

  /** The services as they are now. The news of them says nothing else. */
  async readConnections(): Promise<void> {
    const reads = this.connectionReads
    if (this.phase !== 'live' || !this.managesConnections || !reads.ask()) return
    let read: Connections | null = null
    let refused = false
    try {
      read = await this.link.call('connections', Connections)
    } catch (e) {
      // Without an answer, what's here stays, and the screen says that it may be old. A no is about who asks: nothing stays.
      refused = e instanceof Link.Failure.Refused
    }
    const { again } = reads.ended()
    if (this.closed || reads !== this.connectionReads) return
    if (refused) this.set('connections', null)
    this.set('connectionsUnread', read === null)
    if (read !== null) this.set('connections', read)
    if (again) void this.readConnections()
  }

  /** Being changed now: the service itself, or what one agent may do with it. */
  changingConnection(id: string, agentId?: string): boolean { return this.s.changingConnections.has(agentId === undefined ? id : `${id} ${agentId}`) }

  /** Once at a time for each thing changed, from the first tap and not from the next drawing. Null: it is on its way already, or whoever asked has since lost the right or left. */
  private async changeConnection<T>(key: string, change: () => Promise<T>): Promise<T | null> {
    if (this.s.changingConnections.has(key)) return null
    this.set('changingConnections', new Set([...this.s.changingConnections, key]))
    const session = this.connectionReads
    try {
      const done = await change()
      return session === this.connectionReads ? done : null
    } catch (e) {
      if (session === this.connectionReads) throw e
      return null
    } finally {
      // One of an older session holds nothing back any more, and the same thing may be under way in this one.
      if (session === this.connectionReads) this.set('changingConnections', new Set([...this.s.changingConnections].filter((k) => k !== key)))
    }
  }

  /** The same, with a banner when it fails: whether it went through. */
  private async tryChange(key: string, failed: string, change: () => Promise<unknown>): Promise<boolean> {
    try {
      return (await this.changeConnection(key, async () => { await change(); return true })) === true
    } catch (e) {
      if (this.phase !== 'signedOut') this.problem = e instanceof Refusal ? `${failed} ${e.why}` : failed
      return false
    }
  }

  /** Connects a service, or signs in again to one; what was typed goes up and is kept nowhere. Null: one is on its way already. */
  connect(target: ServiceTarget, typed: Typed): Promise<ConnectOutcome | null> {
    const late = t('O serviço está demorando demais. Confira a lista antes de tentar de novo.')
    const p = connectParams(target, typed)
    if (target.kind !== 'again') return this.changeConnection('', () => this.request('connectService', p, connectOutcome, late))
    return this.changeConnection(target.connection.id, () => this.request('reconnectService', p, connectOutcome, late))
  }
  connectionTools(id: string): Promise<ConnectionTool[]> { return this.request('connectionTools', { id }, ConnectionTool.list) }
  async checkConnection(c: Connection): Promise<boolean> {
    const done = await this.tryChange(c.id, t('Não consegui conferir.'), () => this.request('checkConnection', { id: c.id }))
    if (done) this.notice = t('%@ respondeu e as ferramentas estão atualizadas.', c.name)
    return done
  }
  renameConnection(c: Connection, name: string): Promise<boolean> {
    return this.tryChange(c.id, t('Não consegui mudar o nome.'), () => this.request('renameConnection', { id: c.id, name: name.trim() }))
  }
  removeConnection(c: Connection): Promise<boolean> {
    return this.tryChange(c.id, t('Não consegui remover.'), () => this.request('removeConnection', { id: c.id }))
  }
  setConnectionAccess(c: Connection, agentId: string, level: ConnectionLevel): Promise<boolean> {
    return this.tryChange(`${c.id} ${agentId}`, t('Não consegui mudar o acesso.'), () => this.request('setConnectionAccess', { id: c.id, agentId, level }))
  }
  /** Ends a sign-in whose page sent the person back to the app (SignInReturn). */
  async finishSignIn(back: SignInReturn): Promise<void> {
    const session = this.managesConnections ? this.connectionReads : null
    const end = await this.link.finishSignIn(back, L10n.isEnglish ? 'en' : 'pt-BR')
    if (this.closed || this.phase === 'signedOut' || (session !== null && session !== this.connectionReads)) return
    if (end.kind === 'signedOut') {
      this.phase = 'signedOut'
      return
    }
    if (end.kind === 'connected') this.notice = t('%@ foi conectado.', end.name)
    else if (end.kind === 'refused') {
      this.problem = end.why
      this.set('refusedSignIn', { state: back.state, why: end.why })
    } else this.problem = t('Não sei se o serviço foi conectado. Confira a lista antes de tentar de novo.')
    void this.readConnections()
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
  get library(): SkillLibrary { return new SkillLibrary(this.skillBook.skills, this.isAdmin) }
  readSkills(): Promise<void> { return this.skillBook.read() }
  /** Throws the server's words, for the form. */
  saveSkill(form: SkillForm): Promise<void> { return this.skillBook.save(form) }
  skillVersions(id: string): Promise<SkillVersion[]> { return this.skillBook.versions(id, this.isAdmin) }
  archiveSkill(s: Skill, archived: boolean): Promise<boolean> { return this.said(this.skillBook.archive(s, archived), t('Não consegui arquivar.')) }
  removeSkill(s: Skill): Promise<boolean> { return this.said(this.skillBook.remove(s), t('Não consegui apagar.')) }
  restoreSkill(s: Skill, v: SkillVersion): Promise<boolean> { return this.said(this.skillBook.restore(s, v), t('Não consegui voltar.')) }
  /** Whether it went through; what the server refused goes to the banner. */
  private async said(change: Promise<SkillChange>, failed: string): Promise<boolean> {
    const end = await change
    if (end.kind === 'failed') this.problem = end.error instanceof Refusal && !end.error.offline ? `${failed} ${end.error.why}` : failed
    return end.kind === 'done'
  }

  // settings
  updateSettings(patch: Record<string, JSON>): Promise<void> { return this.act('updateSettings', { patch }, t('Não consegui salvar a configuração.')) }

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
