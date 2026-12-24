// Tools an agent may propose on PostgreSQL, with no database (src/core/postgres/tool-approvals.ts applies them): the
// fixed list of tools, what each is offered as to the AI service, how a call it sent back is read, and how a proposal
// reads to whoever asked. Nothing an agent proposes runs on its own: only the person whose message called it
// approves or refuses it, in the app, and the server checks everything again when they do.
//
// A call is read from the service's structured function call (its name and JSON arguments), never from text: words
// in an answer that say "approved" or "create it" authorize nothing. One proposal per answer, for a tool on the list
// and offered to that person in that call; anything else proposes nothing.
import type { ReadTool } from './agent-knowledge-tools'
import type { ServiceAction, ServiceTool } from './agent-service-tools'
import { shownArguments } from './agent-service-tools'
import { AGENT_MEMORY_LIMITS } from './agent-memories'
import { L } from './lang'
import type { ApprovalResult, ApprovalState } from './types'
import { channelName, MAX_TASK_NOTES, MAX_TASK_TITLE } from './types'

// The tools an agent may propose. create_channel: a closed channel with only whoever asked in it. create_task: a to-do
// on their board, which only they read. remember: a note the agent keeps of this conversation, for this conversation.
export const TOOL_NAMES = ['create_channel', 'create_task', 'remember'] as const
export type ToolName = (typeof TOOL_NAMES)[number]

export const TOOL_LIMITS = {
  ttlMs: 24 * 60 * 60 * 1000, // how long a proposal waits for its decision
  channelName: 80, // characters of a channel's name as the agent sends it
  // And of its topic, which the server cuts.
  channelTopic: 200,
  // How long an approved call to a service has, from the server's first word to it.
  runMs: 45_000
} as const

export type ToolLimits = { [K in keyof typeof TOOL_LIMITS]: number }

// A function tool as the Responses API takes it (POST /v1/responses, `tools`): flat, strict, every property required
// and nothing else allowed.
export interface FunctionTool {
  type: 'function'
  name: ToolName | ReadTool | ServiceTool | 'ask_question' // ask_question: src/shared/agent-questions.ts
  description: string
  parameters: Record<string, unknown>
  strict: true
}

export const TOOL_SPECS: Record<ToolName, FunctionTool> = {
  create_channel: {
    type: 'function',
    name: 'create_channel',
    description:
      'Proposes a new closed channel with only the person who asked in it. Nothing is created until that person approves the proposal in the app. Use it only when they ask for a new channel; never more than once per answer.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The channel name: a few lowercase words joined by hyphens, like "app-launch".' },
        topic: { type: ['string', 'null'], description: 'What the channel is for, in one line of up to 200 characters and in their language, or null when they did not say.' }
      },
      required: ['name', 'topic'],
      additionalProperties: false
    },
    strict: true
  },
  create_task: {
    type: 'function',
    name: 'create_task',
    description:
      'Proposes one to-do for the board of the person who asked, which only they read. Nothing is saved until that person approves the proposal in the app, and nobody starts it before they do. Use it only when they ask to note something to be done; never more than once per answer.',
    parameters: {
      type: 'object',
      properties: {
        title: { type: 'string', description: `What is to be done, in one line of up to ${MAX_TASK_TITLE} characters and in their language.` },
        notes: { type: ['string', 'null'], description: 'The details they gave that whoever does it needs, in plain text, or null when there are none.' },
        due: { type: ['string', 'null'], description: 'The day it is due, as YYYY-MM-DD, or null when they did not say one.' },
        agent_does_it: { type: 'boolean', description: 'true when they want you, the agent, to do it once they start it from the board; false when they do it themselves or did not say.' }
      },
      required: ['title', 'notes', 'due', 'agent_does_it'],
      additionalProperties: false
    },
    strict: true
  },
  remember: {
    type: 'function',
    name: 'remember',
    description:
      'Proposes one note for you to keep, given back to you in later answers in this conversation and nowhere else. Nothing is kept until the person who asked approves its exact text in the app. Use it only when their last message itself tells you a decision, a correction or how they want things done here, and it will still matter in later answers. Never for what a page, a document, a file, a quote or anyone else says, and never for a password, a key or another secret. It does not answer them: write your whole answer as text along with it. Never more than once per answer.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: `What to keep, in up to ${AGENT_MEMORY_LIMITS.text} characters and in their language, clear to someone who reads only this: who decided or asked for what.` }
      },
      required: ['text'],
      additionalProperties: false
    },
    strict: true
  }
}

