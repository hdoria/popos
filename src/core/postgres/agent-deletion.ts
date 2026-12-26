// Used by the administrator's transaction and by reconciliation of an older
// backup, where the same agent may still be active or may never have existed.
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { drizzleOn } from './drizzle'
import { tellFreed } from './browser-holds'
import { agentMemories, agents, browserSessions, computerAccess, connectorAccess, conversations, documentFolderAgentAccess, routines, tasks, teamAgents, toolApprovals } from './schema'
import { forgetWordsOf } from './proposal-words'
import { WhatsAppStore } from './whatsapp-store'

export async function retireAgent(c: PoolClient, id: string, now: number) {
  const db = drizzleOn(c)
  const [changed] = await db.update(agents)
    .set({ deletedAt: now, archivedAt: sql`coalesce(${agents.archivedAt}, ${now})`, handle: null, role: '', instructions: '', wiki: 'none', web: false, webSearch: false, aiProvider: null, aiModel: null, aiAccount: null, updatedAt: now })
    .where(and(eq(agents.id, id), isNull(agents.deletedAt)))
    .returning({ id: agents.id })
  if (!changed) return

  const inChannel = sql`${id} = ANY(${conversations.agentIds})`
  const channels = await db.select({ id: conversations.id, led: sql<boolean>`${conversations.leadAgentId} IS NOT DISTINCT FROM ${id}` })
    .from(conversations).where(inChannel).for('no key update')
  // A channel it led goes back to answering only who is mentioned.
  await db.update(conversations).set({
    agentIds: sql`array_remove(${conversations.agentIds}, ${id})`,
    answers: sql`CASE WHEN ${conversations.leadAgentId} = ${id} THEN 'mention' ELSE ${conversations.answers} END`,
    leadAgentId: sql`nullif(${conversations.leadAgentId}, ${id})`
  }).where(inChannel)
  await db.delete(documentFolderAgentAccess).where(eq(documentFolderAgentAccess.agentId, id))
  await db.delete(connectorAccess).where(eq(connectorAccess.agentId, id))
  await db.delete(computerAccess).where(eq(computerAccess.agentId, id))
  // The words of what it proposed that was never made.
  await forgetWordsOf(c, [id])
  // What it kept of conversations, and what it proposed to keep.
  await db.delete(agentMemories).where(eq(agentMemories.agentId, id))
  await db.update(toolApprovals).set({ args: sql`'{}'::jsonb` }).where(and(eq(toolApprovals.agentId, id), eq(toolApprovals.tool, 'remember')))
  await db.delete(browserSessions).where(eq(browserSessions.agentId, id))
  await tellFreed(c)
  await db.delete(teamAgents).where(eq(teamAgents.agentId, id))
  await new WhatsAppStore(c).dropAgent(id)
  const removed = await db.delete(routines).where(eq(routines.agentId, id)).returning({ owner: routines.owner })
  const unassigned = await db.update(tasks).set({ agentId: null }).where(eq(tasks.agentId, id)).returning({ owner: tasks.owner })
  // A DM and its visibility use the old ID, so it stays in the selection of whoever had it.
  // One deleted in test stays in test: visibleAgents names deleted agents too, and this is what
  // keeps its name from whoever never saw it. Keep restricted skill assignments
  // too: removing the last ID would make the skill available to every agent.
  return {
    channels,
    routineOwners: new Set(removed.flatMap(r => r.owner ? [r.owner] : [])),
    taskOwners: new Set(unassigned.map(t => t.owner))
  }
}
