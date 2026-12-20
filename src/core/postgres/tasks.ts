// A person's to-dos on the board (Quadro) on PostgreSQL (docs/postgres-tasks.md), with the contract of the SQLite core
// (tasks, saveTask and removeTask in src/core/index.ts, Task and TaskInput in src/shared/types.ts), made asynchronous.
//
// The list is its person's alone: every read and write names the caller as owner, so no role, the owner's or an
// admin's included, reads or changes another's. Whoever acts is read again from the database by the id the server's
// sign-in found: someone removed is refused. An id that isn't one of the caller's to-dos gets the same answer as one
// that never existed, and an agent the caller doesn't see the same answer as one that isn't there.
//
// The agent picked is one the caller sees now, as on SQLite. Where it is posted is the agent's DM: PostgreSQL keeps no
// agents in channels yet, so a conversation set on a to-do is refused, whatever it names. The chat starts a task in its message transaction.
//
// A person's writes take turns under TASKS_LOCK and their id, after the shared administration lock: two new to-dos at
// once each go above the other, the limit counts what committed, and an edit never lands on a to-do removed meanwhile.
import { randomUUID } from 'node:crypto'
import { and, asc, count, eq, min, sql } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import { L, locale } from '../../shared/lang'
import { MAX_TASK_NOTES, MAX_TASK_TITLE, type Conversation, type Person, type Task } from '../../shared/types'
import { shareAdministration } from './administration'
import { presentPerson, reserveDm } from './agents'
import { drizzleOn } from './drizzle'
import { activeAgents } from './opening'
import { Refusal } from './refusal'
import { messageReceipts, tasks } from './schema'
import { transaction } from './transaction'

// Each person's to-do writes take turns under this lock and the hash of their id.
const TASKS_LOCK = 731_804_303
async function lockTasks(c: PoolClient, actor: string): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [TASKS_LOCK, actor])
}

export const TASK_LIMITS = {
  perPerson: 500, // to-dos on one person's list
  id: 200, // characters of an id a page names
  position: 1e15, // how far from zero a place in the list goes
  dueAt: 8.64e15 // the last millisecond a Date holds
} as const

type Row = typeof tasks.$inferSelect

// A row as the contract has it: unset fields left out.
export function taskFromRow(row: Row): Task {
  return {
    id: row.id,
    owner: row.owner,
    title: row.title,
    position: row.position,
    createdAt: row.createdAt,
    ...(row.notes ? { notes: row.notes } : {}),
    ...(row.agentId ? { agentId: row.agentId } : {}),
    ...(row.conversationId ? { conversationId: row.conversationId } : {}),
    ...(row.dueAt ? { dueAt: row.dueAt } : {})
  }
}

const refuse = (key: string): never => {
  throw new Refusal(L(key))
}
const invalid = (): never => refuse('core.postgresTasks.invalid')
const gone = (): never => refuse('core.index.thatTaskNoLongerExists')

// A to-do's text as kept, as on SQLite: no control characters but newlines, trimmed, no longer than `max`.
const cleanText = (s: string, max: number): string =>
  s
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, '')
    .trim()
    .slice(0, max)

// What a page sent for one field: absent (keep it), cleared (null, '' or 0 where the page clears with it), or a value.
const KEEP = Symbol('keep')
const CLEAR = null

function idOf(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined
  if (typeof v !== 'string' || v.length > TASK_LIMITS.id) gone()
  return v as string
}

function titleOf(v: unknown): string {
  if (typeof v !== 'string') invalid()
  const title = cleanText(v as string, MAX_TASK_TITLE).replace(/\s+/g, ' ')
  return title || refuse('core.index.writeWhatIsToBeDone')
}

function notesOf(v: unknown): string | null | typeof KEEP {
  if (v === undefined) return KEEP
  if (v === null) return CLEAR
  if (typeof v !== 'string') invalid()
  return cleanText(v as string, MAX_TASK_NOTES) || CLEAR
}

