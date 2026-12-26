// The chat of an installation on PostgreSQL with its agents (docs/postgres-agents.md): what the server makes once,
// instead of a PostgresChat alone. Its chat writes people's messages and calls the agents they name, `agents` makes
// and changes agents and opens DMs, `replies` answers, and `tools` takes the decisions on what answers proposed
// (tool-approvals.ts). Questions an agent asks in a DM are answered by that DM's next message (agent-questions.ts). Without a service, people talk and agents don't answer.
//
//   const { chat, agents, replies } = agentChat(pool, { revocations, deliver, service: openAiService(process.env) })
//   await replies.start() // once the migrations ran, before taking connections
//   await tools.start()
//   ...
//   await Promise.all([replies.stop(), tools.stop()]) // when the server stops
//
// With `connectors`, agents use the services they were given (connector-use.ts). With `computers`, they run code
// (computer-use.ts).
import type { Pool } from 'pg'
import { AgentReplies, type AgentRepliesOptions } from './agent-replies'
import { PostgresAgents } from './agents'
import { aiServices } from './ai-services'
import { PostgresChat, type PostgresChatOptions } from './chat'
import { ConnectorUse } from './connector-use'
import type { PostgresComputers } from './computers'
import type { PostgresConnectors } from './connectors'
import { ToolApprovals } from './tool-approvals'

export function agentChat(pool: Pool, options: Omit<PostgresChatOptions, 'agents'> & Omit<AgentRepliesOptions, 'services'> & { connectors?: PostgresConnectors; computers?: PostgresComputers; actionFailed?: (error: unknown) => void; wikiChanged?: () => void; documentsChanged?: (personIds: string[]) => void }): { chat: PostgresChat; agents: PostgresAgents; replies: AgentReplies; tools: ToolApprovals } {
  const { service, limits, tools: toolLimits, questions, changed, receiptFailed, fileFailed, readPage, search, connectors, computers, actionFailed, wikiChanged, documentsChanged, ...chatOptions } = options
  const services = connectors ? { services: new ConnectorUse(pool, connectors) } : {}
  if (connectors && changed) {
    connectors.requestEnded = changed
  }
  const replies = new AgentReplies(pool, { receiptFailed, fileFailed, ...(readPage ? { readPage } : {}), ...(search ? { search } : {}), ...services, ...(computers ? { computers } : {}), ...(service ? { service } : {}), ...(limits ? { limits } : {}), ...(toolLimits ? { tools: toolLimits } : {}), ...(questions ? { questions } : {}), ...(changed ? { changed } : {}) })
  const chat = new PostgresChat(pool, { ...chatOptions, agents: replies })
  replies.attach(chat)
  // A proposal decided: the channel's events through the chat's queue, and whoever asked hears their replies again.
  const tools = new ToolApprovals(pool, { announce: (out, id) => chat.announce(out, id), ...services, ...(actionFailed ? { failed: actionFailed } : {}), ...(changed ? { changed } : {}), ...(wikiChanged ? { wikiChanged } : {}), ...(documentsChanged ? { documentsChanged } : {}), ...(toolLimits ? { limits: toolLimits } : {}) })
  return { chat, agents: new PostgresAgents(pool, chat, replies, aiServices(service)), replies, tools }
}
