import { answersInThread, tailOf } from '../../shared/message-versions'
import type { EnvPair, KeyRequestAnswer, VaultKey, VaultKeyInput, VaultLogin, VaultLoginInput, VaultUse } from '../../shared/vault'
// Renderer state. Everything except the current view comes from the core and
// is kept in sync by its events; actions go to the core over RPC.
import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ThoughtCache, type RetainedThought } from './thoughts'
import { archiveSelectedSkills } from './skill-archive'
import type { PendingSkillImports } from './skill-batch'
import type { Connectable, HarnessConnect, HarnessKey, HarnessLevel, McpInfo } from '../../shared/harness-keys'
import { L, lang, langName, setLang } from '../../shared/lang'
import type { Lang } from '../../shared/lang'
import { awaitLanguagesWith, bringLanguage, hasLanguage, languageToShow } from './languages'
import { expireInbox, nextDeadline } from '../../shared/inbox-expiry'
import type { Answer } from '../../shared/questions'
import type { Skin } from '../../shared/skins'
import type { HermesPreview } from '../../shared/hermes-import'
import { folderOf } from '../../shared/base-path'
import { invitePageLink } from '../../shared/servers'
import type { CoreEvent, Method, MiniAppCallResult, MiniAppDataChange, MiniAppDataOp, ModelRefreshResult, Params, Snapshot } from '../../shared/rpc'
import type { AppProvider } from '../../shared/connector-catalog'
import type { ConnectionLevel, ConnectionView } from '../../shared/connections'
import {
  artifactUrl,
  isReleased,
  isTeam,
  asSaid,
  type TucaLeave,
  type Account,
  type AccountEngine,
  MAX_AGENT_ROUTINES,
  MODELS,
  modelInfo,
  type EngineId,
  type BrowserInput,
  type BrowserSessions,
  type Agent,
  type Approval,
  type Artifact,
  type BrowserView,
  type ComputerInfo,
  type Connector,
  type ConnectorInput,
  type ConnectorScope,
  type ConnectorTool,
  type ConnectorPatch,
  type HarnessMcp,
  type Conversation,
  type GrantLevel,
  type LocalSkill,
  type Memory,
  type MemoryScope,
  type Message,
  type Model,
  type Person,
  type PersonAccess,
  type Delegation,
  type Task,
  type Inbox,
  type Device,
  type Invite,
  type ActivityEntry,
  type Routine,
  type RoutineInput,
  type Settings,
  type SetupEngine,
  type SetupState,
  type LoginKey,
  type LoginScreen,
  type Skill,
  type SkillInput,
  type SkillVersion,
  type Report,
  type UsageReport,
  type Trigger,
  type ImageUpload,
  type FileUpload,
  type Os,
  type LocalInfo,
  type VoiceModelId,
  type VoiceStatus,
  type ProposalsResult,
  type NodeInfo,
  type FeedbackDraft
} from '../../shared/types'
import { covers } from '../../shared/access'
import type { InviteMail } from '../../shared/administration'
import { setStore, storeItem } from '../../shared/store'
import { fromData } from '../../shared/store-data'
import type { StoreAdded, StoreReview } from '../../shared/store-plan'
import { laneSuffix, TEAM_LANE } from '../../shared/lane'
import { requesterDecides } from '../../shared/actions'
import { asReacted, forgetReactions, noteReactions, withReactions } from './reacted-messages'
import { readHistory } from './history-pages'
import { initialsOf } from './initials'
import { asChanged, forgetChanged, forgetOwnMessages, noteChanged, noteRemoved, noteRestored } from './changed-messages'
import { FILES_CHOSEN, FILES_OTHER_AGENTS } from '../../shared/agent-files'
import type { ChosenLeave } from './conversation-files'
import type { FilesLeave } from './files-choice'
import { newsOf } from './reread'
import { call, callWithTimeout, connect, disconnect } from './rpc'
import type { PeopleChange } from './channel-choice'
import { FailedError, NoAnswer, Refused, RpcRejection } from './rpc-errors'
import { addMemoryOnce } from './made-once'
import { onPostgres, serves, setServed } from './served'
import { noticeArrived, refreshPush } from './push'
import { heardMessage, heardTyping } from './typists'
import { heardCall, lostConversation, openedCalls } from './call-room'
import { TYPING } from '../../shared/typing'
import { agentsMentioned, mentionedHandles } from '../../shared/agents'
import { heardForDay } from './day-work'
import { addProgress, agentNews, agentsCanAnswer, answerCame, draftNews, forgetAgentReplies, managesAgents, onlyStepsMoved, recheckProposals, setAgentAccess } from './postgres-agents'
import { restoredIds, scopeSession, sessionScope, readSession, writeSession } from './session'
import { forgetConversation, openForNotice, openPlaces } from './reading-places'
import { forgetDraftsOf, openDrafts } from './kept-drafts'
import { setServerClock } from './server-clock'
import { hashToNotice, hashToThread, hashToView, viewToHash } from './address'

import type { InboxFileRoom, InboxLimit, InboxNotice, MiniApp } from '../../shared/types'
import type { ExecutionPage, ExecutionQuery, ExecutionStep, HookCheck, HookService, Routine as RoutineRow, RoutineCalls, TracesTest, TracesView } from '../../shared/types'
import { FELT_LOOK } from '../../shared/felt'
import { closeBesideLater, closeByItself } from './keep-keyboard'
import type { Arrival } from '../../shared/arrival'
import type { FirstSetup } from '../../shared/first-setup'
export * from '../../shared/types'

export type View =
  | { kind: 'conversation'; id: string; message?: string; quiet?: true } // `message`: scroll to it and flash it; `quiet`: it came by itself, and its field doesn't take the keyboard
  | { kind: 'agent'; id: string; from?: string; study?: boolean } // from: the conversation it was opened from (Leve's way back); study: in Leve, its study's page
  | { kind: 'new-agent'; draft?: Agent; fromMessage?: string } // a draft from a Tuca card, to edit before creating
  | { kind: 'tuca'; from?: View; making?: boolean; byHand?: boolean } // the Tuca's screen; closing goes back to `from`. making: opened to make an agent, so the proposal is beside the chat. byHand: opened on the templates form ("Quem vai trabalhar com você?")
  | { kind: 'approvals' }
  | { kind: 'usage'; executions?: { agentId?: string; days?: number } } // `executions`: go to that list, filtered
  | { kind: 'connectors'; mine?: boolean } // mine: in Leve, the reader's own accounts (Ajustes › Suas contas)
  | { kind: 'vault'; tab?: 'keys' | 'logins' | 'sessions' | 'log' } // the Cofre (components/Vault.tsx); in Leve, Logins guardados, and Onde você entrou for 'sessions'
  | { kind: 'memory' }
  | { kind: 'wiki'; title?: string; edit?: boolean; tab?: 'pages' | 'pending' | 'sources' | 'review'; source?: string; change?: string } // the wiki's home (a tab), a page (being edited), a source, or one of the proposals of the "pending" tab
  // agent: only that one's routines, at first. id: that skill open, at first.
  | { kind: 'routines'; agent?: string; routineId?: string }
  | { kind: 'skills'; id?: string }
  | { kind: 'documents'; folder?: string; doc?: string; q?: string } // Documentos: the home, a folder, or a document (components/docs)
  | { kind: 'report' }
  | { kind: 'org' } // who answers to whom (src/shared/org.ts)
  | { kind: 'board'; team?: string; card?: string } // every agent's work as cards (components/Board.tsx); team: that team's own board (components/TeamBoard.tsx); card: the one of it that opens with it
  | { kind: 'settings' }
  | { kind: 'people' } // on PostgreSQL: the people, their roles and invites, and my theme (components/PeopleRoles.tsx)
  | { kind: 'missions' } // what to try next, each bringing a part of the sidebar on a new install
  | { kind: 'store'; item?: string; tab?: 'agents' | 'teams' | 'mine' } // the Loja (components/store): its home on one kind (agents when unset), the person's own publications, or an item's page
  | { kind: 'app'; id: string } // a mini-app on its own (components/MiniApp.tsx)
  | { kind: 'apps' } // every mini-app this person sees
  // Leve (settings.viewMode 'leve'), the simple face over the same data (components/leve):
  | { kind: 'home' } // Início: what needs me, what was done, the team now
  | { kind: 'pedidos' } // Pedidos ao Tuca: every request to the Tuca; one opens as a conversation
  | { kind: 'feito'; tab?: 'feito' | 'rotinas'; agent?: string } // O que foi feito: the history, and the routines' week
  | { kind: 'rotina'; id: string } // one routine, in Leve: what it does, when, its last runs
  | { kind: 'arquivos'; tab?: 'arquivos' | 'sabe'; page?: string } // Meus arquivos: the files, and what the team knows (page: a wiki page open)
  | { kind: 'decide'; id: string } // one approval, on its own: what the agent wants to do, its browser if it has one, and the buttons
  // Leve with a team (more people in the same Tucano):
  | { kind: 'conversas'; saved?: boolean } // Conversas: people and groups in one list (saved: the groups set aside)
  | { kind: 'time' } // Todo o time: every colleague, by area
  | { kind: 'pessoas'; id?: string } // Pessoas: who is here, what each one sees (id: the person open)
  | { kind: 'espera'; id: string } // an approval I asked for that waits on someone else
  | { kind: 'pergunta'; id: string } // a colleague's question for me, on its own

export interface State {
  webhookPort: number
  defaultWorkspace: boolean
  node: NodeInfo | null // this computer's lines to the servers it's lent to (Settings › Servers), as they change
  ready: boolean
  threadSeen: Record<string, number> // thread root id → when I last had it open (what came after is new)
  navOpen: boolean // on a phone, the sidebar slid in over the view
  view: View | null
  // The view a conversation is being made from (openMade): it sends nothing until the answer comes.
  leaving: View | null
  recents: string[]
  navBack: View[] // the screens behind this one, newest last: the ← button walks back through them
  navForward: View[] // the screens ahead after going back, newest last: the → button walks forward
  me: { name: string; initials: string }
  you: string // the person this window is (snapshot.you)
  people: Person[]
  former: Pick<Person, 'id' | 'name'>[] // those without access any more: their names, for what they wrote before
  inbox: Inbox // what waits on me: approvals I can decide, questions to me, (admins) cards members sent, documents to approve and dates coming up
  delegations: Delegation[] // work handed down the tree (src/shared/org.ts): open, or ended in the last day
  leaves: TucaLeave[] // what I let the Tuca do himself (src/core/tuca-leave.ts)
  tasks: Task[] | null // my to-dos on the board (Quadro), in order; null until the board first asks
  needsName: boolean // a server's first access: the owner says what the agents call them
  // What a new installation still lacks, for its owner (components/FirstSetup.tsx).
  firstSetup: FirstSetup | null
  // Whether a team that came with the installation waits for me, its owner (components/ReadyTeam.tsx).
  readyTeam: boolean
  // What receives someone an invite just brought (components/ArrivalCard.tsx).
  arrival: Arrival | null
  settings: Settings
  // Picked here and on its way: its texts, then its saving.
  languagePicked?: Lang
  models: Model[]
  agents: Agent[]
  connectors: Connector[]
  lightbox: { items: LightboxItem[]; index: number } | null
  conversations: Conversation[]
  summaryFloor?: number // channel roots before the installation's first invitation
  messages: Record<string, Message[]> // per conversation, oldest first; read through messagesIn and the indexes below
  history: Record<string, number> // per conversation with older messages still in the core: from when it's here whole
  // PostgreSQL: from when every run of a routine is here, wherever it ran (loadRuns). None was read since the opening:
  // null, or 0 when it brought every conversation whole.
  runsFrom?: number | null
  approvals: Approval[]
  memories: Memory[]
  artifacts: Artifact[]
  miniApps: MiniApp[] // the mini-apps I see, with my own pins (src/core/mini-apps.ts)
  computers: ComputerInfo[]
  browsers: BrowserView[]
  routines: Routine[]
  // PostgreSQL: some of them left the page before the server said which are still mine, and it hasn't said it yet. One
  // that is missing may be back.
  routinesUnsure?: boolean
  skills: Skill[]
  channelSummaryRev: number // access changes invalidate every open summary
  channelSummaryChanges: Record<string, number> // an edit invalidates only its own channel
  reportsRev: number // discard aggregates, pages and in-flight reads when the viewer's access changes
  skillImports: { revision: number; pending: PendingSkillImports }
  selectedSkills: ReadonlySet<string>
  skillArchive: { ids: ReadonlySet<string>; phase: 'confirming' | 'archiving' } | null
  wikiRev: number // goes up when a wiki page changes: the wiki screens read again
  // A reload closes the current opening before the next snapshot arrives.
  answersClosed: boolean
  adminAccessRev: number
  // Goes up when the AI providers or the default change (PostgreSQL): what shows them reads again.
  aiRev: number
  // Local ordering of pause events and replacement snapshots, independent of the server revision.
  pauseRev: number
  connectionsRev: number
  // What is connected, for an agent's page (PostgreSQL): null until one of an owner or admin asks (loadServices).
  services: ConnectionView[] | null
  computersRev: number
  // Up by one each time an agent's desktop changed hands, opened or closed, or somebody began or stopped watching it.
  desksRev: number
  myEmailRev: number
  // Per team, goes up when its board changes (PostgreSQL): the page that shows it reads again.
  teamBoardRevs: Record<string, number>
  // The company's provider, or my account there, changed (components/CompanySignIn.tsx).
  companySignInRev: number
  whatsappRev: number // goes up when a WhatsApp number changes: its screen reads again
  // Goes up when a message is edited or deleted: an open search asks again.
  messagesRev: number
  // A picture comparison can include files from outside the loaded history.
  pictureRev: number
  docsRev: number // goes up when a folder or a document changes: Documentos reads again
  invitesRev: number // goes up when an invite is made, taken back, renewed or used: useInvites reads again (admins)
  browserSessionsRev: number // goes up when where the agents' browsers are signed in changes: whoever lists it reads again
  voiceRev: number // goes up when dictation's model changes (downloading, done, removed)
  platform: Os
  packaged: boolean
  isolatedComputers: boolean
  panel: Panel | null // the side panel next to a conversation
  panelWide: boolean // that panel over the whole page, the conversation set aside until it's shrunk or closed
  panelUnder: ThreadPanel | null // the thread a file, service or browser was opened over: closing that goes back to it
  dialog: Dialog | null // a small window: a channel's members, name or topic; archived agents; new channel; search
  // How many times openDialog ran: two asks for the same window look alike in useStore.
  dialogAsks: number
  // When a message was last chosen, from a search or a link, also the one already chosen.
  chosenAt: number
  tabs: Record<string, string> // the open tab of each page with tabs, kept while the app is open
  demoServer?: { command: string; args: string[] }
  toasts: Toast[] // short notes at the bottom: an action that didn't go through
  coreDown: boolean // the core's process ended; a banner offers to reopen
  // The page starts over once the server answers, and it hasn't yet.
  serverWait: boolean
}

export interface Toast {
  id: number
  text: string
  action?: { label: string; run: () => void } // one thing to do about it, right there ("Desfazer")
  leaving?: boolean // fading out
  // Something went well: not in the color of a failure.
  tone?: 'ok'
}

// 'invite': a new invite (its form, and first the team's name when it has none); 'invite-ready': an invite's
// link to send, shown once (`summary`: its role, what they do and what they see; `email`: whom this server is
// emailing it to, or couldn't; `invite`: which one of the open invites it is, and what its member sees, in words);
// 'person-access': what a member sees, by their id.
export type Dialog = { kind: 'members' | 'settings' | 'channel-people' | 'call'; id: string } | { kind: 'new-agent' } | { kind: 'agent-archive'; agentId: string } | { kind: 'archived' | 'new-channel' | 'shortcuts' | 'invite' } | { kind: 'search'; conversationId?: string } | { kind: 'invite-ready'; link: string; name?: string; summary: string; email?: { mail: InviteMail; to: string }; invite?: { id: string; scope?: string } } | { kind: 'shared-invite-ready'; link: string } | { kind: 'person-access'; personId: string } | { kind: 'workspaces'; create?: boolean; edit?: string; copy?: string } | { kind: 'oauth'; id: string; url: string } | { kind: 'feedback'; image?: { type: 'image/png' | 'image/jpeg'; data: string }; draft?: FeedbackDraft; from?: string } // image: the window, taken before it opened; draft: what the Tuca wrote, from his message `from`

// `thread`: the replies to a message (its id), next to the conversation.
export type Panel = { kind: 'artifact'; id: string } | { kind: 'service'; agentId: string; name: string } | { kind: 'browser'; agentId: string } | ThreadPanel | { kind: 'work'; job: string; at?: WorkPlace; token?: number } | { kind: 'picture'; id: string }

interface ThreadPanel {
  kind: 'thread'
  id: string
  focus?: string
  token?: number
  fromArchive?: true
  // It came back by itself: its field doesn't take the keyboard.
  quiet?: true | undefined
}

// What a piece of work's panel opens on: its stages, or something inside them.
export type WorkPlace = { view: 'files'; messageId: string; set: string; path?: string } | { view: 'steps'; stage: string; failed?: true } | { view: 'picture'; id: string } | { view: 'subject'; key: string }

export const initials = (name: string): string => initialsOf(name) || 'EU'

// When each thread was last seen, in this window's storage: only a convenience, so it may be empty.
const SEEN_KEY = 'tucano.threadSeen'
const loadSeen = (): Record<string, number> => {
  try {
    return JSON.parse(localStorage.getItem(SEEN_KEY) ?? '{}') as Record<string, number>
  } catch {
    return {}
  }
}

// A new opening or revoked access drops pending receipts and remounts the file picker.
const freshImports = (s?: State): State['skillImports'] => ({
  revision: (s?.skillImports.revision ?? -1) + 1, pending: new Map()
})

let state: State = {
  webhookPort: 47717,
  defaultWorkspace: true,
  node: null,
  ready: false,
  threadSeen: loadSeen(),
  channelSummaryRev: 0,
  channelSummaryChanges: {},
  reportsRev: 0,
  wikiRev: 0,
  answersClosed: false,
  adminAccessRev: 0,
  aiRev: 0,
  pauseRev: 0,
  connectionsRev: 0,
  services: null,
  computersRev: 0,
  desksRev: 0,
  myEmailRev: 0,
  teamBoardRevs: {},
  companySignInRev: 0,
  whatsappRev: 0,
  messagesRev: 0,
  pictureRev: 0,
  docsRev: 0,
  invitesRev: 0,
  browserSessionsRev: 0,
  voiceRev: 0,
  navOpen: false,
  view: null,
  leaving: null,
  recents: [],
  navBack: [],
  navForward: [],
  me: { name: 'Eu', initials: 'EU' },
  you: '',
  people: [],
  former: [],
  inbox: { approvals: [], questions: [] },
  delegations: [],
  leaves: [],
  tasks: null,
  firstSetup: null,
  readyTeam: false,
  arrival: null,
  needsName: false,
  settings: {
    workspaceName: '',
    context: '',
    engines: { claude: { installed: false, loggedIn: false }, codex: { installed: false, loggedIn: false }, opencode: { installed: false, loggedIn: false }, pi: { installed: false, loggedIn: false }, antigravity: { installed: false, loggedIn: false }, cursor: { installed: false, loggedIn: false }, grok: { installed: false, loggedIn: false }, cline: { installed: false, loggedIn: false }, hermes: { installed: false, loggedIn: false }, endpoint: { installed: false, loggedIn: false }, copilot: { installed: false, loggedIn: false }, dsh: { installed: false, loggedIn: false } },
    routerModel: 'haiku',
    memoryModel: 'haiku',
    memoryLearning: 'approve',
    defaultLimit: 0,
    approvalTtlHours: 24,
    theme: 'system',
    language: lang()
  },
  models: MODELS,
  agents: [],
  connectors: [],
  lightbox: null,
  conversations: [],
  messages: {},
  history: {},
  approvals: [],
  memories: [],
  artifacts: [],
  miniApps: [],
  computers: [],
  browsers: [],
  routines: [],
  skills: [],
  skillImports: freshImports(),
  selectedSkills: new Set(),
  skillArchive: null,
  platform: 'mac',
  packaged: false,
  isolatedComputers: true,
  panel: null,
  panelWide: false,
  panelUnder: null,
  dialog: null,
  dialogAsks: 0,
  chosenAt: 0,
  tabs: {},
  toasts: [],
  coreDown: false,
  serverWait: false
}

// ---------- store plumbing ----------

const listeners = new Set<() => void>()

function set(update: (s: State) => State): void {
  const previous = state
  state = update(state)
  if (previous.view !== state.view && state.view?.kind === 'conversation' && state.ready) {
    const id = state.view.id
    if (state.recents[0] !== id) {
      const recents = [id, ...state.recents.filter((c) => c !== id)].slice(0, 12)
      state = { ...state, recents }
      writeSession('recent', JSON.stringify(recents))
    }
  }
  listeners.forEach((l) => l())
}

export const subscribe = (l: () => void): (() => void) => {
  listeners.add(l)
  return () => listeners.delete(l)
}

function shallowEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  return ka.every((k) => Object.is((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

// Selectors may build new arrays (filter/map); the snapshot is cached and kept
// referentially stable while the result is shallow-equal, so React doesn't loop.
export function useStore<T>(select: (s: State) => T): T {
  const cache = useRef<{ state: State; select: (s: State) => T; value: T } | null>(null)
  const getSnapshot = (): T => {
    const c = cache.current
    if (c && c.state === state && c.select === select) return c.value
    const next = select(state)
    const value = c && shallowEqual(c.value, next) ? c.value : next
    cache.current = { state, select, value }
    return value
  }
  return useSyncExternalStore(subscribe, getSnapshot)
}

export const getState = (): State => state

export function channelSummaryRevision(s: State, id: string): string {
  return `${s.channelSummaryRev}/${s.channelSummaryChanges[id] ?? 0}`
}

const upsert = <T extends { id: string }>(list: T[], item: T): T[] =>
  list.some((x) => x.id === item.id) ? list.map((x) => (x.id === item.id ? item : x)) : [...list, item]

// The pictures and files that came on these messages (PostgreSQL: Message.attachments), among the artifacts the
// page shows them from, as a person's attachments on SQLite come with their own events.
const withAttached = (artifacts: Artifact[], list: Message[]): Artifact[] => {
  if (!list.some((m) => m.attachments?.length)) return artifacts
  const out = new Map(artifacts.map((a) => [a.id, a]))
  for (const m of list) for (const a of m.attachments ?? []) out.set(a.id, a)
  return [...out.values()]
}

// ---------- messages ----------
// Kept per conversation, oldest first, so a change copies one conversation and not all of them.
// What the screens ask of them (a thread's replies, who's at work) is worked out once per change,
// in an index each list gets the first time something reads it.

const NO_MESSAGES: Message[] = []
export const messagesIn = (s: State, conversationId: string): Message[] => s.messages[conversationId] ?? NO_MESSAGES

const byConversation = (list: Message[]): Record<string, Message[]> => {
  const out: Record<string, Message[]> = {}
  for (const m of list) (out[m.conversationId] ??= []).push(m)
  return out
}

// A page of older messages can finish after the first invite changed the history boundary.
function visibleSummary(s: State, m: Message): Message {
  if (!m.threadSummary || !s.summaryFloor || m.at >= s.summaryFloor) return m
  if (s.conversations.some(c => c.id === m.conversationId && c.kind === 'dm')) return m
  const { threadSummary: _hidden, ...message } = m
  return message
}

// A new message almost always goes last; one that changed stays where it was.
function upsertMessage(list: Message[], m: Message): Message[] {
  for (let i = list.length - 1; i >= 0; i--)
    if (list[i]!.id === m.id) {
      const next = list.slice()
      // A delayed full message must not undo a newer summary event, including a clear.
      const summary = list[i]!.threadSummary
      next[i] = onPostgres() && summary && summary.at >= (m.threadSummary?.at ?? 0) ? { ...m, threadSummary: summary } : m
      return next
    }
  let i = list.length
  while (i > 0 && list[i - 1]!.at > m.at) i--
  return [...list.slice(0, i), m, ...list.slice(i)]
}

// What came from further back joins in time order; what's here already stays (events keep it current).
function mergeMessages(list: Message[], more: Message[]): Message[] {
  const have = indexOf(list).byId
  const fresh = more.filter((m) => !have.has(m.id))
  return fresh.length ? [...list, ...fresh].sort((a, b) => a.at - b.at) : list
}

interface ConversationIndex {
  byId: Map<string, Message>
  timeline: Message[] // what's outside threads
  replies: Map<string, Message[]> // a thread's first message → its replies
  working: Message[] // replies at work, and notes still pending
  waiting: Message[] // questions waiting on me
  browser: Map<string, string> // an agent → its latest message that used the browser
  receipts: Message[]
  agentDone: boolean // some agent finished a reply here
  shown?: { from: number; list: Message[] }
}

const indexes = new WeakMap<Message[], ConversationIndex>()
const lastIndex = new Map<string, ConversationIndex>() // per conversation: the replies that didn't change keep their array
const sameList = (a: Message[], b: Message[]): boolean => a.length === b.length && a.every((m, i) => m === b[i])

function indexOf(list: Message[]): ConversationIndex {
  const had = indexes.get(list)
  if (had) return had
  const ix: ConversationIndex = { byId: new Map(), timeline: [], replies: new Map(), working: [], waiting: [], browser: new Map(), receipts: [], agentDone: false }
  // In the order things were said (a reply when it ended), whoever is still working at the end.
  for (const m of asSaid(list)) {
    ix.byId.set(m.id, m)
    if (!m.threadId) ix.timeline.push(m)
    else {
      const r = ix.replies.get(m.threadId)
      if (r) r.push(m)
      else ix.replies.set(m.threadId, [m])
    }
    const status = m.run?.status
    if (status === 'working') ix.working.push(m)
    else if (status === 'waiting_input') ix.waiting.push(m)
    if (m.run?.receipt) ix.receipts.push(m)
    if (m.author.kind === 'agent') {
      if (m.run?.browser) ix.browser.set(m.author.id, m.id)
      if (status === 'done') ix.agentDone = true
    }
  }
  // The same array for a thread that didn't change, so its row doesn't draw again.
  const prev = list[0] && lastIndex.get(list[0].conversationId)
  if (prev)
    for (const [root, r] of ix.replies) {
      const old = prev.replies.get(root)
      if (old && sameList(old, r)) ix.replies.set(root, old)
    }
  indexes.set(list, ix)
  if (list[0]) lastIndex.set(list[0].conversationId, ix)
  return ix
}

export const conversationIndex = (s: State, conversationId: string): ConversationIndex => indexOf(messagesIn(s, conversationId))

// The timeline as it shows: what's outside threads, from where it's here whole (older messages
// kept for a routine's run or a thread wait until the scroll gets there).
export function timelineOf(s: State, conversationId: string): Message[] {
  const ix = conversationIndex(s, conversationId)
  const from = s.history[conversationId] ?? 0
  if (!from) return ix.timeline
  if (ix.shown?.from !== from) ix.shown = { from, list: ix.timeline.filter((m) => m.at >= from) }
  return ix.shown.list
}

export const repliesOf = (s: State, conversationId: string, rootId: string): Message[] => conversationIndex(s, conversationId).replies.get(rootId) ?? NO_MESSAGES

// What follows a message where it was written, and goes with the version of it that is shown
// (src/shared/message-versions.ts). Kept while the conversation's list is the same one: rows ask at every change.
const followed = new WeakMap<Message[], Map<string, Message[]>>()
export const answersApart = (s: State, conversationId: string): boolean => {
  const c = s.conversations.find((x) => x.id === conversationId)
  return !!c && answersInThread(c, mentionsOnly(s))
}
export function tailIn(s: State, m: Message): Message[] {
  const list = messagesIn(s, m.conversationId)
  const apart = answersApart(s, m.conversationId)
  const key = `${m.id}:${apart}`
  let had = followed.get(list)
  if (!had) followed.set(list, (had = new Map()))
  let tail = had.get(key)
  if (!tail) had.set(key, (tail = tailOf(m, list, apart)))
  return tail
}

export function messageById(s: State, id: string, conversationId?: string): Message | undefined {
  if (conversationId) return conversationIndex(s, conversationId).byId.get(id)
  for (const list of Object.values(s.messages)) {
    const m = indexOf(list).byId.get(id)
    if (m) return m
  }
  return undefined
}

export const isWorking = (s: State, conversationId: string): boolean => conversationIndex(s, conversationId).working.length > 0
// The agents' replies at work in a place: in a thread, or outside threads.
export const workingIds = (s: State, conversationId: string, threadId?: string): string[] =>
  conversationIndex(s, conversationId)
    .working.filter((m) => m.threadId === threadId && m.author.kind === 'agent')
    .map((m) => m.id)
export const allWorkingIds = (s: State, conversationId: string): string[] =>
  conversationIndex(s, conversationId)
    .working.filter((m) => m.author.kind === 'agent')
    .map((m) => m.id)
export const askerIn = (s: State, conversationId: string, threadId?: string): Message | undefined => conversationIndex(s, conversationId).waiting.findLast((m) => m.threadId === threadId)
// The questions still open inside this conversation's threads, oldest first: from the channel, a
// question asked in a thread is otherwise only a mark on that thread's link, pages up behind the work.
export const threadAsksIn = (s: State, conversationId: string): Message[] => conversationIndex(s, conversationId).waiting.filter((m) => m.threadId)
// The approvals still waiting on this person here, oldest first: what the reminder over the field
// counts, and what Review goes back to. In the thread it counts only the ones asked in it. Whose
// decision it is comes from the inbox, the core's own answer: a command on someone's lent computer
// is theirs alone, even for an admin.
export const approvalsIn = (s: State, conversationId: string, threadId?: string): Approval[] =>
  s.approvals
    .filter((a) => a.state === 'pending' && a.conversationId === conversationId && s.inbox.approvals.some((i) => i.id === a.id))
    .filter((a) => (s.messages[conversationId]?.find((m) => m.id === a.messageId)?.threadId ?? undefined) === threadId)
    .sort((a, b) => a.createdAt - b.createdAt)
export const lastBrowserIn = (s: State, conversationId: string, agentId: string): string | undefined => conversationIndex(s, conversationId).browser.get(agentId)

// Across conversations, once per change.
interface Everywhere {
  workingAgents: Set<string>
  workingOn: Map<string, Message> // an agent → the reply it is on (the latest, with several)
  receipts: Message[]
  agentDone: boolean
}
const everywhere = new WeakMap<Record<string, Message[]>, Everywhere>()
function across(s: State): Everywhere {
  const had = everywhere.get(s.messages)
  if (had) return had
  const all: Everywhere = { workingAgents: new Set(), workingOn: new Map(), receipts: [], agentDone: false }
  for (const list of Object.values(s.messages)) {
    const ix = indexOf(list)
    for (const m of ix.working)
      if (m.author.kind === 'agent') {
        all.workingAgents.add(m.author.id)
        if ((all.workingOn.get(m.author.id)?.at ?? 0) <= m.at) all.workingOn.set(m.author.id, m)
      }
    all.receipts.push(...ix.receipts)
    all.agentDone ||= ix.agentDone
  }
  everywhere.set(s.messages, all)
  return all
}
export const workingAgents = (s: State): Set<string> => across(s).workingAgents
export const workingOn = (s: State): Map<string, Message> => across(s).workingOn
export const receipts = (s: State): Message[] => across(s).receipts
export const anyReplyDone = (s: State): boolean => across(s).agentDone

// What I attached to my own messages, by message, once per change of the artifacts.
const NO_ARTIFACTS: Artifact[] = []
const attached = new WeakMap<Artifact[], Map<string, Artifact[]>>()
export function attachedTo(s: State, messageId: string): Artifact[] {
  let byMessage = attached.get(s.artifacts)
  if (!byMessage) {
    byMessage = new Map()
    for (const a of s.artifacts) {
      if (a.agentId !== '' || !a.messageId) continue
      const list = byMessage.get(a.messageId)
      if (list) list.push(a)
      else byMessage.set(a.messageId, [a])
    }
    attached.set(s.artifacts, byMessage)
  }
  return byMessage.get(messageId) ?? NO_ARTIFACTS
}

// A thread's conversation is only known when the answer arrives. Remember when each
// conversation was lost, even if it has since been granted again. A snapshot replaces all grants.
let historyClock = 0
let historyOpening = 0
const removedAt = new Map<string, number>()
export const conversationRevision = (id: string): number => removedAt.get(id) ?? historyOpening
// Another number with each opening, for what a screen read of the one before.
export const openingRevision = (): number => historyOpening
const withdrawn = (id: string): boolean => removedAt.has(id) && !state.conversations.some(c => c.id === id)

// Older messages, a page at a time as the scroll gets there, or back to `through` (a message to show). Whether they
// came: with no answer, what is further back is not known. `reopening`: `through` is only where the person stopped, and
// nothing comes when it is too far back ('far'). 'refused': the server said no.
const loadingOlder = new Map<string, { answer: Promise<boolean | 'far' | 'refused'>; page: boolean }>()
const lostOrRefused = (error: unknown): false | 'refused' => (error instanceof NoAnswer || error instanceof FailedError ? false : 'refused')
export function loadOlder(conversationId: string, through?: string, reopening = false): Promise<boolean | 'far' | 'refused'> {
  const read = conversationRevision(conversationId)
  const busy = loadingOlder.get(conversationId)
  if (busy) {
    // A page on its way already is the one this wants.
    if (through === undefined && busy.page) {
      return busy.answer
    }
    return busy.answer.then((came) => {
      if (read !== conversationRevision(conversationId)) {
        return false
      }
      // Nothing came of a place too far back, or of a message refused: whoever wanted the page before still asks for it.
      return through || came === 'far' || came === 'refused' ? loadOlder(conversationId, through, reopening) : came
    })
  }
  const before = state.history[conversationId]
  if (!before) return Promise.resolve(true)
  const started = historyClock
  const current = () => !state.coreDown && window.tucano.isSignedOut?.() !== true && read === conversationRevision(conversationId)
  const p = readHistory({ conversationId, before, ...(through ? { through } : {}), ...(reopening ? { reopening } : {}) }, current)
    .then(({ messages: page, since, far }) => {
      if (!current()) return false
      if (far) {
        return 'far' as const
      }
      const messages = asReacted(asChanged(page, started), started)
      set((s) => {
        const { [conversationId]: _was, ...history } = s.history
        return { ...s, messages: { ...s.messages, [conversationId]: mergeMessages(messagesIn(s, conversationId), messages.map(m => visibleSummary(s, m))) }, artifacts: withAttached(s.artifacts, messages), history: since ? { ...history, [conversationId]: since } : history }
      })
      return true
    })
    .catch(lostOrRefused) // the next scroll asks again
    .finally(() => {
      if (loadingOlder.get(conversationId)?.answer === p) loadingOlder.delete(conversationId)
    })
  loadingOlder.set(conversationId, { answer: p, page: through === undefined })
  return p
}

// A second tab may change the board even while the first read is in flight. Only apply the
// latest read for this session, including after the page reconnects.
let taskRead = 0
export async function loadTasks(): Promise<void> {
  if (!serves('tasks')) return
  const read = ++taskRead
  const tasks = await call('tasks').catch(() => null)
  if (tasks && read === taskRead) set((s) => ({ ...s, tasks }))
}

// Only the latest read counts, and `serviceCame` is the last one that came.
let serviceRead = 0
let serviceCame = 0
// For whoever isn't an administrator, or no longer is: nothing is asked, and nothing stays.
export async function leaveServices(): Promise<ConnectionView[]> {
  serviceRead += 1
  set((s) => ({ ...s, services: null }))
  return await Promise.resolve([])
}
// What the agent may do there, as the server took it, before the list is read again.
export async function setServiceLevel(id: string, agentId: string, level: ConnectionLevel): Promise<void> {
  const before = serviceRead
  await call('setConnectionAccess', { agentId, id, level })
  // A list asked for since then, and already here, knows more than this answer.
  if (serviceRead > before && serviceCame === serviceRead) {
    return
  }
  const now = (access: ConnectionView['access']): ConnectionView['access'] => {
    const others = access.filter((a) => a.agentId !== agentId)
    return level === 'none' ? others : [...others, { agentId, level }]
  }
  set((s) => ({ ...s, services: s.services?.map((c) => (c.id === id ? { ...c, access: now(c.access) } : c)) ?? null }))
}

// A thread from before what's here (a notification about it, say): the message that started it, and its replies.
// False when there was no answer: whether it is there is still not known.
export async function loadThread(rootId: string): Promise<boolean> {
  const read = historyClock
  const current = (id: string) => !state.coreDown && window.tucano.isSignedOut?.() !== true && read >= conversationRevision(id) && state.conversations.some(c => c.id === id)
  const came = await readHistory({ rootId }, current).catch(lostOrRefused)
  if (came === false) {
    return false
  }
  const list = asReacted(asChanged(came === 'refused' ? [] : came.messages, read), read)
  const id = list[0]?.conversationId
  if (!id || !current(id)) return true
  set((s) => ({ ...s, messages: { ...s.messages, [id]: mergeMessages(messagesIn(s, id), list.map(m => visibleSummary(s, m))) }, artifacts: withAttached(s.artifacts, list) }))
  return true
}

// Whether runs of routines from `from` on aren't here, by what the opening brought: one that a conversation's older
// pages bring since then comes without how it went.
const runsMissing = (from: number): boolean =>
  onPostgres() && serves('routineRuns') && from < (state.runsFrom ?? Infinity)

async function readRuns(from: number): Promise<void> {
  const started = historyClock
  const before = state.runsFrom ?? undefined
  const { messages, replies, since } = await call('routineRuns', { from, ...(before === undefined ? {} : { before }) })
  // It was asked in the opening before this one.
  if (started < historyOpening) {
    return
  }
  const reads = (id: string): boolean => started >= conversationRevision(id) && state.conversations.some((c) => c.id === id)
  const read = asReacted(asChanged(messages, started), started).filter((m) => reads(m.conversationId))
  set((s) => ({
    ...s,
    messages: { ...s.messages, ...Object.fromEntries(Object.entries(byConversation(read)).map(([id, list]) => [id, mergeMessages(messagesIn(s, id), list.map((m) => visibleSummary(s, m)))])) },
    artifacts: withAttached(s.artifacts, read),
    runsFrom: since
  }))
  addProgress(replies.filter((r) => reads(r.conversationId)))
}

// What routines ran before what the opening brought, back to `from`, for the page that draws runs by day. One read at
// a time, each going on from the last: a new opening starts over. Rejects when the server can't be asked.
let runsRead: Promise<void> = Promise.resolve()
export async function loadRuns(from: number): Promise<void> {
  const last = runsRead
  const read = async (): Promise<void> => {
    await last
    while (runsMissing(from)) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- each stretch starts where the last one ended
      await readRuns(from)
    }
  }
  const reading = read()
  runsRead = reading.catch(() => {
    // Whoever asked says it: the next one still reads.
  })
  await reading
}

// A finished reply arrives with its steps in brief (labels only). The whole steps, when a list of them opens.
// One already on its way is waited for, not asked again: two places open on the same reply learn the same answer.
const stepsInFlight = new Map<string, Promise<void>>()

export async function loadSteps(ids: string[]): Promise<void> {
  const waiting = ids.map((id) => stepsInFlight.get(id)).filter((p): p is Promise<void> => !!p)
  const want = ids.filter((id) => !stepsInFlight.has(id) && messageById(state, id)?.run?.brief)
  const chunks: string[][] = []
  for (let i = 0; i < want.length; i += 200) chunks.push(want.slice(i, i + 200)) // runSteps takes 200 at a time
  const asked = chunks.map((chunk) => {
    const p = fetchSteps(chunk)
    chunk.forEach((id) => stepsInFlight.set(id, p))
    return p.finally(() => chunk.forEach((id) => stepsInFlight.delete(id)))
  })
  await Promise.all([...waiting, ...asked])
}

async function fetchSteps(want: string[]): Promise<void> {
  const whole = await call('runSteps', { ids: want })
  set((s) => {
    let messages = s.messages
    for (const [id, steps] of Object.entries(whole)) {
      const m = messageById(s, id)
      // A live update may have replaced it with the whole message already: then leave it.
      if (!m?.run?.brief) continue
      const { brief: _brief, ...run } = m.run
      messages = { ...messages, [m.conversationId]: upsertMessage(messagesIn({ ...s, messages }, m.conversationId), { ...m, run: { ...run, steps } }) }
    }
    return messages === s.messages ? s : { ...s, messages }
  })
  // One the core didn't bring (gone, or out of reach now) would say "loading" forever: say it failed.
  if (want.some((id) => !whole[id])) throw new Error('steps missing')
}

// Opens the whole steps of these replies while `on`; `failed` says the last try did not work, `retry` tries again.
export function useWholeSteps(ids: string[], on: boolean): { failed: boolean; retry: () => void } {
  const [failed, setFailed] = useState(false)
  const [tries, setTries] = useState(0)
  const key = ids.join(',')
  useEffect(() => {
    if (!on || !key) return
    setFailed(false)
    loadSteps(key.split(',')).catch(() => setFailed(true))
  }, [on, key, tries])
  // Said at the press, as a failure can come back before the effect above is seen.
  const retry = (): void => {
    setFailed(false)
    setTries((n) => n + 1)
  }
  return { failed, retry }
}

// ---------- streaming ----------
// A reply's words as they stream, kept out of the state: a delta wakes only the row that shows it.

const live = new Map<string, string>()
const liveListeners = new Map<string, Set<() => void>>()
const thoughtListeners = new Map<string, Set<() => void>>()

function listen(map: Map<string, Set<() => void>>, key: string, l: () => void): () => void {
  let ls = map.get(key)
  if (!ls) map.set(key, (ls = new Set()))
  ls.add(l)
  return () => {
    ls.delete(l)
    if (!ls.size) map.delete(key)
  }
}
const wake = (map: Map<string, Set<() => void>>, key: string): void => map.get(key)?.forEach((l) => l())

function stream(id: string, text: string): void {
  live.set(id, (live.get(id) ?? messageById(state, id)?.text ?? '') + text)
  wake(liveListeners, id)
}

export const liveText = (id: string): string | undefined => live.get(id)

// What the model is thinking, streamed apart from the reply: kept here, in memory, because it is
// something to watch as it goes and not part of what the agent said.
const thoughts = new ThoughtCache((id) => wake(thoughtListeners, id))

function streamThought(id: string, text: string): void {
  thoughts.append(id, text)
}

export const liveThought = (id: string): string | undefined => thoughts.get(id)

// The thinking as it is now, woken as it arrives. `every`: wake at most that often (ms).
export function useLiveThought(id: string, every = 0): string | undefined {
  return useLiveThoughtState(id, every)?.text
}

export function useLiveThoughtState(id: string, every = 0): RetainedThought | undefined {
  const subscribe = useCallback(
    (l: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const off = listen(thoughtListeners, id, () => {
        if (!every) return l()
        if (timer) return
        timer = setTimeout(() => {
          timer = undefined
          l()
        }, every)
      })
      return () => {
        if (timer) clearTimeout(timer)
        off()
      }
    },
    [id, every]
  )
  // No thoughts before the window exists: a reply drawn to markup (a test, a server-side first
  // frame) has none, and asking for them there would throw instead of drawing the steps.
  return useSyncExternalStore(subscribe, () => thoughts.snapshot(id), () => undefined)
}

// The message's text as it is now. `every`: wake at most that often (ms), for what is costly to draw.
export function useLiveText(m: Message, every = 0): string {
  const subscribe = useCallback(
    (l: () => void) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let last = 0
      let cadence = every
      let frame: number | undefined
      const resume = (): void => { if (!document.hidden) l() }
      if (every && typeof document !== 'undefined') document.addEventListener('visibilitychange', resume)
      const off = listen(liveListeners, m.id, () => {
        if (!every) return l()
        if (typeof document !== 'undefined' && document.hidden) return
        if (timer) return
        timer = setTimeout(
          () => {
            timer = undefined
            last = Date.now()
            l()
            // Leave breathing room for input when the last batch took several frames.
            // Recover gradually, and only sample while words are arriving.
            if (frame === undefined && typeof requestAnimationFrame === 'function') {
              const sent = last
              frame = requestAnimationFrame(() => {
                frame = undefined
                cadence = Date.now() - sent > 32 ? Math.min(160, cadence + 40) : Math.max(every, cadence - 8)
              })
            }
          },
          Math.max(0, last + cadence - Date.now())
        )
      })
      return () => {
        clearTimeout(timer)
        if (frame !== undefined) cancelAnimationFrame(frame)
        if (every && typeof document !== 'undefined') document.removeEventListener('visibilitychange', resume)
        off()
      }
    },
    [m.id, every]
  )
  return useSyncExternalStore(subscribe, () => live.get(m.id) ?? m.text)
}

// ---------- browser frames ----------
// An agent's browser sends its screen up to ten times a second: kept apart, like the streamed words.
// By lane (BrowserView.lane): with several people an agent has a profile per person and one for the team.

const frames = new Map<string, string>()
const frameListeners = new Map<string, Set<() => void>>()

function showFrame(lane: string, frame: string | undefined): void {
  if (frames.get(lane) === frame) return
  if (frame) frames.set(lane, frame)
  else frames.delete(lane)
  wake(frameListeners, lane)
}

export function useFrame(lane: string): string | undefined {
  const subscribe = useCallback((l: () => void) => listen(frameListeners, lane, l), [lane])
  return useSyncExternalStore(subscribe, () => frames.get(lane))
}

// ---------- core sync ----------

// My name: the owner's is the settings' (what the agents have always called them); anyone else's, theirs.
function withMe(s: State): State {
  const person = s.people.find((p) => p.id === s.you)
  const name = (person && person.role !== 'owner' ? person.name : s.settings.workspaceName) || L('ui.store.me')
  return s.me.name === name ? s : { ...s, me: { name, initials: initials(name) } }
}

function withSettings(s: State, settings: Settings): State {
  if (settings.showThinking !== true) thoughts.clear()
  setLang(settings.language)
  return withMe({ ...s, settings })
}

// The settings the server says, in a language that this page has the texts of.
const withTexts = (settings: Settings): Settings => ({ ...settings, language: languageToShow(settings.language) })

// Whether what this conversation had to read is back with it: it is new here, or no longer set aside.
const cameBack = (next: Conversation): boolean => next.kind === 'channel' && next.archived !== true && state.conversations.every((c) => c.id !== next.id || c.archived === true)

let inboxRead = 0
// The read with no answer yet: what it brings may be from before the latest news.
let inboxWaiting = -1
let expires: ReturnType<typeof setTimeout> | undefined
let inboxRetry: ReturnType<typeof setTimeout> | undefined
const inboxClosed = () => state.coreDown || window.tucano.isSignedOut?.()
function refreshInbox(onFailure: 'clear' | 'joined' | 'keep' = 'clear', retryIn = 2000): void {
  clearTimeout(inboxRetry)
  if (inboxClosed()) return
  const read = ++inboxRead
  inboxWaiting = read
  const answered = (): void => {
    if (read === inboxWaiting) {
      inboxWaiting = -1
    }
  }
  void call('inbox').then((inbox) => {
    answered()
    if (read !== inboxRead || inboxClosed()) return
    set((s) => ({ ...s, inbox }))
    trackExpiry(inbox)
  }, () => {
    answered()
    // A failed dismissal is retryable even if the follow-up read also fails.
    // Revocation events clear the inbox before reading, so never restore old grants here.
    if (read !== inboxRead || inboxClosed()) return
    if (onFailure !== 'keep') {
      set(s => ({ ...s, inbox: { approvals: [], questions: [], ...(onFailure === 'joined' && s.inbox.joined ? { joined: s.inbox.joined } : {}) } }))
    }
    // An arrival can be the last event on an idle page. A fresh read, push or snapshot cancels the retry.
    inboxRetry = setTimeout(() => refreshInbox(onFailure, Math.min(60_000, retryIn * 2)), retryIn)
  })
}

function trackExpiry(inbox: Inbox): void {
  clearTimeout(inboxRetry)
  clearTimeout(expires)
  if (inbox.refreshInMs === undefined) return
  // Use the server's deadline, not the device's wall clock. A delayed timer
  // can span several deadlines. Keep the next one active even on a slow read.
  const deadline = nextDeadline(inbox)
  const due = performance.now() + inbox.refreshInMs
  expires = setTimeout(() => {
    const remaining = expireInbox(state.inbox, deadline + Math.max(0, performance.now() - due))
    set(s => ({ ...s, inbox: remaining }))
    if (inboxClosed()) return
    trackExpiry(remaining)
    refreshInbox('keep')
  }, Math.max(1000, inbox.refreshInMs + 50))
}

// A conversation also arrives after every message and markRead. Only changes to its
// destination or membership can change the routines or reports this person sees.
function conversationAudienceChanged(next: Conversation): boolean {
  const was = state.conversations.find((c) => c.id === next.id)
  return !was || was.kind !== next.kind || was.name !== next.name || was.owner !== next.owner ||
    was.archived !== next.archived || was.pair !== next.pair || was.createdBy !== next.createdBy ||
    !shallowEqual(was.members, next.members) || was.people?.length !== next.people?.length ||
    !!next.people?.some((p, i) => p.id !== was.people?.[i]?.id || p.since !== was.people?.[i]?.since)
}

// PostgreSQL sends a hint without recipe text or routine data. Withdraw affected rows
// before publishing a change of access. Only the latest read since the opening wins.
let skillRead = 0
let skillsRead: Promise<void> = Promise.resolve()
function syncSkills(e: CoreEvent): void {
  if (!onPostgres() || !serves('listSkills')) return
  if (e.type === 'agent') {
    const was = agentById(state, e.agent.id)
    if (!was || (was.archived === e.agent.archived && was.deleted === e.agent.deleted)) return
  } else if (e.type !== 'skills_changed' && e.type !== 'people' && e.type !== 'agent_removed') return
  const read = ++skillRead
  // Never keep a private history or an archived recipe across a role change.
  if (e.type !== 'skills_changed') set(s => ({ ...s, skills: [] }))
  const accept = (skills: Skill[]): void => {
    if (read !== skillRead) {
      return
    }
    // What another admin archived meanwhile is no longer picked, even if it comes back.
    set(s => ({ ...s, skills, selectedSkills: new Set([...s.selectedSkills].filter((id) => skills.some((k) => k.id === id && k.state === 'active'))) }))
  }
  const withdraw = (): void => {
    if (read === skillRead) {
      set(s => ({ ...s, skills: [] }))
    }
  }
  skillsRead = callWithTimeout(15_000, 'listSkills').then(accept, withdraw)
}
// While the list is read again there are no skills here, and that is no answer about any of them.
async function skillsSettled(): Promise<void> {
  const read = skillsRead
  await read
  if (read !== skillsRead) {
    await skillsSettled()
  }
}
async function thenSettled(sent: Promise<void>): Promise<void> {
  try {
    await sent
  } finally {
    await skillsSettled()
  }
}

let routineRead = 0
async function readRoutines(retryIn = 2000): Promise<void> {
  const read = ++routineRead
  let routines: Routine[] | null = null
  try {
    routines = await callWithTimeout(15_000, 'listRoutines')
  } catch {
    // Asked again below.
  }
  if (read !== routineRead || window.tucano?.isSignedOut?.() === true) {
    return
  }
  set((s) => ({ ...s, routines: routines ?? [], routinesUnsure: routines === null }))
  if (routines === null) {
    // The next event may be long in coming. A later read or a snapshot takes the place of this one.
    setTimeout(() => {
      if (read === routineRead && inboxClosed() !== true) {
        void readRoutines(Math.min(60_000, retryIn * 2))
      }
    }, retryIn)
  }
}

// A receipt and a list are separate reads. Never publish a list across a change of
// account, access or form, or over a newer read triggered by a live update.
export async function readFormList(form: 'routine' | 'skill', current: () => boolean): Promise<boolean> {
  const pg = onPostgres()
  const revision = form === 'routine' ? routineRead : skillRead
  try {
    const snapshot = pg ? undefined : await callWithTimeout(10_000, 'snapshot')
    if (form === 'routine') {
      const routines = snapshot ? snapshot.routines : await callWithTimeout(10_000, 'listRoutines')
      if (!current() || revision !== routineRead || !Array.isArray(routines)) { return false }
      routineRead += 1
      set(s => ({ ...s, routines, routinesUnsure: false }))
    } else {
      const skills = snapshot ? snapshot.skills : await callWithTimeout(10_000, 'listSkills')
      if (!current() || revision !== skillRead || !Array.isArray(skills)) { return false }
      skillRead += 1
      set(s => ({ ...s, skills, selectedSkills: new Set([...s.selectedSkills].filter((id) => skills.some((k) => k.id === id && k.state === 'active'))) }))
    }
    return true
  } catch {
    return false
  }
}

function syncRoutines(e: CoreEvent): void {
  if (!onPostgres() || !serves('listRoutines')) return
  let keep: ((r: Routine) => boolean) | undefined
  switch (e.type) {
    case 'conversation':
      if (!conversationAudienceChanged(e.conversation)) return
      keep = (r) => r.conversationId !== e.conversation.id
      break
    case 'conversation_removed':
      keep = (r) => r.conversationId !== e.id
      break
    case 'agent': {
      // A role change sends every visible agent again, even when only instructions changed.
      const was = agentById(state, e.agent.id)
      if (was && was.archived === e.agent.archived && was.deleted === e.agent.deleted) return
      if (e.agent.archived || e.agent.deleted) keep = (r) => r.agentId !== e.agent.id
      break
    }
    case 'agent_removed':
      keep = (r) => r.agentId !== e.id
      break
    case 'people':
    case 'agent_access':
      keep = () => false
      break
    case 'routines_changed':
      break
    default:
      return
  }
  if (keep && state.routines.length) set((s) => ({ ...s, routines: s.routines.filter(keep), routinesUnsure: true }))
  void readRoutines()
}

// Whether something that approving a proposal may take changed (src/core/postgres/proposal-approval.ts): what someone may
// do and who is here, an agent, a service, a computer or a folder, or who answers in a channel. The server says nothing
// of what waits then, so the page asks.
function mayMoveApprovals(e: CoreEvent): boolean {
  if (e.type === 'conversation') {
    const was = state.conversations.find((c) => c.id === e.conversation.id)
    return conversationAudienceChanged(e.conversation) || was?.answers !== e.conversation.answers || was?.lead !== e.conversation.lead
  }
  // A role change sends every visible agent again. Of an agent, only what it reads is in what it may propose.
  if (e.type === 'agent') {
    const was = agentById(state, e.agent.id)
    return !was || was.wiki !== e.agent.wiki
  }
  return e.type === 'people' || e.type === 'connections' || e.type === 'agent_computers' || e.type === 'docs'
}

// Prune on the event itself. A page can be unmounted, or React can batch an
// archive and a reactivation into one render that only sees the active row.
function deselectSkill(s: State, id: string): ReadonlySet<string> {
  if (!s.selectedSkills.has(id)) return s.selectedSkills
  const selected = new Set(s.selectedSkills)
  selected.delete(id)
  return selected
}

// The desktop can open without a roster. On PostgreSQL only a current owner or admin may read reports.
export function reportAdmin(s: Pick<State, 'people' | 'you'>): boolean {
  if (!onPostgres()) return amAdmin(s)
  const role = youPerson(s)?.role
  return role === 'owner' || role === 'admin'
}

// The same person can open the same installation again. Answers belong to one opening.
export function answerScope(s: State): string | null {
  if (s.answersClosed || s.coreDown || window.tucano?.isSignedOut?.() === true) { return null }
  if (onPostgres() && !youPerson(s)) { return null }
  return JSON.stringify([openingRevision(), sessionScope(), s.you])
}

// Losing administration even briefly ends the wait for an answer that required it.
export function adminAnswerScope(s: State): string | null {
  const scope = answerScope(s)
  return scope !== null && reportAdmin(s) ? `${scope}/${s.adminAccessRev}` : null
}

export function whileServicesReadable(): () => boolean {
  const scope = adminAnswerScope(state)
  return () => scope !== null && adminAnswerScope(state) === scope
}
export async function loadServices(): Promise<ConnectionView[]> {
  const current = whileServicesReadable()
  if (!current()) { return [] }
  serviceRead += 1
  const read = serviceRead
  const { connections } = await call('connections')
  if (!current()) { return [] }
  if (read === serviceRead) {
    serviceCame = read
    set((s) => ({ ...s, services: connections }))
  }
  return connections
}

function withAgentPause(s: State, paused: boolean): State {
  const settings = { ...s.settings }
  if (paused) {
    settings.paused = true
  } else {
    delete settings.paused
  }
  return { ...s, settings, pauseRev: s.pauseRev + 1 }
}

// A server read may repair a missed event. It cannot override news received
// since it started or change the pause on the server.
export function reconcileAgentPause(readAt: number, paused: boolean): void {
  if (!onPostgres() || state.pauseRev !== readAt || (state.settings.paused === true) === paused || window.tucano?.isSignedOut?.() === true) {
    return
  }
  set((s) => withAgentPause(s, paused))
}

// The files that go with a message someone deletes, or that is left without them.
const filesGone = (s: State, message: Message): Set<string> =>
  new Set(message.deletedAt === undefined && message.filesRemoved === undefined ? [] : s.artifacts.filter((a) => a.messageId === message.id).map((a) => a.id))
const isFileOf = (panel: Panel | null, files: Set<string>): boolean => (panel?.kind === 'artifact' || panel?.kind === 'picture') && files.has(panel.id)
// What is there once the file goes: the thread under it, if there is one, or the conversation, which was hidden if the
// file was over the whole page.
const withoutFile = (s: State): Partial<State> => (s.panelUnder ? { panel: { ...s.panelUnder, quiet: true }, panelUnder: null } : { panel: null, panelWide: false })

// The attempts from this opening to delete or leave a conversation.
const parting = new Map<string, { pending: Set<symbol>; wasGone: boolean }>()

function apply(e: CoreEvent): void {
  // Streamed words and the browser's screen come many times a second: they wake only what shows them.
  if (e.type === 'delta') return stream(e.id, e.text)
  // The model's reasoning is kept only when this person asked for it (Settings › General): off, the
  // text never lands in memory, so nothing of it can be drawn or read back later.
  if (e.type === 'thinking') return state.settings.showThinking === true ? streamThought(e.id, e.text) : undefined
  if (e.type === 'browser_frame') return showFrame(e.lane, e.frame)
  if (e.type === 'tasks') return void (e.for === state.you && (state.tasks || state.view?.kind === 'board') && loadTasks())
  if (e.type === 'typing') {
    heardTyping(e, messagesIn(state, e.conversationId))
    return
  }
  if (e.type !== 'conversation' || conversationAudienceChanged(e.conversation)) {
    heardForDay(e)
  }
  if (e.type === 'notice') {
    void noticeArrived(e, state.view?.kind === 'conversation' ? state.view.id : undefined).catch(() => null)
    return
  }
  if (e.type === 'message') {
    heardMessage(e.message)
    // Whoever wrote something doesn't need to be received any more. Were this lost, the server ends it on the next page.
    if (state.arrival !== null && isMine(state, e.message.author)) {
      set((s) => ({ ...s, arrival: null }))
      void call('endArrival').catch(() => null)
    }
  }
  // A delayed update cannot restore a deleted agent. A new session starts from its own snapshot.
  if (onPostgres() && e.type === 'agent' && agentById(state, e.agent.id)?.deleted && !e.agent.deleted) return
  syncSkills(e)
  if (e.type === 'skills_changed') return
  const moved = onPostgres() && mayMoveApprovals(e)
  if (moved) {
    recheckProposals()
  }
  syncRoutines(e)
  if (e.type === 'routines_changed') return
  if (e.type === 'agent_access' && !e.access.manage) {
    // An agent in test goes with the permission, and the conversation with it too.
    for (const { id } of state.agents.filter((a) => a.testing === true)) {
      const dm = state.conversations.find((c) => c.kind === 'dm' && c.name === id)
      if (dm) {
        apply({ type: 'conversation_removed', id: dm.id })
      }
      apply({ type: 'agent_removed', id })
    }
    set((s) => ({ ...s, agents: s.agents.map(({ ai: _ai, ...agent }) => ({ ...agent, instructions: '' })) }))
  }
  if (onPostgres() && serves('inbox')) {
    // A revocation can change the audience without changing the document or question.
    const lost = e.type === 'conversation_removed' || e.type === 'people' || e.type === 'agent_removed' || e.type === 'agent_access'
    if (lost) set((s) => ({ ...s, inbox: { approvals: [], questions: [] } }))
    if (lost || e.type === 'docs' || (e.type === 'agent_replies' && !onlyStepsMoved(e)) || (e.type === 'inbox' && !e.inbox)) refreshInbox()
    if ((e.type === 'conversation' && serves('readNotices') && cameBack(e.conversation)) || (moved && !lost && e.type !== 'docs' && state.inbox.toolProposals)) {
      refreshInbox('keep')
    }
    if (e.type === 'inbox' && e.inbox) {
      inboxRead++
      trackExpiry(e.inbox)
    }
  }
  if (e.type === 'conversation_removed') {
    removedAt.set(e.id, ++historyClock)
    forgetChanged(e.id)
    forgetOwnMessages(messagesIn(state, e.id), state.you)
    loadingOlder.delete(e.id)
    lastIndex.delete(e.id)
    if (openNext?.conversationId === e.id) openNext = null
    forgetAgentReplies(e.id)
    lostConversation(e.id)
    forgetConversation(state.you, e.id)
    forgetDraftsOf(state.you, e.id)
  }
  if (onPostgres() && (
    ((e.type === 'message' || e.type === 'message_changed') && withdrawn(e.message.conversationId)) ||
    (e.type === 'artifact' && withdrawn(e.artifact.conversationId)) ||
    ((e.type === 'messages_removed' || e.type === 'agent_replies' || e.type === 'agent_draft') && withdrawn(e.conversationId))
  )) return
  if (e.type === 'message_reactions') {
    historyClock += 1
    noteReactions(e.messageId, e.reactions, historyClock)
  }
  if (e.type === 'message_changed') {
    historyClock += 1
    noteChanged(e.message, historyClock)
    // It comes with the reactions it has now, or with none once deleted: an older list is not put back on it.
    noteReactions(e.message.id, e.message.reactions ?? [], historyClock)
    // What an agent still asked for on a deleted message is nobody's to decide any more, and its words leave what there
    // is to read at once. An edited one is listed there with its words as they are now, also when a read that may
    // bring the old ones is on its way.
    const { deletedAt, id } = e.message
    if (deletedAt !== undefined) {
      forgetOwnMessages([e.message], state.you)
    }
    const listed = state.inbox.notices?.some((n) => n.id === id) === true
    if (listed && deletedAt !== undefined) {
      set((s) => ({ ...s, inbox: { ...s.inbox, notices: s.inbox.notices?.filter((n) => n.id !== id) } }))
    }
    if ((listed || deletedAt !== undefined || inboxWaiting === inboxRead) && serves('inbox')) {
      refreshInbox('keep')
    }
  }
  if (e.type === 'agent_replies' || e.type === 'agent_access') return agentNews(e)
  if (e.type === 'agent_draft') {
    draftNews(e)
    return
  }
  if (e.type === 'message') {
    if (onPostgres()) {
      historyClock += 1
      noteRestored(e.message, historyClock)
    }
    answerCame(e.message)
  }
  // A change to an app's own data goes to its open pages, not into the state.
  if (e.type === 'mini_app_data') return void miniAppDataListeners.forEach((fn) => fn(e.appId, e.change))
  if (e.type === 'call' || e.type === 'call_ended') {
    heardCall(e, state.you)
    return
  }
  // Set aside or since opened to this person again. An update to a conversation that was still here can
  // also come while its deletion is on the way.
  if (e.type === 'conversation' && (e.conversation.archived === true ||
    parting.get(e.conversation.id)?.wasGone === true || !state.conversations.some((c) => c.id === e.conversation.id))) {
    parting.delete(e.conversation.id)
  }
  // Someone else deleted it, or took this person out of it.
  const wentByItself = e.type === 'conversation_removed' && !parting.delete(e.id)
  const change = (s: State): State => {
    switch (e.type) {
      case 'node':
        return { ...s, node: e.info }
      case 'channel_summary_changed': {
        const id = e.conversationId
        return { ...s, channelSummaryChanges: { ...s.channelSummaryChanges, [id]: (s.channelSummaryChanges[id] ?? 0) + 1 } }
      }
      case 'thread_summary': {
        const id = e.conversationId
        const conv = s.conversations.find((c) => c.id === id)
        const root = messageById(s, e.rootId, id)
        if (!conv || !root || !canReadThreadSummary(s, conv, root) || e.summary.at <= (root.threadSummary?.at ?? 0)) return s
        return { ...s, messages: { ...s.messages, [id]: upsertMessage(messagesIn(s, id), { ...root, threadSummary: e.summary }) } }
      }
      case 'message_reactions': {
        const id = e.conversationId
        const message = messageById(s, e.messageId, id)
        return message ? { ...s, messages: { ...s.messages, [id]: upsertMessage(messagesIn(s, id), withReactions(message, e.reactions)) } } : s
      }
      case 'message': {
        if (e.attemptStart) thoughts.clear([e.message.id])
        const id = e.message.conversationId
        const messages = { ...s.messages, [id]: upsertMessage(messagesIn(s, id), visibleSummary(s, e.message)) }
        const artifacts = e.message.attachments?.length ? withAttached(s.artifacts, [e.message]) : s.artifacts
        // What I just wrote in a conversation that answers in threads opens its thread, where the
        // answers go: it's what clicking the thread's link would do, without having to find it.
        const m = e.message
        const opens =
          openNext?.conversationId === id &&
          Date.now() < openNext.until &&
          !m.threadId &&
          isMine(s, m.author) &&
          !messagesIn(s, id).some((x) => x.id === m.id)
        if (!opens) return { ...s, messages, artifacts }
        openNext = null
        const here = s.view?.kind === 'conversation' && s.view.id === id
        return { ...s, messages, artifacts, ...(here ? { panel: { kind: 'thread' as const, id: m.id } } : {}) }
      }
      case 'message_changed': {
        // Only where it is already: one from further back comes changed with its page. Whole, so words, files and a
        // thread's summary that went are not kept from before.
        const { message } = e
        const id = message.conversationId
        const messagesRev = s.messagesRev + 1
        const removed = message.deletedAt !== undefined || message.filesRemoved !== undefined
        const pictureRev = removed && s.view?.kind === 'conversation' && s.view.id === id ? messagesRev : s.pictureRev
        if (!messageById(s, message.id, id)) {
          return { ...s, messagesRev, pictureRev }
        }
        const messages = messagesIn(s, id).map((m) => (m.id === message.id ? visibleSummary(s, message) : m))
        const files = filesGone(s, message)
        return {
          ...s,
          messages: { ...s.messages, [id]: messages },
          messagesRev,
          pictureRev,
          artifacts: files.size > 0 ? s.artifacts.filter((a) => !files.has(a.id)) : s.artifacts,
          lightbox: s.lightbox?.items.some((item) => item.artifact !== undefined && files.has(item.artifact.id)) === true ? null : s.lightbox,
          ...(isFileOf(s.panel, files) ? withoutFile(s) : {})
        }
      }
      case 'agent': {
        const agents = upsert(s.agents, e.agent)
        if (!onPostgres() || !e.agent.deleted) return { ...s, agents }
        // The deletion event also removes channel pins. DMs keep their agent for the history.
        const conversations = s.conversations.map((c) => c.kind === 'channel' && c.members.includes(e.agent.id)
          ? { ...c, members: c.members.filter((id) => id !== e.agent.id) }
          : c)
        return { ...s, agents, conversations }
      }
      case 'agent_removed': {
        // Its page leaves the history with it, like a removed conversation's.
        const notGone = (v: View): boolean => !(v.kind === 'agent' && v.id === e.id)
        return { ...s, agents: s.agents.filter((a) => a.id !== e.id), navBack: s.navBack.filter(notGone), navForward: s.navForward.filter(notGone) }
      }
      case 'conversation': {
        const changed = onPostgres() && conversationAudienceChanged(e.conversation)
        const conversations = upsert(s.conversations, e.conversation)
        return changed
          ? { ...s, conversations, reportsRev: s.reportsRev + 1, channelSummaryRev: s.channelSummaryRev + 1 }
          : { ...s, conversations }
      }
      case 'store_catalog':
        setStore(e.items.map(fromData))
        return { ...s }
      case 'workspace_picture': {
        const settings = { ...s.settings }
        if (e.picture) settings.workspacePicture = e.picture
        else delete settings.workspacePicture
        return { ...s, settings }
      }
      case 'agents_paused': {
        return withAgentPause(s, e.paused)
      }
      case 'settings': {
        // On PostgreSQL a personal change never includes what is the installation's: its picture, and the agents' pause.
        const { paused, workspacePicture } = s.settings
        return withSettings(s, withTexts(onPostgres()
          ? { ...e.settings, ...(workspacePicture === undefined ? {} : { workspacePicture }), ...(paused === undefined ? {} : { paused }) }
          : e.settings))
      }
      case 'connector':
        return { ...s, connectors: upsert(s.connectors, e.connector) }
      case 'connector_removed':
        return { ...s, connectors: s.connectors.filter((c) => c.id !== e.id) }
      case 'approval':
        return { ...s, approvals: upsert(s.approvals, e.approval) }
      case 'memory':
        return { ...s, memories: upsert(s.memories, e.memory) }
      case 'memory_removed':
        return { ...s, memories: s.memories.filter((m) => m.id !== e.id) }
      case 'artifact':
        return { ...s, artifacts: upsert(s.artifacts, e.artifact) }
      case 'mini_app': {
        // A change that says nothing of my pin (the app made again) keeps the one I have.
        const was = s.miniApps.find((a) => a.id === e.app.id)
        return { ...s, miniApps: upsert(s.miniApps, { ...e.app, pinned: e.app.pinned ?? was?.pinned }) }
      }
      case 'computer': {
        const others = s.computers.filter((c) => c.agentId !== e.computer.agentId)
        return { ...s, computers: [...others, e.computer] }
      }
      case 'browser': {
        const others = s.browsers.filter((b) => b.lane !== e.view.lane)
        return { ...s, browsers: [...others, e.view] }
      }
      case 'browser_sessions':
        return { ...s, browserSessionsRev: s.browserSessionsRev + 1 }
      case 'routine':
        return { ...s, routines: upsert(s.routines, e.routine) }
      case 'conversation_removed': {
        const ids = messagesIn(s, e.id).map((message) => message.id)
        thoughts.clear(ids)
        for (const id of ids) live.delete(id)
        const left = s.conversations.filter((c) => c.id !== e.id)
        const here = s.view?.kind === 'conversation' && s.view.id === e.id
        const next = here ? chatStart(left) : s.view
        const { [e.id]: _gone, ...messages } = s.messages
        const { [e.id]: _from, ...history } = s.history
        const recents = s.recents.filter(id => id !== e.id)
        if (recents.length !== s.recents.length) writeSession('recent', JSON.stringify(recents))
        const files = new Set(s.artifacts.filter(a => a.conversationId === e.id).map(a => a.id))
        const closes = (p: Panel | null) => here || ((p?.kind === 'artifact' || p?.kind === 'picture') && files.has(p.id)) || (p?.kind === 'thread' && ids.includes(p.id))
        const closesPanel = closes(s.panel)
        const closesDialog = s.dialog?.kind === 'search' ? s.dialog.conversationId === e.id :
          (s.dialog?.kind === 'members' || s.dialog?.kind === 'settings' || s.dialog?.kind === 'channel-people' || s.dialog?.kind === 'call') && s.dialog.id === e.id
        // Never walk back (or forward) into a conversation that no longer exists.
        const notGone = (v: View): boolean => !(v.kind === 'conversation' && v.id === e.id)
        return {
          ...s,
          conversations: left,
          recents,
          dialog: closesDialog ? null : s.dialog,
          leaving: s.leaving && notGone(s.leaving) ? s.leaving : null,
          lightbox: s.lightbox?.items.some(item => item.artifact && files.has(item.artifact.id)) ? null : s.lightbox,
          ...(onPostgres() ? {
            artifacts: s.artifacts.filter(a => a.conversationId !== e.id),
            channelSummaryChanges: { ...s.channelSummaryChanges, [e.id]: (s.channelSummaryChanges[e.id] ?? 0) + 1 },
            reportsRev: s.reportsRev + 1,
            docsRev: s.docsRev + 1
          } : {}),
          miniApps: s.miniApps.filter((a) => a.conversationId !== e.id),
          messages,
          history,
          navBack: s.navBack.filter(notGone),
          navForward: s.navForward.filter(notGone),
          view: here && wentByItself && next?.kind === 'conversation' ? { ...next, quiet: true } : next,
          panel: closesPanel ? null : s.panel,
          panelUnder: closesPanel || closes(s.panelUnder) ? null : s.panelUnder,
          panelWide: closesPanel ? false : s.panelWide
        }
      }
      case 'messages_removed': {
        if (onPostgres()) {
          historyClock += 1
          noteRemoved(e.conversationId, e.ids)
        }
        thoughts.clear(e.ids)
        const gone = new Set(e.ids)
        // Its thread closes with it, and the files that went leave the lists.
        const open = s.panel?.kind === 'thread' && gone.has(s.panel.id)
        return {
          ...s,
          messages: { ...s.messages, [e.conversationId]: messagesIn(s, e.conversationId).filter((m) => !gone.has(m.id)) },
          artifacts: s.artifacts.filter((a) => !e.artifacts.includes(a.id)),
          ...(open ? { panel: null, panelWide: false } : {})
        }
      }
      case 'routine_removed':
        return { ...s, routines: s.routines.filter((r) => r.id !== e.id) }
      case 'skill':
        return {
          ...s, skills: upsert(s.skills, e.skill).sort((a, b) => a.name.localeCompare(b.name)),
          selectedSkills: e.skill.state === 'active' ? s.selectedSkills : deselectSkill(s, e.skill.id)
        }
      case 'skill_removed':
        return { ...s, skills: s.skills.filter((k) => k.id !== e.id), selectedSkills: deselectSkill(s, e.id) }
      case 'wiki':
        return { ...s, wikiRev: s.wikiRev + 1 }
      case 'whatsapp':
        return { ...s, whatsappRev: s.whatsappRev + 1 }
      case 'ai': {
        return { ...s, aiRev: s.aiRev + 1 }
      }
      case 'my_email': {
        return { ...s, myEmailRev: s.myEmailRev + 1 }
      }
      case 'ready_team': {
        return { ...s, readyTeam: false }
      }
      case 'team_board': {
        return { ...s, teamBoardRevs: { ...s.teamBoardRevs, [e.id]: (s.teamBoardRevs[e.id] ?? 0) + 1 } }
      }
      case 'company_sign_in': {
        return { ...s, companySignInRev: s.companySignInRev + 1 }
      }
      case 'connections': {
        return { ...s, connectionsRev: s.connectionsRev + 1 }
      }
      case 'agent_computers': {
        return { ...s, computersRev: s.computersRev + 1 }
      }
      case 'agent_desks': {
        return { ...s, desksRev: s.desksRev + 1 }
      }
      case 'docs':
        return { ...s, docsRev: s.docsRev + 1 }
      case 'invites': {
        const next = { ...s, invitesRev: s.invitesRev + 1 }
        if (!e.summaryFloor) return next
        next.summaryFloor = e.summaryFloor
        if (onPostgres()) {
          next.reportsRev++
          next.channelSummaryRev++
        }
        next.messages = { ...s.messages }
        for (const [id, list] of Object.entries(s.messages)) {
          if (list.some(m => m.threadSummary && m.at < e.summaryFloor!)) next.messages[id] = list.map(m => visibleSummary(next, m))
        }
        return next
      }
      case 'voice':
        return { ...s, voiceRev: s.voiceRev + 1 }
      case 'person_picture':
        return { ...s, people: s.people.map((p) => {
          if (p.id !== e.id) return p
          const { picture: _old, ...person } = p
          return e.picture ? { ...person, picture: e.picture } : person
        }) }
      case 'people': {
        // A demotion can revoke access to team folders without editing a folder.
        const roster = withMe({ ...s, docsRev: s.docsRev + 1, people: e.people, ...(e.former ? { former: e.former } : {}) })
        const admin = reportAdmin(roster)
        const accessChanged = admin !== reportAdmin(s)
        const adminAccessRev = s.adminAccessRev + Number(accessChanged)
        const next = recheckReports({ ...roster, adminAccessRev })
        return admin ? next : { ...next, selectedSkills: new Set<string>(), services: null, skillImports: freshImports(s) }
      }
      case 'inbox':
        return { ...s, inbox: e.inbox ?? s.inbox }
      case 'delegations':
        return { ...s, delegations: e.delegations ?? s.delegations }
      case 'leaves':
        return { ...s, leaves: e.leaves ?? s.leaves }
    }
  }
  // What the person is looking at, and may be writing in, goes with it.
  if (
    typeof document !== 'undefined' &&
    (wentByItself ||
      (e.type === 'message_changed' && isFileOf(state.panel, filesGone(state, e.message))) ||
      (e.type === 'messages_removed' && state.panel?.kind === 'thread' && e.ids.includes(state.panel.id)))
  ) {
    closeByItself(() => { set(change) })
  } else {
    set(change)
  }
  // A full message carries all its text so far: what streamed before it is in there.
  if (e.type === 'message' && live.delete(e.message.id)) wake(liveListeners, e.message.id)
  if (e.type === 'browser') showFrame(e.view.lane, e.view.frame)
}

// Key report components by this revision so a revoked conversation leaves no cached page or pending read.
export function reportAccess(s: State, method: 'report' | 'usage' | 'executions'): number | null {
  if (!onPostgres()) return 0
  return serves(method) && reportAdmin(s) ? s.reportsRev : null
}

function reportAllowed(view: View, s: Pick<State, 'people' | 'you'>): boolean {
  if (!onPostgres() || (view.kind !== 'report' && view.kind !== 'usage')) return true
  return serves(view.kind) && reportAdmin(s) && (view.kind !== 'usage' || !view.executions || serves('executions'))
}

// A replacement opening or a change of role also invalidates back/forward entries and reads in progress.
function recheckReports(s: State): State {
  if (!onPostgres()) return s
  const allowed = (v: View) => reportAllowed(v, s)
  return {
    ...s, reportsRev: s.reportsRev + 1, channelSummaryRev: s.channelSummaryRev + 1,
    channelSummaryChanges: {},
    view: !s.view || allowed(s.view) ? s.view : completoStart(s),
    navBack: s.navBack.filter(allowed),
    navForward: s.navForward.filter(allowed)
  }
}

// A screen from the address, only if it's still there (a conversation that was removed, an agent gone).
const stillThere = (view: View | undefined, s: Pick<State, 'conversations' | 'agents' | 'people' | 'you'>): View | undefined => {
  if (!view) return undefined
  if (view.kind === 'conversation') return s.conversations.some((c) => c.id === view.id) ? view : undefined
  if (view.kind === 'agent') return (serves('saveAgent') || (onPostgres() && managesAgents(false))) && s.agents.some((a) => a.id === view.id) ? view : undefined
  if (view.kind === 'people') return peoplePageServed() ? view : undefined
  if (view.kind === 'approvals') return serves('inbox') ? view : undefined
  if (view.kind === 'memory') return serves('addMemory') ? view : undefined
  if (view.kind === 'wiki') return serves('wiki') ? view : undefined
  if (view.kind === 'documents') return serves('docs') ? view : undefined
  if (view.kind === 'board') return (view.team === undefined ? serves('tasks', 'saveTask', 'removeTask') : onPostgres() && serves('teamBoard')) ? view : undefined
  if (view.kind === 'skills') return serves('saveSkill') ? view : undefined
  if (view.kind === 'routines') return serves('listRoutines') ? view : undefined
  if (view.kind === 'report' || view.kind === 'usage') return reportAllowed(view, s) ? view : undefined
  if (onPostgres() && !(view.kind === 'settings' && serves('updateSettings'))) return undefined
  return view
}

export async function start(): Promise<void> {
  // The notice this page was opened by, or one touched before it knows whose it is (below).
  let noticed = windowless() ? hashToNotice(location.hash) : undefined
  window.tucano.onNavigate((id, thread, message) => {
    // A notice can outlive what it was about: whoever left that conversation stays where they are.
    if (state.ready && !stillThere({ kind: 'conversation', id }, state)) {
      return
    }
    noticed = { conversationId: id, threadId: thread }
    openForNotice(state.you, noticed)
    const at = thread ?? message
    navigate({ kind: 'conversation', id, ...(message && at ? { message: at } : {}) })
    if (thread) openThread(thread, message)
  })
  window.tucano.onNavigatePage?.((page) => {
    if (page === 'servers') setTab('settings', 'servidores')
    navigate({ kind: page === 'servers' ? 'settings' : page })
  })
  // A file gone meanwhile, or no longer theirs to see, opens on its folder or on the home (Documents.tsx).
  window.tucano.onNavigateDocument?.((folder, doc) => {
    const view: View = { kind: 'documents', folder, doc }
    if (!state.ready || stillThere(view, state)) {
      navigate(view)
    }
  })
  // One decided meanwhile opens on the ones that still wait (Wiki.tsx).
  window.tucano.onNavigateWikiChange?.((change) => {
    const view: View = { kind: 'wiki', tab: 'pending', change }
    if (!state.ready || stillThere(view, state)) {
      navigate(view)
    }
  })
  window.tucano.onCoreDown?.(() => {
    parting.clear()
    disconnect()
    set((s) => ({ ...s, coreDown: true, services: null, skillImports: freshImports(s) }))
  })
  let answersClosed = window.tucano.isReloading?.() === true
  const closeAnswers = (): void => {
    answersClosed = true
    parting.clear()
    set(s => ({ ...s, answersClosed: true, services: null, skillImports: freshImports(s) }))
  }
  window.addEventListener('tucano:signed-out', closeAnswers)
  // A server that answers right away reloads the page before this shows.
  window.addEventListener('tucano:reloading', () => {
    closeAnswers()
    setTimeout(() => { set((s) => ({ ...s, serverWait: true })) }, 1000)
  })
  let viewing: string | null = null
  subscribe(() => {
    const id = state.view?.kind === 'conversation' ? state.view.id : null
    if (id !== viewing) {
      window.tucano.viewing((viewing = id))
      if (id && state.ready) markRead(id)
    }
  })
  // In a browser the screen rides in the address, so a reload (a phone bringing the tab back)
  // opens where it was. Desktop sessions are scoped below.
  const web = windowless()
  if (web) {
    const write = (): void => {
      const hash = state.view && viewToHash(state.view)
      if (hash && location.hash !== hash) history.replaceState(history.state, '', `${location.pathname}${location.search}${hash}`)
    }
    let last: View | null = null
    subscribe(() => state.view !== last && ((last = state.view), write()))
    // An address typed or pasted while the page is open: there, or back to where it is.
    window.addEventListener('hashchange', () => {
      if (!state.ready) return
      const view = stillThere(hashToView(location.hash), state)
      const thread = hashToThread(location.hash)
      openForNotice(state.you, hashToNotice(location.hash))
      const card = view?.kind === 'board' && view.card !== undefined
      if (view && (card || viewToHash(view) !== (state.view && viewToHash(state.view)))) navigate(view)
      else write()
      if (view && thread !== undefined) {
        openThread(thread)
      }
    })
  }
  const workspace = !web && window.tucano.workspaces?.list().then((w) => w.selected, () => undefined)
  await connect(apply)
  const snap = await call('snapshot')
  parting.clear()
  setServed(snap)
  inboxRead++
  clearTimeout(inboxRetry)
  clearTimeout(expires)
  if (snap.postgres && snap.inbox && serves('inbox')) trackExpiry(snap.inbox)
  taskRead++
  serviceRead += 1
  skillRead++
  routineRead++
  setAgentAccess(snap.postgres?.agents, snap.postgres?.pendingDms, snap.postgres?.boardReplies)
  setStore((snap.storeCatalog ?? []).map(fromData))
  scopeSession(workspace ? await workspace : undefined, snap.you)
  openPlaces(snap.you, snap.conversations)
  setServerClock(snap.now)
  openDrafts(snap.you, snap.conversations)
  openForNotice(snap.you, noticed)
  const resume = !web && !state.view && stillThere(hashToView(readSession('route')), snap)
  let route = ''
  let thread = readSession('thread')
  if (!web) subscribe(() => {
    const next = state.view && viewToHash(state.view)
    if (!next) return
    const root = state.panel?.kind === 'thread' ? state.panel.id : ''
    if (next !== route) writeSession('route', route = next)
    if (root !== thread) writeSession('thread', thread = root)
  })
  thoughts.clear() // A replacement snapshot may no longer grant access to previously shown replies.
  historyOpening = ++historyClock
  removedAt.clear()
  forgetReactions()
  forgetChanged()
  loadingOlder.clear()
  lastIndex.clear()
  live.clear()
  for (const b of snap.browsers) showFrame(b.lane, b.frame)
  // Someone who just came in with an invite opens once on their welcome (see arrivalView).
  const arrival = state.view ? undefined : arrivalView(snap)
  set((s) => {
    const there = web ? stillThere(hashToView(location.hash), snap) : resume || undefined
    const besides = web ? (hashToThread(location.hash) ?? '') : thread
    const current = snap.postgres && s.view?.kind === 'conversation' ? stillThere(s.view, snap) : s.view
    const view: View = current ?? arrival ?? there ?? (snap.settings.viewMode === 'leve' ? { kind: 'home' } : chatStart(snap.conversations))
    return recheckReports({
      ...withSettings({ ...s, you: snap.you, people: snap.people }, withTexts(snap.settings)),
      ready: true,
      pauseRev: s.pauseRev + 1,
      answersClosed,
      tasks: null,
      services: null,
      recents: restoredIds('recent', snap.conversations),
      needsName: !!snap.needsName,
      firstSetup: snap.postgres?.firstSetup ?? null,
      readyTeam: snap.postgres?.readyTeam === true,
      arrival: snap.postgres?.arrival ?? null,
      webhookPort: snap.webhookPort ?? 47717,
      defaultWorkspace: snap.defaultWorkspace ?? true,
      view,
      ...(view === there && view.kind === 'conversation' && besides !== '' ? { panel: { kind: 'thread' as const, id: besides } } : {}),
      agents: snap.agents,
      conversations: snap.conversations,
      summaryFloor: snap.postgres?.summaryFloor,
      messages: byConversation(snap.messages),
      history: snap.since ?? {},
      runsFrom: Object.keys(snap.since ?? {}).length > 0 ? null : 0,
      connectors: snap.connectors,
      approvals: snap.approvals,
      memories: snap.memories,
      docsRev: snap.postgres ? s.docsRev + 1 : s.docsRev,
      artifacts: [...snap.artifacts, ...snap.messages.flatMap((m) => m.attachments ?? [])],
      miniApps: snap.miniApps ?? [],
      computers: snap.computers,
      browsers: snap.browsers,
      routines: snap.routines,
      routinesUnsure: false,
      skills: snap.skills,
      skillImports: freshImports(s),
      selectedSkills: new Set(),
      skillArchive: null,
      // The PostgreSQL host reports Linux even when the browser uses Mac shortcuts.
      platform: snap.postgres && typeof navigator !== 'undefined' && /Mac/.test(navigator.platform) ? 'mac' : snap.platform,
      packaged: snap.packaged,
      isolatedComputers: snap.isolatedComputers,
      demoServer: snap.demoServer,
      you: snap.you,
      inbox: snap.inbox ?? { approvals: [], questions: [] },
      delegations: snap.delegations ?? [],
      leaves: snap.leaves ?? [],
      people: snap.people,
      former: snap.former ?? []
    })
  })
  void refreshPush()
  void openedCalls(snap.calls ?? [], snap.you)
  // On a server, whose clock is its own: where this person is, for whatever goes by their day.
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone
  if (snap.zone !== undefined && zone && snap.zone !== zone) updateSettings({ timeZone: zone })
  // Once: the next time the app opens, it opens where it always does.
  const guest = snap.settings.onboarding?.guest
  if (arrival && guest) updateSettings({ onboarding: { ...snap.settings.onboarding!, guest: { ...guest, landed: true } } })
}

// Where someone who just came in with an invite opens, the first time: in Completo, their DM with the Tuca,
// where his welcome waits (who invited them and for what, where to begin); in the Leve, Início. Nothing once
// they landed, and never for the owner.
export function arrivalView(snap: Pick<Snapshot, 'settings' | 'conversations' | 'agents' | 'people' | 'you'>): View | undefined {
  const guest = snap.settings.onboarding?.guest
  if (!guest || guest.landed || snap.people.find((p) => p.id === snap.you)?.role === 'owner') return undefined
  if (snap.settings.viewMode === 'leve') return { kind: 'home' }
  const tuca = snap.agents.find((a) => a.kind === 'tuca')
  const dm = tuca && snap.conversations.find((c) => c.kind === 'dm' && c.name === tuca.id && c.owner === snap.you)
  return dm ? { kind: 'conversation', id: dm.id } : undefined
}

// ---------- selectors ----------

export const agentById = (s: State, id: string): Agent | undefined => s.agents.find((a) => a.id === id)
// Listed models, and the names a company gateway gives ("claude:lumen-claude-opus").
export const modelById = (s: State, id: string): Model | undefined => s.models.find((m) => m.id === id) ?? modelInfo(id)
export const pendingApprovals = (s: State): Approval[] => s.approvals.filter((a) => a.state === 'pending')
export const computerOf = (s: State, agentId: string): ComputerInfo | undefined => s.computers.find((c) => c.agentId === agentId)
// Whether the agents' browsers have a profile per person here, as the core has it (db.teamMode): several people,
// or a profile that already says whose it is (after the first invite, before anyone joined). Alone, on a desktop
// or on a server, an agent has the one browser it always had and nothing on screen speaks of profiles.
export const browserProfiles = (s: Pick<State, 'people' | 'browsers'>): boolean => s.people.length > 1 || s.browsers.some((b) => !!b.person || laneSuffix(b.lane) === TEAM_LANE)
// Whose DM with an agent a conversation is: mine, or someone else's. A channel is neither.
const dmOf = (s: Pick<State, 'conversations' | 'people' | 'you'>, conversationId: string | undefined): 'mine' | 'theirs' | undefined => {
  const conv = conversationId ? s.conversations.find((c) => c.id === conversationId) : undefined
  if (conv?.kind !== 'dm') return undefined
  const owner = s.people.find((p) => p.role === 'owner')?.id
  return (conv.owner ?? owner) === (s.you || owner) ? 'mine' : 'theirs'
}
// An agent's browser as a conversation has it. Alone it has one. With several people it has a profile per
// person and one for the team: the one working for that conversation; else, in my own DM, mine; in a channel
// (or with no conversation: the agent's page), the team's. A DM uses its person's profile, so with none of
// mine open yet it shows none: the team's page never stands in for it. Someone else's never gets here: the
// core keeps it from everyone but them.
export const browserOf = (s: Pick<State, 'browsers' | 'conversations' | 'people' | 'you'>, agentId: string, conversationId?: string): BrowserView | undefined => {
  const all = s.browsers.filter((b) => b.agentId === agentId)
  const working = conversationId ? all.find((b) => b.conversationId === conversationId) : undefined
  if (working) return working
  const teams = all.find((b) => !b.person)
  const dm = dmOf(s, conversationId)
  if (!dm) return teams
  const mine = dm === 'mine' ? all.find((b) => !!b.person && b.person === s.you) : undefined
  return mine ?? (browserProfiles(s) ? undefined : teams)
}
// Which profile of an agent's browser a conversation shows, for what the screen says of it: mine, the team's,
// or nothing to say (alone). The open view's own; with none open yet, the one that conversation uses.
export const browserProfile = (s: Pick<State, 'browsers' | 'conversations' | 'people' | 'you'>, agentId: string, conversationId?: string): 'mine' | 'team' | undefined => {
  if (!browserProfiles(s)) return undefined
  const view = browserOf(s, agentId, conversationId)
  if (view) return browserWhose(s, view)
  const dm = dmOf(s, conversationId)
  return dm === 'mine' ? 'mine' : dm ? undefined : 'team'
}
// The conversation on screen, for the browser a panel or a card shows there.
export const conversationOnScreen = (s: Pick<State, 'view'>): string | undefined => (s.view?.kind === 'conversation' ? s.view.id : undefined)
// Whose profile an action on a browser is for, as the core asks it: mine, or the team's (alone, the only one).
export const browserWhose = (s: Pick<State, 'you'>, view: Pick<BrowserView, 'person'> | undefined): 'mine' | 'team' => (view?.person && view.person === s.you ? 'mine' : 'team')
// The browser shows big and live on an agent's latest message that used it, while there is something to
// watch there: that reply still at work (or held on an approval), or a person in control of it. Otherwise,
// and while it's open on the side, the small card: an idle browser doesn't take half the screen.
export const liveBrowserOn = (s: State, message: Message): boolean => {
  const agentId = message.author.kind === 'agent' ? message.author.id : undefined
  if (!agentId || !message.run?.browser || lastBrowserIn(s, message.conversationId, agentId) !== message.id) return false
  if (s.panel?.kind === 'browser' && s.panel.agentId === agentId) return false
  const status = message.run.status
  return status === 'working' || status === 'waiting_approval' || !!browserOf(s, agentId, message.conversationId)?.shown
}
export const pendingMemories = (s: State): Memory[] => s.memories.filter((m) => m.state === 'pending')
// A message of this window's person (one from before people has no id to compare, and was the owner's: theirs too).
export const isMine = (s: Pick<State, 'you'>, a: Message['author']): boolean => a.kind === 'person' && (!s.you || a.id === s.you)
// Another person's name, as the conversation shows it.
// Someone without access any more keeps their name on what they wrote. Why they lost it is not said.
export const personName = (s: Pick<State, 'you' | 'people' | 'me'> & { former?: State['former'] }, id: string): string => {
  if (id === s.you) return s.me.name
  const here = s.people.find((p) => p.id === id)?.name
  if (here) return here
  const gone = s.former?.find((p) => p.id === id)?.name
  return gone ? L('ui.store.goneLeft', { gone }) : L('ui.store.someone')
}
export const personById = (s: Pick<State, 'people'>, id: string | undefined): Person | undefined => (id ? s.people.find((p) => p.id === id) : undefined)
// Who this window is. Before the snapshot (or on an old core) there's no one: the owner, as always.
export const youPerson = (s: Pick<State, 'people' | 'you'>): Person | undefined => s.people.find((p) => p.id === s.you)
// The same rule the core enforces (policy-people.ts): owners and admins manage the team's things.
export const amAdmin = (s: Pick<State, 'people' | 'you'>): boolean => {
  const me = youPerson(s)
  return !me || me.role === 'owner' || me.role === 'admin'
}
export const amOwner = (s: Pick<State, 'people' | 'you'>): boolean => (youPerson(s)?.role ?? 'owner') === 'owner'
// A channel's name, topic and agents: whoever made it (the owner, for one from before) and the admins.
// A closed one (only its people read it) is its keeper's alone; a conversation between two people has nothing to change.
export const keepsChannel = (s: Pick<State, 'people' | 'you'>, c: Pick<Conversation, 'kind' | 'createdBy'>): boolean =>
  c.kind === 'channel' && (c.createdBy ?? s.people.find((p) => p.role === 'owner')?.id) === (s.you || s.people.find((p) => p.role === 'owner')?.id)
export const canEditChannel = (s: Pick<State, 'people' | 'you'>, c: Pick<Conversation, 'kind' | 'createdBy' | 'people' | 'pair'>): boolean =>
  c.kind === 'channel' && !c.pair && (keepsChannel(s, c) || (!c.people && amAdmin(s)))
export function canReadThreadSummary(s: State, c: Conversation, root: Message): boolean {
  if (root.threadId || root.conversationId !== c.id || c.pair || c.archived) return false
  if (c.kind === 'dm') return dmOf(s, c.id) === 'mine'
  if (s.summaryFloor && root.at < s.summaryFloor) return false
  return !c.people || c.people.some((p) => p.id === s.you)
}
// A conversation between two people: the other one.
export const pairOther = (s: Pick<State, 'people' | 'you'> & { former?: State['former'] }, c: Pick<Conversation, 'people'>): string | undefined => c.people?.find((p) => p.id !== s.you)?.id
// What a channel is called where people read it: its name as it was typed, or its #name.
export const channelTitle = (c: Pick<Conversation, 'name' | 'label'>): string => c.label || c.name
// A Tucano with a team: more than one person, or a server (where people come in). A desktop alone
// shows nothing of people, as always.
export const teamMode = (s: Pick<State, 'people'>): boolean => s.people.length > 1 || windowless()
// With more than one person here, a group's agents act only when someone calls them with @, and answer in
// the thread of that message (src/core/runs.ts, send). Alone, on a computer or a server, as always.
export const mentionsOnly = (s: Pick<State, 'people'>): boolean => s.people.length > 1
export const roleLabel = (r: Person['role']): string => (r === 'owner' ? L('ui.store.owner') : r === 'admin' ? 'Admin' : L('ui.store.member'))
// Who decides an agent's approvals: admins, the agent's person, and whoever covers for them now.
// A kind of action the agent leaves to whoever asked is theirs to allow too (src/shared/actions.ts).
// A call on someone's own account (a connector each person connects) is theirs alone, even over an admin.
export const canDecide = (s: Pick<State, 'people' | 'you' | 'agents'>, a: Pick<Approval, 'agentId'> & Partial<Pick<Approval, 'connectorId' | 'tool' | 'args' | 'requestedBy' | 'account'>>): boolean => {
  if (a.account) return a.account === s.you
  if (amAdmin(s)) return true
  // A WhatsApp message goes out as the number's owner: admins alone decide it.
  if (a.connectorId === 'whatsapp') return false
  const agent = s.agents.find((x) => x.id === a.agentId)
  if (a.requestedBy === s.you && a.connectorId && a.tool && requesterDecides(agent, { connectorId: a.connectorId, tool: a.tool, args: a.args ?? {} })) return true
  const owner = personById(s, agent?.owner)
  return !!owner && (owner.id === s.you || covers(owner, personById(s, s.you)))
}
// How many things wait on me (approvals I decide, questions, cards members sent).
// Documents waiting for my yes and dates found in them: they count on my own too, where there is no "Pra você".
export const docsWaitingCount = (s: Pick<State, 'inbox'>): number => (s.inbox.documents?.length ?? 0) + (s.inbox.docDates?.length ?? 0)
// The month's limits on AI use that are near, for whoever runs the installation, until each dismisses them.
export const limitsNearCount = (s: Pick<State, 'inbox'>): number => s.inbox.limits?.length ?? 0
// Their room for files, nearly full, in the same way.
export const roomNearCount = (s: Pick<State, 'inbox'>): number => (s.inbox.fileRoom === undefined ? 0 : 1)
// The changes proposed to the wiki that wait for whoever decides there: also the ones past the few that are listed.
export const wikiWaitingCount = (s: Pick<State, 'inbox'>): number => s.inbox.wiki?.total ?? 0
export const inboxCount = (s: Pick<State, 'inbox'>): number => s.inbox.approvals.length + (s.inbox.toolProposals?.length ?? 0) + s.inbox.questions.length + (s.inbox.proposals?.length ?? 0) + (s.inbox.documents?.length ?? 0) + (s.inbox.docDates?.length ?? 0) + wikiWaitingCount(s) + limitsNearCount(s) + roomNearCount(s)
// The messages "For you" with nothing to decide: apart from the count above, which only what waits on me raises. One in
// the thread open beside its conversation is being read.
export const noticesToRead = (s: Pick<State, 'inbox' | 'conversations' | 'view' | 'panel'>): InboxNotice[] =>
  (s.inbox.notices ?? []).filter((n) => s.conversations.some((c) => c.id === n.conversationId && c.archived !== true) &&
    !(s.panel?.kind === 'thread' && s.panel.id === n.threadId && s.view?.kind === 'conversation' && s.view.id === n.conversationId))

export function conversationTitle(s: State, c: Conversation): string {
  // Between two people, it is called by the other one's name.
  if (c.pair) return personName(s, pairOther(s, c) ?? '')
  if (c.kind === 'channel') return c.name
  return agentById(s, c.name)?.name ?? L('ui.store.agent')
}

// ---------- toasts ----------

const TOAST_MS = 5_000
const TOAST_EXIT_MS = 250 // the way out, in styles.css (--duration-fast)

let toastSeq = 0
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>()
let toastsHeld = false
const toastLater = (id: number): void => void toastTimers.set(id, setTimeout(() => dismissToast(id), TOAST_MS))
export function toast(text: string, action?: Toast['action'], tone?: Toast['tone']): void {
  const id = ++toastSeq
  set((s) => ({ ...s, toasts: [...s.toasts.slice(-2), { id, text, ...(action ? { action } : {}), ...(tone ? { tone } : {}) }] })) // three at most
  if (!toastsHeld) toastLater(id)
}

// While the pointer or the focus is on them, the toasts wait: someone is reading, or about to close one.
export function holdToasts(hold: boolean): void {
  if (hold === toastsHeld) return
  toastsHeld = hold
  for (const t of toastTimers.values()) clearTimeout(t)
  toastTimers.clear()
  if (!hold) for (const t of state.toasts) if (!t.leaving) toastLater(t.id)
}

export function dismissToast(id: number): void {
  clearTimeout(toastTimers.get(id))
  toastTimers.delete(id)
  if (!state.toasts.some((t) => t.id === id && !t.leaving)) return
  set((s) => ({ ...s, toasts: s.toasts.map((t) => (t.id === id ? { ...t, leaving: true } : t)) }))
  setTimeout(() => set((s) => ({ ...s, toasts: s.toasts.filter((t) => t.id !== id) })), TOAST_EXIT_MS)
}

// What didn't happen, and why. With the core down the banner already says it.
const tellWhy = (failed: string) => (e: unknown): void => {
  if (!state.coreDown) toast(`${failed} ${e instanceof Error && e.message ? e.message : L('ui.store.tryAgain')}`)
}
// An action nobody waits on: if the core says no, a toast says so.
function fire<M extends Method>(failed: string, method: M, ...params: Params<M> extends undefined ? [] : [Params<M>]): Promise<void> {
  return call(method, ...params).then(() => {}, tellWhy(failed))
}

// ---------- actions ----------

// For what the server has and tells nobody about, such as a change to the wiki that this page still showed as waiting.
export const readWikiAgain = (): void => {
  set((s) => ({ ...s, wikiRev: s.wikiRev + 1 }))
}

export const setNav = (navOpen: boolean): void => set((s) => ({ ...s, navOpen }))

// The same screen again (a conversation's message scroll aside) doesn't start a new step.
export const sameView = (a: View | null, b: View): boolean => {
  if (!a || a.kind !== b.kind) return false
  if (a.kind === 'conversation' && b.kind === 'conversation') return a.id === b.id
  return JSON.stringify(a) === JSON.stringify(b)
}

const chosenIn = (view: View, before: number): number => (view.kind === 'conversation' && view.message !== undefined ? Date.now() : before)

const NAV_STEPS = 50 // how far back the history goes

// A view as it goes into the history: without the "scroll to this message" cue, so going
// back lands on the conversation itself, not on some old message. Nor does a team's board
// open again on a card that was closed there.
const cleanView = (v: View): View => {
  if (v.kind === 'board' && v.team !== undefined) {
    return { kind: 'board', team: v.team }
  }
  return v.kind === 'conversation' ? { kind: 'conversation', id: v.id } : v
}

// Every navigation goes here: the current screen steps into the back stack, and the forward
// stack (a branch we went back from) clears — the same screen again keeps both, like Slack.
// The Tuca builder is an overlay, not a step: opening it leaves the history alone, closing it
// (back to `from`) isn't a step either, and leaving it for somewhere else steps from `from`.
export const navigate = (view: View): void =>
  set((s) => {
    if (onPostgres() && view.kind === 'conversation' && withdrawn(view.id)) return s
    if (!reportAllowed(view, s)) return s
    const same = sameView(s.view, view)
    const opening = view.kind === 'tuca'
    const tuca = s.view?.kind === 'tuca' ? s.view : null
    const back = tuca ? (tuca.from ?? null) : s.view
    const returning = tuca !== null && back !== null && sameView(back, view)
    const push = opening || returning || same ? null : back
    return {
      ...s,
      view,
      navOpen: false,
      chosenAt: chosenIn(view, s.chosenAt),
      navBack: push ? [...s.navBack, cleanView(push)].slice(-NAV_STEPS) : s.navBack,
      navForward: opening || returning || same ? s.navForward : [],
      ...(same ? {} : { panel: null, panelWide: false }),
      conversations:
        view.kind === 'conversation' ? s.conversations.map((c) => (c.id === view.id ? { ...c, unread: 0 } : c)) : s.conversations
    }
  })

// The ← button: back to the last screen, this one going onto the forward stack. Not a
// navigation, so nothing is registered (no loop, and no history lost).
export const goBack = (): void =>
  set((s) => {
    // On the Tuca's screen, back closes it: to where it was opened from, which was never a step.
    if (s.view?.kind === 'tuca' && s.view.from) return { ...s, view: s.view.from, navOpen: false, panel: null, panelWide: false }
    const prev = s.navBack.at(-1)
    if (!prev || !s.view) return s
    return {
      ...s,
      view: prev,
      navBack: s.navBack.slice(0, -1),
      navForward: [...s.navForward, cleanView(s.view)].slice(-NAV_STEPS),
      navOpen: false,
      panel: null,
      panelWide: false,
      conversations:
        prev.kind === 'conversation' ? s.conversations.map((c) => (c.id === prev.id ? { ...c, unread: 0 } : c)) : s.conversations
    }
  })

// The → button: forward again, this one going onto the back stack.
export const goForward = (): void =>
  set((s) => {
    const next = s.navForward.at(-1)
    if (!next || !s.view) return s
    return {
      ...s,
      view: next,
      navForward: s.navForward.slice(0, -1),
      navBack: [...s.navBack, cleanView(s.view)].slice(-NAV_STEPS),
      navOpen: false,
      panel: null,
      panelWide: false,
      conversations:
        next.kind === 'conversation' ? s.conversations.map((c) => (c.id === next.id ? { ...c, unread: 0 } : c)) : s.conversations
    }
  })

// The people page works on servers predating personal language and sidebar choices too.
export const peoplePageServed = (): boolean => onPostgres() && serves('peopleAndRoles', 'setMyTheme')
// My own theme, kept with my other preferences on the server; at once here, and on my other pages by its event.
export function setMyTheme(theme: Settings['theme']): void {
  set((s) => withSettings(s, { ...s.settings, theme }))
  void fire(L('ui.store.iCouldntSaveTheSetting'), 'setMyTheme', { theme })
}

// My own look (shared/skins.ts), saved like the theme.
export function setMySkin(skin: Skin): void {
  set((s) => withSettings(s, { ...s.settings, skin }))
  void fire(L('ui.store.iCouldntSaveTheSetting'), 'setMySkin', { skin })
}

// Whether nobody is told when I am writing. It shows with the settings event: refused, it never looks hidden.
export function setMyTyping(hidden: boolean): void {
  void fire(L('ui.store.iCouldntSaveTheSetting'), 'setMyTyping', { hidden })
}

// The version whose news I closed. Nothing is said when it isn't saved: the news come back at the next opening.
export function setMySeenVersion(version: string): void {
  set((s) => withSettings(s, { ...s.settings, seenVersion: version }))
  call('setMySeenVersion', { version }).catch(() => null)
}

// One chosen on another device, or that wasn't known when the page was made.
awaitLanguagesWith({
  onCome: (language) => { set((s) => withSettings(s, { ...s.settings, language })) },
  onLate: (language) => { toast(L('ui.store.yourLanguageHasntCome', { language: langName(language) })) }
})

// A language picked here: its texts come first, and without them nothing is saved. The last one picked is the one that
// counts.
async function pickLanguage(language: Lang, save: () => Promise<void> | void): Promise<void> {
  set((s) => ({ ...s, languagePicked: language }))
  try {
    await bringLanguage(language)
    if (state.languagePicked === language) {
      await save()
    }
  } catch {
    if (state.languagePicked === language) {
      toast(L('ui.store.iCouldntBringTheLanguage', { language: langName(language) }))
    }
  }
  set((s) => (s.languagePicked === language ? { ...s, languagePicked: undefined } : s))
}

// Changing language remounts the app. Wait for the settings event so a refusal leaves the page intact.
export function setMyLanguage(language: Settings['language']): void {
  void pickLanguage(language, async () => { await fire(L('ui.store.iCouldntSaveTheSetting'), 'setMyLanguage', { language }) })
}

// A settings event or a snapshot replaces the whole list. Until then, replay just the clicks
// that haven't failed, in click order, even if two refusals arrive in the opposite order.
type FoldChange = { key: string; marked: boolean }
let folds: { saved: Settings['folded']; shown: Settings['folded']; clicks: Set<FoldChange> } | undefined

export function setMyFold(key: string, marked: boolean): void {
  const saved = state.settings.folded
  if (!folds || folds.shown !== saved) folds = { saved, shown: saved, clicks: new Set() }
  const batch = folds
  const click = { key, marked }
  const show = () => {
    let folded = batch.saved
    for (const change of batch.clicks) {
      const rest = (folded ?? []).filter(f => f !== change.key)
      folded = change.marked ? [...rest, change.key] : rest
    }
    batch.shown = folded
    set(s => ({ ...s, settings: { ...s.settings, folded } }))
  }
  batch.clicks.add(click)
  show()
  void call('setMyFold', click).catch((e: unknown) => {
    batch.clicks.delete(click)
    if (folds === batch && state.settings.folded === batch.shown) show()
    if (!state.coreDown) toast(`${L('ui.store.iCouldntSaveTheSetting')} ${e instanceof Error && e.message ? e.message : L('ui.store.tryAgain')}`)
  })
}

export function updateSettings(patch: Partial<Omit<Settings, 'engines'>>): void {
  const { language } = patch
  if (language !== undefined && !hasLanguage(language)) {
    void pickLanguage(language, () => { updateSettings(patch) })
    return
  }
  // optimistic, so typing stays instant; the owner's name given here (the introduction) is the name asked once
  set((s) => ({
    ...withSettings(s, { ...s.settings, ...patch }),
    needsName: patch.workspaceName?.trim() ? false : s.needsName,
    ...(language === undefined ? {} : { languagePicked: undefined })
  }))
  void fire(L('ui.store.iCouldntSaveTheSetting'), 'updateSettings', { patch })
}

// Pauses every agent here, or lets them work again. On PostgreSQL the server ends what is under way and tells every
// page (`agents_paused`), this one too.
export function pauseAgents(paused: boolean): void {
  if (onPostgres()) {
    void fire(L('ui.store.iCouldntSaveTheSetting'), 'pauseAgents', { paused })
  } else {
    updateSettings({ paused })
  }
}

// Leve or Completo, for this person (settings.viewMode). The screens of one don't exist in the
// other: switching lands on Leve's Início, or on Completo's first channel.
export const LEVE_KINDS: readonly View['kind'][] = ['home', 'pedidos', 'feito', 'arquivos', 'decide', 'conversas', 'time', 'pessoas', 'espera', 'pergunta', 'rotina']
export const isLeve = (s: Pick<State, 'settings'>): boolean => s.settings.viewMode === 'leve'
// Opening the chat or losing the current conversation. The desktop also opens an archived channel or a pair.
function chatStart(conversations: Conversation[]): View {
  if (onPostgres()) return completoStart({ conversations })
  const first = conversations.find(c => c.kind === 'channel') ?? conversations[0]
  return first ? { kind: 'conversation', id: first.id } : { kind: 'new-agent' }
}
export function completoStart(s: Pick<State, 'conversations'>): View {
  const first = s.conversations.find((c) => c.kind === 'channel' && !c.pair && !c.archived) ??
    (onPostgres() ? s.conversations.find(c => !c.archived) : s.conversations[0])
  if (!first && onPostgres() && serves('inbox')) return { kind: 'approvals' }
  return first ? { kind: 'conversation', id: first.id } : { kind: 'new-agent' }
}
export function setViewMode(mode: 'leve' | 'completo'): void {
  updateSettings({ viewMode: mode })
  navigate(mode === 'leve' ? { kind: 'home' } : completoStart(state))
}

export const refreshEngines = (): void => void fire(L('ui.store.iCouldntCheckTheModels'), 'refreshEngines')
export const refreshModels = (): Promise<ModelRefreshResult> => call('refreshModels')
export const voiceStatus = (): Promise<VoiceStatus> => call('voiceStatus')
export const voiceDownload = (model: VoiceModelId): Promise<void> => call('voiceDownload', { model })
export const voiceCancelDownload = (): Promise<void> => call('voiceCancelDownload')
export const voiceRemoveModel = (model: VoiceModelId): Promise<void> => call('voiceRemoveModel', { model })
export const transcribe = async (id: string, audio: string): Promise<string> => (await call('transcribe', { id, audio })).text
export const cancelTranscribe = (id: string): Promise<void> => call('cancelTranscribe', { id })
// On a server, the sign-in runs in its own terminal and shows here (LoginTerminal.tsx): screen comes
// back, and the window opens. Elsewhere, a terminal of the computer's opens, as before.
export const loginEngine = async (engine: keyof Settings['engines']): Promise<{ opened: boolean; command: string }> => {
  const r = await call('loginEngine', { engine, screen: true })
  if (r.screen) showLogin(r.screen)
  return r
}
// More logins of Claude Code and Codex, each signed into in a terminal.
export const addAccount = (engine: AccountEngine, name: string): Promise<Account> => call('addAccount', { engine, name })
export const loginAccount = async (id: string): Promise<{ opened: boolean; command: string }> => {
  const r = await call('loginAccount', { id, screen: true })
  if (r.screen) showLogin(r.screen)
  return r
}
// The sign-in on the server's terminal being shown, if any; the window asks the core how it goes.
let loginShown: LoginScreen | null = null
const loginListeners = new Set<() => void>()
export function showLogin(s: LoginScreen | null): void {
  loginShown = s
  loginListeners.forEach((l) => l())
}
export const useLoginShown = (): LoginScreen | null =>
  useSyncExternalStore(
    (l) => (loginListeners.add(l), () => void loginListeners.delete(l)),
    () => loginShown
  )
export const loginScreen = (): Promise<LoginScreen | null> => call('loginScreen')
export const loginInput = (id: string, input: { text?: string; key?: LoginKey; enter?: boolean }): Promise<LoginScreen | null> => call('loginInput', { id, ...input })
export const stopLogin = (id: string): void => void call('stopLogin', { id }).catch(() => {})
export const renameAccount = (id: string, name: string): Promise<void> => call('renameAccount', { id, name })
export const removeAccount = (id: string): Promise<void> => call('removeAccount', { id })
export const installEngine = (engine: keyof Settings['engines']): Promise<{ opened: boolean; command: string; needsNode?: boolean }> => call('installEngine', { engine })
// Codex or Claude Code with no terminal (the introduction): the CLI downloaded, then its own sign-in in the browser.
export const setupEngine = (engine: SetupEngine): Promise<SetupState> => call('setupEngine', { engine })
export const engineSetupState = (): Promise<SetupState | null> => call('engineSetupState')
export const cancelEngineSetup = (): void => void call('cancelEngineSetup').catch(() => {})
// The person's own apps, through agent-desktop.
export const desktopStatus = (): Promise<{ installed: boolean; version?: string; accessibility?: string; suggestion?: string; server?: boolean }> => call('desktopStatus')
export type InstalledApp = { name: string; bundleId?: string; path?: string; running?: boolean; icon?: string }
export const installedApps = (): Promise<InstalledApp[]> => call('installedApps')
export const openApps = (): Promise<{ name: string; bundleId?: string }[]> => call('openApps')
export const installDesktop = (): Promise<{ opened: boolean; command: string; needsNode?: boolean }> => call('installDesktop')
export const desktopPermissions = (): void => void fire(L('ui.store.iCouldntOpenThePermissions'), 'desktopPermissions')

export const setAgentModels = (agentIds: string[], modelId: string): Promise<number> => call('setAgentModels', { agentIds, modelId })

export function saveAgent(agent: Agent, channelIds: string[]): Promise<void> {
  return call('saveAgent', { agent, channelIds })
}

export function newAgentDraft(): Agent {
  const id = crypto.randomUUID()
  return {
    id,
    ...FELT_LOOK,
    name: '',
    handle: '',
    role: '',
    color: 'teal',
    instructions: '',
    modelId: 'sonnet',
    effort: 'medium',
    limit: state.settings.defaultLimit,
    maxRoutines: MAX_AGENT_ROUTINES,
    used: 0,
    grants: {},
    memory: 'auto',
    computer: false,
    archived: false
  }
}

// Creates a channel and stays where it is (the caller decides where to go).
export const newChannel = (name: string): Promise<string> => call('createChannel', { name })

// A new channel opens with the window to pick who's in it, where the server keeps a channel's agents. `people`:
// closed to them (and me) from the start.
export async function createChannel(name: string, o: { threads?: boolean; people?: string[]; topic?: string; label?: string } = {}): Promise<void> {
  const asked = state.dialog
  const id = await call('createChannel', { name, ...(onPostgres() && o.label ? { label: o.label } : {}), ...(o.topic ? { topic: o.topic } : {}), ...(o.threads ? { threads: o.threads } : {}), ...(o.people ? { people: o.people } : {}) })
  // Its window was closed, or gave its place to another, before the answer: whoever did that is on something else by now, and
  // the channel waits in the list.
  if (state.dialog !== asked) { return }
  navigate({ kind: 'conversation', id })
  set((s) => ({ ...s, dialog: serves('setChannelMembers') && s.agents.some(isTeam) ? { kind: 'members', id } : null }))
}

// The Tuca and his DM, made if missing.
export const ensureTuca = (modelId?: string, fresh = false): Promise<{ agentId: string; conversationId: string }> => call('ensureTuca', { modelId, fresh })
// Takes back something I let the Tuca do himself: he asks again the next time.
export const removeTucaLeave = (id: string): Promise<void> => call('removeTucaLeave', { id })
// The agent a Tuca card proposed, created with a DM of its own.
export const createFromDraft = (messageId: string): Promise<{ agentId: string; conversationId: string }> => call('createFromDraft', { messageId })
// The builder screen, in place of the app; closing it comes back here.
export const openTuca = (): void => navigate({ kind: 'tuca', from: state.view?.kind === 'tuca' ? state.view.from : (state.view ?? undefined) })
// The same screen, opened to make an agent (the + by Agentes): the proposal sits beside the chat from the start.
export const makeWithTuca = (): void => navigate({ kind: 'tuca', making: true, from: state.view?.kind === 'tuca' ? state.view.from : (state.view ?? undefined) })
// The same screen, opened straight on the templates form (the + by Agentes): the Tuca is one link away from it.
export const makeAgent = (): void => navigate({ kind: 'tuca', making: true, byHand: true, from: state.view?.kind === 'tuca' ? state.view.from : (state.view ?? undefined) })
// One card of a reply (index: which), or every one still open (draft: its new-agent card too).
export const applyProposal = (messageId: string, index = 0, instructions?: string): Promise<{ id: string }> => call('applyProposal', { messageId, index, ...(instructions !== undefined ? { instructions } : {}) })
export const dismissProposal = (messageId: string, index = 0): void => void call('dismissProposal', { messageId, index }).catch(() => {})
export const applyProposals = (messageId: string, draft: boolean): Promise<ProposalsResult> => call('applyProposals', { messageId, draft })
export const dismissProposals = (messageId: string, draft: boolean): void => void call('dismissProposals', { messageId, draft }).catch(() => {})
export const undoProposal = (messageId: string, index?: number, draft?: boolean): Promise<void> => call('undoProposal', { messageId, ...(index !== undefined ? { index } : {}), ...(draft ? { draft } : {}) })
export const undoProposals = (messageId: string): Promise<ProposalsResult> => call('undoProposals', { messageId })
export const settleDraft = (messageId: string, agentId?: string): void => void fire(L('ui.store.iCouldntSaveTheCard'), 'settleDraft', { messageId, agentId })

export async function openDm(agentId: string): Promise<void> {
  if (onPostgres()) return void (await openMade(() => call('openDm', { agentId })))
  const id = await call('openDm', { agentId })
  navigate({ kind: 'conversation', id })
}

export async function openSetupAgent(id: string): Promise<void> {
  await openDm(id).catch((error: unknown) => {
    toast(`${L('ui.store.iCouldntOpenTheConversation')} ${error instanceof Error ? error.message : ''}`.trim())
  })
}

// The reading on its way, which whoever asks meanwhile waits for: it reads again when it was asked again.
let settling: Promise<void> | undefined
let settleAsked = 0
let madeAgent: string | undefined
async function readFirstSetup(): Promise<void> {
  const asked = settleAsked
  try {
    const firstSetup = await call('firstSetup')
    const shown = getState().firstSetup
    const agentId = shown?.later === false ? shown.agentId ?? madeAgent : undefined
    if (firstSetup === null || firstSetup.agentId !== undefined) {
      madeAgent = undefined
    }
    if (firstSetup === null && agentId !== undefined && !state.agents.some((a) => a.id === agentId && a.archived)) {
      await openSetupAgent(agentId)
    }
    // Putting it off here meanwhile is newer than the answer.
    set((s) => ({ ...s, firstSetup: firstSetup && { ...firstSetup, later: s.firstSetup?.later ?? firstSetup.later } }))
  } catch (error) {
    if (asked === settleAsked) {
      settling = undefined
      throw error
    }
  }
  // Something changed while the answer was on its way.
  if (asked !== settleAsked && getState().firstSetup !== null) {
    await readFirstSetup()
  } else {
    settling = undefined
  }
}

// Reads again what the first setup still lacks. Nothing: it closes, over its agent's conversation when it was on the screen.
// `made`: the agent it just made, whose news may have come, and closed it, before the answer that says which it is.
export async function settleFirstSetup(made?: string): Promise<void> {
  settleAsked += 1
  if (state.firstSetup === null) {
    if (made !== undefined) {
      await openSetupAgent(made)
    }
    return
  }
  madeAgent = made ?? madeAgent
  if (settling) {
    // Whoever started it says what went wrong. Whoever made an agent hears it too, to read again: nothing here has it yet.
    await (made === undefined ? Promise.allSettled([settling]) : settling)
    return
  }
  settling = readFirstSetup()
  await settling
}

// The team that came with the installation waits no more: I chose, here or elsewhere.
export const readyTeamGone = (): void => {
  set((s) => ({ ...s, readyTeam: false }))
}

// The app opens, or the setup does, even when the choice couldn't be kept for the next time.
export function putOffFirstSetup(later: boolean): void {
  set((s) => ({ ...s, firstSetup: s.firstSetup && { ...s.firstSetup, later } }))
  void fire(L('ui.store.iCouldntSaveTheSetting'), 'putOffFirstSetup', { later })
}

// Reads again which agents answer someone an invite just brought. Never brings the card back after they wrote something or
// closed it. One change of access comes as news of each agent, so what comes during a read asks for only one more.
let arrivalReading = false
let arrivalStale = false
export async function settleArrival(): Promise<void> {
  if (state.arrival === null) {
    return
  }
  arrivalStale = arrivalReading
  if (arrivalReading) {
    return
  }
  arrivalReading = true
  try {
    const arrival = await call('arrival')
    set((s) => (s.arrival === null ? s : { ...s, arrival }))
  } catch (error) {
    // The one more it asked for is still owed, and says whether it worked.
    if (!arrivalStale) {
      throw error
    }
  } finally {
    arrivalReading = false
  }
  if (arrivalStale) {
    await settleArrival()
  }
}

// The card goes, even when that couldn't be kept for the next time.
export function endArrival(): void {
  set((s) => ({ ...s, arrival: null }))
  void fire(L('ui.store.iCouldntSaveTheSetting'), 'endArrival')
}

// A click on a colleague in the Leve: their conversation, not their page. Says so when it can't open.
export const chatWith = (agentId: string): void =>
  void openDm(agentId).catch((e: unknown) => toast(`${L('ui.store.iCouldntOpenTheConversation')} ${e instanceof Error ? e.message : ''}`.trim()))

// Asks an agent something from somewhere else (the organogram): it goes to its DM, and I stay where I am.
export async function askAgent(agentId: string, text: string, images: ImageUpload[] = [], files: FileUpload[] = []): Promise<string> {
  const id = await call('openDm', { agentId })
  if (!(await sendMessage(id, text, images, undefined, files))) throw new Error(L('ui.store.iCouldntSendTheMessage'))
  return id
}

export function setGrant(agentId: string, connectorId: string, level: GrantLevel): void {
  const agent = agentById(state, agentId)
  if (agent) patchAgent(agentId, { grants: { ...agent.grants, [connectorId]: level } })
}

export const updateTool = (connectorId: string, name: string, patch: Partial<Pick<ConnectorTool, 'cls' | 'enabled' | 'highRisk'>>): void =>
  void fire(L('ui.store.iCouldntSaveTheTool'), 'updateTool', { connectorId, name, patch })

export const addConnector = (input: ConnectorInput): Promise<string> => call('addConnector', { input })
// On Composio: each app's sign-in link (Gmail, the calendar…), or that it's linked already.
export const linkApps = (id: string, apps: string[]): Promise<{ app: string; url?: string; linked?: boolean }[]> => call('linkApps', { id, apps })
// A computer lent to this server: exactly these agents use it (its person decides, even without being an admin).
export const shareComputer = (connectorId: string, agentIds: string[]): void =>
  void fire(L('ui.store.iCouldntChangeWhoUsesThe'), 'shareComputer', { connectorId, agentIds })
export const removeConnector = (id: string): void => void fire(L('ui.store.iCouldntRemoveTheConnector'), 'removeConnector', { id })
export const reconnectConnector = (id: string): void => void fire(L('ui.store.iCouldntReconnect'), 'reconnectConnector', { id })
export const setConnectorToken = (id: string, token: string): Promise<void> => call('setConnectorToken', { id, token })
export const setConnectorIcon = (id: string, icon: string): Promise<void> => call('setConnectorIcon', { id, icon })
export const updateConnector = (id: string, patch: ConnectorPatch): Promise<void> => call('updateConnector', { id, patch })
export const setConnectorTimeout = (id: string, timeoutSeconds: number | null): Promise<void> => call('setConnectorTimeout', { id, timeoutSeconds })
export const ownApp = (provider: AppProvider): Promise<{ clientId?: string; redirectUrl: string }> => call('ownApp', { provider })
export const setOwnApp = (provider: AppProvider, clientId: string, clientSecret: string): Promise<void> => call('setOwnApp', { provider, clientId, clientSecret })
// On a server the authorization page comes back to be opened here, then pasted back.
export const authorizeConnector = (id: string): void =>
  void call('authorizeConnector', { id }).then(
    (r) => r.url && openDialog({ kind: 'oauth', id, url: r.url }),
    (e: unknown) => state.coreDown || toast(`${L('ui.store.iCouldntOpenTheAuthorization')} ${e instanceof Error ? e.message : ''}`.trim())
  )
export const finishConnectorAuth = (url: string): Promise<boolean> => call('finishConnectorAuth', { url })
// Whose a connector's account is: the team's, or each person's (an admin's choice; the core says why it can't be).
export const setConnectorScope = (id: string, scope: ConnectorScope): Promise<void> => call('setConnectorScope', { id, scope })
// My own account on a connector that is each person's. On a server its sign-in page comes back to be opened
// here and pasted back, as the team's does. `approval`: the card the agent asked for it with.
export const connectMyAccount = (id: string, approval?: string): Promise<void> =>
  call('connectMyAccount', { id, ...(approval ? { approval } : {}) }).then((r) => {
    if (r.url) openDialog({ kind: 'oauth', id, url: r.url })
  })
export const setMyConnectorToken = (id: string, token: string, approval?: string): Promise<void> => call('setMyConnectorToken', { id, token, ...(approval ? { approval } : {}) })
// Signing in to GitHub by code (GitHubSignIn): start, check until allowed, then fill a connector with it.
export const githubSignInStart = (): Promise<{ attempt: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }> => call('githubSignInStart')
export const githubSignInCheck = (attempt: string): Promise<{ done: true } | { wait: number }> => call('githubSignInCheck', { attempt })
export const addGitHubConnector = (attempt: string): Promise<{ id: string; installed: boolean }> => call('addGitHubConnector', { attempt })
export const setConnectorGitHub = (id: string, attempt: string): Promise<{ installed: boolean }> => call('setConnectorGitHub', { id, attempt })
export const setMyConnectorGitHub = (id: string, attempt: string, approval?: string): Promise<{ installed: boolean }> => call('setMyConnectorGitHub', { id, attempt, ...(approval ? { approval } : {}) })
export const disconnectMyAccount = (id: string): Promise<void> => call('disconnectMyAccount', { id })
// A connector each person connects for themselves, and whether the reader's own account on it is connected.
// A server that runs here (stdio) only starts when the account is used: at rest it is connected all the same.
export const isPersonal = (c: Pick<Connector, 'scope'>): boolean => c.scope === 'person'
// Whose each connector's account is only shows with several people here (or once one is each person's already):
// alone, on a desktop or on a server, every connector is the team's and nothing on screen says so.
export const sharesConnectors = (s: Pick<State, 'people' | 'connectors'>): boolean => s.people.length > 1 || s.connectors.some(isPersonal)
export const myAccountOn = (c: Pick<Connector, 'mine' | 'kind'>): boolean => !!c.mine && (c.mine.status === 'connected' || (c.kind === 'stdio' && c.mine.status === 'disconnected'))
export const harnessMcps = (): Promise<HarnessMcp[]> => call('harnessMcps')
export const importHarnessMcp = (key: string): Promise<string> => call('importHarnessMcp', { key })

// A DM belongs to its participant. A team channel always answers calls in threads.
// Without a conversation this is the new channel dialog.
export type ThreadsChoice = 'pick' | 'hint' | 'none'
export function threadsChoice(s: Pick<State, 'people' | 'you'>, c?: Pick<Conversation, 'kind' | 'createdBy' | 'people' | 'pair'>): ThreadsChoice {
  if (c?.kind === 'dm') return 'pick'
  if (c && !canEditChannel(s, c)) return 'none'
  return mentionsOnly(s) ? 'hint' : 'pick'
}

// The no of a server from before a rename could leave the #name out: it misses the name, and says so before it does
// anything. That is its only sign, as in the phone apps (mobile/android/src/core/ChannelAgents.ts): it sends no version,
// and a newer one never answers so.
const missesName = (error: unknown): boolean => error instanceof Error && error.message.includes('(name)')
type ChannelEdit = Omit<Params<'renameChannel'>, 'name'>
async function editChannel(change: ChannelEdit, known: string): Promise<void> {
  try {
    await call('renameChannel', change)
  } catch (error) {
    if (!missesName(error)) {
      throw error
    }
    await call('renameChannel', { ...change, name: state.conversations.find((c) => c.id === change.id)?.name ?? known })
  }
}

// Saves a channel editor: only what differs from `c` goes out. A new name or label goes with the rest in one
// renameChannel; so do topic and threads changed together. A name the person didn't change is left out, so one someone
// else gave it, which this page may not have heard of, stays. The topic alone is setTopic, the threads alone setThreads.
// Nothing changed: nothing sent. `name` is the #name as typed, `label` the name as people read it (channelTitle).
// PostgreSQL edits both independently. Leve's local editor derives a #name from a new label.
export function saveChannel(c: Pick<Conversation, 'id' | 'name' | 'label' | 'topic' | 'threads'>, next: { name?: string; label?: string; topic?: string; threads?: boolean }): Promise<void> {
  const pg = onPostgres()
  const name = next.name !== undefined && next.name !== c.name ? next.name : undefined
  // Leve supplies only a display name, falling back to the #name when there is no label.
  const currentLabel = pg && next.name !== undefined ? (c.label ?? '') : channelTitle(c)
  const label = (pg || name === undefined) && next.label !== currentLabel ? next.label : undefined
  const topic = next.topic !== undefined && next.topic !== (c.topic ?? '') ? next.topic : undefined
  const threads = next.threads !== undefined && next.threads !== !!c.threads ? next.threads : undefined
  if (name !== undefined || label !== undefined || (topic !== undefined && threads !== undefined)) {
    const change = { id: c.id, ...(label !== undefined ? { label } : {}), ...(topic !== undefined ? { topic } : {}), ...(threads !== undefined ? { threads } : {}) }
    const asked = name ?? (!pg && label !== undefined ? '' : undefined)
    return asked === undefined ? editChannel(change, c.name) : call('renameChannel', { ...change, name: asked })
  }
  if (topic !== undefined) return setTopic(c.id, topic)
  if (threads !== undefined) return setThreads(c.id, threads)
  return Promise.resolve()
}
// A group, as Leve makes one: its name as typed, what it is about, who reads it (none: everyone) and its agents.
export const createGroup = (p: { label: string; topic?: string; people?: string[]; agentIds?: string[] }): Promise<string> => call('createChannel', { name: '', ...p })
// Opened, closed, or only who comes in and who goes out (channel-choice.ts), so whoever left meanwhile stays out.
export const setChannelPeople = (id: string, change: PeopleChange): Promise<void> => call('setChannelPeople', { id, ...change })
// Refused, or with no answer, whoever asked may go on writing in it: if it goes after that, it goes by itself.
const partWith = async (id: string, asked: Promise<void>): Promise<void> => {
  const attempts = parting.get(id) ?? { pending: new Set<symbol>(), wasGone: false }
  const attempt = Symbol('channel departure')
  attempts.pending.add(attempt)
  parting.set(id, attempts)
  const forget = (): void => {
    attempts.pending.delete(attempt)
    if (parting.get(id) === attempts && attempts.pending.size === 0) {
      parting.delete(id)
    }
  }
  try {
    await asked
  } catch (error) {
    forget()
    throw error
  }
  if (parting.get(id) !== attempts) { return }
  // An already completed change can answer without sending any news. If the conversation is still there, a later
  // removal belongs to someone else. If the answer beats a real removal event, keep this attempt for that event.
  const reread = async (): Promise<void> => {
    try {
      const { conversations } = await callWithTimeout(15_000, 'snapshot')
      if (conversations.some((conversation) => conversation.id === id)) {
        forget()
      } else if (parting.get(id) === attempts && attempts.pending.has(attempt)) {
        attempts.wasGone = true
      }
    } catch {
      forget()
    }
  }
  void reread()
}
export const leaveChannel = async (id: string, to?: string): Promise<void> => {
  await partWith(id, call('leaveChannel', { id, ...(to ? { to } : {}) }))
}
export const passChannel = (id: string, to: string): Promise<void> => call('passChannel', { id, to })
export const restoreChannel = (id: string): Promise<void> => call('restoreChannel', { id })
// A conversation a PostgreSQL server makes, then opens (openPair; openDm can go the same way). Until it answers, the
// view it was asked from takes nothing typed, sent or attached (Composer reads leavingView), its draft kept as it was:
// a message meant for the new conversation never lands in the one on screen. It opens only if that view is still on
// screen and no later one was asked for, so a click elsewhere meanwhile wins. Refused, the view takes words again and
// the refusal is the caller's to show.
let made = 0
export async function openMade(make: () => Promise<string>): Promise<string> {
  const mine = ++made
  const from = state.view
  set((s) => ({ ...s, leaving: from }))
  try {
    const id = await make()
    // The same view, even if it was opened again meanwhile (a click on the channel already on screen).
    if (mine === made && (from === null ? state.view === null : sameView(state.view, from))) navigate({ kind: 'conversation', id })
    return id
  } finally {
    if (mine === made) set((s) => ({ ...s, leaving: null }))
  }
}
// Whether the view on screen waits for a conversation being made from it.
export const leavingView = (s: Pick<State, 'view' | 'leaving'>): boolean => s.leaving !== null && sameView(s.view, s.leaving)

// My conversation with a person, opened. On SQLite as it always was; on PostgreSQL through openMade.
export async function openPair(personId: string): Promise<void> {
  if (onPostgres()) return void (await openMade(() => call('openPair', { personId })))
  const id = await call('openPair', { personId })
  navigate({ kind: 'conversation', id })
}
export const archiveAgent = (id: string, archived: boolean): Promise<void> => call('archiveAgent', { id, archived })
export const deleteAgent = (id: string): Promise<void> => call('deleteAgent', { id })
export const setTopic = (id: string, topic: string): Promise<void> => call('setTopic', { id, topic })
// Where a conversation's answers go: each in the thread of what it answers, or in the conversation.
export const setThreads = (conversationId: string, on: boolean): Promise<void> => call('setThreads', { conversationId, on })
// Only who comes in and who goes out: the server applies it to whoever is there by then, so what someone else changed
// meanwhile stays.
export const setChannelMembers = (id: string, change: { add?: string[]; remove?: string[] }): Promise<void> => call('setChannelMembers', { id, ...change })
export const deleteConversation = async (id: string): Promise<void> => {
  await partWith(id, call('deleteConversation', { id })).catch(tellWhy(L('ui.store.iCouldntDeleteTheConversation')))
}
// A conversation just left (or set aside) may still be on screen for a moment: nothing to mark then.
export const markRead = (id: string): void => { void call('markRead', { conversationId: id }).catch(() => undefined) }

// A lost answer to setWikiCapture. Replace only this flag, only on the same
// channel in the same session, and never replace a newer channel event.
export async function rereadWikiCapture(id: string): Promise<boolean | undefined> {
  const revision = conversationRevision(id)
  const before = state.conversations.find((c) => c.id === id)
  const { you } = state
  const team = await callWithTimeout(15_000, 'snapshot')
  if (!before || state.coreDown || window.tucano.isSignedOut?.() === true || revision !== conversationRevision(id) || state.you !== you || !reportAdmin(state)) { return undefined }
  const current = state.conversations.find((c) => c.id === id)
  if (current !== before) { return current && current.wikiCapture === true }
  const found = team.conversations.find((c) => c.id === id)
  if (!found) { return undefined }
  const on = found.wikiCapture === true
  set((s) => ({ ...s, conversations: s.conversations.map((c) => c === before ? { ...c, wikiCapture: on } : c) }))
  return on
}

// Who answers here, as the server has it now: what this page missed comes in as news. The answer keeps its place among
// the events of the line, so nothing newer is undone. Not read, the page stays as it was.
const readTeam = async (): Promise<void> => {
  try {
    const team = await call('snapshot')
    for (const event of newsOf(state, team)) {
      apply(event)
    }
  } catch {
    // The next news, or the next time the page opens, brings it.
  }
}

// A message sent outside threads, in a conversation that answers in them: its thread opens when it
// comes back from the core (a while at most, so one that never does doesn't open a later one).
let openNext: { conversationId: string; until: number } | null = null
// `threadId`: a reply in the thread that message started. `mode` 'steer': from a running reply's own pill, for it (`steerTo`).
// `clientId`: this send's own id. Asking again for the same send after its answer was lost (the composer's draft does,
// when the person presses send again on what didn't go) passes the same id, and the server writes it once. Left out,
// each call is a new send with an id of its own. Nothing here asks again by itself. `leave`: on PostgreSQL, the
// person chose to send this message's pictures and PDFs to these agents (src/shared/agent-files.ts), or any file, when all
// of them have a computer; left out, they go to nobody. It hears when the server refuses because the message calls
// another agent, and who answers here is read again. Both choices say who the person was told has a computer. `sharePersonalDocs`: on PostgreSQL, the person let the DM's agent read the text of their personal Documents for this
// request alone; apart from `leave`, and left out when not given. `searchWeb`: on PostgreSQL, those of the agents it
// calls that may search the web may do it for this answer (docs/adr/0018-paginas-da-web.md). `chosen`: files already in
// the conversation that the person lets those agents open with this message.
export const sendMessage = async (conversationId: string, text: string, images: ImageUpload[] = [], threadId?: string, files: FileUpload[] = [], mode?: 'steer', steerTo?: string, clientId: string = crypto.randomUUID(), leave?: FilesLeave, sharePersonalDocs = false, searchWeb = false, chosen?: ChosenLeave, refused?: () => void): Promise<boolean> => {
  if (!(text.trim() || images.length || files.length)) return false
  const conv = state.conversations.find((c) => c.id === conversationId)
  // A stored solo choice survives a join. Don't open an empty thread for ordinary
  // team chat, attachments without a prompt, or an unavailable service.
  const threads = !threadId && conv?.threads && (conv.kind === 'dm' || !mentionsOnly(state)) &&
    (!onPostgres() || (agentsCanAnswer() && state.settings.paused !== true && text.trim() && (conv.kind === 'dm' || agentsMentioned(mentionedHandles(text), state.agents).some(isReleased))))
  openNext = threads ? { conversationId, until: Date.now() + 15_000 } : null
  const opening = openNext
  const there = chosen?.there ?? (leave?.any === true ? leave.there : undefined)
  try {
    await call('sendMessage', { conversationId, text, ...(images.length ? { images } : {}), ...(files.length ? { files } : {}), ...(threadId ? { threadId } : {}), ...(mode ? { mode } : {}), ...(steerTo ? { steerTo } : {}), clientId, ...(leave === undefined ? {} : { shareFiles: true, shareFilesWith: [...leave.to] }), ...(leave?.zip === true || chosen?.zip === true ? { shareZip: true } : {}), ...(leave?.any === true ? { shareAnyFile: true } : {}), ...(chosen === undefined ? {} : { ...(chosen.files.length > 0 ? { chosenFiles: [...chosen.files] } : {}), ...(chosen.documents ? { chosenDocuments: [...chosen.documents] } : {}), shareFilesWith: [...chosen.to] }), ...(there === undefined ? {} : { filesOnComputer: [...there] }), ...(sharePersonalDocs ? { sharePersonalDocs } : {}), ...(searchWeb ? { searchWeb } : {}) })
    sentTyped(conversationId, threadId)
    return true
  } catch (e) {
    if (openNext === opening) openNext = null
    // Not when it couldn't: the message may have been written by then.
    if (e instanceof RpcRejection && !(e instanceof FailedError)) {
      refused?.()
    }
    const again = e instanceof Refused && e.code === FILES_OTHER_AGENTS
    if (e instanceof Refused && (again || e.code === FILES_CHOSEN)) {
      if (again) {
        void readTeam()
      }
      const heard = [again && leave?.refused(e.message), chosen?.refused(e.message, again)]
      // The server's words already say that it wasn't sent.
      if (!heard.includes(true)) {
        toast(e.message)
      }
      return false
    }
    if (!state.coreDown) toast(`${L('ui.store.iCouldntSendTheMessage')} ${e instanceof Error ? e.message : L('ui.store.tryAgain')}`)
    return false
  }
}

// Whether the server has the send with that id, whose answer was lost (composer-drafts.ts). Nothing is sent.
export const messageSent = async (conversationId: string, clientId: string): Promise<boolean> =>
  await call('messageSent', { clientId, conversationId })

// Each save may finish after the next click. Preserve their order per card and
// submit the answers the person reviewed, even if another page changed a draft.
const saving = new Map<string, Promise<void>>()
function afterDraft(id: string, fn: () => Promise<void>): Promise<void> {
  const previous = saving.get(id)
  const job = previous ? previous.then(fn) : fn()
  saving.set(id, job)
  return job.finally(() => { if (saving.get(id) === job) saving.delete(id) })
}
export const answerDecision = (messageId: string, index: number, answer: Answer | null): void =>
  void afterDraft(messageId, () => fire(L('ui.store.iCouldntSaveTheAnswer'), 'answerDecision', { messageId, index, answer }))
export const cancelQuestion = (messageId: string): Promise<void> =>
  afterDraft(messageId, () => fire(L('ui.store.iCouldntCancelTheQuestion'), 'cancelQuestion', { messageId }))
export const muteReach = (messageId: string, on: boolean): void => void fire(L('ui.reach.iCouldntSaveThat'), 'muteReach', { messageId, on })
export const submitDecisions = (messageId: string, answers?: (Answer | null)[]): Promise<void> =>
  afterDraft(messageId, () => fire(L('ui.store.iCouldntSendTheAnswers'), 'submitDecisions', { messageId, ...(answers ? { answers } : {}) }))

// The person is writing: the core gets what will answer ready. Once in a while per place, and
// nobody needs to hear if it didn't work. `opened`: they only opened it (nothing starts for that,
// unless a click on its last card would call the agent).
const typed = new Map<string, number>()
const typedWhere = (conversationId: string, threadId?: string, opened = false): string => `${conversationId}:${threadId ?? ''}:${opened ? 'o' : 't'}`
// PostgreSQL: their message took the line with it, so the next one they write is said sooner.
const sentTyped = (conversationId: string, threadId?: string): void => {
  const where = typedWhere(conversationId, threadId)
  const said = typed.get(where)
  if (onPostgres() && said !== undefined) {
    typed.set(where, said - TYPING.everyMs + TYPING.nextMs)
  }
}
export const typing = (conversationId: string, threadId?: string, opened = false): void => {
  const where = typedWhere(conversationId, threadId, opened)
  if (!serves('typing') || Date.now() - (typed.get(where) ?? 0) < (onPostgres() ? TYPING.everyMs : 20_000)) return
  // On PostgreSQL it's only for the others who read it, who aren't told by someone who asked for that.
  if (onPostgres() && (opened || state.settings.typingHidden === true || state.conversations.find((c) => c.id === conversationId)?.kind === 'dm')) {
    return
  }
  typed.set(where, Date.now())
  void call('typing', { conversationId, ...(threadId ? { threadId } : {}), ...(opened ? { opened } : {}) }).catch(() => {})
}

export const stopRun = (messageId: string): void => void fire(L('ui.store.iCouldntStopTheReply'), 'stopRun', { messageId })
export const stopBackground = (messageId: string, id: string): void => void fire(L('ui.store.iCouldntStopTheReply'), 'stopBackground', { messageId, id })
// A message of mine sent again with other words, or shown in another of its versions; one gone for good, with its
// thread (src/shared/message-rights.ts says who may).
export const editMessage = async (messageId: string, text: string): Promise<void> => {
  await call('editMessage', { messageId, text })
}
export const showVersion = (messageId: string, n: number): Promise<void> => fire(L('ui.store.iCouldntSwitchVersions'), 'showVersion', { messageId, n })
export const deleteMessage = (messageId: string): Promise<void> => fire(L('ui.store.iCouldntDeleteTheMessage'), 'deleteMessage', { messageId })
// Only the mark is in doubt. Keep the words, files and reactions already here,
// and give a change that arrived during the read precedence over it.
async function readArchive(id: string, rootId: string, current: () => boolean): Promise<boolean | undefined> {
  const read = historyClock
  const thread = await readHistory({ rootId }, current, true).catch(() => null)
  if (!thread || !current()) { return undefined }
  const root = asChanged(thread.messages, read).find(m => m.id === rootId && m.conversationId === id)
  const here = messageById(state, rootId, id)
  if (!root || !here) { return undefined }
  if (here.threadArchivedAt !== root.threadArchivedAt) {
    const { threadArchivedAt: _old, ...message } = here
    apply({ type: 'message_changed', message: root.threadArchivedAt === undefined ? message : { ...message, threadArchivedAt: root.threadArchivedAt } })
  }
  return root.threadArchivedAt !== undefined
}

// A thread set aside: one line in the conversation, until something new is said in it.
export const archiveThread = async (rootId: string, archived: boolean): Promise<void> => {
  const id = messageById(state, rootId)?.conversationId
  if (id === undefined) { return }
  const revision = conversationRevision(id)
  const current = () => !state.coreDown && window.tucano.isSignedOut?.() !== true && revision === conversationRevision(id) && !!messageById(state, rootId, id)
  if (!current()) { return }
  try {
    await call('archiveThread', { rootId, archived })
  } catch (e) {
    if (!current()) { return }
    if (lostOrRefused(e) === 'refused') {
      toast(e instanceof Error && e.message ? e.message : L('ui.store.tryAgain'))
      return
    }
    const confirmed = await readArchive(id, rootId, current)
    if (!current()) { return }
    if (confirmed !== archived) {
      toast(L('ui.store.threadUnconfirmed'))
      return
    }
  }
  if (!archived || !current()) { return }
  if (state.panel?.kind === 'thread' && state.panel.id === rootId) { closeBesideLater(() => { openPanel(null) }) }
  toast(L('ui.store.threadArchived'), { label: L('ui.store.undo'), run: () => { if (current()) { void archiveThread(rootId, false) } } })
}
export const cancelRequest = (id: string): Promise<void> => fire(L('ui.delegationActions.couldNotCancel'), 'cancelRequest', { id })
export const retryRun = (messageId: string, note?: string): void =>
  void fire(L('ui.store.iCouldntTryAgain'), 'retryRun', { messageId, ...(note ? { note } : {}) })
export const continueRun = (messageId: string): void => void fire(L('ui.store.iCouldntContinueTheReply'), 'continueRun', { messageId })
// The note where a piece of work stopped on its brakes (message.stop): the work goes on from there.
export const continueJob = (messageId: string): void => void fire(L('ui.store.iCouldntContinueTheWork'), 'continueJob', { messageId })

// A mini-app's call (components/MiniApp.tsx): what the tool returned, or why not, in words.
export const miniAppCall = async (appId: string, name: string, args: Record<string, unknown>, confirmed = false): Promise<MiniAppCallResult> => {
  try {
    return await call('miniAppCall', { appId, name, args, confirmed })
  } catch (e) {
    return { ok: false, error: e instanceof Error && e.message ? e.message : L('ui.store.tryAgain') }
  }
}

// In my sidebar, or out of it.
// What a mini-app keeps of its own (core/mini-apps.ts dataMiniApp), and the pages that hear its changes.
export const miniAppData = async (appId: string, op: MiniAppDataOp): Promise<MiniAppCallResult> => {
  try {
    return await call('miniAppData', { appId, op })
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) }
  }
}
const miniAppDataListeners = new Set<(appId: string, change: MiniAppDataChange) => void>()
export const onMiniAppData = (fn: (appId: string, change: MiniAppDataChange) => void): (() => void) => {
  miniAppDataListeners.add(fn)
  return () => void miniAppDataListeners.delete(fn)
}

