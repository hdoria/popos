// Tools an agent may propose on PostgreSQL, with no database (src/core/postgres/tool-approvals.ts applies them): the
// fixed list of tools, what each is offered as to the AI service, how a call it sent back is read, and how a proposal
// reads to whoever asked. Nothing an agent proposes runs on its own: only the person whose message called it
// approves or refuses it, in the app, and the server checks everything again when they do.
//
// A call is read from the service's structured function call (its name and JSON arguments), never from text: words
// in an answer that say "approved" or "create it" authorize nothing. One proposal per answer, for a tool on the list
// and offered to that person in that call; anything else proposes nothing.
import type { ReadTool } from './agent-knowledge-tools'
import type { ApprovalResult, ApprovalState } from './types'
import { channelName } from './types'

// The tools an agent may propose. create_channel: a closed channel with only whoever asked in it.
export const TOOL_NAMES = ['create_channel'] as const
export type ToolName = (typeof TOOL_NAMES)[number]

export const TOOL_LIMITS = {
  ttlMs: 24 * 60 * 60 * 1000, // how long a proposal waits for its decision
  channelName: 80 // characters of a channel's name as the agent sends it
} as const

export type ToolLimits = { [K in keyof typeof TOOL_LIMITS]: number }

// A function tool as the Responses API takes it (POST /v1/responses, `tools`): flat, strict, every property required
// and nothing else allowed.
export interface FunctionTool {
  type: 'function'
  name: ToolName | ReadTool | 'ask_question' // ask_question: src/shared/agent-questions.ts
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
      properties: { name: { type: 'string', description: 'The channel name: a few lowercase words joined by hyphens, like "app-launch".' } },
      required: ['name'],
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

// A proposal the server accepts: a tool on the list and its arguments, checked.
export interface Proposal {
  tool: 'create_channel'
  args: { name: string }
}

// The one proposal an answer carries, or none: exactly one call, of a tool offered in that call, with arguments that
// make sense. Two calls, a tool not offered, extra or missing arguments, or a name with nothing left once made a
// channel's name: no proposal.
export function proposalOf(calls: readonly ToolCall[], offered: readonly ToolName[]): Proposal | undefined {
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
  const keys = Object.keys(args)
  const raw = (args as { name?: unknown }).name
  if (keys.length !== 1 || typeof raw !== 'string' || raw.length > TOOL_LIMITS.channelName) return undefined
  const name = channelName(raw.replace(/^#/, ''))
  return name ? { tool: 'create_channel', args: { name } } : undefined
}

// Where a proposal ended. done: approved and run; failed: approved, and the channel could not be made under that
// name; revoked: whoever asked no longer had what it takes when they approved; expired: past its time.
export type ProposalStatus = 'pending' | 'done' | 'refused' | 'expired' | 'revoked' | 'failed'

// A proposal as whoever asked follows it, on their reply (AgentReplyView.proposal): in the words of an approval
// (ApprovalState, ApprovalResult), with what it would do and, once done, the channel it made.
export interface ToolProposalView {
  id: string
  tool: ToolName
  channelName: string
  status: ProposalStatus
  state: ApprovalState
  result?: ApprovalResult
  channelId?: string
  createdAt: number
  expiresAt: number
  decidedAt?: number
}

// A proposal still pending past its time reads as expired, whether or not anyone tried to decide it.
export function proposalView(r: { id: string; tool: ToolName; args: { name: string }; status: ProposalStatus; channelId: string | null; createdAt: number; expiresAt: number; decidedAt: number | null }, now: number): ToolProposalView {
  const status: ProposalStatus = r.status === 'pending' && now >= r.expiresAt ? 'expired' : r.status
  const approved = status === 'done' || status === 'failed' || status === 'revoked'
  return {
    id: r.id,
    tool: r.tool,
    channelName: r.args.name,
    status,
    state: approved ? 'approved' : status === 'pending' ? 'pending' : status,
    ...(approved ? { result: status === 'done' ? 'done' : status === 'failed' ? 'error' : 'not_run' } : {}),
    ...(status === 'done' && r.channelId ? { channelId: r.channelId } : {}),
    createdAt: r.createdAt,
    expiresAt: r.expiresAt,
    ...(r.decidedAt != null ? { decidedAt: r.decidedAt } : {})
  }
}

// What the agent says in the conversation when its answer is only a proposal: what it proposes, and that whoever
// asked decides. Nothing of what was sent, or of its instructions. In a channel others read it too: it names neither
// the person nor the channel.
export const proposalNote = (p: Proposal, dm: boolean): string =>
  dm
    ? `I can create the closed channel #${p.args.name}, with only you in it. Approve or refuse it below; nothing is created until you approve.`
    : 'I proposed a new closed channel to whoever asked for it. Only they can approve it, and only they will be in it.'
