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
import type { ApprovalResult, ApprovalState } from './types'
import { channelName } from './types'

// The tools an agent may propose. create_channel: a closed channel with only whoever asked in it.
export const TOOL_NAMES = ['create_channel'] as const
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
  }
}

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
export type Proposal = ChannelProposal | ServiceProposal

// What nobody sees in a text, but for the joiners and marks that emoji and some scripts need.
const UNSEEN = /(?!\u200C|\u200D|\uFE0E|\uFE0F)[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2800]/gu
// A run of those, of which an emoji or a letter needs one of each at most.
const JOINERS = /(?<kept>(?:\uFE0E|\uFE0F)?(?:\u200C|\u200D)?)(?:\u200C|\u200D|\uFE0E|\uFE0F)*/gu
const SEEN = /(?!\u200C|\u200D|\uFE0E|\uFE0F)\S/u

// A channel's topic as the agent sent it, on one line, cut to its limit and with nothing hidden in it: the person
// approves what they read. Empty when there is nothing to read, undefined when it isn't text.
function topicOf(about: unknown): string | undefined {
  if (about === undefined || about === null) {
    return ''
  }
  if (typeof about !== 'string') {
    return undefined
  }
  const line = about.replaceAll(UNSEEN, '').replaceAll(JOINERS, '$<kept>').replaceAll(/[\p{Cc}\s]+/gu, ' ').trim()
  // Never half of a character written in two units.
  const topic = line.length > TOOL_LIMITS.channelTopic ? `${line.slice(0, TOOL_LIMITS.channelTopic - 1).replace(/\p{Cs}$/u, '')}…` : line
  // Some models write the word where the value goes.
  return SEEN.test(topic) && topic !== 'null' ? topic : ''
}

// The one proposal an answer carries, or none: exactly one call, of a tool offered in that call, with arguments that
// make sense. Two calls, a tool not offered, extra arguments, a missing name or one with nothing left once made a
// channel's name: no proposal. A topic left out is no topic.
export function proposalOf(calls: readonly ToolCall[], offered: readonly ToolName[]): ChannelProposal | undefined {
  if (calls.length !== 1) return undefined
  const call = calls[0]!
  if (!offered.includes(call.name as ToolName) || call.name !== 'create_channel') return undefined
  let args: unknown
  try {
    args = JSON.parse(call.arguments)
  } catch {
    return undefined
  }
  if (!args || typeof args !== 'object' || Array.isArray(args)) return undefined
  const { name: raw, topic: about, ...more }: { name?: unknown; topic?: unknown } = args
  if (Object.keys(more).length > 0 || typeof raw !== 'string' || raw.length > TOOL_LIMITS.channelName) return undefined
  const name = channelName(raw.replace(/^#/, ''))
  const topic = topicOf(about)
  return name !== '' && topic !== undefined ? { tool: 'create_channel', args: { name, ...(topic === '' ? {} : { topic }) } } : undefined
}

// Where a proposal ended. done: approved and run; failed: approved, and it did not go through (the name was taken, or
// the service refused it or could not be reached); revoked: whoever asked, or the agent, no longer had what it takes
// when they approved; expired: past its time. Of a service's call only, running: approved and with the service;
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

export function proposalView(r: ProposalRow, now: number): ToolProposalView {
  const status = statusAt(r, now)
  const result = RESULTS[status]
  return {
    id: r.id,
    ...(r.tool === 'create_channel'
      ? { tool: r.tool, channelName: r.args.name, ...(r.args.topic === undefined ? {} : { channelTopic: r.args.topic }), ...(status === 'done' && r.channelId ? { channelId: r.channelId } : {}) }
      : { tool: r.tool, service: r.args.service, call: r.args.tool, arguments: shownArguments(r.args.arguments) }),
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
export const proposalNote = (p: ChannelProposal, dm: boolean): string =>
  dm
    ? `I can create the closed channel #${p.args.name}, with only you in it. Approve or refuse it below; nothing is created until you approve.`
    : 'I proposed a new closed channel to whoever asked for it. Only they can approve it, and only they will be in it.'

// What became of a channel an agent proposed, as its next answer to the same person is told. An agent put away takes
// its proposals back too, so nobody may have decided a revoked one.
const OUTCOMES: Partial<Record<ProposalStatus, string>> = {
  pending: 'waiting for their decision in the app. Nothing was created.',
  refused: 'they refused it. Nothing was created.',
  expired: 'it expired before they decided. Nothing was created.',
  revoked: 'it ended because an access it needed had changed. Nothing was created.',
  failed: 'they approved it, but a channel they read already has that name. Nothing was created.'
}

// `channel`: the name the channel it made has now, while they still read it and have not set it aside.
export const outcomeLine = (p: Extract<ToolProposalView, { tool: 'create_channel' }>, channel?: string): string | undefined => {
  const created = channel === undefined ? 'they approved it and the channel was created, but it is no longer in their list of channels.' : `they approved it and the channel was created.${channel === p.channelName ? '' : ` Its name is #${channel}.`}`
  const outcome = p.status === 'done' ? created : OUTCOMES[p.status]
  return outcome === undefined ? undefined : `#${p.channelName}: ${outcome}`
}
