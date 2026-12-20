// The chat of an installation on PostgreSQL with its agents (docs/postgres-agents.md): what the server makes once,
// instead of a PostgresChat alone. Its chat writes people's messages and calls the agents they name, `agents` makes
// and changes agents and opens DMs, and `replies` answers. Without a service, people talk and agents don't answer.
//
//   const { chat, agents, replies } = agentChat(pool, { revocations, deliver, service: openAiService(process.env) })
//   await replies.start() // once the migrations ran, before taking connections
//   ...
//   await replies.stop() // when the server stops
import type { Pool } from 'pg'
import { AgentReplies, type AgentRepliesOptions } from './agent-replies'
import { PostgresAgents } from './agents'
import { PostgresChat, type PostgresChatOptions } from './chat'

export function agentChat(pool: Pool, options: Omit<PostgresChatOptions, 'agents'> & AgentRepliesOptions): { chat: PostgresChat; agents: PostgresAgents; replies: AgentReplies } {
  const { service, limits, changed, ...chatOptions } = options
  const replies = new AgentReplies(pool, { ...(service ? { service } : {}), ...(limits ? { limits } : {}), ...(changed ? { changed } : {}) })
  const chat = new PostgresChat(pool, { ...chatOptions, agents: replies })
  replies.attach(chat)
  return { chat, agents: new PostgresAgents(pool, chat), replies }
}
