// Clock routines on PostgreSQL. A person's routine stays theirs even when its destination is a channel.
// A channel routine runs for the administrator who last saved it. Watching it gives no right to change it.
import { randomUUID } from 'node:crypto'
import { and, asc, count, eq, isNotNull, isNull, or } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import { L } from '../../shared/lang'
import { MAX_AGENT_ROUTINES, type Conversation, type Person, type Routine, type RoutineInput } from '../../shared/types'
import { isAdmin } from '../policy-people'
import { shareAdministration } from './administration'
import { canInvoke } from './agent-access'
import { activeAgent, ownerIdIn, presentPerson } from './agents'
import { conversationAt } from './chat'
import { drizzleOn, type Tx } from './drizzle'
import { sees } from './opening'
import { Refusal } from './refusal'
import { cleanRoutine, scheduleNext } from './routine-rules'
import { agents, conversationPeople, conversations, routines, routineWatchers } from './schema'
import { transaction } from './transaction'

type Row = typeof routines.$inferSelect
type Target = Pick<Routine, 'scope' | 'agentId' | 'conversationId'> & { owner?: string | null }

function gone(): never {
  throw new Refusal(L('core.index.thatRoutineNoLongerExists'))
}

async function actor(c: PoolClient, id: string): Promise<Person> {
  const person = await presentPerson(c, id)
  if (!person) throw new Refusal(L('core.people.thatPersonIsNoLongerHere'))
  return person
}

// Older PostgreSQL rows have either comma-separated weekdays or a JSON array in days.
export function routineFromRow(row: Row): Routine {
  const schedule = row.schedule ?? {
    days: row.days.trim().replace(/^\[|\]$/g, '').split(',').map((d) => d.trim()).filter((d) => /^[0-6]$/.test(d)).map(Number),
    time: row.time
  }
  return {
    id: row.id, name: row.name, agentId: row.agentId, conversationId: row.conversationId,
    prompt: row.prompt, schedule, enabled: !!row.schedule && row.enabled, scope: row.scope, createdAt: row.createdAt,
    ...(row.owner ? { owner: row.owner } : {}),
    ...(row.schedule && row.enabled && row.nextAt != null ? { nextAt: row.nextAt } : {}),
    ...(row.lastAt != null ? { lastAt: row.lastAt } : {})
  }
}

function visible(person: Person, ownerId: string, conv: Conversation, target: Target): boolean {
  if (target.scope !== 'channel' && target.owner !== person.id) return false
  if (conv.id !== target.conversationId || conv.archived || conv.pair || !sees(person, conv, ownerId)) return false
  if (!seesAgent(person, [], target.agentId)) return false
  if (conv.kind === 'dm') return target.scope !== 'channel' && conv.name === target.agentId
  return !!conv.name.trim() && conv.members.includes(target.agentId)
}

// For edits and starts, after shareAdministration and the conversation and routine row locks.
// At an automatic start the actor is the routine's recorded owner, checked again as they are now.
export async function canManageRoutine(c: PoolClient, person: Person, ownerId: string, conv: Conversation, target: Target): Promise<boolean> {
  if (target.scope === 'channel' && !isAdmin(person)) return false
  return visible(person, ownerId, conv, target) && !!(await activeAgent(c, target.agentId)) && await canInvoke(c, conv, person.id)
}

const forPerson = (id: string) => or(eq(routines.owner, id), eq(routines.scope, 'channel'))
const watching = (routineId: string, personId: string) => and(eq(routineWatchers.routineId, routineId), eq(routineWatchers.personId, personId))

// An opening uses its own read snapshot. Fetch only this reader's membership and their own subscription.
export async function routinesFor(c: PoolClient, personId: string): Promise<Routine[]> {
  const person = await actor(c, personId)
  const ownerId = await ownerIdIn(c)
  const rows = await drizzleOn(c).select({
    row: routines, kind: conversations.kind, name: conversations.name, owner: conversations.owner,
    closed: conversations.closed, members: conversations.agentIds, joined: conversationPeople.joinedAt,
    watcher: routineWatchers.personId
  }).from(routines)
    .innerJoin(agents, and(eq(agents.id, routines.agentId), isNull(agents.archivedAt)))
    .innerJoin(conversations, eq(conversations.id, routines.conversationId))
    .leftJoin(conversationPeople, and(eq(conversationPeople.conversationId, conversations.id), eq(conversationPeople.personId, personId)))
    .leftJoin(routineWatchers, and(eq(routineWatchers.routineId, routines.id), eq(routineWatchers.personId, personId)))
    .where(and(forPerson(personId), eq(conversations.archived, false), eq(conversations.pair, false)))
    .orderBy(asc(routines.createdAt), asc(routines.id))

  const result: Routine[] = []
  for (const { row, kind, name, owner, closed, members, joined, watcher } of rows) {
    const conv: Conversation = {
      id: row.conversationId, kind, name, owner: owner ?? undefined, members,
      people: closed ? (joined == null ? [] : [{ id: personId, since: joined }]) : undefined
    }
    if (!visible(person, ownerId, conv, row)) continue
    const routine = routineFromRow(row)
    if (watcher && row.scope === 'channel') routine.watchers = [watcher]
    result.push(routine)
  }
  return result
}