export const pinMiniApp = (id: string, pinned: boolean): void => {
  const mark = (on: boolean): void => set((s) => ({ ...s, miniApps: s.miniApps.map((a) => (a.id === id ? { ...a, pinned: on } : a)) }))
  mark(pinned)
  call('pinMiniApp', { id, pinned }).catch((e: unknown) => {
    mark(!pinned)
    if (!state.coreDown) toast(`${L('ui.miniApp.couldntPin')} ${e instanceof Error && e.message ? e.message : L('ui.store.tryAgain')}`)
  })
}

// Returns whether the core acknowledged the decision: the card keeps its controls disabled until it
// hears one, and when it doesn't hear one it says so instead of pretending the call went through.
export const decideApproval = async (id: string, decision: 'approved' | 'refused', reason?: string, always?: boolean, askEach?: boolean, texts?: Record<string, string>): Promise<boolean> => {
  try {
    await call('decideApproval', { id, decision, reason, always, ...(askEach ? { askEach } : {}), ...(texts ? { texts } : {}) })
    return true
  } catch (e) {
    if (!state.coreDown) toast(`${decision === 'approved' ? L('ui.store.iCouldntApproveIt') : L('ui.store.iCouldntRefuseIt')} ${e instanceof Error && e.message ? e.message : L('ui.store.tryAgain')}`)
    return false
  }
}

