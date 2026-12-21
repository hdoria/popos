// Used by the administrator's transaction and by reconciliation of an older
// backup, where the same agent may still be active or may never have existed.
import { and, eq, isNull, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { drizzleOn } from './drizzle'
import { agents, conversations, documentFolderAgentAccess, routines, tasks } from './schema'
import { WhatsAppStore } from './whatsapp-store'

export async function retireAgent(c: PoolClient, id: string, now: number): Promise<void> {
  const db = drizzleOn(c)
  const [changed] = await db.update(agents)
    .set({ deletedAt: now, archivedAt: sql`coalesce(${agents.archivedAt}, ${now})`, handle: null, instructions: '', wiki: 'none', updatedAt: now })
    .where(and(eq(agents.id, id), isNull(agents.deletedAt)))
    .returning({ id: agents.id })
  if (!changed) return

  await db.update(conversations).set({ agentIds: sql`array_remove(${conversations.agentIds}, ${id})` })
    .where(sql`${id} = ANY(${conversations.agentIds})`)
  await db.delete(documentFolderAgentAccess).where(eq(documentFolderAgentAccess.agentId, id))
  await new WhatsAppStore(c).dropAgent(id)
  await db.delete(routines).where(eq(routines.agentId, id))
  await db.update(tasks).set({ agentId: null }).where(eq(tasks.agentId, id))
  // A DM and its visibility use the old ID. Keep restricted skill assignments
  // too: removing the last ID would make the skill available to every agent.
}