// A move holds both conversations in id order. Read the routine again after taking those locks so a
// concurrent move or removal cannot authorize a write against a different destination.
async function lockRoutine(c: PoolClient, personId: string, id: string, moveTo?: string) {
  if (typeof id !== 'string' || !id || id.length > 200 || id.includes('\0')) return gone()
  const db = drizzleOn(c)
  const match = and(eq(routines.id, id), forPerson(personId))
  const [place] = await db.select({ id: routines.conversationId }).from(routines).where(match)
  if (!place) return gone()
  const places = new Map<string, Conversation>()
  for (const key of [...new Set([place.id, moveTo ?? place.id])].sort()) {
    places.set(key, (await conversationAt(c, key, 'FOR SHARE')) ?? gone())
  }
  const [row] = await db.select().from(routines).where(and(match, eq(routines.conversationId, place.id))).for('update')
  if (!row) return gone()
  return { row, conversation: places.get(place.id)!, destination: places.get(moveTo ?? place.id)! }
}

// Both the editor and a confirmed document reminder check the destination in
// the caller's transaction before inserting a schedule.
function scheduleFields(owner: string, input: RoutineInput, now: number) {
  const { agentId, conversationId, prompt, name, schedule, enabled } = input
  return {
    owner, scope: input.scope ?? 'me', agentId, conversationId, name, prompt, schedule,
    days: JSON.stringify(schedule.days), time: schedule.time, enabled,
    nextAt: enabled ? scheduleNext(schedule, now) ?? null : null
  }
}

// Whether an agent may have one more routine on, whoever the others belong to. Agents here keep no limit of their own
// (`maxRoutines`), so the default holds. The caller holds a lock that every caller of this takes.
export async function routineRoom(db: Tx, agentId: string): Promise<boolean> {
  const [on] = await db.select({ n: count() }).from(routines)
    .where(and(eq(routines.agentId, agentId), eq(routines.enabled, true), isNotNull(routines.schedule)))
  return on!.n < MAX_AGENT_ROUTINES
}

export async function insertRoutine(db: Tx, owner: string, input: RoutineInput, now: number): Promise<Routine> {
  const [row] = await db.insert(routines).values({ ...scheduleFields(owner, input, now), id: randomUUID(), createdAt: now }).returning()
  return routineFromRow(row!)
}

export class PostgresRoutines {
  constructor(private readonly pool: Pool) {}

  list(personId: string): Promise<Routine[]> {
    return transaction(this.pool, (c) => routinesFor(c, personId), 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  }

  private write<T>(personId: string, fn: (c: PoolClient, person: Person, ownerId: string) => Promise<T>): Promise<T> {
    return transaction(this.pool, async (c) => {
      await shareAdministration(c)
      return fn(c, await actor(c, personId), await ownerIdIn(c))
    })
  }

  save(personId: string, input: RoutineInput, now = Date.now()): Promise<Routine> {
    return this.write(personId, async (c, person, ownerId) => {
      const { id, name, agentId, conversationId, prompt, enabled, schedule, scope: requested } = cleanRoutine(input, now)
      const prev = id ? await lockRoutine(c, personId, id, conversationId) : undefined
      const scope = requested ?? prev?.row.scope ?? 'me'
      if (prev && prev.row.scope !== scope) return gone()
      const destination = prev?.destination ?? (await conversationAt(c, conversationId, 'FOR SHARE')) ?? gone()
      const target = { scope, owner: personId, conversationId, agentId }
      if (!(await canManageRoutine(c, person, ownerId, destination, target))) return gone()
      const moved = prev && prev.row.conversationId !== conversationId
      if (prev && (moved || prev.row.agentId !== agentId) && !(await canManageRoutine(c, person, ownerId, prev.conversation, prev.row))) return gone()

      // Older clients only send the first time. An explicit single-element list clears the others.
      const previous = prev?.row.schedule
      if (input.schedule.times === undefined && !schedule.once && previous?.time === schedule.time && previous.times) {
        schedule.times = previous.times
      }
      const db = drizzleOn(c)
      const cleaned = { ...target, name, prompt, schedule, enabled }
      if (!prev) return insertRoutine(db, personId, cleaned, now)
      const fields = scheduleFields(personId, cleaned, now)
      const [updated] = await db.update(routines).set(fields).where(eq(routines.id, prev.row.id)).returning()
      const routine = routineFromRow(updated!)
      if (moved) await db.delete(routineWatchers).where(eq(routineWatchers.routineId, routine.id))
      else if (scope === 'channel') {
        const [mine] = await db.select().from(routineWatchers).where(watching(routine.id, personId))
        if (mine) routine.watchers = [personId]
      }
      return routine
    })
  }

  remove(personId: string, id: string): Promise<boolean> {
    return this.write(personId, async (c, person, ownerId) => {
      const { row, conversation } = await lockRoutine(c, personId, id)
      // A person can still delete their own routine by id after losing its destination. Return no details.
      if (row.scope === 'channel' && !(await canManageRoutine(c, person, ownerId, conversation, row))) return gone()
      await drizzleOn(c).delete(routines).where(eq(routines.id, id))
      return row.scope === 'channel'
    })
  }

  watch(personId: string, id: string, on: boolean): Promise<void> {
    return this.write(personId, async (c, person, ownerId) => {
      const { row, conversation } = await lockRoutine(c, personId, id)
      if (typeof on !== 'boolean' || row.scope !== 'channel' || !visible(person, ownerId, conversation, row) || !(await activeAgent(c, row.agentId))) return gone()
      const db = drizzleOn(c)
      if (on) await db.insert(routineWatchers).values({ routineId: id, personId }).onConflictDoNothing()
      else await db.delete(routineWatchers).where(watching(id, personId))
    })
  }
}