const memoryFailed = (): string => L('ui.store.iCouldntSaveTheMemory')
async function saveMemory(request: Promise<void>): Promise<boolean> {
  try {
    await request
    return true
  } catch (e) {
    if (!state.coreDown) toast(`${memoryFailed()} ${e instanceof Error && e.message ? e.message : L('ui.store.tryAgain')}`)
    return false
  }
}
export const addMemory = (scope: MemoryScope, text: string): Promise<boolean> => saveMemory(addMemoryOnce(scope, text))
export const editMemory = (id: string, text: string): Promise<boolean> => saveMemory(call('editMemory', { id, text }))
export const confirmMemory = (id: string): void => void fire(memoryFailed(), 'confirmMemory', { id })
export const decideMemory = (id: string, accept: boolean): void => void fire(memoryFailed(), 'decideMemory', { id, accept })
export const forgetMemory = (id: string, reason?: string): void => void fire(L('ui.store.iCouldntForgetTheMemory'), 'forgetMemory', { id, reason })
export const purgeMemory = (id: string): void => void fire(L('ui.store.iCouldntDeleteTheMemory'), 'purgeMemory', { id })
export const editSummary = (conversationId: string, text: string): void => void fire(L('ui.store.iCouldntSaveTheSummary'), 'editSummary', { conversationId, text })
export const summarizeNow = (conversationId: string): void => void fire(L('ui.store.iCouldntSummarizeTheConversation'), 'summarizeNow', { conversationId })
export const editThreadSummary = (rootId: string, text: string, expectedAt?: number): Promise<void> =>
  fire(L('ui.store.iCouldntSaveTheSummary'), 'editThreadSummary', { rootId, text, ...(onPostgres() ? { expectedAt: expectedAt ?? 0 } : {}) })