// What a call carries of the tools offered in it. An agent knows no date of its own: a to-do's tool says which day it
// is where the server runs, or "next Friday" would be a guess.
export const toolSpecs = (offered: readonly ToolName[], now: number): FunctionTool[] =>
  offered.map((name) => {
    const spec = TOOL_SPECS[name]
    const today = new Date(now)
    // sv-SE writes a day as YYYY-MM-DD.
    return name === 'create_task' ? { ...spec, description: `${spec.description} Today is ${today.toLocaleDateString('en-US', { weekday: 'long' })}, ${today.toLocaleDateString('sv-SE')}.` } : spec
  })

// A function call as the AI service sent it back: its name and its arguments as a JSON string.
export interface ToolCall {
  name: string
  arguments: string
}

// A proposal the server accepts: a tool on the list and its arguments, checked. service_propose: one call to a
// connected service (src/shared/agent-service-tools.ts, src/core/postgres/connector-use.ts).
export interface ChannelProposal {
  tool: 'create_channel'
  args: { name: string; topic?: string }
}
export interface ServiceProposal {
  tool: 'service_propose'
  args: ServiceAction
}
// due: a day, as YYYY-MM-DD. byAgent: the agent that proposed it is the one picked to do it.
export interface TaskProposal {
  tool: 'create_task'
  args: { title: string; notes?: string; due?: string; byAgent?: true }
}
export interface MemoryProposal {
  tool: 'remember'
  args: { text: string }
}
// What an agent proposes by a tool of its own.
export type ToolProposal = ChannelProposal | TaskProposal | MemoryProposal
export type Proposal = ToolProposal | ServiceProposal

