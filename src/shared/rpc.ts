// The contract between the renderer and the core, carried over a MessagePort.
import type { RoutineRuns } from './routine-runs'
import type { TeamBoard, TeamCard, TeamCardComment, TeamCardInput, TeamCardWords, TeamColumn, TeamColumnInput } from './team-board'
import type { AiAccount, AiAudience, AiSignIn, PlanProvider } from './ai-accounts'
import type { AgentDraft } from './agent-draft'
import type { AgentFileExport, AgentFileImport, AgentFilePreview } from './agent-transfer'
import type { AgentMemoryList } from './agent-memories'
import type { AiChoice, AiOptions, AiSettings, KeyProvider } from './ai-providers'
import type { AgentEffort } from './effort'
import type { Arrival } from './arrival'
import type { FirstSetup } from './first-setup'
import type { Call, CallEnd, EnteredCall } from './calls'
import type { ConnectionApp, ConnectionAuth, ConnectionLevel, ConnectionTool, ConnectionsView, ConnectOutcome } from './connections'
import type { DestinationRules } from './destinations'
import type { ComputersView } from './computers'
import type { PushLevel } from './push'
import type { Answer } from './questions'
import type { ConfirmedEmail, MyEmail, PendingEmail } from './sign-in-email'
import type { CompanySignIn, MyCompanyAccount } from './company-sign-in'
import type { ChannelAnswers, MiniApp } from './types'
import type { WebSearchSettings } from './web-search'

// What a mini-app's call comes back as (src/core/mini-apps.ts callMiniApp).
export type MiniAppCallResult = { ok: true; result: unknown } | { ok: false; error: string; confirm?: true }
// What a page asks of its own data, and a change to it as open pages hear it (src/core/mini-apps.ts).
export type MiniAppDataOp = { op: 'list' } | { op: 'put'; id: string; value: unknown } | { op: 'remove'; id: string } | { op: 'summary'; text: string }
export type MiniAppDataChange = { op: 'put'; id: string; value: unknown; by?: string; at: number } | { op: 'remove'; id: string; at: number }
import type { HermesPreview } from './hermes-import'
import type { Lang } from './lang'
import type { AgentLook, AgentReplyView, AgentServiceState, BoardReplyProgress } from './agents'
import type { ThreadSummary, HookCheck, HookService, RoutineCalls, RoutineSources, ExecutionFilter, ExecutionPage, ExecutionStep, TracesTest, TracesView, MessageHit, Specialty } from './types'
import type { WikiChange, WikiGitSetup, WikiGitStatus, WikiGitTest, WikiHit, WikiPage, WikiImport, WikiPageInfo, WikiReview, WikiSource, WikiVersion, NodeInfo, NodeLogEntry } from './types'
import type { Doc, DocAnswer, DocEvent, DocFolder, DocHit, DocsTree, DocVersion, FolderAccess } from './docs'
import type { AppProvider, CatalogCategory, CatalogView, OwnAppGuide } from './connector-catalog'
import type { WhatsAppAccess, WhatsAppChat, WhatsAppNumber, WhatsAppNumberInput, WhatsAppSettings, WhatsAppState, WhatsAppTemplate } from './whatsapp'
import type { Connectable, HarnessConnect, HarnessKey, HarnessLevel, McpInfo } from './harness-keys'
import type { TucaLeave, Task, TaskInput, Os, Account, AccountEngine, ActivityEntry, Delegation, Device, Inbox, Agent, BrowserInput, BrowserSessions, Approval, Artifact, ImageUpload, FileUpload, BrowserView, ComputerInfo, Connector, ConnectorInput, ConnectorPatch, ConnectorScope, ConnectorTool, HarnessMcp, Conversation, EngineId, Invite, Memory, Person, PersonAccess, Role, MemoryScope, Message, Step, Routine, RoutineInput, Report, Settings, SetupState, LoginKey, LoginScreen, LocalSkill, Skill, SkillInput, SkillVersion, Trigger, UsageReport, LocalInfo, VoiceModelId, VoiceStatus, ProposalsResult, AgentApp } from './types'
import type { AccountState } from './account'
import type { AccessView, InviteMail, PendingInvite, Permission, RoleView } from './administration'
import type { PeopleAndRoles, Theme } from './people-view'
import type { PairingLink } from './servers'
import type { Skin } from './skins'
import type { SocialLinks } from './social'
import type { EffectiveAccess, TeamLosses, TeamView } from './teams'
import type { StoreAccount, StoreEntry, StoreLang, StorePublication, StoreSubmission } from './store-data'
import type { StoreAdded, StoreReview } from './store-plan'
import type { EnvPair, KeyRequestAnswer, VaultKey, VaultKeyInput, VaultLogin, VaultLoginInput, VaultUse } from './vault'

export interface Snapshot {
  storeCatalog?: StoreEntry[]
  webhookPort?: number
  defaultWorkspace?: boolean
  settings: Settings
  agents: Agent[]
  conversations: Conversation[]
  messages: Message[] // each conversation's latest, with their threads; older ones come with olderMessages
  // PostgreSQL: the calls in progress in what this person reads.
  calls?: Call[]
  since?: Record<string, number> // per conversation with older messages left: from when `messages` has it whole
  connectors: Connector[]
  approvals: Approval[]
  memories: Memory[]
  artifacts: Artifact[]
  miniApps?: MiniApp[] // the mini-apps this person sees (src/core/mini-apps.ts), with their own pins
  computers: ComputerInfo[]
  browsers: BrowserView[]
  routines: Routine[]
  skills: Skill[]
  platform: Os
  packaged: boolean // installed app, not `npm run dev` (opening at login only works there)
  isolatedComputers: boolean // agents can have an isolated Linux computer: Docker is there (not inside a server's container)
  demoServer?: { command: string; args: string[] } // the bundled demo connector, when available
  people: Person[] // everyone with access now (no keys)
  former?: Pick<Person, 'id' | 'name'>[] // those without access any more: their names, for what they wrote before (on PostgreSQL, only who appears in what this person reads)
  you: string // the person this connection is
  zone?: string // on a server: the time zone it has for me ('' none yet), for my window to correct (settings.timeZone)
  needsName?: boolean // a server's first access: the owner hasn't said their name yet (setMyName)
  inbox: Inbox // what waits on this person: approvals they can decide, questions to them
  delegations?: Delegation[] // work handed down the tree (src/shared/org.ts) that is open, or ended in the last day, in channels this person sees
  leaves?: TucaLeave[] // what this person let the Tuca do himself (src/core/tuca-leave.ts)
  // The installation keeps its data in PostgreSQL (src/server/postgres-chat.ts): only these methods answer, any
  // other is refused, and the app offers only what they serve. Unset: the SQLite core, where every method answers.
  postgres?: { methods: Method[]; timeZone?: string; summaryFloor?: number; agents?: AgentAccess; pendingDms?: string[]; boardReplies?: BoardReplyProgress[]; firstSetup?: FirstSetup; arrival?: Arrival; agentVoice?: true }
}

// On PostgreSQL (src/server/postgres-agents.ts): whether agents answer on this server, and whether this person may
// make and edit them (and read their instructions), as the database said when it was read.
export interface AgentAccess {
  service: AgentServiceState
  manage: boolean
}

// A model id is `<prefix>/<name>`; without a prefix the group names the harness alone.
export type ModelRefreshGroup = { engine: EngineId; prefix?: string; names: string[] }
export type ModelRefreshError = { engine: EngineId; message: string }
export type ModelRefreshResult = { added: ModelRefreshGroup[]; removed: ModelRefreshGroup[]; errors: ModelRefreshError[] }

// On PostgreSQL, omitting allAgents preserves the grant and null revokes it. A folder read back has no null level.
export type FolderAccessInput = Omit<FolderAccess, 'allAgents'> & { allAgents?: FolderAccess['allAgents'] | null }

export interface ChannelSummaryView {
  text: string
  updatedAt: number | null
  until: number | null
  coveredIds?: string[]
  canEdit: boolean
}