export const summarizeThreadNow = (rootId: string): Promise<void> => fire(L('ui.store.iCouldntSummarizeTheThread'), 'summarizeThreadNow', { rootId })

// Saves one field of a stored agent without touching the rest of its page.
export function patchAgent(agentId: string, patch: Partial<Agent>): void {
  const agent = agentById(state, agentId)
  if (!agent) return
  const channelIds = state.conversations.filter((c) => c.kind === 'channel' && c.members.includes(agentId)).map((c) => c.id)
  void fire(L('ui.store.iCouldntSaveTheAgent'), 'saveAgent', { agent: { ...agent, ...patch }, channelIds })
}

export const localPath = (messageId: string, path: string): Promise<LocalInfo | null> => call('localPath', { messageId, path })
// The browser and Electron both use the signed-in server page. The server checks
// that the person can still read the message on every download.
export const canSaveArtifact = (): boolean => windowless()
export const saveLabel = (): string => L('ui.store.download')
export const saveArtifact = (a: Pick<Artifact, 'id' | 'name'>): void => {
  if (!canSaveArtifact()) return
  const link = document.createElement('a')
  link.href = `${artifactUrl(a)}?download=1`
  link.download = a.name
  link.click()
}
export const openLocal = (messageId: string, path: string, how: 'open' | 'reveal'): void => void call('openLocal', { messageId, path, how })
// A file, a service or a browser opened from a thread takes the thread's place beside the conversation;
// what it covered is kept, so closing it goes back there instead of closing everything.
export const openPanel = (panel: Panel | null): void =>
  set((s) => ({
    ...s,
    panel,
    panelWide: panel ? s.panelWide : false,
    panelUnder: panel && panel.kind !== 'thread' ? (s.panel?.kind === 'thread' ? s.panel : s.panel && s.panelUnder) : null
  }))
