// Agents of an installation on PostgreSQL (docs/postgres-agents.md): what an agent is as everyone reads it, the
// limits of what goes to and comes back from the AI service, who may call one, and the reasons a reply ends
// without an answer. The PostgreSQL store (src/core/postgres/agents.ts, agent-replies.ts) applies these rules to
// what it reads in each transaction; a page may use them to hide what its person can't do, never to decide.
//
// No permission opens a conversation: a DM stays its person's alone, whatever anyone's role, and calling an agent
// in a channel needs being able to read that channel first.
import type { Permission } from './administration'
import { L, locale } from './lang'
import { MENTION } from './mention-text'
import type { AgentQuestionView } from './agent-questions'
import type { AiChoice } from './ai-providers'
import type { AgentEffort } from './effort'
import type { ToolProposalView } from './tool-approvals'
import { type Agent, type AgentColor, CODE_SPANS, type WikiAccess } from './types'

export const AGENT_LIMITS = {
  agents: 100, // active agents in an installation
  name: 40, // characters of an agent's name
  // Characters of an agent's role.
  role: 80,
  instructions: 50_000, // characters of an agent's instructions
  // The same in UTF-8. Set when a subscription's program took them as one argument, which none does now.
  instructionBytes: 100_000,
  retryNote: 1000, // optional direction for this attempt only
  input: 4000, // characters of a message that calls an agent
  context: 12_000, // characters sent to the AI service, the instructions apart
  contextMessages: 12, // messages sent to the AI service, the one that calls included
  mentions: 3, // agents one message may call
  answer: 8000, // characters of an answer kept; the rest is cut
  outputTokens: 1024, // max_output_tokens asked of the AI service
  pendingPerPerson: 3, // replies a person may have waiting or running at once, and as many runs of their routines
  running: 4, // replies an installation runs at once
  // How many of those may be runs of routines: one is left for what a channel's lead takes up by itself, and one for
  // what people ask.
  routines: 2,
  // How often the words of an answer being written show.
  draftMs: 1000,
  // Files read on arrival an installation runs at once. The same for wiki updates.
  aside: 2,
  timeoutMs: 45_000, // how long one call to the AI service may take
  // An answer that looks things up does so up to this many times, then only answers, with what it found. The same once
  // its time or what its calls to the AI service used runs out.
  steps: 12,
  workMs: 300_000,
  workTokens: 200_000
} as const

export type AgentLimits = { [K in keyof typeof AGENT_LIMITS]: number }

// What calling an agent takes, by where. In a channel, writing and calling agents; in a DM, writing to an agent too.
export const INVOKE_NEEDS: Record<'channel' | 'dm', readonly Permission[]> = {
  channel: ['post', 'talk_to_agents'],
  dm: ['post', 'talk_to_agents', 'dm_agents']
}

export const missingFor = (where: 'channel' | 'dm', held: readonly Permission[]): Permission[] => INVOKE_NEEDS[where].filter((p) => !held.includes(p))

export type AgentRefusalCode =
  | 'not-allowed' // the person lacks a permission, or is no longer here
  | 'not-found' // no such agent, or not one this person sees
  | 'archive-first' // an active agent cannot be deleted
  // It may not open pages, or there is no key to search with.
  | 'no-search'
  | 'invalid' // a name, handle or instructions that make no sense
  | 'name-taken' // the name or handle is taken
  | 'too-long' // a message, name or instructions over the limit
  | 'busy' // the person already has AGENT_LIMITS.pendingPerPerson replies waiting
  | 'limit' // too many agents, or too many called at once

export class AgentRefusal extends Error {
  override name = 'AgentRefusal'
  constructor(
    readonly code: AgentRefusalCode,
    message: string
  ) {
    super(message)
  }
}

export const REFUSALS: Record<AgentRefusalCode, string> = {
  'not-allowed': 'You may not do that.',
  'not-found': 'That agent is not available.',
  'archive-first': 'Archive the agent before deleting it.',
  'no-search': 'Searching takes reading web pages and a search key.',
  invalid: 'That request is not valid.',
  'name-taken': 'That name or handle is already in use.',
  'too-long': 'That is too long.',
  busy: 'Wait for your agents to answer before calling them again.',
  limit: 'There are too many already.'
}

export const refuseAgent = (code: AgentRefusalCode): never => {
  throw new AgentRefusal(code, REFUSALS[code])
}

