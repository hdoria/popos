// What a restored copy goes through before anyone signs in to it (docs/postgres-restore.md). Used by the disposable
// proof and by `server.js reconcile`, which restores a company's installation (docs/backup.md).
import { eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Pool } from 'pg'
import type { Role } from '../../shared/types'
import { PostgresAdministration } from './administration'
import { retireAgent } from './agent-deletion'
import { ensureKeeper } from './channel-keeper'
import { eraseConversation } from './conversation-removal'
import { drizzleOn } from './drizzle'
import type { RevocationLog } from './revocations'
import { agentQuestions, agentReplies, agents, documentFolderAgentAccess, documentFolders, routines, skills, toolApprovals, whatsappNumbers } from './schema'
import { transaction } from './transaction'

export interface Reconciled {
  // The registry's revocations the copy didn't hold, taken away again, by id; the keys that stopped opening
  // anything and the invites taken back.
  reapplied: string[]
  keysRevoked: number
  invitesRevoked: number
}

// Before anyone signs in to a restored database: takes away again the registry's revocations the copy doesn't
// hold, in the order they were recorded, and records them as done; then makes every key the copy held stop
// opening anything and takes back every invite still open. All in one transaction. A revocation the copy holds
// and the registry doesn't means the registry is not complete for this copy, and nothing is done.
//
// Taking one away again never gives anyone more than the copy did: from a closed channel, it takes out who the
// revocation took out; an open channel becomes closed, with the people the revocation left in it, among those
// still here. Changes that gave access after the copy are not in the registry and are not redone.
export async function reconcile(admin: Pool, log: RevocationLog, now: number): Promise<Reconciled> {
  const recorded = log.read()
  return transaction(admin, async (c) => {
    const held = (await c.query<{ id: string; conversation_id: string | null; agent_id: string | null }>(
      `SELECT id, conversation_id, NULL::text AS agent_id FROM channel_revocations
       UNION ALL SELECT id, NULL, agent_id FROM agent_revocations`
    )).rows
    const known = new Map(recorded.map((r) => [r.id, r]))
    const missing = held.filter((row) => {
      const entry = known.get(row.id)
      return !entry || ('agentId' in entry ? entry.agentId !== row.agent_id : entry.conversationId !== row.conversation_id)
    }).map((row) => row.id)
    if (missing.length) throw new Error(`The revocation registry ${log.path} lacks ${missing.length} revocation(s) the copy holds (${missing.slice(0, 3).join(', ')}); refusing it`)
    const done = new Set(held.map((row) => row.id))
    const reapplied: string[] = []
    for (const r of recorded) {
      if (done.has(r.id)) continue
      if ('agentId' in r) {
        // Even an agent created after this snapshot counts as reconciled. Never recreate it.
        await retireAgent(c, r.agentId, r.at)
        await c.query('INSERT INTO agent_revocations (id, agent_id, at) VALUES ($1, $2, $3)', [r.id, r.agentId, r.at])
        reapplied.push(r.id)
        continue
      }
      const conv = (await c.query<{ kind: string; closed: boolean; pair: boolean }>('SELECT kind, closed, pair FROM conversations WHERE id = $1 FOR UPDATE', [r.conversationId])).rows[0]
      if (r.deleted && conv) {
        if (conv.pair) throw new Error('The revocation registry cannot delete a conversation between two people')
        await eraseConversation(c, r.conversationId)
      } else if (conv?.kind === 'channel' && !conv.pair) {
        if (conv.closed) {
          await c.query('DELETE FROM conversation_people WHERE conversation_id = $1 AND person_id = ANY($2)', [r.conversationId, r.removed])
        } else {
          // Open in the copy: closed now to its later people who read it in the copy (still here, and not
          // restricted to other channels), which narrows it.
          await c.query('DELETE FROM conversation_people WHERE conversation_id = $1', [r.conversationId])
          await c.query(
            `INSERT INTO conversation_people (conversation_id, person_id, joined_at)
              SELECT $1, p.id, $3 FROM people p
               WHERE p.id = ANY($2) AND NOT p.id = ANY($4) AND p.removed_at IS NULL
                 AND (p.role <> 'member' OR p.access IS NULL OR p.access->>'mode' IS DISTINCT FROM 'picked' OR coalesce(p.access->'channels', '[]') ? $1)`,
            [r.conversationId, r.members, r.at, r.removed]
          )
          await c.query('UPDATE conversations SET closed = true WHERE id = $1', [r.conversationId])
        }
        await ensureKeeper(c, r.conversationId, r.at, r.keeper)
      }
      await c.query('INSERT INTO channel_revocations (id, conversation_id, at) VALUES ($1, $2, $3)', [r.id, r.conversationId, r.at])
      reapplied.push(r.id)
    }
    const db = drizzleOn(c)
    // The registry omits changes to read grants. Any agent's access may have been revoked
    // since the copy, including grants held by archived agents or on nested folders.
    await db.update(agents).set({ wiki: 'none' }).where(eq(agents.wiki, 'read'))
    await db.delete(documentFolderAgentAccess)
    await db.update(documentFolders).set({ allAgents: null }).where(isNotNull(documentFolders.allAgents))
    // A phone may have been unlinked since the copy. Its grants, contacts, messages and events cascade.
    await db.delete(whatsappNumbers)
    // The recipe or its assignments may have been withdrawn after the copy.
    await db.update(skills).set({ state: 'archived', updatedAt: sql`greatest(${skills.updatedAt} + 1, ${now})` })
      .where(eq(skills.state, 'active'))
    // The original may have run or cancelled a routine after the snapshot. Keep its schedule for review.
    await db.update(routines).set({ enabled: false, nextAt: null })
    // The original server may have dispatched these calls since the recovery point. Only an ordinary
    // restart may resume them. Keep the requests and completed replies in the restored history.
    await db.update(agentReplies)
      .set({ status: 'failed', reason: 'interrupted', finishedAt: now })
      .where(inArray(agentReplies.status, ['pending', 'running']))
    // A decision made after the snapshot must not become available for a second approval.
    await db.update(toolApprovals)
      .set({ status: 'expired', decidedAt: now })
      .where(eq(toolApprovals.status, 'pending'))
    // A restored question may already have received an answer on the original server.
    await db.update(agentQuestions)
      .set({ status: 'expired', answers: null, closedAt: now })
      .where(eq(agentQuestions.status, 'open'))
    const keys = await c.query('DELETE FROM person_keys')
    // Taken back, not deleted: the first invite still sets the history limit.
    const invites = await c.query('UPDATE invites SET revoked_at = $1 WHERE used_at IS NULL AND revoked_at IS NULL', [now])
    return { reapplied, keysRevoked: keys.rowCount ?? 0, invitesRevoked: invites.rowCount ?? 0 }
  })
}