// The panel's close: back to the thread under it, if there is one.
export const closePanel = (): void => {
  const under = getState().panelUnder
  if (under) set((s) => ({ ...s, panel: { ...under, quiet: undefined }, panelUnder: null }))
  else openPanel(null)
}
// The panel over the whole page, or back beside the conversation. Closing it always brings the conversation back.
export const widenPanel = (wide: boolean): void => set((s) => ({ ...s, panelWide: wide && !!s.panel }))
export const openThread = (messageId: string, focus?: string): void => {
  // Keep a panel opened from a folded DM alive with its draft, even if a new reply restores the thread.
  const previous = state.panel
  const alreadyOpen = previous?.kind === 'thread' && previous.id === messageId && previous.fromArchive === true
  const fromArchive = alreadyOpen || messageById(state, messageId)?.threadArchivedAt !== undefined
  openPanel({ kind: 'thread', id: messageId, ...(fromArchive && { fromArchive: true }), ...(focus && { focus, token: Date.now() }) })
}
export const openWork = (job: string, at?: WorkPlace): void => openPanel({ kind: 'work', job, ...(at ? { at } : {}), token: Date.now() })
// I've seen this thread up to now (it's open, or was just closed).
export const seeThread = (rootId: string): void =>
  set((s) => {
    const threadSeen = { ...s.threadSeen, [rootId]: Date.now() }
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify(threadSeen))
    } catch {}
    return { ...s, threadSeen }
  })