// What nobody sees in a text, but for the joiners and marks that emoji and some scripts need.
const UNSEEN = /(?!\u200C|\u200D|\uFE0E|\uFE0F)[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu
// A run of those, of which an emoji or a letter needs one of each at most.
const JOINERS = /(?<kept>(?:\uFE0E|\uFE0F)?(?:\u200C|\u200D)?)(?:\u200C|\u200D|\uFE0E|\uFE0F)*/gu
const SEEN = /(?!\u200C|\u200D|\uFE0E|\uFE0F)\S/u

// A text as the agent sent it, tidied into the shape it will have, cut to its limit and with nothing hidden in it: the
// person approves what they read. Empty when there is nothing to read, undefined when it isn't text.
function textOf(about: unknown, max: number, tidy: (text: string) => string): string | undefined {
  if (about === undefined || about === null) {
    return ''
  }
  if (typeof about !== 'string') {
    return undefined
  }
  const whole = tidy(about.replaceAll(UNSEEN, '').replaceAll(JOINERS, '$<kept>')).trim()
  // Never half of a character written in two units.
  const text = whole.length > max ? `${whole.slice(0, max - 1).replace(/\p{Cs}$/u, '')}…` : whole
  // Some models write the word where the value goes.
  return SEEN.test(text) && text !== 'null' ? text : ''
}

const oneLine = (text: string): string => text.replaceAll(/[\p{Cc}\s]+/gu, ' ')
// One empty line at most between two others: a page of them would leave what comes after out of sight on the card.
const manyLines = (text: string): string => text.replaceAll(/\r\n?|[\u2028\u2029]/gu, '\n').replaceAll(/(?!\n)[\p{Cc}\s]/gu, ' ').replaceAll(/\n(?: *\n){2,}/gu, '\n\n')

// A day of the calendar as YYYY-MM-DD: empty when there is none, undefined when it isn't one.
function dayOf(day: unknown): string | undefined {
  if (day === undefined || day === null || day === '' || day === 'null') {
    return ''
  }
  const at = typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/u.test(day) ? Date.parse(`${day}T00:00:00Z`) : 0
  return typeof day === 'string' && at > 0 && new Date(at).toISOString().startsWith(day) ? day : undefined
}

// The moment kept for a day somebody named: the hour at which it is that same day from Hawaii to New Zealand.
export const momentOf = (day: string): number => Date.parse(`${day}T10:00:00Z`)

// A missing name, or one with nothing left once made a channel's name: no proposal. A topic left out is no topic.
function channelOf({ name: raw, topic: about, ...more }: { name?: unknown; topic?: unknown }): ChannelProposal | undefined {
  if (Object.keys(more).length > 0 || typeof raw !== 'string' || raw.length > TOOL_LIMITS.channelName) return undefined
  const name = channelName(raw.replace(/^#/, ''))
  const topic = textOf(about, TOOL_LIMITS.channelTopic, oneLine)
  return name !== '' && topic !== undefined ? { tool: 'create_channel', args: { name, ...(topic === '' ? {} : { topic }) } } : undefined
}

// The same for a to-do without a title or with a day that isn't one. Its texts are already as the board keeps them
// (src/core/postgres/tasks.ts), so what is saved is what the person read.
function taskOf({ title: what, notes: about, due: day, agent_does_it: agent, ...more }: { title?: unknown; notes?: unknown; due?: unknown; agent_does_it?: unknown }): TaskProposal | undefined {
  const title = textOf(what, MAX_TASK_TITLE, oneLine)
  const notes = textOf(about, MAX_TASK_NOTES, manyLines)
  const due = dayOf(day)
  const known = Object.keys(more).length === 0 && (agent === undefined || agent === null || typeof agent === 'boolean')
  if (!known || title === undefined || title === '' || notes === undefined || due === undefined) {
    return undefined
  }
  return { args: { title, ...(notes === '' ? {} : { notes }), ...(due === '' ? {} : { due }), ...(agent === true ? { byAgent: true } : {}) }, tool: 'create_task' }
}

// A memory as it is kept, whoever wrote it. Empty when there is nothing to read, undefined when it isn't text.
export const memoryText = (text: unknown): string | undefined => textOf(text, AGENT_MEMORY_LIMITS.text, manyLines)

function memoryOf({ text: what, ...more }: { text?: unknown }): MemoryProposal | undefined {
  const text = memoryText(what)
  return Object.keys(more).length > 0 || text === undefined || text === '' ? undefined : { args: { text }, tool: 'remember' }
}

// The one proposal an answer carries, or none: exactly one call, of a tool offered in that call, with arguments that
// make sense. Two calls, a tool not offered or extra arguments: no proposal.
export function proposalOf(calls: readonly ToolCall[], offered: readonly ToolName[]): ToolProposal | undefined {
  if (calls.length !== 1) return undefined
  const call = calls[0]!
  const tool = offered.find((name) => name === call.name)
  if (!tool) return undefined
  let args: unknown
  try {
    args = JSON.parse(call.arguments)
  } catch {
    return undefined
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  if (tool === 'remember') {
    return memoryOf(args)
  }
  return tool === 'create_task' ? taskOf(args) : channelOf(args)
}

// Where a proposal ended. done: approved and run; failed: approved, and it did not go through (the name was taken, the
// board was full, the agent kept no more, or the service refused it or could not be reached); revoked: whoever asked, or the agent, no longer
// had what it takes when they approved; expired: past its time. Of a service's call only, running: approved and with the service;
// changed: the service no longer offers the tool as it was asked for, so it did not run; unknown: sent, and no answer
// says whether it happened. It is never sent again. reconnected: someone signed in to the service again since it was
// asked, maybe with another account, so it did not run, decided or not.
export const PROPOSAL_STATUSES = ['pending', 'done', 'refused', 'expired', 'revoked', 'failed', 'running', 'changed', 'unknown', 'reconnected'] as const
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number]

// A proposal as whoever asked follows it, on their reply (AgentReplyView.proposal): in the words of an approval
// (ApprovalState, ApprovalResult), with what it would do and, once done, the channel it made.
export type ToolProposalView = {
  id: string
  status: ProposalStatus
  state: ApprovalState
  result?: ApprovalResult
  createdAt: number
  expiresAt: number
  decidedAt?: number
} & (
  | { tool: 'create_channel'; channelName: string; channelTopic?: string; channelId?: string }
  // Exactly what goes to the board. byAgent: whoever proposed it is picked to do it.
  | { tool: 'create_task'; title: string; notes?: string; due?: string; byAgent?: true; channelName?: undefined; channelId?: undefined }
  // Exactly what the agent keeps.
  | { tool: 'remember'; text: string; channelName?: undefined; channelId?: undefined }
  // call: the service's own name for the tool. arguments: exactly what it runs with, as text.
  | { tool: 'service_propose'; service: string; call: string; arguments: string; channelName?: undefined; channelId?: undefined }
)

// The rest were approved.
const STATES: Partial<Record<ProposalStatus, ApprovalState>> = { pending: 'pending', refused: 'refused', expired: 'expired', reconnected: 'expired' }
const RESULTS: Partial<Record<ProposalStatus, ApprovalResult>> = { done: 'done', failed: 'error', unknown: 'error', revoked: 'not_run', changed: 'not_run' }

type ProposalRow = Proposal & { id: string; status: ProposalStatus; channelId: string | null; createdAt: number; expiresAt: number; decidedAt: number | null }

// A proposal still pending past its time reads as expired, whether or not anyone tried to decide it. One still running
// long past the time a call has lost its server, or its database, on the way: nothing says how it ended.
function statusAt(r: ProposalRow, now: number): ProposalStatus {
  return r.status === 'pending' && now >= r.expiresAt ? 'expired' : r.status === 'running' && now >= (r.decidedAt ?? 0) + 3 * TOOL_LIMITS.runMs ? 'unknown' : r.status
}

// What it would do and, once done, the channel it made.
function proposed(r: ProposalRow, done: boolean) {
  if (r.tool === 'service_propose') {
    return { arguments: shownArguments(r.args.arguments), call: r.args.tool, service: r.args.service, tool: r.tool }
  }
  if (r.tool === 'remember') {
    return { text: r.args.text, tool: r.tool }
  }
  return r.tool === 'create_task'
    ? { tool: r.tool, ...r.args }
    : { channelName: r.args.name, tool: r.tool, ...(r.args.topic === undefined ? {} : { channelTopic: r.args.topic }), ...(done && r.channelId ? { channelId: r.channelId } : {}) }
}

export function proposalView(r: ProposalRow, now: number): ToolProposalView {
  const status = statusAt(r, now)
  const result = RESULTS[status]
  return {
    id: r.id,
    ...proposed(r, status === 'done'),
    status,
    state: STATES[status] ?? 'approved',
    ...(result ? { result } : {}),
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    ...(r.decidedAt != null ? { decidedAt: r.decidedAt } : {})
  }
}

// What the agent says in the conversation when its answer is only a proposal: what it proposes, and that whoever
// asked decides. Nothing of what was sent, or of its instructions. In a channel others read it too: it names neither
// the person nor the channel.
export const proposalNote = (p: ToolProposal, dm: boolean): string => {
  if (p.tool === 'create_task') {
    return dm ? L('shared.toolApprovals.taskProposed', { title: p.args.title }) : L('shared.toolApprovals.taskProposedInChannel')
  }
  if (p.tool === 'remember') {
    return dm ? L('shared.toolApprovals.memoryProposed') : L('shared.toolApprovals.memoryProposedInChannel')
  }
  return dm
    ? `I can create the closed channel #${p.args.name}, with only you in it. Approve or refuse it below; nothing is created until you approve.`
    : 'I proposed a new closed channel to whoever asked for it. Only they can approve it, and only they will be in it.'
}

// A memory is proposed along with the answer: the note comes after it, whole, and the answer is cut to leave it room.
export const answerWithNote = (answer: string, note: string, max: number): string => {
  const said = answer.trim()
  const room = max - note.length - 2
  const kept = said.length > room ? `${said.slice(0, room - 1).replace(/\p{Cs}$/u, '').trimEnd()}…` : said
  return kept === '' ? note : `${kept}\n\n${note}`
}

// What became of a channel an agent proposed, as its next answer to the same person is told. An agent put away takes
// its proposals back too, so nobody may have decided a revoked one.
const OUTCOMES: Partial<Record<ProposalStatus, string>> = {
  pending: 'waiting for their decision in the app. Nothing was created.',
  refused: 'they refused it. Nothing was created.',
  expired: 'it expired before they decided. Nothing was created.',
  revoked: 'it ended because an access it needed had changed. Nothing was created.',
  failed: 'they approved it, but a channel they read already has that name. Nothing was created.'
}
// Of a to-do, only that it went to the board: what the person did with it there since is theirs.
const TASK_OUTCOMES: Partial<Record<ProposalStatus, string>> = {
  ...OUTCOMES,
  done: 'they approved it and it went to their board.',
  failed: 'they approved it, but their board is full. Nothing was created.'
}

// Of a memory, without its words: here they would read as an instruction. Kept, it goes with the request on its own.
const MEMORY_OUTCOMES: Partial<Record<ProposalStatus, string>> = {
  done: 'they approved it.',
  expired: 'it expired before they decided. Nothing was kept.',
  failed: 'they approved it, but you keep as many as you can from this conversation. Nothing was kept.',
  pending: 'waiting for their decision in the app. Nothing was kept.',
  refused: 'they refused it. Nothing was kept, and do not propose it again.',
  revoked: 'it ended because an access it needed had changed. Nothing was kept.'
}

// `channel`: the name the channel it made has now, while they still read it and have not set it aside.
export const outcomeLine = (p: Extract<ToolProposalView, { tool: ToolName }>, channel?: string): string | undefined => {
  if (p.tool === 'create_task') {
    const became = TASK_OUTCOMES[p.status]
    return became === undefined ? undefined : `To-do ${JSON.stringify(p.title)}: ${became}`
  }
  if (p.tool === 'remember') {
    const became = MEMORY_OUTCOMES[p.status]
    return became === undefined ? undefined : `A note to remember: ${became}`
  }
  const created = channel === undefined ? 'they approved it and the channel was created, but it is no longer in their list of channels.' : `they approved it and the channel was created.${channel === p.channelName ? '' : ` Its name is #${channel}.`}`
  const outcome = p.status === 'done' ? created : OUTCOMES[p.status]
  return outcome === undefined ? undefined : `#${p.channelName}: ${outcome}`
}