function textIdOf(v: unknown): string | null | typeof KEEP {
  if (v === undefined) return KEEP
  if (v === null || v === '') return CLEAR
  if (typeof v !== 'string') invalid()
  return v as string
}

function dueOf(v: unknown): number | null | typeof KEEP {
  if (v === undefined) return KEEP
  if (v === null || v === 0) return CLEAR
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > TASK_LIMITS.dueAt) invalid()
  return Math.round(v as number) || CLEAR
}

function positionOf(v: unknown): number | typeof KEEP {
  if (v === undefined || v === null) return KEEP
  if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > TASK_LIMITS.position) invalid()
  return v as number
}

// The params of saveTask's `task`, checked before any transaction.
interface Asked {
  id: string | undefined
  title: string
  notes: string | null | typeof KEEP
  agentId: string | null | typeof KEEP
  conversationId: string | null | typeof KEEP
  dueAt: number | null | typeof KEEP
  position: number | typeof KEEP
}

function asked(input: unknown): Asked {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid()
  const t = input as Record<string, unknown>
  const out: Asked = {
    id: idOf(t['id']),
    title: titleOf(t['title']),
    notes: notesOf(t['notes']),
    agentId: textIdOf(t['agentId']),
    conversationId: textIdOf(t['conversationId']),
    dueAt: dueOf(t['dueAt']),
    position: positionOf(t['position'])
  }
  // Only the agent's DM, until channels keep their agents here.
  if (typeof out.conversationId === 'string') refuse('core.postgresTasks.unsupported')
  return out
}

export class PostgresTasks {
  private readonly limit: number

  constructor(
    private readonly pool: Pool,
    o: { limit?: number } = {}
  ) {
    this.limit = o.limit ?? TASK_LIMITS.perPerson
  }

  // This person's to-dos, smallest position first. An agent they no longer see, or one set aside, is left out of each.
  list(actorId: string): Promise<Task[]> {
    return transaction(
      this.pool,
      async (c) => {
        const actor = await this.actor(c, actorId)
        const rows = await drizzleOn(c).select().from(tasks).where(eq(tasks.owner, actor.id)).orderBy(asc(tasks.position), asc(tasks.createdAt), asc(tasks.id))
        const seen = await this.seenAgents(c, actor)
        return rows.map((r) => shown(r, seen))
      },
      'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    )
  }

  // A new to-do (no id) at the top of the list, or this person's own one changed. Fields left out keep what they had.
  async save(actorId: string, input: unknown, now = Date.now()): Promise<Task> {
    const a = asked(input)
    return transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const actor = await this.actor(c, actorId)
      await lockTasks(c, actor.id)
      const db = drizzleOn(c)
      const prev = a.id
        ? ((
            await db
              .select()
              .from(tasks)
              .where(and(eq(tasks.id, a.id), eq(tasks.owner, actor.id)))
          )[0] ?? gone())
        : undefined
      const seen = await this.seenAgents(c, actor)
      const agentId = a.agentId === KEEP ? (prev?.agentId ?? null) : a.agentId
      if (a.agentId !== KEEP && agentId && !seen.has(agentId)) refuse('core.index.pickOneOfTheTeamsAgents')
      const fields = {
        title: a.title,
        notes: a.notes === KEEP ? (prev?.notes ?? null) : a.notes,
        agentId,
        conversationId: null,
        dueAt: a.dueAt === KEEP ? (prev?.dueAt ?? null) : a.dueAt
      }
      if (prev) {
        const position = a.position === KEEP ? prev.position : a.position
        const [row] = await db
          .update(tasks)
          .set({ ...fields, position })
          .where(and(eq(tasks.id, prev.id), eq(tasks.owner, actor.id)))
          .returning()
        return shown(row!, seen)
      }
      const [held] = await db
        .select({ n: count(), top: min(tasks.position) })
        .from(tasks)
        .where(eq(tasks.owner, actor.id))
      if ((held?.n ?? 0) >= this.limit) refuse('core.postgresTasks.tooMany')
      const position = a.position === KEEP ? (held?.top == null ? 0 : held.top - 1) : a.position
      const [row] = await db
        .insert(tasks)
        .values({
          id: randomUUID(),
          owner: actor.id,
          ...fields,
          position,
          createdAt: now
        })
        .returning()
      return shown(row!, seen)
    })
  }

  // This person's to-do taken off their list. Whether one was: anything else (another's, one gone, an id no one
  // has) changes nothing and says nothing more.
  async remove(actorId: string, id: unknown): Promise<boolean> {
    if (typeof id !== 'string' || !id || id.length > TASK_LIMITS.id) return false
    return transaction(this.pool, async (c) => {
      await shareAdministration(c)
      const actor = await this.actor(c, actorId)
      await lockTasks(c, actor.id)
      const removed = await drizzleOn(c)
        .delete(tasks)
        .where(and(eq(tasks.id, id), eq(tasks.owner, actor.id)))
        .returning({ id: tasks.id })
      return removed.length > 0
    })
  }

  // Whoever acts, while they are here.
  private async actor(c: PoolClient, actorId: string): Promise<Person> {
    return (await presentPerson(c, actorId)) ?? refuse('core.postgresTasks.notAllowed')
  }

  // The agents this person sees now, set-aside ones left out.
  private async seenAgents(c: PoolClient, actor: Person): Promise<Set<string>> {
    return new Set((await activeAgents(c)).filter((agent) => seesAgent(actor, [], agent.id)).map((agent) => agent.id))
  }
}