// `artifact`: an image an agent sent, which can be saved from there.
export type LightboxItem = { url: string; title: string; video?: boolean; artifact?: Pick<Artifact, 'id' | 'name'> }
export const openLightbox = (items: LightboxItem[], index: number): void => set((s) => ({ ...s, lightbox: { items, index } }))
export const closeLightbox = (): void => set((s) => ({ ...s, lightbox: null }))
export const moveLightbox = (by: number): void =>
  set((s) => (s.lightbox ? { ...s, lightbox: { ...s.lightbox, index: (s.lightbox.index + by + s.lightbox.items.length) % s.lightbox.items.length } } : s))
// A new channel's window asked for again, with it open, is the one that is there: what waits for its answer knows it by that.
export const openDialog = (dialog: Dialog | null): void =>
  set((s) => (dialog?.kind === 'new-channel' && s.dialog?.kind === 'new-channel' ? s : { ...s, dialog, dialogAsks: s.dialogAsks + 1, navOpen: dialog ? false : s.navOpen }))
export const setTab = (page: string, tab: string): void => set((s) => ({ ...s, tabs: { ...s.tabs, [page]: tab } }))
export const computerAction = (agentId: string, action: 'start' | 'restart' | 'erase' | 'open_folder' | 'refresh'): void =>
  void fire(L('ui.store.iCouldntActOnTheAgentsComputer'), 'computerAction', { agentId, action })