export interface Api {
  markRead(p: { conversationId: string }): void
  snapshot(): Snapshot
  olderMessages(p: { conversationId: string; before: number; through?: string }): { messages: Message[]; since: number } // a page from before `before` (or back to `through`, a message to show), with their threads; since: from when it's whole now, 0 once all of it is
  threadMessages(p: { rootId: string }): Message[] // a thread whole: the message that started it and its replies
  stepOutput(p: { messageId: string; stepId: string }): { text: string } // the whole of what a step got back (Step.outputMore), for whoever the reply was for and for admins
  runSteps(p: { ids: string[] }): Record<string, Step[]> // finished replies' steps whole, by message id, for those that came in brief (src/shared/run-brief.ts)
  artifactText(p: { id: string }): string | null // a text file an agent showed (Markdown, CSV, code), for the side panel
  // clientId: the page's own id for this send, up to 100 visible ASCII characters; asked again after a lost answer, the
  // same id writes nothing twice (src/core/postgres/message-receipts.ts). shareFiles: on PostgreSQL, send this
  // message's pictures and PDFs to the AI service of the agents it calls (src/shared/agent-files.ts); off unless asked, each message.
  // shareAnyFile, with it: every other file too, to the computer of each of them (docs/agent-computers.md)
  // searchWeb: those of them that may search the web may do it for this answer (docs/adr/0018-paginas-da-web.md); off
  // unless asked, each message, since what is on the conversation may then be in the words that go out.
  sendMessage(p: { conversationId: string; text: string; images?: ImageUpload[]; files?: FileUpload[]; threadId?: string; mode?: 'steer'; steerTo?: string; clientId?: string; shareFiles?: boolean; shareAnyFile?: boolean; sharePersonalDocs?: boolean; searchWeb?: boolean }): void // threadId: a reply in the thread that message started; mode 'steer': from a running reply's own pill, for that reply (steerTo), not a prompt
  // PostgreSQL: a reaction of mine on a message, there or not from now on (src/shared/reactions.ts).
  react: (p: { messageId: string; emoji: string; on: boolean }) => void
  // PostgreSQL, with calls set up: starts a call in a conversation, or enters the one there is.
  startCall: (p: { conversationId: string }) => EnteredCall
  // Only this call: when it is over, no other starts.
  joinCall: (p: { callId: string }) => EnteredCall
  leaveCall: (p: { callId: string; entry: string }) => void
  // The other person of a conversation between two is calling me.
  declineCall: (p: { callId: string }) => void
  typing(p: { conversationId: string; threadId?: string; opened?: boolean }): void // the person is writing there (or just opened it): what will answer gets ready; on PostgreSQL, the others who read it see so
  stopRun(p: { messageId: string }): void
  // On PostgreSQL both change my message where it is, for everyone: new words, or none and no files (src/server/postgres-message-edits.ts).
  editMessage(p: { messageId: string; text: string }): void // my own message, sent again with other words: whoever it calls answers them, and what followed the old ones stays in the version they were
  showVersion(p: { messageId: string; n: number }): void // which version of my edited message the conversation goes on from, with what followed it there
  deleteMessage(p: { messageId: string }): void // a message for good, with its whole thread and its files (src/shared/message-rights.ts says who may)
  archiveThread(p: { rootId: string; archived: boolean }): void // a thread set aside, for everyone who reads the conversation; something new said in it brings it back
  cancelRequest(p: { id: string }): void // whoever asked for a request (or an admin) stops it, and what it set off
  retryRun(p: { messageId: string; note?: string }): void // note: a direction for the new try
  continueRun(p: { messageId: string }): void // a reply paused at its budget goes on
  continueJob(p: { messageId: string }): void // the note where a job stopped on its brakes: its work goes on (src/core/jobs.ts)
  setAgentModels(p: { agentIds: string[]; modelId: string }): number
  saveAgent(p: { agent: Agent; channelIds: string[] }): void
  // label: the name as it was typed (the #slug comes from it, made free when taken); people: a closed channel,
  // read only by them and by whoever makes it; agentIds: the agents it starts with.
  createChannel(p: { name: string; threads?: boolean; label?: string; topic?: string; people?: string[]; agentIds?: string[] }): string
  renameChannel(p: { id: string; name: string; label?: string; topic?: string; threads?: boolean }): void // throws a message when the name is taken
  // Who reads a channel. `people`: exactly these (its keeper always stays), which closes it; null opens it to everyone,
  // while no one else was ever in it. Or who comes in (`add`) and who goes out (`remove`) of a closed one, over whoever
  // is in it by then. One way or the other, never both.
  setChannelPeople(p: { id: string; people?: string[] | null; add?: string[]; remove?: string[] }): void
  leaveChannel(p: { id: string; to?: string }): void // out of a closed channel; its keeper names who looks after it next (`to`); its only person sets it aside instead
  passChannel(p: { id: string; to: string }): void // a closed channel's keeper hands it to another of its people
  restoreChannel(p: { id: string }): void // a channel set aside comes back, with its routines as they were
  openPair(p: { personId: string }): string // my conversation with this person, made when there is none: only the two of us read it
  setAgentOwner(p: { id: string; owner: string }): void // who looks after an agent (its approvals are theirs): any person who sees it
  archiveAgent(p: { id: string; archived: boolean }): void
  // Making an agent a specialist (src/core/specialty.ts): the topics suggested for a subject, then the study
  // itself (topics and links the person chose), stopping it, and keeping it going once a week.
  suggestSpecialtyTopics(p: { area: string; role?: string; instructions?: string }): Promise<string[]>
  draftAgentFromJob(p: { job: string }): Promise<{ name: string; role: string; area: string; topics: string[] }> // the new-agent screen: who it'd be and what it'd study, from what it's going to do
  specializeAgent(p: { id: string; area: string; topics: string[]; sources: string[] }): Specialty
  addToSpecialty(p: { id: string; text: string }): Specialty // one more thing to study, now or after: a link to read, or a topic
  addFileToSpecialty(p: { id: string; name: string; data: string }): Promise<Specialty> // a file to study (PDF, Word, a spreadsheet, text), base64
  stopSpecialty(p: { id: string }): void
  setSpecialtyWeekly(p: { id: string; weekly: boolean }): void // out of the sidebar, its replies stopped and routines off; back with archived: false
  deleteAgent(p: { id: string }): void // an archived agent, for good: its messages stay under its name, struck out; the rest goes
  setTopic(p: { id: string; topic: string }): void
  // The agents fixed there: who comes in (`add`) and who goes out (`remove`), over whoever is there by then, or the
  // whole list (`agentIds`). One way or the other, never both.
  setChannelMembers(p: { id: string; agentIds?: string[]; add?: string[]; remove?: string[] }): void
  // PostgreSQL: who answers there when a message mentions no one; agentId: the lead, one of its agents.
  setChannelAnswers: (p: { id: string; answers: ChannelAnswers; agentId?: string }) => void
  deleteConversation(p: { id: string }): void // a channel or a DM, with its messages and routines
  openDm(p: { agentId: string }): string
  // PostgreSQL only (src/server/postgres-agents.ts): an agent made or changed by whoever may manage agents, and the
  // replies this person asked for in a conversation they read, newest first. The SQLite core refuses them.
  // `testing`: only whoever manages agents sees it until releaseAgent gives it to the team.
  createAgent(p: { name: string; handle?: string; role?: string; look?: AgentLook | null; effort?: AgentEffort; instructions?: string; wiki?: 'none' | 'read'; ai?: AiChoice | null; first?: boolean; testing?: boolean }): Agent
  releaseAgent: (p: { id: string }) => void
  // Instructions, a role and the access it may need, from what the person says of the agent's job. It saves nothing.
  draftAgent: (p: { job: string; ai?: AiChoice | null }) => Promise<AgentDraft>
  // Agents and their skills in a file for another installation (docs/agent-transfer.md), what a file would bring, which
  // saves nothing, and bringing it: every agent in test, with no access.
  exportAgents: (p: { agentIds: string[] }) => Promise<AgentFileExport>
  previewAgentFile: (p: { text: string }) => Promise<AgentFilePreview>
  // clientId: the page's own id for this import, as in sendMessage. Asked again with the same id and the same text, it
  // answers with what the first one made and makes nothing (src/core/postgres/made-once.ts).
  importAgentFile: (p: { text: string; clientId?: string }) => Promise<AgentFileImport>
  updateAgent(p: { id: string; name?: string; handle?: string; role?: string; look?: AgentLook | null; effort?: AgentEffort; instructions?: string; wiki?: 'none' | 'read'; web?: boolean; webSearch?: boolean; ai?: AiChoice | null }): Agent
  cancelAgentReply(p: { id: string }): void // stop my queued or running reply on this server
  // PostgreSQL: stop every agent at once, or let them work again.
  pauseAgents: (p: { paused: boolean }) => void
  retryAgentReply(p: { id: string; note?: string }): void
  continueAgentReply(p: { id: string }): void
  agentReplies(p: { conversationId: string }): AgentReplyView[]
  // What agents keep of the conversations this person reads, or one agent, the newest first (src/shared/agent-memories.ts).
  agentMemories: (p: { agentId?: string }) => AgentMemoryList
  // Its new words, for whoever reads that conversation from now on. The person of the DM; in a channel, whoever manages
  // agents or approved it.
  editAgentMemory: (p: { id: string; text: string }) => void
  // The same people. Gone for good.
  removeAgentMemory: (p: { id: string }) => void
  tasks(): Task[] // my to-dos on the board (Quadro), in order
  saveTask(p: { task: TaskInput }): Task // new (no id) at the top, or changed; throws why not (an agent I don't see, an empty title)
  removeTask(p: { id: string }): void
  startTask(p: { id: string }): { conversationId: string } // posts it as my message to its agent (its DM, or the channel set) and takes it off the list
  ensureTuca(p: { modelId?: string; fresh?: boolean }): { agentId: string; conversationId: string } // the Tuca, with this person's conversation with him that was last talked in; fresh starts another ("Nova conversa") and keeps the rest
  setConversationTitle(p: { id: string; title: string }): void // names one of my conversations with the Tuca; '': back to what I first asked there
  createFromDraft(p: { messageId: string }): { agentId: string; conversationId: string } // the agent a Tuca card proposed
  applyProposal(p: { messageId: string; index?: number; instructions?: string }): { id: string } // what a Tuca card proposed changing: the agent, routine or channel it touched; index: which of the reply's cards (unset: the first); instructions: an agent's proposed ones, as an admin changed them before applying
  dismissProposal(p: { messageId: string; index?: number }): void
  applyProposals(p: { messageId: string; draft?: boolean }): ProposalsResult // every card of the reply still open, in an order that makes agents first; one failing doesn't stop the rest. draft: its new-agent card too
  dismissProposals(p: { messageId: string; draft?: boolean }): void
  undoProposal(p: { messageId: string; index?: number; draft?: boolean }): void // takes back what an applied card did (draft: the new-agent card), unless it changed since or its time is up
  undoProposals(p: { messageId: string }): ProposalsResult // every applied card of the reply taken back, last first; `applied` lists the ones undone
  settleDraft(p: { messageId: string; agentId?: string }): void // the card is done: created elsewhere (the introduction), or dismissed
  updateSettings(p: { patch: Partial<Omit<Settings, 'engines'>> }): void
  refreshEngines(): void
  // What changed in the harnesses' model lists after a Refresh Models press: grouped by harness and
  // provider prefix, in the harness's listed order; one error per harness whose list failed.
  refreshModels(): Promise<ModelRefreshResult>
  voiceStatus(): Promise<VoiceStatus>
  transcribe(p: { id: string; audio: string }): Promise<{ text: string }> // a WAV in base64; turned into text on this machine
  cancelTranscribe(p: { id: string }): void
  voiceDownload(p: { model: VoiceModelId }): void // in the background; 'voice' events say how it goes
  voiceCancelDownload(): void
  voiceRemoveModel(p: { model: VoiceModelId }): void
  localPath(p: { messageId: string; path: string }): LocalInfo | null // what a path this agent cited can do; null: it stays text
  openLocal(p: { messageId: string; path: string; how: 'open' | 'reveal' }): void
  // not opened: no terminal to open, the person runs the command. screen: the caller can show the
  // server's own terminal (a page or a phone on Tucano as a server); then the sign-in runs there, and comes back
  loginEngine(p: { engine: EngineId; screen?: boolean }): { opened: boolean; command: string; screen?: LoginScreen }
  loginScreen(): LoginScreen | null
  loginInput(p: { id: string; text?: string; key?: LoginKey; enter?: boolean }): Promise<LoginScreen | null>
  stopLogin(p: { id: string }): void
  addAccount(p: { engine: AccountEngine; name: string }): Account
  loginAccount(p: { id: string; screen?: boolean }): { opened: boolean; command: string; screen?: LoginScreen }
  renameAccount(p: { id: string; name: string }): void
  removeAccount(p: { id: string }): void
  installEngine(p: { engine: EngineId }): { opened: boolean; command: string; needsNode?: boolean } // needsNode: an npm install with no npm here
  setupEngine(p: { engine: EngineId }): SetupState // Codex or Claude Code with no terminal: downloaded, then the CLI's own sign-in in the browser
  engineSetupState(): SetupState | null
  cancelEngineSetup(): void
  desktopStatus(): Promise<{ installed: boolean; version?: string; accessibility?: string; suggestion?: string; server?: boolean }> // agent-desktop, for the person's apps
  installedApps(): Promise<{ name: string; bundleId?: string; path?: string; icon?: string }[]> // the person's installed apps (a Mac's), kept on disk
  openApps(): Promise<{ name: string; bundleId?: string }[]> // the apps with windows right now
  installDesktop(): { opened: boolean; command: string; needsNode?: boolean }
  desktopPermissions(): void
  addConnector(p: { input: ConnectorInput }): Promise<string>
  // A connector added by hand, changed in place: its agents keep their access and its tools their classes. Only what
  // is given changes; `env`: a value, or null to keep the one saved (the page never has it); one left out goes.
  updateConnector(p: { id: string; patch: ConnectorPatch }): Promise<void>
  removeConnector(p: { id: string }): void
  reconnectConnector(p: { id: string }): void
  setConnectorToken(p: { id: string; token: string }): Promise<void>
  setConnectorIcon(p: { id: string; icon: string }): Promise<void> // the picture it wears; empty goes back
  setConnectorScope(p: { id: string; scope: ConnectorScope }): Promise<void> // whose its account is: the team's, or each person's (nothing saved is deleted)
  setConnectorTimeout(p: { id: string; timeoutSeconds: number | null }): Promise<void> // custom per-call timeout in seconds; null resets to 120 s
  connectMyAccount(p: { id: string; approval?: string }): Promise<{ url?: string }> // my own account on a connector that is each person's; url: on a server, the sign-in page to open; approval: the request_account card it was clicked on
  setMyConnectorToken(p: { id: string; token: string; approval?: string }): Promise<void> // the same, for one that takes a token
  // Signing in to GitHub by code with Tucano's app: the code to type, then checks until it's allowed, then the
  // access goes into a new connector, the team's on one that exists, or one's own. `installed`: the app is on some repository.
  githubSignInStart(): Promise<{ attempt: string; userCode: string; verificationUri: string; expiresIn: number; interval: number }>
  githubSignInCheck(p: { attempt: string }): Promise<{ done: true } | { wait: number }>
  addGitHubConnector(p: { attempt: string }): Promise<{ id: string; installed: boolean }>
  setConnectorGitHub(p: { id: string; attempt: string }): Promise<{ installed: boolean }>
  setMyConnectorGitHub(p: { id: string; attempt: string; approval?: string }): Promise<{ installed: boolean }>
  disconnectMyAccount(p: { id: string }): Promise<void> // my own account off it, with its credentials
  connectorCatalog(): { categories: { id: CatalogCategory; name: string }[]; entries: CatalogView[]; added: string[] } // the store, as data (the phone); added: the entries already connected
  addCatalogConnector(p: { id: string; values?: Record<string, string> }): Promise<string> // a store entry, with what it asks, filled in by the core
  ownAppGuide(p: { provider: AppProvider }): Promise<{ guide: OwnAppGuide; clientId?: string }> // the steps to make one's own Google or Slack app (the phone)
  ownApp(p: { provider: AppProvider }): Promise<{ clientId?: string; redirectUrl: string }> // the person's app (Google's, Slack's) its connectors sign in with; its secret stays in the core
  setOwnApp(p: { provider: AppProvider; clientId: string; clientSecret: string }): Promise<void>
  authorizeConnector(p: { id: string }): Promise<{ url?: string }> // url: on a server, the page to open in the person's browser
  finishConnectorAuth(p: { url: string }): Promise<boolean> // on a server: the address the authorization page ended on
  linkApps(p: { id: string; apps: string[] }): Promise<{ app: string; url?: string; linked?: boolean }[]> // on Composio: the sign-in link of each app (Gmail, the calendar…), or that it's linked already
  harnessMcps(): Promise<HarnessMcp[]> // the MCP servers set up in Claude Code, Codex and OpenCode
  importHarnessMcp(p: { key: string }): Promise<string> // adds one as a connector; its secrets never pass through the screen
  updateTool(p: { connectorId: string; name: string; patch: Partial<Pick<ConnectorTool, 'cls' | 'enabled' | 'highRisk'>> }): void
  shareComputer(p: { connectorId: string; agentIds: string[] }): void // a computer lent to this server: exactly these agents may use it (its person or an admin)
  decideApproval(p: { id: string; decision: 'approved' | 'refused'; reason?: string; always?: boolean; askEach?: boolean; texts?: Record<string, string> }): void // always: the agent may use that tool without asking again; askEach: an access given asking before each use; texts: on PostgreSQL, words approved in place of the agent's (proposal-edits.ts)
  miniAppCall(p: { appId: string; name: string; args: Record<string, unknown>; confirmed?: boolean }): Promise<MiniAppCallResult> // a mini-app's call; one that writes only once confirmed in the window
  miniAppData(p: { appId: string; op: MiniAppDataOp }): Promise<MiniAppCallResult> // what a mini-app keeps of its own: its records and its summary line
  pinMiniApp(p: { id: string; pinned: boolean }): void // in my sidebar, or out of it
  addMemory(p: { scope: MemoryScope; text: string }): void
  editMemory(p: { id: string; text: string }): void
  confirmMemory(p: { id: string }): void // "still valid"
  decideMemory(p: { id: string; accept: boolean }): void // a pending one
  forgetMemory(p: { id: string; reason?: string }): void
  purgeMemory(p: { id: string }): void // removes even the record that it was forgotten
  channelSummary(p: { conversationId: string }): ChannelSummaryView
  // On PostgreSQL a channel needs the version seen by the editor (0 for a first draft). DMs omit it.
  editSummary(p: { conversationId: string; text: string; expectedAt?: number }): void
  summarizeNow(p: { conversationId: string; expectedAt?: number }): void
  editThreadSummary(p: { rootId: string; text: string; expectedAt?: number }): void
  summarizeThreadNow(p: { rootId: string }): void
  computerAction(p: { agentId: string; action: 'start' | 'restart' | 'erase' | 'open_folder' | 'refresh' }): void
  stopService(p: { agentId: string; name: string }): void
  vaultKeys(): VaultKey[] // the Cofre's keys this person sees: the team's and their own, never a value
  vaultUses(): VaultUse[] // the latest uses of those keys
  saveVaultKey(p: { key: VaultKeyInput }): Promise<VaultKey> // value left out keeps the saved one
  removeVaultKey(p: { id: string }): Promise<void>
  setVaultKeyAgent(p: { id: string; agentId: string; on: boolean }): VaultKey // gives a key to an agent, or takes it back
  importVaultKeys(p: { lines: EnvPair[]; mine?: boolean; replace: string[] }): Promise<{ saved: number }> // an .env read on the page; replace: names to put over keys already saved
  vaultLogins(): VaultLogin[] // the Cofre's site logins this person sees: sites and usernames, never a password
  saveVaultLogin(p: { login: VaultLoginInput }): Promise<VaultLogin> // password: the value or an op:// reference; left out keeps the saved one
  removeVaultLogin(p: { id: string }): Promise<void>
  setVaultLoginAgent(p: { id: string; agentId: string; on: boolean }): VaultLogin // one per site per agent: giving this one takes it off the others
  answerKeyRequest(p: { answer: KeyRequestAnswer }): Promise<void> // request_key's card: the key or login pasted, or one in the Cofre given
  browserAction(p: { agentId: string; action: 'show' | 'hide' | 'clear'; whose?: 'mine' | 'team' }): void // show: I take over the agent's browser; clear: logins and history go. whose (several people): my own profile of it, or the team's (admins; the default)
  browserInput(p: { agentId: string; input: BrowserInput; whose?: 'mine' | 'team' }): Promise<void> // a server's taken-over browser, driven from the panel
  browserSessions(): BrowserSessions // where the agents' browsers are signed in: my own profiles; the team's for an admin, a count for anyone else
  browserSignOut(p: { agentId?: string; site?: string; team?: boolean }): Promise<void> // one site of an agent's profile; an agent's whole profile; or, with neither, every profile of mine. team: the team's profiles instead (admins)
  lendFolder(p: { agentId: string; path: string }): void // throws why it can't, for the page
  folderAction(p: { agentId: string; name: string; action: 'read_only' | 'read_write' | 'return' }): void
  openExternal(p: { url: string }): void
  listRoutines(): Routine[]
  // What one can look up by itself, asked when it opens.
  routineSources: (p: { id: string }) => RoutineSources
  // Runs from `from` until `before`, newest first when they don't all fit. `since`: from when they are whole. Without
  // `before`, each routine's last ones come too, however old.
  routineRuns: (p: { from: number; before?: number }) => RoutineRuns
  listSkills(): Skill[]
  saveRoutine(p: { routine: RoutineInput }): Routine // throws a message for the form
  setJevKey(p: { key: string | null }): Promise<void> // checks the key with TypeSafe; throws why it's refused
  probeEndpoint(p: { baseUrl: string; key?: string }): Promise<{ models: string[]; error?: string }> // an OpenAI-format address tried: what it lists, or why not
  setEndpoint(p: { baseUrl: string; models: string[]; key?: string | null }): Promise<void> // saved; key undefined keeps the saved one, null removes it
  nodeInfo(): Promise<NodeInfo> // this computer lent to servers (core/node-server.ts, core/node-link.ts)
  setNode(p: { apps: AgentApp[] }): Promise<NodeInfo> // the apps this computer lends the servers it's lent to
  addNodeFolder(p: { path: string }): Promise<NodeInfo> // lends a folder to the server's agents; throws why not (outside home, Library, a dot folder, Tucano's data)
  removeNodeFolder(p: { path: string }): Promise<NodeInfo>
  nodeLog(p: { limit?: number }): Promise<NodeLogEntry[]> // what the server ran here, newest first (up to 500)
  setClassifierKey(p: { id: string; key: string | null }): Promise<void> // checks the key with that classifier's provider before saving; null removes it
  engineModels(p: { engine: EngineId }): Promise<{ models: string[]; labels?: Record<string, { label: string; hint?: string }>; error?: string }> // a harness's own list (OpenCode, Pi, a gateway)
  testEngine(p: { model: string }): Promise<{ ok: boolean; message: string; seconds?: number }> // one real reply through that model
  saveSkill(p: { skill: SkillInput; expectedAt?: number }): Skill // throws a message for the form
  localSkills(): LocalSkill[] // the skills of the user's Claude Code, its plugins and Codex
  linkSkill(p: { source: string; agents: string[] }): Skill
  linkSkills(p: { sources: string[]; agents: string[] }): { linked: number; failed: { source: string; error: string }[] } // several at once, for the same agents: what can't come says why
  importSkill(p: { name: string; data: string }): Skill // a .skill (zip with a SKILL.md) or a SKILL.md, data: base64
  decideSkill(p: { id: string; approve: boolean }): void
  restoreSkill(p: { skillId: string; versionId: number; expectedAt?: number }): void
  archiveSkill(p: { id: string; archived: boolean; expectedAt?: number }): void
  removeSkill(p: { id: string; expectedAt?: number }): void
  skillVersions(p: { skillId: string }): SkillVersion[]
  checkTrigger(p: { trigger: Trigger }): Promise<string> // what a connector check finds now, for the form
  setTelegramToken(p: { token: string | null }): Promise<void> // checks it with Telegram; throws why it's refused
  unpairTelegram(): void
  // WhatsApp for agents (src/shared/whatsapp.ts): admins only. Each throws a message for the screen.
  whatsappState(): Promise<WhatsAppState>
  whatsappAdd(p: { number: WhatsAppNumberInput }): Promise<WhatsAppNumber> // QR: linking starts at once, its screen shows the code; cloud: keys checked with Meta, webhook subscribed
  whatsappUpdate(p: { id: string; revision?: string; name?: string; description?: string; settings?: Partial<WhatsAppSettings> }): Promise<WhatsAppNumber>
  whatsappRemove(p: { id: string; revision?: string }): Promise<{ warning?: string }> // unlinks the phone and forgets its conversations; `warning`: what couldn't be undone at Meta
  whatsappConnect(p: { id: string; revision?: string; phone?: string }): Promise<void> // starts the link: a QR code, or with `phone` a code to type there
  whatsappDisconnect(p: { id: string; revision?: string }): Promise<void> // unlinks the phone. On PostgreSQL, only the number settings remain
  whatsappChats(p: { id: string; revision?: string; q?: string }): Promise<WhatsAppChat[]> // the number's conversations, latest first
  whatsappSetAccess(p: { id: string; revision?: string; access: WhatsAppAccess[] }): Promise<WhatsAppNumber> // replaces who may use what
  whatsappHistory(p: { id: string; revision?: string; chat: string }): Promise<void> // asks the phone for a conversation's earlier messages; they arrive on their own
  whatsappTemplates(p: { id: string; fresh?: boolean }): Promise<WhatsAppTemplate[]> // a cloud number's approved templates, from Meta
  whatsappSubscribe(p: { id: string }): Promise<WhatsAppNumber> // tells Meta again where to send a cloud number's webhooks
  whatsappReplaceKeys(p: { id: string; token?: string; appSecret?: string }): Promise<WhatsAppNumber> // a cloud number's new access token and/or app secret, checked with Meta first
  exportTeam(): string // the team as Markdown
  importTeam(p: { text: string }): string // what was added; throws if it isn't a team file
  // The Tucano account (core/account.ts): optional; the owner's sign-in links this Tucano to it.
  accountState(): Promise<AccountState | null>
  accountSignedIn(): boolean // whether this person has a session here: asks tucano.sh nothing
  accountCode(p: { email: string; lang: StoreLang }): Promise<void>
  accountEnter(p: { email: string; code: string; lang: StoreLang; name?: string }): Promise<StoreAccount>
  accountLeave(): Promise<void>
  accountProfile(p: { name?: string; links: SocialLinks }): Promise<StoreAccount> // the name and handles shown on what they publish
  accountUnlink(p: { id: string }): Promise<AccountState | null> // takes a Tucano out of the account (signs it out there)
  storeMine(): Promise<StorePublication[]>
  storeFreshen(): Promise<void> // the catalog again, when the last ask is over 10 minutes old
  storePublish(p: { submission: StoreSubmission }): Promise<{ slug: string; version: number; status: 'pending' }>
  storeWithdraw(p: { slug: string }): Promise<void>
  storeReport(p: { slug: string; reason: string }): Promise<void>
  reviewFromStore(p: { item: string; version?: number }): Promise<StoreReview> // what a store item would become here, for its review: nothing is made
  addFromStore(p: { item: string; version?: number; handles?: string[]; routinesOn?: boolean }): Promise<StoreAdded> // a store item's agents, channel and routines, made here (handles: a team's, the ones to bring; routinesOn: the review's switch, off when left out)
  importAgents(p: { path?: string; data?: string }): string // agents from another app's .zip (a path on this computer, or base64); what was added
  // Hermes Agent's folder, read where it is (no path: $HERMES_HOME or ~/.hermes): what would come in,
  // adding nothing. Throws, in the person's words, when the folder isn't Hermes's or has nothing to bring.
  hermesPreview(p: { path?: string }): HermesPreview
  importHermes(p: { path: string; profiles: string[] }): string // the chosen profiles (by key) as agents; what was added
  report(p: { week?: number }): Report // the calendar week starting at `week` (a Monday); this one by default
  usage(): UsageReport
  executions(p: { days: number; agentId?: string; status?: ExecutionFilter; beforeAt?: number; beforeId?: string }): ExecutionPage // finished replies the viewer may read, a page at a time
  executionSteps(p: { messageId: string }): ExecutionStep[]
  traces(): TracesView // Settings › Connections › Traces
  setTraces(p: { on: boolean; endpoint: string; text?: boolean; headers?: string | null }): Promise<TracesView> // headers: one per line, "Name: value"; left out, the saved ones stay; null removes them
  testTraces(p: { endpoint: string; headers?: string }): Promise<TracesTest> // one test trace with the form's values; headers left out: the saved ones
  removeRoutine(p: { id: string }): void
  runRoutine(p: { id: string }): void
  // "Receber de fora" on a webhook routine (src/core/hooks-outside.ts): its address from the internet.
  routineOutside(p: { id: string; on: boolean; service?: HookService }): Promise<Routine> // off: the address dies at once; service: where the calls will come from, before its secret
  routineNewAddress(p: { id: string }): Promise<Routine> // a new address; the old one stops at once
  routineHookSecret(p: { id: string; check: HookCheck | null; secret?: string }): Promise<{ secret?: string; routine: Routine }> // bearer: the password made, shown once
  routineCalls(p: { id: string }): RoutineCalls // its last calls from outside, newest first
  // The wiki: pages in a folder of Markdown, linked, searched and kept with their history.
  wiki(): { dir: string; pages: WikiPageInfo[]; kinds: string[]; log: string[]; pending: number; findings: number; server: boolean; graph: { nodes: { title: string; kind: string; links: number; missing?: boolean }[]; edges: [string, string][] }; recent: Omit<WikiVersion, 'before' | 'after'>[]; sources: number; held?: { title: string; at: number }[]; heritage?: { at: number }; git?: { readOnly: boolean; state: WikiGitStatus['state']; lastSync?: number } } // pending: the curator's changes; the review's are in findings
  wikiPage(p: { title: string }): WikiPage | null
  wikiSearch(p: { q: string }): WikiHit[]
  wikiSave(p: { title: string; body: string; kind?: string; expectedHash?: string; rename?: string }): WikiPage // throws on a conflict or a taken title
  wikiRemove(p: { title: string; expectedHash?: string }): void
  wikiHistory(p: { title: string }): WikiVersion[]
  wikiRelease(p: { title: string }): void // "Liberar pro time": a page held for me since the Tucano got its second person
  heritageSeen(): void // the owner read the notice about what changed when the Tucano got its second person
  wikiRestore(p: { id: number; expectedHash?: string }): WikiPage
  wikiSchema(): string
  wikiSaveSchema(p: { text: string }): void
  openWikiFolder(): void
  wikiChanges(p: { state?: WikiChange['state'] }): WikiChange[]
  wikiChange(p: { id: string }): WikiChange | null
  wikiApplyChange(p: { id: string }): WikiChange // a pending one; a conflict comes back as such
  wikiRefuseChange(p: { id: string }): void
  wikiApplyWaiting(p: { ids?: string[] }): { applied: number; left: number } // PostgreSQL requires the exact pending ids displayed to the reviewer
  wikiUndoChange(p: { id: string }): void
  wikiSources(): WikiSource[]
  wikiSource(p: { id: string }): (WikiSource & { text: string }) | null
  wikiRemoveSource(p: { id: string }): void // admins: a source gone for good (its text and file; the pages stay)
  wikiKeepMessage(p: { messageId: string }): Promise<number> // how many changes it made; throws when no model is ready
  wikiRedoChange(p: { id: string }): Promise<number> // a conflict, made again on the newer page
  // Sources brought on purpose: the text is taken now, the curator reads it next (status on the source).
  wikiAddFile(p: { name: string; data: string }): Promise<WikiSource> // data: base64
  wikiAddLink(p: { url: string }): Promise<WikiSource>
  wikiAddNote(p: { text: string; title?: string }): WikiSource
  wikiOpenOriginal(p: { id: string }): { name: string; data: string } | null // on a server: the file itself (base64), to download
  // Documentos: files in folders that say who sees them. Access is checked inside the core (core/docs.ts), per person.
  docs(): DocsTree // what I see: folders, documents (the trashed too), and what I may do in each folder
  docFolderSave(p: { id?: string; parentId: string | null; name: string; rule: string; access?: FolderAccessInput | null; needsApproval?: boolean }): DocFolder // no id: makes one; access left out keeps it, null follows the parent; needsApproval left out keeps it (access and approval: owner and admins only)
  docFolderRemove(p: { id: string }): void // an empty one
  docAdd(p: { folderId: string; name: string; data: string; summary?: string }): Promise<Doc> // data: base64
  docSaveArtifact(p: { artifactId: string; folderId: string; consent?: boolean; audience?: string }): Promise<Doc> // keeps a file from chat, or returns a visible copy
  docMove(p: { id: string; folderId: string; name?: string; version?: number; audience?: string }): Doc
  docRename(p: { id: string; name: string }): Doc
  docTrash(p: { id: string }): Doc
  docRestore(p: { id: string }): Doc
  docPurge(p: { id: string }): void // out of the trash, for good: the owner's or an admin's (in a personal folder, its person's)
  docText(p: { id: string; version?: number }): Promise<{ text: string }> // what the file says, for the viewer (the file itself is served at docUrl)
  docHistory(p: { id: string }): { versions: DocVersion[]; events: DocEvent[] }
  docAddVersion(p: { id: string; folderId: string; expectedVersion: number; audience?: string; name: string; data: string }): Promise<Doc>
  docRestoreVersion(p: { id: string; n: number; expectedVersion?: number; folderId?: string; audience?: string }): Promise<Doc> // an older version's bytes become a new version
  docToWiki(p: { id: string; version?: number }): Promise<WikiSource> // the curator reads it into the wiki's pages, as a file dropped there; only from a folder everyone sees
  docSearch(p: { q: string; folderId?: string }): DocHit[]
  searchMessages(p: { q: string; conversationId?: string }): MessageHit[] // ⌘K: the messages this person sees that have these words; throws 'busy' when held back
  docByArtifact(): Record<string, { docId: string; folderId: string }> // artifacts kept as documents, for "Guardado em…" in the chat
  docDecide(p: { id: string; ok: boolean; note?: string; version: number }): Promise<Doc> // approves what waits, or asks for changes (note required); the agent that made it is told
  docMakeOfficial(p: { id: string; version: number }): Doc // a draft (or one waiting) that counts as it is
  docInboxAdd(p: { name: string; data: string; consent?: boolean }): Promise<Doc> // a file dropped for the cataloguer to put away; data: base64
  docUnfile(p: { id: string; version?: number }): Doc // takes back what was put away: back to my personal folder
  docDateDismiss(p: { id: string }): void // a date found in a document that I don't want to hear about
  docRemind(p: { id: string; conversationId?: string; consent?: boolean }): Promise<{ routineId: string }> // a reminder routine for a date found in a document
  docAsk(p: { q: string; folderId?: string; docId?: string; consent?: boolean }): Promise<DocAnswer> // an answer from the documents I see, with its sources
  wikiIngestAgain(p: { id: string }): void
  wikiReview(): WikiReview // the last review and what it found that's still open
  wikiRunReview(): void // reviews now, in the background; a 'wiki' event when done
  wikiDismissFinding(p: { id: string }): void // and refuses its fix
  wikiImport(p: { dir: string }): WikiImport // an Obsidian vault copied in, as it is
  wikiImportZip(p: { path: string }): WikiImport // the same, from a .zip sent to a server (src/server's /upload)
  setWikiCapture(p: { conversationId: string; on: boolean }): void
  setProactive(p: { conversationId: string; on: boolean }): void // off: no agent is called in here on its own
  setThreads(p: { conversationId: string; on: boolean }): void
  setWikiDir(p: { dir: string | null }): Promise<string> // null: back to the app's own folder; returns where it is now
  // The wiki's folder kept in a git repository (owner and admins): a deploy key, a test, then the folder becomes the clone.
  wikiGitStatus(): WikiGitStatus
  wikiGitSetup(p: { url: string }): Promise<WikiGitSetup> // an SSH address (an https one is turned into it); makes the key once
  wikiGitTest(): Promise<WikiGitTest> // ls-remote with the key, then a clone apart; the wiki doesn't change yet
  wikiGitConnect(p: { how: 'repo' | 'merge' }): Promise<WikiGitStatus> // repo: the wiki becomes the clone, the old folder stays as it was; merge: the pages there are copied in too
  wikiGitSync(p: { write?: boolean }): Promise<WikiGitStatus> // now; write: try pushing again after read-only
  wikiGitDisconnect(): Promise<WikiGitStatus> // stops syncing and drops the key; the folder stays as it is
  // People: who I am, and (admins) who comes in. The link is the page's origin with ?invite=<code>.
  setMyName(p: { name: string; about?: string }): void // about: what I do, for the agents
  setMyPicture(p: { picture?: string }): void // my own picture, a small square image; none takes it off
  setDelegation(p: { to: string | null; until?: number }): void // someone answers and approves for me until then; null ends it
  createInvite(p: { role: Exclude<Role, 'owner'>; about?: string; name?: string; email?: string; restore?: string; access?: PersonAccess }): { code: string; expiresAt: number } // name: whom it is for (the page fills it in)
  revokeInvite(p: { id: string }): void
  renewInvite(p: { id: string }): { id: string; code: string; expiresAt: number; mail?: InviteMail } // a new link for an invite not used yet: the old one stops, the new one says the same
  listInvites(): Invite[]
  removedPeople(p?: { includeUnpurged?: boolean }): (Person & { removedAt: number; purgedAt?: number })[] // admins see recent departures. The PostgreSQL owner can include older accounts awaiting erasure.
  myDevices(): Device[] // my own keys: the browsers and phones signed in as me
  // PostgreSQL with an SMTP server: the address I sign in with, which counts once the code sent to it comes back here.
  myEmail: () => MyEmail
  askMyEmail: (p: { email: string }) => PendingEmail | { retryAt: number }
  confirmMyEmail: (p: { code: string }) => ConfirmedEmail
  // PostgreSQL: signing in with the company's account (docs/adr/0014). The owner connects the provider: without a
  // clientSecret the one kept stays, an empty one says the provider takes this server without any.
  companySignIn: () => CompanySignIn
  connectCompanySignIn: (p: { issuer: string; clientId: string; clientSecret?: string }) => CompanySignIn
  disconnectCompanySignIn: () => void
  // My own account there. Linking starts at `path`, which this browser opens within a couple of minutes.
  myCompanyAccount: () => MyCompanyAccount
  linkCompanyAccount: () => { path: string }
  unlinkCompanyAccount: () => void
  setPush(p: { handle: string | null; tag?: string }): { on: boolean } // this phone's push handle (the relay's), or none; on: this Tucano sends pushes
  removeDevice(p: { id: string }): void // one of mine signs out now (Device.id)
  // Harnesses connected over MCP (src/core/mcp.ts): my keys, a new one (the key is shown once), one gone.
  harnessKeys(): HarnessKey[]
  createHarnessKey(p: { name: string; level: HarnessLevel }): { key: string; harness: HarnessKey }
  removeHarnessKey(p: { id: string }): void
  mcpInfo(): McpInfo // where this Tucano answers MCP
  connectHarness(p: { harness: Connectable; replace?: boolean }): Promise<HarnessConnect> // the desktop: a new key, written into that harness's config
  harnessNoticeSeen(): void // the inbox's "Claude Code criou…" read
  joinedNoticeSeen(p: { personId: string }): void // the inbox's "<Nome> entrou no time" dismissed
  // These messages of the inbox (Inbox.notices) are read, or all that are in a thread, on every device of mine: one or the other.
  readNotices: (p: { ids?: string[]; threadId?: string }) => void
  removePerson(p: { id: string }): void // access ends immediately and any open connections close
  setRole(p: { id: string; role: Exclude<Role, 'owner'> }): void
  setPersonEmail(p: { id: string; email: string }): void // the email someone signs in with on a server (Pessoas › Pedir e-mail), while they haven't confirmed one
  answerMyEmail(p: { mine: boolean }): void // an email someone wrote for me: it is mine, or it isn't (it goes, with the devices that came in since)
  setPersonAccess(p: { id: string; access: PersonAccess; wasAccess?: PersonAccess }): void // what a member sees; admins and the owner always see everything
  purgePerson(p: { id: string }): void // only the owner may erase the private data of a person who is already gone
  // On PostgreSQL (src/server/postgres-people.ts): what I may do, the people and roles as I may read them, invites,
  // custom roles and what every member holds. Each is decided by the server with my permissions as they are now.
  myAccess(): AccessView
  peopleAndRoles(): PeopleAndRoles // others' roles and permissions only for whoever manages people or roles
  openInvites(): PendingInvite[] // never their codes
  invitePerson(p: { role: Exclude<Role, 'owner'>; name?: string; about?: string; email?: string; access?: PersonAccess; teams?: string[] }): { id: string; code: string; expiresAt: number; mail?: InviteMail } // an admin's, only the owner. `teams`: a member's, those whoever invites may add people to
  saveRole(p: { id?: string; name: string; permissions: Permission[]; wasName?: string; wasPermissions?: Permission[] }): RoleView // a new role, or one changed for everyone who holds it; a change says the role as it was read (was…), and is refused if it changed since
  deleteRole(p: { id: string }): void // taken from everyone who held it
  setPersonRoles(p: { id: string; add: string[]; remove: string[] }): void // a member's custom roles given and taken away; the others stay as they are now
  setMemberPermissions(p: { add: Permission[]; remove: Permission[] }): void // the owner's: what every member holds without a role, turned on and off
  suspendPerson(p: { id: string }): void // all access ends at once and everything of theirs stays (docs/postgres-suspension.md)
  reactivatePerson(p: { id: string }): PairingLink // access opens again, only with this new one-time link
  // Teams of people (src/shared/teams.ts), PostgreSQL's too. Every page reads its teams again when the people change.
  teams(): TeamView[] // every team for whoever administers; for anyone else, the ones they manage
  saveTeam(p: { id?: string; name: string; wasName?: string }): TeamView // an admin's: a new one, or a new name, refused if it changed since it was read
  deleteTeam(p: { id: string }): void // an admin's: only what the team gave goes with it
  setTeamPeople(p: { id: string; add: string[]; remove: string[] }): void // an admin's, or whoever manages this team
  setTeamManagers(p: { id: string; add: string[]; remove: string[] }): void // an admin's
  setTeamGrants(p: { id: string; addAgents: string[]; removeAgents: string[]; addChannels: string[]; removeChannels: string[] }): void // an admin's: active agents and open channels only
  teamLosses(p: { id: string; people?: string[]; agents?: string[]; channels?: string[] }): TeamLosses // an admin's, read before it is confirmed: who loses what if these people leave the team, or it stops giving these (without a list, all of them)
  effectiveAccess(p: { personId: string }): EffectiveAccess // each agent and open channel someone sees, with everything that gives it
  // Each team's board (src/shared/team-board.ts), for its people, the owner and admins. Pages read one again on 'team_board'.
  // The teams whose board the caller sees.
  teamBoards: () => { id: string; name: string }[]
  // `card`: the one the page has open, whose notes and comments come along.
  teamBoard: (p: { team: string; card?: string }) => TeamBoard
  // New, or changed: new words come with the ones they replace (`was`) and are refused if those changed since.
  saveTeamCard: (p: { team: string; card: TeamCardInput; was?: TeamCardWords }) => TeamCard
  // Above another card of that column, or at its end.
  moveTeamCard: (p: { team: string; id: string; column: string; before?: string }) => void
  removeTeamCard: (p: { team: string; id: string }) => void
  // A new comment or, with an `id`, one of the caller's own in other words: these come with the ones they replace (`was`)
  // and are refused if those changed since.
  saveTeamCardComment: (p: { team: string; card: string; id?: string; text: string; was?: string }) => TeamCardComment
  // Whoever wrote it, the team's managers and admins.
  removeTeamCardComment: (p: { team: string; card: string; id: string }) => void
  // The team's managers' and admins': every column, in order. Refused if they changed since they were read, and one
  // with cards is never taken away.
  setTeamColumns: (p: { team: string; columns: TeamColumnInput[]; was: TeamColumn[] }) => TeamColumn[]
  // The AI providers agents answer through (src/shared/ai-providers.ts), PostgreSQL's. The owner's and administrators', but
  // for aiOptions: whoever manages agents. A key goes in and is never given back. Pages read them again on 'ai'.
  aiSettings: () => AiSettings
  // What an agent can be given: the connected providers, nothing of their keys.
  aiOptions: () => AiOptions
  // Checked with the provider, then kept in place of any key it had.
  connectAiProvider: (p: { provider: KeyProvider; key: string }) => void
  // The kept key, asked of the provider again.
  checkAiProvider: (p: { provider: KeyProvider }) => void
  // Its key forgotten: agents that use it stop until they get another.
  removeAiProvider: (p: { provider: KeyProvider }) => void
  // Null: the server's own settings.
  setAiDefault: (p: { choice: AiChoice | null }) => void
  // What AI services may use here in a month, in tokens; null: no limit. usage() says where it is.
  setAiLimit: (p: { tokens: number | null }) => void
  // A subscription to answer through (src/shared/ai-accounts.ts): an account by the name given, and the start of its
  // sign-in on the provider's own page.
  connectAiAccount: (p: { provider: PlanProvider; name: string }) => { id: string; signIn: AiSignIn }
  // Signs in again to an account there is.
  signInAiAccount: (p: { id: string }) => AiSignIn
  // The ones I signed in to, whatever my role is now: to see, restrict and remove them.
  myAiAccounts: () => AiAccount[]
  // How this sign-in stands; null when it is no longer the account's. Only whoever started one knows its attempt.
  aiAccountSignIn: (p: { id: string; attempt: string }) => AiSignIn | null
  // The code the provider's page gave: it goes to the provider's own program and is not kept. The plan it signed in to,
  // if the program named one.
  finishAiAccount: (p: { id: string; attempt: string; code: string }) => { plan?: string }
  // Whom an account answers. Everyone is only its own person's to choose.
  setAiAccountAudience: (p: { id: string; audience: AiAudience }) => void
  // Ends that sign-in alone. An account that never had one goes with it.
  cancelAiAccount: (p: { id: string; attempt: string }) => void
  // Another name, for whoever may remove it. Agents that use it keep using it.
  renameAiAccount: (p: { id: string; name: string }) => void
  // Signed out and forgotten: agents that use it stop until they get another.
  removeAiAccount: (p: { id: string }) => void
  // The outside services agents may use (src/shared/connections.ts), PostgreSQL's. The owner's and administrators' alone.
  // What signs in to one goes in and is never given back. Pages read them again on 'connections'.
  connections: () => ConnectionsView
  // From the catalog, with what it asks for, or by its address. Asked for its tools, then kept; or the service's page
  // to sign in at, which comes back to the server's own address.
  connectService: (p: { catalog?: string; values?: Record<string, string>; url?: string; name?: string; auth?: ConnectionAuth; token?: string; app?: ConnectionApp }) => ConnectOutcome
  // The same service, signed in to again. Which agents use it stays.
  reconnectService: (p: { id: string; token?: string; app?: ConnectionApp }) => ConnectOutcome
  // Asked for its tools again. What a restored copy waits for.
  checkConnection: (p: { id: string }) => void
  renameConnection: (p: { id: string; name: string }) => void
  // What signs in to it forgotten, and every agent's access with it.
  removeConnection: (p: { id: string }) => void
  connectionTools: (p: { id: string }) => ConnectionTool[]
  setConnectionAccess: (p: { id: string; agentId: string; level: ConnectionLevel }) => void
  // Where agents may reach (docs/postgres-destinations.md). Answers what was kept; revision: the one the person changed.
  setDestinations: (p: { restricted: boolean; domains: string[]; revision: number }) => DestinationRules
  // The installation's key at the service agents search the web with (docs/adr/0018-paginas-da-web.md), PostgreSQL's. The
  // owner's and administrators' alone. The key goes in and is never given back. Pages read it again on 'connections'.
  webSearch: () => WebSearchSettings
  // Checked with the service, then kept in place of the one it had.
  setWebSearchKey: (p: { key: string }) => void
  // The kept key, asked of the service again. What a restored copy waits for.
  checkWebSearchKey: () => void
  // Forgotten: no agent searches until there is another.
  removeWebSearchKey: () => void
  // Where agents run code (docs/agent-computers.md), PostgreSQL's. The owner's and administrators' alone. Pages read it
  // again on 'agent_computers'.
  agentComputers: () => ComputersView
  // The ids of the agents that can use one for whoever asks, now. Read again on the same event.
  agentsWithComputer: () => string[]
  // The key is given only here. The server keeps what recognizes it.
  addRunner: (p: { name: string }) => { id: string; key: string }
  // Opens a computer there, runs something and closes it. What went wrong is refused, in words.
  checkRunner: (p: { id: string }) => void
  removeRunner: (p: { id: string }) => void
  setComputerAccess: (p: { agentId: string; allowed: boolean }) => void
  setMyTheme(p: { theme: Theme }): void // my own, kept with my other preferences
  setMySkin: (p: { skin: Skin }) => void // my own look: its colors and the place over the sidebar (shared/skins.ts)
  setMyLanguage(p: { language: string }): void // the interface on my devices
  setWorkspacePicture(p: { picture?: string }): void // the installation's inline image, or omit it to clear
  setMyFold(p: { key: string; marked: boolean }): void // one sidebar section, without editing other sections
  // PostgreSQL: what this device is told of while the app is closed (docs/postgres-push.md), and the key its browser
  // subscribes with; and to change it, with what the browser gave, or 'off'.
  webPush: () => { level: PushLevel; publicKey: string }
  setWebPush: (p: { level: PushLevel; lang?: string; endpoint?: string; p256dh?: string; auth?: string }) => void
  // PostgreSQL: whether nobody is told when I am writing.
  setMyTyping: (p: { hidden: boolean }) => void
  // What a new installation still lacks, for its owner alone (src/shared/first-setup.ts).
  firstSetup: () => FirstSetup | null
  // The owner leaves it for later, or takes it up again.
  putOffFirstSetup: (p: { later: boolean }) => void
  // What receives me, when an invite brought me and I haven't written yet (src/shared/arrival.ts).
  arrival: () => Arrival | null
  // I closed it.
  endArrival: () => void
  leave(): void // someone (not the owner) leaves on their own: access ends, and their DMs, memories and own routines go now
  activity(p: { personId?: string; kind?: string; before?: number; beforeId?: string }): ActivityEntry[] // admins: newest first, a page at a time (before: the last page's oldest `at`)
  inbox(): Inbox
  answerQuestion(p: { id: string; text: string }): void // a question an agent asked me (or someone I cover for)
  removeTucaLeave(p: { id: string }): void // takes back something I let the Tuca do himself
  confirmQuestion(p: { id: string; ok: boolean }): void // in my DM: may the agent ask that person?
  answerDecision(p: { messageId: string; index: number; answer: Answer | null }): void // one of a question's decisions answered on the card (null clears it), kept until sent
  submitDecisions(p: { messageId: string; answers?: (Answer | null)[] }): void // sends the decisions answered on the card, as my message
  cancelQuestion(p: { messageId: string }): void // dismisses the question on its card: it closes, and the agent isn't woken
  muteReach(p: { messageId: string; on: boolean }): void // "não me avise disso", under a message an agent wrote me first; off takes it back
  watchRoutine(p: { id: string; on: boolean }): void // "me avise": told of a channel routine's runs
  // To the people who make Tucano, through tucano.sh (core/feedback.ts). image: the window's picture, base64 PNG or JPEG.
  // Throws, in the person's words, when it didn't go.
  sendFeedback(p: { kind: 'bug' | 'idea' | 'other'; message: string; image?: string; lang?: Lang }): Promise<void>
  // The owner's: the survey to show in the sidebar's foot now, or none (off, answered, nothing running).
  survey(p: { lang?: Lang }): Promise<SurveyView | null>
  // A choice (kept the moment it's clicked), the same choice with its comment, or dismiss: "Não quero responder".
  answerSurvey(p: { survey: string; choice?: string; comment?: string; dismiss?: boolean; lang?: Lang }): Promise<void>
  // What the window saw that only it sees (the introduction's screens), for the usage data: checked against
  // the events a window may send (shared/usage-telemetry.ts) and dropped unless it's on.
  trackUsage(p: { events: UsageEventInput[] }): void
}