// Where a reply is: waiting for a slot, with the AI service, answered, ended without an answer, dropped because
// whoever asked may no longer have it, or stopped by whoever asked (cancelAgentReply), which carries no reason.
export type ReplyStatus = 'pending' | 'running' | 'done' | 'failed' | 'refused' | 'cancelled'

// Why a reply ended without an answer. Never the service's own words, which may hold what was sent.
export type ReplyFailure =
  | 'not-configured' // no AI service on this server
  | 'timeout' // the service took longer than AGENT_LIMITS.timeoutMs
  | 'rate-limited' // the service said to slow down
  | 'unavailable' // the service failed on its side
  | 'rejected' // the service refused the request (a key or a model it doesn't take, say)
  | 'refusal' // the model declined to answer
  | 'incomplete' // the answer ended before any text
  | 'empty' // the answer had no text
  | 'network' // the service could not be reached
  // The server could not finish the request; never asked again, it may have been billed. In a reply that was refused, the
  // routine it ran for changed, was turned off or was deleted meanwhile (endRuns in src/core/postgres/routine-runs.ts).
  | 'interrupted'
  | 'revoked' // whoever asked lost the conversation, a permission or the agent before the answer
  // The AI provider or model the agent uses is not connected here, or waits for a check.
  | 'provider-unavailable'
  // The agent's model doesn't take the files sent.
  | 'files-unsupported'
  // The subscription it answers through: signed out, at the plan's own limit, or its program can't run on this server.
  | 'signed-out'
  | 'plan-limit'
  | 'program-missing'
  // Its workspace sets how the program runs, so it can't be used here.
  | 'account-managed'
  // That subscription doesn't answer whoever asked.
  | 'account-private'
  // The month's limit of the installation has no room for the call.
  | 'spending-limit'
  // A wiki page it read was edited, and again when it started over, or with no room left to.
  | 'page-edited'

export const REPLY_FAILURES: readonly ReplyFailure[] = ['not-configured', 'timeout', 'rate-limited', 'unavailable', 'rejected', 'refusal', 'incomplete', 'empty', 'network', 'interrupted', 'revoked', 'provider-unavailable', 'files-unsupported', 'signed-out', 'plan-limit', 'program-missing', 'account-managed', 'account-private', 'spending-limit', 'page-edited']

// Those that stay until someone sees to them: the same message sent again would end the same way.
export const LASTING_FAILURES = ['not-configured', 'rejected', 'provider-unavailable', 'signed-out', 'plan-limit', 'program-missing', 'account-managed', 'account-private', 'spending-limit'] as const satisfies readonly ReplyFailure[]

