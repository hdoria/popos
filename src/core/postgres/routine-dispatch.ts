// Read the destination before taking the conversation turn. All decisions, including
// who may run the routine now, happen again under the locks in that turn.
import { and, eq } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { L } from '../../shared/lang'
import type { Conversation, Person, RoutineRun } from '../../shared/types'
import { drizzleOn } from './drizzle'
import { Refusal } from './refusal'
import { lastDue, scheduleNext } from './routine-rules'
import { canManageRoutine, routineFromRow } from './routines'
import { routines } from './schema'

const gone = (): never => { throw new Refusal(L('core.index.thatRoutineNoLongerExists')) }

export async function destination(pool: Pool, id: string): Promise<string> {
  if (!id || id.length > 200 || id.includes('\0')) return gone()
  const row = (await pool.query<{ conversation_id: string }>('SELECT conversation_id FROM routines WHERE id = $1', [id])).rows[0]
  return row?.conversation_id ?? gone()
}

export async function takeRoutine(c: PoolClient, person: Person, conv: Conversation, owner: string,
  id: string, now: number, due?: number) {
  const db = drizzleOn(c)
  const [row] = await db.select().from(routines).where(and(eq(routines.id, id), eq(routines.conversationId, conv.id))).for('update')
  if (!row) return gone()
  if (due !== undefined && (!row.enabled || row.owner !== person.id || row.nextAt !== due || due > now)) return
  const allowed = await canManageRoutine(c, person, owner, conv, row)
  if (!allowed && due === undefined) return gone()
  const routine = routineFromRow(row)
  const scheduledAt = due === undefined ? now : lastDue(routine.schedule, due, now)
  const run: RoutineRun = { name: row.name, scheduledAt, late: now - scheduledAt > 120_000 }
  // A manual run never consumes a scheduled one. The queue insert and the new
  // deadline commit together, so a second clock looking at this slot sees it taken.
  if (due === undefined) {
    // Nor does it move the last run back: a click from before the clock's run may get its turn after it.
    await db.update(routines).set({ lastAt: Math.max(now, row.lastAt ?? 0) }).where(eq(routines.id, id))
  } else {
    const nextAt = !allowed || routine.schedule.once || routine.schedule.date ? null : scheduleNext(routine.schedule, now) ?? null
    // Consume a slot that failed its permission check. Regaining access later
    // must not send a request for a time when the owner lacked permission.
    const missed = !allowed || now - scheduledAt > 12 * 60 * 60 * 1000
    await db.update(routines).set({ nextAt, enabled: nextAt !== null, ...(!missed ? { lastAt: now } : {}) }).where(eq(routines.id, id))
    if (missed) return
  }
  // Taking its turn changes the routine's row but not its revision: a run ends no other, nor itself.
  return { agentId: row.agentId, prompt: row.prompt, shared: row.scope === 'channel', run, revision: row.revision }
}