// An event as a window hands it to the core (trackUsage): checked there, never trusted as it comes.
export interface UsageEventInput {
  name: string
  props?: Record<string, unknown>
}

// A survey as the app shows it, already in the person's language (core/feedback.ts).
export interface SurveyView {
  id: string
  question: string
  options: { id: string; label: string }[]
  followUp?: string
}

export type Method = keyof Api
export type Params<M extends Method> = Parameters<Api[M]>[0]
export type Result<M extends Method> = Awaited<ReturnType<Api[M]>>

export type CoreEvent =
  | { type: 'voice' } // dictation's model: downloading, done, removed
  | { type: 'tasks'; for: string } // someone's to-dos changed: they read them again
  | { type: 'node'; info: NodeInfo } // this computer's lines to the servers it's lent to, as they change
  | { type: 'thread_summary'; conversationId: string; rootId: string; summary: ThreadSummary }
  | { type: 'message'; message: Message; attemptStart?: true }
  // PostgreSQL: every reaction on a message this person reads, as they are now.
  | { type: 'message_reactions'; conversationId: string; messageId: string; reactions: NonNullable<Message['reactions']> }
  // PostgreSQL: the call in a conversation this person reads, as it is now, and when it is over.
  | { type: 'call'; conversationId: string; call: Call }
  | { type: 'call_ended'; conversationId: string; callId: string; why: CallEnd }
  // PostgreSQL: a message this person reads was edited or deleted, or lost its thread's summary. As it is now, whole.
  | { type: 'message_changed'; message: Message }
  // PostgreSQL: someone else is writing there, at `at` by the server's clock, which dates the messages too.
  | { type: 'typing'; conversationId: string; threadId?: string; personId: string; at: number }
  | { type: 'delta'; id: string; text: string } // appended to message text while streaming
  | { type: 'thinking'; id: string; text: string } // appended to what the model is thinking, shown apart from the reply
  | { type: 'agent'; agent: Agent }
  | { type: 'agent_removed'; id: string } // one just made and taken back with Desfazer before it did anything
  | { type: 'agent_replies'; conversationId: string; replies: AgentReplyView[] } // PostgreSQL: the replies this person asked for there, as they change
  // PostgreSQL: the whole text so far of one of them, while it is written.
  | { type: 'agent_draft'; conversationId: string; replyId: string; draft: string }
  | { type: 'agent_access'; access: AgentAccess } // PostgreSQL: whether agents answer, and whether this person manages them, as it changes
  // PostgreSQL: a provider was connected, checked or removed, or the default changed: read aiSettings() or aiOptions() again.
  | { type: 'ai' }
  // PostgreSQL: a service was connected, changed or removed, or its sign-in ended: read connections() again.
  | { type: 'connections' }
  // PostgreSQL: a runner came, went or changed, or an agent may or may no longer use one: read agentComputers() again.
  | { type: 'agent_computers' }
  | { type: 'conversation'; conversation: Conversation }
  | { type: 'store_catalog'; items: StoreEntry[] }
  | { type: 'settings'; settings: Settings }
  | { type: 'connector'; connector: Connector }
  | { type: 'connector_removed'; id: string }
  | { type: 'approval'; approval: Approval }
  | { type: 'memory'; memory: Memory }
  | { type: 'memory_removed'; id: string; for?: string } // for: whose it was, when it was someone's own (no one else hears of it)
  | { type: 'computer'; computer: ComputerInfo }
  | { type: 'browser'; view: BrowserView }
  | { type: 'browser_frame'; agentId: string; lane: string; person?: string; frame: string; conversationId?: string } // the browser's screen as it changes, without the rest of its view (lane: which profile; person: whose, when it is one person's; conversationId: whom it works for, who may see it)
  | { type: 'browser_sessions'; for?: string } // where the browsers are signed in changed: read browserSessions() again (for: the person whose profile it was; unset: the team's)
  | { type: 'artifact'; artifact: Artifact }
  | { type: 'mini_app'; app: MiniApp; for?: string } // made or changed (its pinned is the reader's own); for: a pin, its person's alone
  | { type: 'mini_app_data'; appId: string; change: MiniAppDataChange } // one of an app's records set or taken out: open pages get it
  | { type: 'routine'; routine: Routine }
  | { type: 'routines_changed' }
  | { type: 'channel_summary_changed'; conversationId: string }
  | { type: 'skills_changed' }
  | { type: 'routine_removed'; id: string; for?: string } // for: a DM's person, the only one who saw it
  | { type: 'conversation_removed'; id: string; for?: string }
  | { type: 'messages_removed'; conversationId: string; ids: string[]; artifacts: string[] } // deleted for good, with the files only they showed, or gone with a version of a message that isn't shown (they may come back, as 'message')
  | { type: 'skill'; skill: Skill }
  | { type: 'skill_removed'; id: string }
  | { type: 'wiki' } // a page changed: here, by an agent or in another app
  | { type: 'docs' } // a folder or a document changed: each page reads docs() again (it gets only what it may see)
  | { type: 'workspace_picture'; picture: string | null }
  // PostgreSQL: every agent was paused, or works again.
  | { type: 'agents_paused'; paused: boolean }
  | { type: 'person_picture'; id: string; picture: string | null } // one changed picture, never a roster refresh
  | { type: 'people'; people: Person[]; former?: Pick<Person, 'id' | 'name'>[] } // someone joined, left or changed their name; `former` as in the Snapshot
  // PostgreSQL: the address this person signs in with changed: their pages read myEmail() again.
  | { type: 'my_email' }
  // PostgreSQL: a team's board changed (id: the team's): whoever sees it reads teamBoard() again.
  | { type: 'team_board'; id: string }
  // PostgreSQL: the company's provider was connected or not, or this person's account there changed.
  | { type: 'company_sign_in' }
  | { type: 'inbox'; inbox?: Inbox } // what waits on this person changed (each gets their own)
  | { type: 'delegations'; delegations?: Delegation[] } // work handed down the tree changed (each gets what they may see)
  | { type: 'whatsapp' } // a number's state changed (admins read it again: whatsappState)
  | { type: 'leaves'; leaves?: TucaLeave[] } // what a person let the Tuca do himself changed (each gets their own)
  | { type: 'invites'; summaryFloor?: number } // an invite was made, taken back, renewed or used: admins read listInvites() again