// What a person could do at some later point than the copy. The registry leaves this out, so ops/backup.ts keeps it
// beside each registry copy.
export interface Standing {
  id: string
  role: Role
  removed: boolean
  purged: boolean
  roles: string[]
  access: unknown
}

// Every person's standing, for `Standing[]`. jsonb compares by its text, which PostgreSQL writes one way only.
export const STANDING_SQL = `SELECT p.id, p.role, p.removed_at IS NOT NULL AS removed, p.purged_at IS NOT NULL AS purged, p.access,
  ARRAY(SELECT role_id FROM person_roles r WHERE r.person_id = p.id ORDER BY 1) AS roles FROM people p ORDER BY p.id`

export interface Lowered {
  removed: string[]
  purged: string[]
  demoted: string[]
  // Still here with another role or access than later on: someone has to compare them before letting them in.
  review: string[]
}

// Removals, purges and demotions made after the copy, made again by the owner under the usual rules. It never
// raises anyone. Run after reconcile, so what these change is already closed.
export async function applyStanding(admin: Pool, later: Standing[]): Promise<Lowered> {
  const now = new Map((await admin.query<Standing>(STANDING_SQL)).rows.map((p) => [p.id, p]))
  const owner = [...now.values()].find((p) => p.role === 'owner' && !p.removed)
  const out: Lowered = { removed: [], purged: [], demoted: [], review: [] }
  const administration = new PostgresAdministration(admin)
  for (const then of later) {
    const here = now.get(then.id)
    if (!here || here.role === 'owner') continue
    if (!owner) throw new Error('The restored database has no owner to repeat the later removals')
    if (then.removed && !here.removed) {
      await administration.removePerson(owner.id, then.id)
      out.removed.push(then.id)
    }
    if (then.purged && !here.purged) {
      await administration.purgePerson(owner.id, then.id)
      out.purged.push(then.id)
    }
    if (then.removed || here.removed) continue
    if (here.role === 'admin' && then.role === 'member') {
      await administration.setBaseRole(owner.id, then.id, 'member')
      out.demoted.push(then.id)
    }
    if (here.roles.some((r) => !then.roles.includes(r)) || JSON.stringify(here.access) !== JSON.stringify(then.access)) out.review.push(then.id)
  }
  return out
}
