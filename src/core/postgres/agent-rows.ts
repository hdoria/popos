// Keep list, opening, dispatch and returning rows on one projection.
import type { Pool, PoolClient } from 'pg'
import { type AgentRecord, isAgentWiki } from '../../shared/agents'

export interface AgentRow {
  id: string
  name: string
  handle: string
  instructions: string
  wiki: string
  created_at: string
  updated_at: string
}

// What every read of an agent selects, for toRecord.
export const AGENT_COLUMNS = 'id, name, handle, instructions, wiki, created_at, updated_at'

// A row as the store keeps it. A wiki value the migration's check would never let in reads as 'none'.
export const toRecord = (r: AgentRow): AgentRecord => ({
  id: r.id,
  name: r.name,
  handle: r.handle,
  instructions: r.instructions,
  wiki: isAgentWiki(r.wiki) ? r.wiki : 'none',
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at)
})

export async function activeAgents(db: Pool | PoolClient): Promise<AgentRecord[]> {
  const { rows } = await db.query<AgentRow>(`SELECT ${AGENT_COLUMNS} FROM agents WHERE archived_at IS NULL ORDER BY created_at, id`)
  return rows.map(toRecord)
}
