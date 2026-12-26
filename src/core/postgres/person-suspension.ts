// What ends when an account is suspended (PostgresAdministration.suspendPerson, docs/postgres-suspension.md). The
// caller holds the administration lock and has checked who may suspend. Nothing of the person's is deleted but their
// keys: reactivating never brings back anything stopped here. What they had under way (`stopWorkOf`) ends the same
// when they are removed or leave.
import { and, eq, inArray } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import { freeHolds } from './browser-holds'
import { deviceIdFromHash } from './devices'
import { drizzleOn } from './drizzle'
import { forgetBrowsers } from './known-browsers'
import { agentQuestions, agentReplies, emailCodes, routines, toolApprovals } from './schema'

// SQL on `people`: the account was not reactivated since `at`, when something was asked for or a code was made. What
// began before a suspension stays refused once the account is open again.
export const openSince = (at: string): string => `(reactivated_at IS NULL OR reactivated_at <= ${at})`

// What the server ends after the commit: requests of these devices still on their way, and calls to the AI service.
// Nobody who was removed comes back, so everything of theirs is refused by who they are, whatever the device.
export interface Stopped {
  devices?: string[]
  replies: { id: string; requestedBy: string; conversationId: string }[]
  routines: boolean
}

// Their hashes stay known, so an old browser reads "signed out" (PostgresPeople.removedKey), not a wrong key.
export async function revokeKeysOf(c: PoolClient, id: string, now: number): Promise<string[]> {
  const { rows } = await c.query<{ hash: string }>(
    `WITH keys AS (DELETE FROM person_keys WHERE person_id = $1 RETURNING hash, person_id),
      kept AS (INSERT INTO revoked_keys (hash, person_id, revoked_at) SELECT hash, person_id, $2 FROM keys ON CONFLICT (hash) DO NOTHING)
     SELECT hash FROM keys`,
    [id, now]
  )
  return rows.map((r) => r.hash)
}

// Their routines go off, and the replies, approvals and questions of theirs still open end. Only theirs: a run of their
// routine that someone else started and another person's reply in the same conversation go on. The caller holds the
// administration lock alone. One that also takes conversations takes them first, as whoever saves a routine or
// publishes an answer does.
export async function stopWorkOf(c: PoolClient, id: string, now: number): Promise<Omit<Stopped, 'devices'>> {
  const db = drizzleOn(c)
  const paused = await db.update(routines).set({ enabled: false, nextAt: null })
    .where(and(eq(routines.owner, id), eq(routines.enabled, true))).returning({ id: routines.id })
  const replies = await db.update(agentReplies).set({ status: 'cancelled', reason: null, finishedAt: now })
    .where(and(eq(agentReplies.requestedBy, id), inArray(agentReplies.status, ['pending', 'running'])))
    .returning({ id: agentReplies.id, requestedBy: agentReplies.requestedBy, conversationId: agentReplies.conversationId })
  await db.update(toolApprovals).set({ status: 'expired', decidedAt: now })
    .where(and(eq(toolApprovals.requestedBy, id), eq(toolApprovals.status, 'pending')))
  await db.update(agentQuestions).set({ status: 'expired', answers: null, closedAt: now })
    .where(and(eq(agentQuestions.requestedBy, id), eq(agentQuestions.status, 'open')))
  return { replies, routines: paused.length > 0 }
}

export async function stopEverythingOf(c: PoolClient, id: string, now: number): Promise<Stopped> {
  const keys = await revokeKeysOf(c, id, now)
  const work = await stopWorkOf(c, id, now)
  await drizzleOn(c).delete(emailCodes).where(eq(emailCodes.personId, id))
  await forgetBrowsers(c, id)
  await freeHolds(c, { personId: id })
  return { devices: keys.map(deviceIdFromHash), ...work }
}