// Every kind of event, so a test can go through them all (people.ts's eventFor decides each one's audience).
export const CORE_EVENT_TYPES = ['voice', 'node', 'tasks', 'message', 'typing', 'message_changed', 'message_reactions', 'call', 'call_ended', 'thread_summary', 'delta', 'thinking', 'agent', 'agent_removed', 'agent_replies', 'agent_draft', 'agent_access', 'ai', 'connections', 'agent_computers', 'person_picture', 'workspace_picture', 'agents_paused', 'conversation', 'store_catalog', 'settings', 'connector', 'connector_removed', 'approval', 'memory', 'memory_removed', 'computer', 'browser', 'browser_frame', 'browser_sessions', 'artifact', 'mini_app', 'mini_app_data', 'routine', 'routines_changed', 'skills_changed', 'channel_summary_changed', 'routine_removed', 'conversation_removed', 'messages_removed', 'skill', 'skill_removed', 'wiki', 'docs', 'people', 'inbox', 'delegations', 'leaves', 'invites', 'my_email', 'team_board', 'whatsapp', 'company_sign_in'] as const satisfies readonly CoreEvent['type'][]
// …and none left out: a new kind of event fails to compile here until it's listed.
type _AllListed = Exclude<CoreEvent['type'], (typeof CORE_EVENT_TYPES)[number]> extends never ? true : never
export const _allEventsListed: _AllListed = true

export type Request = { id: number; method: Method; params: unknown }
// code: with some refusals, which one it is, and FAILED when it isn't one. passing: with a snapshot the server failed to read, not one it refused, so asking again may work.
// The server failed at it and nobody knows how far it went: what was asked may be done. A refusal says that nothing was.
export const FAILED = 'failed'
export type Response = { id: number; result?: unknown; error?: string; code?: string; passing?: true }
export type Wire = Response | { event: CoreEvent }