export const stopService = (agentId: string, name: string): void => void fire(L('ui.store.iCouldntStopTheService'), 'stopService', { agentId, name })
// `whose`: my own profile of the agent's browser, or the team's (browserWhose says which a view is). Left out: the team's.
export const browserAction = (agentId: string, action: 'show' | 'hide' | 'clear', whose: 'mine' | 'team' = 'team'): void =>
  void fire(L('ui.store.iCouldntActOnTheAgentsBrowser'), 'browserAction', { agentId, action, whose })
// Where the agents' browsers are signed in, as I may read it; and signing out: one site, one agent's profile, or all of mine.
export const browserSessions = (): Promise<BrowserSessions> => call('browserSessions')
export const browserSignOut = (p: { agentId?: string; site?: string; team?: boolean } = {}): Promise<void> => call('browserSignOut', p)
// The Cofre (src/core/vault.ts): keys by name, never their values.
export const vaultKeys = (): Promise<VaultKey[]> => call('vaultKeys')
export const vaultUses = (): Promise<VaultUse[]> => call('vaultUses')
export const saveVaultKey = (key: VaultKeyInput): Promise<VaultKey> => call('saveVaultKey', { key })
export const removeVaultKey = (id: string): Promise<void> => call('removeVaultKey', { id })
export const setVaultKeyAgent = (id: string, agentId: string, on: boolean): Promise<VaultKey> => call('setVaultKeyAgent', { id, agentId, on })
export const importVaultKeys = (lines: EnvPair[], replace: string[], mine?: boolean): Promise<{ saved: number }> => call('importVaultKeys', { lines, replace, ...(mine ? { mine } : {}) })
// Its site logins: sites and usernames, never a password.
export const vaultLogins = (): Promise<VaultLogin[]> => call('vaultLogins')
export const saveVaultLogin = (login: VaultLoginInput): Promise<VaultLogin> => call('saveVaultLogin', { login })
export const removeVaultLogin = (id: string): Promise<void> => call('removeVaultLogin', { id })
export const setVaultLoginAgent = (id: string, agentId: string, on: boolean): Promise<VaultLogin> => call('setVaultLoginAgent', { id, agentId, on })
// request_key's card in the chat: the key or the login pasted, or one in the Cofre given to the agent.
export const answerKeyRequest = (answer: KeyRequestAnswer): Promise<void> => call('answerKeyRequest', { answer })
// Tucano as a server: the page is in a browser and the agent's has no window, so I
// drive it from its picture in the panel.
export const accountEnabled = (): boolean => !onPostgres() && windowless() && (window as { __TUCANO_ACCOUNT__?: boolean }).__TUCANO_ACCOUNT__ !== false
export const windowless = (): boolean => typeof window !== 'undefined' && !!(window as { __TUCANO_WEB__?: boolean }).__TUCANO_WEB__ // no window: a page rendered to text (tests)
// A page an agent serves, as this browser reaches it: on a server, at the server's
// address (it passes running services through on a private network).
// A page an agent serves on the server's loopback, from here. Behind https it has an address of its
// own, reached through this server (src/server/preview.ts); on a private address, the same port there.
export const reachable = (url: string): string => {
  if (!windowless()) return url
  const m = /^http:\/\/127\.0\.0\.1:(\d+)(.*)$/.exec(url)
  if (!m) return url
  return location.protocol === 'https:' ? `${location.origin}/preview/${m[1]}${m[2] || '/'}` : `http://${location.hostname}:${m[1]}${m[2]}`
}
export const browserInput = (agentId: string, input: BrowserInput, whose: 'mine' | 'team' = 'team'): void => void call('browserInput', { agentId, input, whose }).catch(() => {})
// In a browser (Tucano as a server) the page opens it itself: the server has no screen.
export const openExternal = (url: string): void =>
  (window as { __TUCANO_WEB__?: boolean }).__TUCANO_WEB__ ? void window.open(url, '_blank', 'noopener') : void fire(L('ui.store.iCouldntOpenTheLink'), 'openExternal', { url })

// `clientId`: a new routine's own id, the same when the form sends it again after a lost answer (Routines.tsx).
export const saveRoutine = (routine: RoutineInput, clientId?: string): Promise<Routine> => call('saveRoutine', { routine, ...(clientId === undefined ? {} : { clientId }) })
// What a save made is here before the list is read again, for the form that stays open on it (Routines.tsx). A read asked
// for earlier may come without it: this one takes its place.
export const keepRoutine = (saved: Routine): void => {
  if (!onPostgres() || !serves('listRoutines') || state.routines.some((r) => r.id === saved.id)) {
    return
  }
  set((s) => ({ ...s, routines: [...s.routines, saved] }))
  void readRoutines()
}
export const setBrowserProxy = (p: { address?: string | null; when?: 'blocked' | 'always' }): Promise<{ ip?: string; country?: string }> => call('setBrowserProxy', p)
export const setJevKey = (key: string | null): Promise<void> => call('setJevKey', { key })
// An address in OpenAI's format the agents run on with no harness: tried (what it lists), then saved.
export const probeEndpoint = (baseUrl: string, key?: string): Promise<{ models: string[]; error?: string }> => call('probeEndpoint', { baseUrl, ...(key ? { key } : {}) })
export const setEndpoint = (baseUrl: string, models: string[], key?: string | null): Promise<void> => call('setEndpoint', { baseUrl, models, ...(key !== undefined ? { key } : {}) })
export const setClassifierKey = (id: string, key: string | null): Promise<void> => call('setClassifierKey', { id, key })
export const engineModels = (engine: EngineId): Promise<{ models: string[]; labels?: Record<string, { label: string; hint?: string }>; error?: string }> => call('engineModels', { engine })
export const testEngine = (model: string): Promise<{ ok: boolean; message: string; seconds?: number }> => call('testEngine', { model })
// `clientId`: a new skill's own id, the same when the same one is sent again after its answer was lost (SkillForm.tsx).
export const saveSkill = (skill: SkillInput, expectedAt?: number, clientId?: string): Promise<Skill> => call('saveSkill', { skill, ...(expectedAt === undefined ? {} : { expectedAt }), ...(clientId === undefined ? {} : { clientId }) })
// What a save answered shows before the list is read again (syncSkills), never over a newer one.
export const keepSkill = (saved: Skill): void => {
  set((s) => ({ ...s, skills: s.skills.map((k) => (k.id === saved.id && k.updatedAt < saved.updatedAt ? saved : k)) }))
}
export const localSkills = (): Promise<LocalSkill[]> => call('localSkills')
export const importSkill = (name: string, data: string): Promise<Skill> => call('importSkill', { name, data })
// Several at once, for the same agents: what couldn't come says why.
export const linkSkills = (sources: string[], agents: string[]): Promise<{ linked: number; failed: { source: string; error: string }[] }> => call('linkSkills', { sources, agents })
export const linkSkill = (source: string, agents: string[] = []): Promise<Skill> => call('linkSkill', { source, agents })
export const decideSkill = (id: string, approve: boolean): void =>
  void fire(approve ? L('ui.store.iCouldntApproveTheSkill') : L('ui.store.iCouldntRefuseTheSkill'), 'decideSkill', { id, approve })
export const restoreSkill = (skillId: string, versionId: number, expectedAt?: number): void => void fire(L('ui.store.iCouldntRestoreTheVersion'), 'restoreSkill', { skillId, versionId, ...(expectedAt === undefined ? {} : { expectedAt }) })
export const archiveSkill = (id: string, archived: boolean, expectedAt?: number): void =>
  void fire(archived ? L('ui.store.iCouldntArchiveTheSkill') : L('ui.store.iCouldntBringTheSkillBack'), 'archiveSkill', { id, archived, ...(expectedAt === undefined ? {} : { expectedAt }) })
export function selectSkills(ids: ReadonlySet<string>): void {
  if (!amAdmin(state) || state.skillArchive) return
  const selectedSkills = new Set(state.skills.filter((k) => k.state === 'active' && ids.has(k.id)).map((k) => k.id))
  set((s) => ({ ...s, selectedSkills }))
}

// The dialog and the batch outlive SkillsPage. A replacement snapshot, on
// the other hand, must never inherit a previous viewer's work or results.
export async function archiveSkills(confirm: (count: number) => Promise<boolean>): Promise<void> {
  const ids = state.selectedSkills
  if (!amAdmin(state) || !ids.size || state.skillArchive) return
  const current = (): boolean => state.skillArchive?.ids === ids
  set((s) => ({ ...s, skillArchive: { ids, phase: 'confirming' } }))
  try {
    if (!await confirm(ids.size) || !current() || !amAdmin(state)) return
    set((s) => ({ ...s, skillArchive: { ids, phase: 'archiving' } }))
    if (onPostgres()) {
      await skillsSettled()
    }
    const result = await archiveSelectedSkills(
      ids,
      () => current() && amAdmin(state) ? state : { skills: [], selectedSkills: new Set<string>() },
      (id) => {
        // On PostgreSQL the server takes a change only over the version this page has.
        const expectedAt = onPostgres() ? state.skills.find((k) => k.id === id)?.updatedAt : undefined
        const sent = callWithTimeout(15_000, 'archiveSkill', { id, archived: true, ...(expectedAt === undefined ? {} : { expectedAt }) })
        return onPostgres() ? thenSettled(sent) : sent
      },
      // There the page hears only that skills changed: what was archived is read before it is counted.
      async () => {
        if (!onPostgres()) return
        const skills = await callWithTimeout(15_000, 'listSkills').catch(() => undefined)
        if (skills && current()) set((s) => ({ ...s, skills }))
      }
    )
    if (!current() || !amAdmin(state)) return
    set((s) => ({ ...s, selectedSkills: result.failed }))
    toast(L('ui.skills.archiveResult', {
      archived: result.archived, failed: result.failed.size, skipped: result.skipped, unconfirmed: result.unconfirmed
    }).trim())
  } finally {
    if (current()) set((s) => ({ ...s, skillArchive: null }))
  }
}
export const removeSkill = (id: string, expectedAt?: number): void => void fire(L('ui.store.iCouldntRemoveTheSkill'), 'removeSkill', { id, ...(expectedAt === undefined ? {} : { expectedAt }) })
export const skillVersions = (skillId: string): Promise<SkillVersion[]> => call('skillVersions', { skillId })
export const checkTrigger = (trigger: Trigger): Promise<string> => call('checkTrigger', { trigger })
export const setTelegramToken = (token: string | null): Promise<void> => call('setTelegramToken', { token })
export const unpairTelegram = (): void => void fire(L('ui.store.iCouldntDisconnectTelegram'), 'unpairTelegram')
export const exportTeam = (): Promise<string> => call('exportTeam')
export const importTeam = (text: string): Promise<string> => call('importTeam', { text })
// What a store item would become here, as the core works it out: its review shows that, and nothing is made.
export const reviewFromStore = (item: string): Promise<StoreReview> => call('reviewFromStore', { item, version: storeItem(item)?.version ?? 0 })
// A store item, made here after its review (handles: a team's, the agents to bring; routinesOn: its switch).
export const addFromStore = (item: string, handles?: string[], routinesOn = false): Promise<StoreAdded> => call('addFromStore', { item, version: storeItem(item)?.version ?? 0, ...(handles ? { handles } : {}), ...(routinesOn ? { routinesOn } : {}) })
export const importAgents = (p: { path?: string; data?: string }): Promise<string> => call('importAgents', p)
export const hermesPreview = (path?: string): Promise<HermesPreview> => call('hermesPreview', { path })
export const importHermes = (path: string, profiles: string[]): Promise<string> => call('importHermes', { path, profiles })
export const loadReport = (week?: number): Promise<Report> => call('report', { week })
export const loadUsage = (): Promise<UsageReport> => call('usage')
export const loadExecutions = (q: ExecutionQuery): Promise<ExecutionPage> => call('executions', q)
export const loadExecutionSteps = (messageId: string): Promise<ExecutionStep[]> => call('executionSteps', { messageId })
// Settings › Connections › Traces (admins).
export const loadTraces = (): Promise<TracesView> => call('traces')
export const saveTraces = (p: { on: boolean; endpoint: string; text?: boolean; headers?: string | null }): Promise<TracesView> => call('setTraces', p)
export const testTraces = (p: { endpoint: string; headers?: string }): Promise<TracesTest> => call('testTraces', p)
export const removeRoutine = (id: string): void => void fire(L('ui.store.iCouldntRemoveTheRoutine'), 'removeRoutine', { id })
// People: who I am, who comes in (admins), who covers for me.
export const setMyName = (name: string, about?: string): Promise<void> => call('setMyName', { name, ...(about !== undefined ? { about } : {}) })
// My own picture, beside my name wherever I show; none takes it off (the initials come back).
export const setMyPicture = (picture?: string): Promise<void> => call('setMyPicture', picture ? { picture } : {})
export const doneNaming = (): void => set((s) => ({ ...s, needsName: false }))
export const setDelegation = (to: string | null, until?: number): Promise<void> => call('setDelegation', { to, ...(until ? { until } : {}) })
// An invite: its role, what the person does, their name (the invite's page fills it in), whom it brings back,
// and what they will see. The link carries the code; the engine keeps only what proves it.
export const createInvite = (p: { role: 'admin' | 'member'; about?: string; name?: string; email?: string; restore?: string; access?: PersonAccess }): Promise<{ code: string; expiresAt: number }> =>
  call('createInvite', { role: p.role, ...(p.email ? { email: p.email } : {}), about: p.about ?? '', ...(p.name?.trim() ? { name: p.name.trim() } : {}), ...(p.restore ? { restore: p.restore } : {}), ...(p.access ? { access: p.access } : {}) })
export const setPersonAccess = (id: string, access: PersonAccess): Promise<void> => call('setPersonAccess', { id, access })
export const stepOutput = (messageId: string, stepId: string): Promise<{ text: string }> => call('stepOutput', { messageId, stepId })
export const setPersonEmail = (id: string, email: string): Promise<void> => call('setPersonEmail', { id, email })
export const answerMyEmail = (mine: boolean): Promise<void> => call('answerMyEmail', { mine })
export const revokeInvite = (id: string): Promise<void> => call('revokeInvite', { id })
// Another link for an invite not used yet: the old one stops working. Its id changes (the new code's).
export const renewInvite = (id: string): Promise<{ id: string; code: string; expiresAt: number }> => call('renewInvite', { id })
export const listInvites = (): Promise<Invite[]> => call('listInvites')
// "<Nome> entrou no time" dismissed (inbox.joined).
export async function joinedNoticeSeen(personId: string): Promise<void> {
  if (!onPostgres()) return call('joinedNoticeSeen', { personId })
  if (!serves('joinedNoticeSeen', 'inbox')) return
  const opening = historyOpening
  const shown = state.inbox.joined?.find(j => j.personId === personId)
  try {
    await call('joinedNoticeSeen', { personId })
  } catch (error) {
    if (opening !== historyOpening) return
    refreshInbox('joined')
    throw error
  }
  // Remove just this arrival, even if the person left and joined again during the call.
  if (opening !== historyOpening || !shown) return
  set(s => ({ ...s, inbox: { ...s.inbox, joined: s.inbox.joined?.filter(j => j.personId !== personId || j.at !== shown.at) } }))
}
// These messages "For you" are read, on every device of mine. They leave the page once the server has it.
async function noticesRead(asked: Params<'readNotices'>, isRead: (n: InboxNotice) => boolean): Promise<void> {
  if (!serves('readNotices', 'inbox')) {
    return
  }
  const opening = historyOpening
  await call('readNotices', asked)
  if (opening !== historyOpening) {
    return
  }
  set((s) => (s.inbox.notices === undefined ? s : { ...s, inbox: { ...s.inbox, notices: s.inbox.notices.filter((n) => !isRead(n)) } }))
}
export async function readNotices(ids: string[]): Promise<void> {
  const read = new Set(ids)
  await noticesRead({ ids }, (n) => read.has(n.id))
}
// All that is in a thread, the older ones the page doesn't list too.
export async function readThreadNotices(threadId: string): Promise<void> {
  await noticesRead({ threadId }, (n) => n.threadId === threadId || n.id === threadId)
}
// A limit on AI use that is near, dismissed by me alone. It leaves the page once the server has it.
export async function dismissAiLimit({ id, limit, of }: InboxLimit): Promise<void> {
  const opening = historyOpening
  await call('dismissAiLimit', { ...(id === undefined ? {} : { id }), limit, of })
  if (opening !== historyOpening) {
    return
  }
  set((s) => (s.inbox.limits === undefined ? s : { ...s, inbox: { ...s.inbox, limits: s.inbox.limits.filter((l) => l.of !== of || l.id !== id || l.limit !== limit) } }))
}
// The same of the room for files that is nearly full.
export async function dismissRoomNear({ since }: InboxFileRoom): Promise<void> {
  const opening = historyOpening
  await call('dismissAttachmentRoom', { since })
  if (opening !== historyOpening) {
    return
  }
  set((s) => (s.inbox.fileRoom?.since === since ? { ...s, inbox: { ...s.inbox, fileRoom: undefined } } : s))
}
// Who may invite here: an admin, on a server (a desktop alone has no one to invite in).
export const canInvite = (s: Pick<State, 'people' | 'you'>): boolean => windowless() && amAdmin(s) && serves('createInvite', 'listInvites')
// The invites, for an admin, read again whenever one is made, taken back, renewed or used ('invites'
// events). Null until read; always empty for anyone else, and while `on` is false (nothing asked).
export function useInvites(on = true): Invite[] | null {
  const admin = useStore(amAdmin) && on && serves('listInvites')
  const rev = useStore((s) => s.invitesRev)
  const [invites, setInvites] = useState<Invite[] | null>(null)
  useEffect(() => {
    if (!admin) return void setInvites([])
    let live = true
    void listInvites().then(
      (list) => live && setInvites(list),
      () => live && setInvites([])
    )
    return () => {
      live = false
    }
  }, [admin, rev])
  return invites
}
// The invites still waiting for someone: not used, not past their week; the oldest first.
export const pendingInvites = (list: Invite[] | null, now = Date.now()): Invite[] => (list ?? []).filter((i) => !i.usedAt && i.expiresAt > now).sort((a, b) => a.createdAt - b.createdAt)
// Whom an invite is for, in a word: the name written on it, else what they do.
export const inviteFor = (i: Pick<Invite, 'name' | 'about'>): string => i.name?.trim() || i.about.trim()
export const removedPeople = (): Promise<(Person & { removedAt: number })[]> => call('removedPeople', {})
export const removePerson = (id: string): Promise<void> => call('removePerson', { id })
export const myDevices = (): Promise<Device[]> => call('myDevices')
export const removeDevice = (id: string): Promise<void> => call('removeDevice', { id })
// Harnesses over MCP (Configurações › Harnesses).
export const harnessKeys = (): Promise<HarnessKey[]> => call('harnessKeys')
export const createHarnessKey = (name: string, level: HarnessLevel): Promise<{ key: string; harness: HarnessKey }> => call('createHarnessKey', { name, level })
export const removeHarnessKey = (id: string): Promise<void> => call('removeHarnessKey', { id })
export const mcpInfo = (): Promise<McpInfo> => call('mcpInfo')
export const connectHarness = (harness: Connectable, replace?: boolean): Promise<HarnessConnect> => call('connectHarness', { harness, ...(replace ? { replace } : {}) })
export const harnessNoticeSeen = (): Promise<void> => call('harnessNoticeSeen')
export const setRole = (id: string, role: 'admin' | 'member'): Promise<void> => call('setRole', { id, role })
export const purgePerson = (id: string): Promise<void> => call('purgePerson', { id })
export const loadActivity = (f: { personId?: string; kind?: string; before?: number }): Promise<ActivityEntry[]> => call('activity', f)
export const answerQuestion = (id: string, text: string): Promise<void> => call('answerQuestion', { id, text })
export const confirmQuestion = (id: string, ok: boolean): void => void fire(L('ui.store.iCouldntAnswer'), 'confirmQuestion', { id, ok })
export const watchRoutine = (id: string, on: boolean): void => void fire(L('ui.store.iCouldntChangeTheNotice'), 'watchRoutine', { id, on })
// The link an invite's code makes: this page's address (a server's) with ?invite=.
export const inviteLink = (code: string): string => invitePageLink(`${window.location.origin}${folderOf(window.location.pathname)}`, code)
export const runRoutine = (id: string): void => void fire(L('ui.store.iCouldntRunTheRoutine'), 'runRoutine', { id })
// "Receber de fora" on a routine started by a call: its address on the internet (src/core/hooks-outside.ts).
export const routineOutside = (id: string, on: boolean, service?: HookService): Promise<RoutineRow> => call('routineOutside', { id, on, ...(service ? { service } : {}) })
export const routineNewAddress = (id: string): Promise<RoutineRow> => call('routineNewAddress', { id })
export const routineHookSecret = (id: string, check: HookCheck | null, secret?: string): Promise<{ secret?: string; routine: RoutineRow }> => call('routineHookSecret', { id, check, ...(secret ? { secret } : {}) })
export const routineCalls = (id: string): Promise<RoutineCalls> => call('routineCalls', { id })
// A @handle from a name: "Lúcia M." → "luciam".
export const slug = (name: string): string =>
  name
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '')
    .slice(0, 32)

// The id of the DM with an agent, created if it doesn't exist yet, without opening it. The person asked for something
// else and never saw a conversation, so `lost` says what became of that when no answer comes.
export const dmWith = async (agentId: string, lost: string): Promise<string> => {
  try {
    return await call('openDm', { agentId })
  } catch (error) {
    throw error instanceof NoAnswer ? new NoAnswer(lost) : error
  }
}

// Opens the Mac's folder picker; resolves with why it couldn't be lent, if so.
export async function lendFolder(agentId: string): Promise<string | null> {
  const path = await window.tucano.pickFolder()
  if (!path) return null
  try {
    await call('lendFolder', { agentId, path })
    return null
  } catch (e) {
    return e instanceof Error ? e.message : String(e)
  }
}

export const folderAction = (agentId: string, name: string, action: 'read_only' | 'read_write' | 'return'): void =>
  void fire(L('ui.store.iCouldntChangeTheFolders'), 'folderAction', { agentId, name, action })