// What the agent says in the conversation when it could not answer, in the installation's language: nothing about what
// was sent, or how.
const FAILURE_NOTES: Record<Exclude<ReplyFailure, 'revoked'>, string> = {
  'not-configured': 'core.agentNotes.notConfigured',
  timeout: 'core.agentNotes.timeout',
  'rate-limited': 'core.agentNotes.rateLimited',
  unavailable: 'core.agentNotes.unavailable',
  rejected: 'core.agentNotes.rejected',
  refusal: 'core.agentNotes.refusal',
  incomplete: 'core.agentNotes.incomplete',
  empty: 'core.agentNotes.empty',
  network: 'core.agentNotes.network',
  interrupted: 'core.agentNotes.interrupted',
  'provider-unavailable': 'core.agentNotes.providerUnavailable',
  'files-unsupported': 'core.agentNotes.filesUnsupported',
  'signed-out': 'core.agentNotes.signedOut',
  'plan-limit': 'core.agentNotes.planLimit',
  'program-missing': 'core.agentNotes.programMissing',
  'account-managed': 'core.agentNotes.accountManaged',
  'account-private': 'core.agentNotes.accountPrivate',
  'spending-limit': 'core.agentNotes.spendingLimit',
  'page-edited': 'core.agentNotes.pageEdited'
}
const PLAN_LIMIT_UNTIL = 'core.agentNotes.planLimitUntil'
// `until`: when the plan's limit renews. In UTC, since the note is everyone's and nobody's clock is the server's.
export const failureNote = (reason: Exclude<ReplyFailure, 'revoked'>, until?: number): string =>
  reason === 'plan-limit' && until !== undefined
    ? L(PLAN_LIMIT_UNTIL, { when: new Date(until).toLocaleString(locale(), { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' }) })
    : L(FAILURE_NOTES[reason])

// After a routine's run nobody is there to ask again: those that would tell them to say what happened, and how the
// routine runs once more. The others already speak to whoever reads them.
const RUNS_AGAIN = 'core.agentNotes.routineRunsAgain'
const ROUTINE_NOTES: Partial<Record<ReplyFailure, readonly string[]>> = {
  timeout: ['core.agentNotes.routineTimeout', RUNS_AGAIN],
  'rate-limited': ['core.agentNotes.routineRateLimited', RUNS_AGAIN],
  unavailable: [FAILURE_NOTES.unavailable, RUNS_AGAIN],
  incomplete: ['core.agentNotes.routineIncomplete', RUNS_AGAIN],
  empty: ['core.agentNotes.routineEmpty', RUNS_AGAIN],
  network: ['core.agentNotes.routineNetwork', RUNS_AGAIN],
  interrupted: ['core.agentNotes.routineInterrupted', RUNS_AGAIN],
  'page-edited': ['core.agentNotes.routinePageEdited', RUNS_AGAIN],
  'plan-limit': ['core.agentNotes.routinePlanLimit'],
  'account-private': ['core.agentNotes.routineAccountPrivate']
}
export const routineFailureNote = (reason: Exclude<ReplyFailure, 'revoked'>, until?: number): string => {
  const own = reason === 'plan-limit' && until !== undefined ? undefined : ROUTINE_NOTES[reason]
  return own?.map((key) => L(key)).join(' ') ?? failureNote(reason, until)
}

// The board uses only the progress of requests the person can already read in the chat.
// Approval details stay in the conversation.
export interface BoardReplyProgress {
  conversationId: string
  requestId: string
  agentId: string
  status: ReplyStatus
  answerId: string | null
  // No one mentioned it: work only once it answers.
  picked?: 'lead' | 'auto' | 'choosing' | null
  finishedAt: number | null
  approvalUntil: number | null
  questionUntil?: number | null
  threadId?: string | null
}

// What a reply is doing now, past waiting for its text: the kind of thing it went to read, the web included, the connected service
// it is using, by the name the team gave it, code it is running, or a file it is writing. Never what it looked for,
// found, ran or wrote.
export type ReplyStep =
  | { kind: 'wiki' | 'documents' | 'skills' | 'memories' | 'threads' | 'file' | 'computer' | 'web' | 'search' }
  | { kind: 'service'; name: string }

// A reply as whoever asked may follow it.
export interface AgentReplyView {
  id: string
  agentId: string
  conversationId: string
  requestId: string // the person's message that called the agent
  threadId?: string // where the answer goes, when in a thread
  status: ReplyStatus
  // No one mentioned it: it was the channel's lead, or the one the AI chose there. `choosing`: it hasn't yet, and
  // `agentId` is only one of those it is choosing among.
  picked?: 'lead' | 'auto' | 'choosing'
  // Its own reading of a message nobody asked it for, not over yet: it may end without a word.
  reading?: true
  // Only while running, from the first thing it reads.
  step?: ReplyStep
  // Its words so far, only while it is written and only when it looked nothing up (docs/adr/0006).
  draft?: string
  reason?: ReplyFailure
  answerId?: string // the agent's message, once written
  attemptUnavailable?: true // the latest request no longer meets the access checks
  truncated?: boolean // the last text answer stopped at the token or character limit
  finishedAt?: number
  proposal?: ToolProposalView // the tool its answer proposed, for whoever asked to decide (src/shared/tool-approvals.ts)
  question?: AgentQuestionView // the question its answer asked, for whoever asked to answer (src/shared/agent-questions.ts)
  // What it had searched the web for when it was stopped. An answer shows its own (Message.webSearches).
  webSearches?: string[]
  createdAt: number
  // Not a reply this person follows: why the channel's lead, or the AI choosing who answers, left a message there
  // without an answer, whoever wrote it. Only for whoever makes that choice in the channel. `agentId` is empty while
  // `picked` is `choosing`.
  leadOut?: true
}

// Whether agents can answer on this server: without an AI service, people still talk, and calling an agent
// writes the message with no reply.
export type AgentServiceState = 'available' | 'unavailable'

// Whether an agent reads the team wiki on PostgreSQL. Always said, never left unset: the desktop's wikiAccess reads
// an unset one as 'read'. A new agent starts at 'none'; only whoever may manage agents changes it.
export const AGENT_WIKI = ['none', 'read'] as const satisfies readonly WikiAccess[]
export type AgentWiki = typeof AGENT_WIKI[number]
export const isAgentWiki = (v: unknown): v is AgentWiki => (AGENT_WIKI as readonly unknown[]).includes(v)

// How an agent looks, once whoever manages agents chose it: a color, and over the plain face a drawn character with its
// finish. Unset on an agent: the color made from its id and the plain face.
export type AgentLook = Pick<Agent, 'color'> & Partial<Pick<Agent, 'customColor' | 'avatar' | 'avatarFinish'>>

// An agent as the store keeps it.
export interface AgentRecord {
  id: string
  name: string
  handle: string
  // What it is here, in a few words. Everyone who sees the agent reads it.
  role?: string
  look?: AgentLook
  // Unset: low.
  effort?: AgentEffort
  instructions: string
  wiki: AgentWiki
  // It may open web pages its person points to; unset, it doesn't (docs/adr/0018-paginas-da-web.md).
  web?: true
  // It also searches it, with the installation's key. Never without `web`.
  webSearch?: true
  // Unset: the installation's default.
  ai?: AiChoice
  archived?: boolean
  // Made, and not released to the team yet.
  testing?: boolean
  deleted?: boolean
  createdAt: number
  updatedAt: number
}

export const AGENT_COLORS: readonly AgentColor[] = ['sky', 'indigo', 'violet', 'rose', 'amber', 'green', 'teal', 'graphite']

// The same color for the same agent, everywhere.
export function colorOf(id: string): AgentColor {
  let h = 0
  for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0
  return AGENT_COLORS[h % AGENT_COLORS.length]!
}

// An agent as the Tucano's screens read it (src/shared/types.ts Agent). Its instructions only for whoever may manage
// agents, and so its choice of AI provider and model (`ai`; unset, the installation's default). No account, tools,
// computer or budget of its own here.
export function toAgent(r: AgentRecord, withInstructions: boolean): Agent {
  return {
    color: colorOf(r.id),
    ...r.look,
    id: r.id,
    name: r.name,
    handle: r.deleted ? '' : r.handle,
    role: r.deleted === true ? '' : (r.role ?? ''),
    instructions: withInstructions && !r.deleted ? r.instructions : '',
    modelId: '',
    effort: withInstructions && r.deleted !== true ? (r.effort ?? 'low') : 'low',
    limit: 0,
    used: 0,
    grants: {},
    memory: 'read',
    wiki: r.deleted ? 'none' : r.wiki,
    computer: false,
    web: r.deleted !== true && r.web === true,
    ...(r.deleted !== true && r.webSearch === true ? { webSearch: true as const } : {}),
    browser: false,
    proactive: false,
    archived: !!(r.archived || r.deleted),
    ...(r.testing === true ? { testing: true as const } : {}),
    ...(withInstructions && r.deleted !== true && r.ai !== undefined ? { ai: r.ai } : {}),
    ...(r.deleted ? { deleted: true } : {})
  }
}

export const HANDLE = /^[a-z0-9][a-z0-9_-]{1,31}$/

// "Ana Lúcia (Vendas)" → "ana-lucia-vendas": what @ calls an agent by, from its name when none is given.
export function handleFrom(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 32)
    .replace(/[-_]+$/, '')
}

// The @handles in a message, lowercased, once each, in order of appearance. Handles inside code are quoted content,
// not a call, as the core reads them (src/core/context.ts mentioned).
export function mentionedHandles(text: string): string[] {
  const found = new Set<string>()
  for (const m of text.replace(CODE_SPANS, ' ').matchAll(MENTION)) {
    found.add(m[2]!.toLowerCase())
  }
  return [...found]
}

// Candidates can arrive in any order. Call each visible agent once in order of mention.
export function agentsMentioned<T extends { handle: string | null }>(handles: string[], candidates: T[]): T[] {
  const byHandle = new Map<string, T>()
  for (const agent of candidates) {
    if (!agent.handle) continue
    const handle = agent.handle.toLowerCase()
    if (!byHandle.has(handle)) byHandle.set(handle, agent)
  }
  return handles.map((handle) => byHandle.get(handle)).filter((agent): agent is T => !!agent)
}
