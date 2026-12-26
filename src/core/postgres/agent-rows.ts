// Keep list, opening, dispatch and returning rows on one projection.
import type { Pool, PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import { type AgentLook, type AgentRecord, isAgentWiki, toAgent } from '../../shared/agents'
import type { AiProvider } from '../../shared/ai-providers'
import type { AgentEffort } from '../../shared/effort'
import type { Agent, Person } from '../../shared/types'
import { finishOf } from '../agent-look'

export interface AgentRow {
  id: string
  name: string
  handle: string | null
  role: string
  look: AgentLook | null
  effort: AgentEffort
  instructions: string
  wiki: string
  ai_provider: AiProvider | null
  ai_model: string | null
  ai_account: string | null
  created_at: string
  updated_at: string
  testing: boolean
  web: boolean
  web_search: boolean
  archived_at: string | null
  deleted_at: string | null
}

// What every read of an agent selects, for toRecord.
export const AGENT_COLUMNS = 'id, name, handle, role, look, effort, instructions, wiki, ai_provider, ai_model, ai_account, testing, web, web_search, created_at, updated_at, archived_at, deleted_at'

// A look saved before the plush may still name the fur it replaced.
function savedLook({ avatarFinish, ...look }: AgentLook): AgentLook {
  const finish = finishOf(avatarFinish)
  return { ...look, ...(finish === undefined ? {} : { avatarFinish: finish }) }
}

// A row as the store keeps it. A wiki value the migration's check would never let in reads as 'none'.
export const toRecord = (r: AgentRow): AgentRecord => ({
  id: r.id,
  name: r.name,
  handle: r.handle ?? '',
  ...(r.role === '' ? {} : { role: r.role }),
  ...(r.look === null ? {} : { look: savedLook(r.look) }),
  effort: r.effort,
  instructions: r.instructions,
  wiki: isAgentWiki(r.wiki) ? r.wiki : 'none',
  ...(r.ai_provider !== null && r.ai_model !== null ? { ai: { provider: r.ai_provider, model: r.ai_model, ...(r.ai_account === null ? {} : { account: r.ai_account }) } } : {}),
  archived: r.archived_at != null,
  ...(r.testing ? { testing: true } : {}),
  ...(r.web ? { web: true } : {}),
  ...(r.web_search ? { webSearch: true } : {}),
  ...(r.deleted_at != null ? { deleted: true } : {}),
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at)
})

export async function activeAgents(db: Pool | PoolClient): Promise<AgentRecord[]> {
  const { rows } = await db.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE archived_at IS NULL ORDER BY created_at, id`)
  return rows.map(toRecord)
}

// The ones someone can add to a channel, a team or a person's selection: an agent in test waits for its release, and is
// only in the selection of whoever imported it (agent-transfer.ts).
export async function releasedAgents(db: Pool | PoolClient): Promise<AgentRecord[]> {
  const active = await activeAgents(db)
  return active.filter((agent) => agent.testing !== true)
}

// Keep archived and deleted authors in history. Routing, assignments and new channel
// memberships still use only active agents.
export async function visibleAgents(db: PoolClient, actor: Person, manage: boolean): Promise<Agent[]> {
  const { rows } = await db.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents ORDER BY created_at, id`)
  return rows.filter((r) => seesAgent(actor, [], r.id)).map((r) => toAgent(toRecord(r), manage))
}