// A row as its person reads it: the agent only while they see it.
function shown(row: Row, seen: ReadonlySet<string>): Task {
  const task = taskFromRow(row)
  if (task.agentId && !seen.has(task.agentId)) delete task.agentId
  return task
}

// A task starts exactly once, even across two tabs. The space reserves a receipt id that a page
// cannot pass as a clientId. Only return the DM id on retry, after the chat has checked access again.
export async function takeTask(c: PoolClient, actor: Person, taskId: string, turn: string | Conversation, now: number, online: boolean) {
  if (!taskId || taskId.length > TASK_LIMITS.id) gone()
  await lockTasks(c, actor.id)
  const db = drizzleOn(c)
  const clientId = `task ${taskId}`
  const mine = and(eq(tasks.owner, actor.id), eq(tasks.id, taskId))
  const [task] = await db.select().from(tasks).where(mine)
  if (!task) {
    const [sent] = await db.select({ id: messageReceipts.conversationId }).from(messageReceipts)
      .where(and(eq(messageReceipts.personId, actor.id), eq(messageReceipts.clientId, clientId), sql`${messageReceipts.clientId} LIKE 'task %'`))
    return { kind: 'sent' as const, id: sent?.id ?? gone() }
  }
  if (!online) refuse('core.postgresTasks.offline')
  if (task.conversationId) refuse('core.postgresTasks.unsupported')
  const agentId = task.agentId ?? refuse('core.index.pickWhoDoesItBeforeStarting')
  if (typeof turn !== 'string' && turn.name !== agentId) refuse('core.postgresTasks.changed')
  const dm = await reserveDm(c, actor, agentId, turn, now, 'post')
  if (typeof turn === 'string' && dm.id !== turn) return { kind: 'existing' as const, id: dm.id }
  const due = task.dueAt ? L('core.index.due') + ': ' + new Date(task.dueAt).toLocaleDateString(locale(), { timeZone: 'UTC', day: 'numeric', month: 'long' }) : undefined
  const text = [task.title, task.notes, due].filter(Boolean).join('\n\n')
  await db.delete(tasks).where(mine)
  return { kind: 'send' as const, id: dm.id, made: dm.made, text, clientId }
}
