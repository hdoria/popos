// One library per installation. Administration protects roles and agent archival.
// Writers then serialize name checks, versions and edits under SKILLS_LOCK.
// A reply shares the latter lock while checking the recipes it can use.
import { randomUUID } from 'node:crypto'
import { and, arrayOverlaps, asc, desc, eq, exists, isNull, ne, or, sql } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import { seesAgent } from '../../shared/access'
import { L } from '../../shared/lang'
import { MAX_SKILL_BODY_LENGTH, tooLongSkill } from '../../shared/skills'
import type { Person, Skill, SkillInput, SkillVersion } from '../../shared/types'
import { isAdmin } from '../policy-people'
import { shareAdministration } from './administration'
import { presentPerson } from './agents'
import { drizzleOn, type Tx } from './drizzle'
import { Refusal } from './refusal'
import { agents } from './schema'
import { skills, skillVersions } from './skills-schema'
import { transaction } from './transaction'

export const SKILLS_LOCK = 731_804_341
export async function shareSkillsLock(c: PoolClient): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock_shared($1)', [SKILLS_LOCK])
}

const READ = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
type Row = typeof skills.$inferSelect
const active = eq(skills.state, 'active')
const allAgents = sql`cardinality(${skills.agents}) = 0`

function invalid(): never {
  throw new Refusal(L('core.postgresTasks.invalid'))
}

const text = (v: unknown): v is string => typeof v === 'string' && !v.includes('\0')
const validId = (v: unknown): v is string => text(v) && !!v.trim() && v.length <= 128

export const skillName = (s: string): string =>
  s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40)

// A skill as it may be kept, or a refusal.
export function skillRecipe(input: SkillInput) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || input.source !== undefined) invalid()
  if (('state' in input && input.state !== 'active' && input.state !== 'archived') ||
      'proposedBy' in input || 'replaces' in input || 'reason' in input) invalid()
  if (!text(input.name) || !text(input.description) || !text(input.body) || !Array.isArray(input.agents)) invalid()
  const name = skillName(input.name)
  const description = input.description.trim()
  const body = input.body.trim()
  if (!name) throw new Refusal(L('core.skills.giveTheSkillAName'))
  if (!description) throw new Refusal(L('core.skills.sayWhenToUseIt'))
  if (!body) throw new Refusal(L('core.skills.writeTheRecipe'))
  if (body.length > MAX_SKILL_BODY_LENGTH) throw new Refusal(tooLongSkill())
  const ids = [...new Set(input.agents)]
  if (!ids.every(validId)) invalid()
  return { name, description, body, agents: ids }
}

async function actorIn(c: PoolClient, id: string, adminOnly = false): Promise<Person> {
  const actor = validId(id) && await presentPerson(c, id)
  if (!actor || (adminOnly && !isAdmin(actor))) throw new Refusal(L('core.postgresTasks.notAllowed'))
  return actor
}

// An existing assignment survives archival and an unrelated edit. Reject the
// entire selection if a new ID cannot be assigned: [] means every agent.
async function checkAssignments(db: Tx, ids: string[], old?: Row): Promise<void> {
  if (!ids.length) return
  const existing = new Set(old?.agents)
  const rows = await db.select({ id: agents.id, archived: agents.archivedAt }).from(agents)
  const allowed = new Set(rows.filter(a => a.archived === null || existing.has(a.id)).map(a => a.id))
  if (!ids.every(id => allowed.has(id))) invalid()
}

async function current(db: Tx, id: string, expectedAt?: number): Promise<Row> {
  if (!validId(id) || !Number.isSafeInteger(expectedAt)) invalid()
  const [row] = await db.select().from(skills).where(eq(skills.id, id))
  if (!row || row.updatedAt !== expectedAt) throw new Refusal(L('core.wiki.thisPageChangedSinceItWas'))
  return row
}

async function taken(db: Tx, name: string, except?: string): Promise<boolean> {
  const [row] = await db.select({ id: skills.id }).from(skills)
    .where(and(active, eq(skills.name, name), except ? ne(skills.id, except) : undefined))
  return !!row
}

async function checkName(db: Tx, name: string, except?: string): Promise<void> {
  if (await taken(db, name, except)) throw new Refusal(L('core.skills.theresAlreadyASkillCalled', { name }))
}

async function keep(db: Tx, old: Row, by: string, at: number): Promise<void> {
  const { id: skillId, name, description, body } = old
  await db.insert(skillVersions).values({ skillId, name, description, body, by, at })
}

const nextTime = (old: Row) => Math.max(Date.now(), old.updatedAt + 1)

// The caller holds the shared administration and skills locks. Even an
// all-agent recipe is unavailable to an archived or nonexistent agent, and to
// one in test, which may have come from a file: it reads only what names it.
export function skillScope(db: Tx, agentId: string, allowAssigned: boolean) {
  const present = and(eq(agents.id, agentId), isNull(agents.archivedAt))
  const available = db.select({ id: agents.id }).from(agents).where(present)
  const released = db.select({ id: agents.id }).from(agents).where(and(present, eq(agents.testing, false)))
  return and(active, exists(available),
    or(and(allAgents, exists(released)), allowAssigned ? sql`${agentId} = ANY(${skills.agents})` : undefined))
}

export class PostgresSkills {
  constructor(private readonly pool: Pool, private readonly changed?: () => void) {}

  list(actor: string): Promise<Skill[]> {
    return transaction(this.pool, async c => {
      const person = await actorIn(c, actor)
      const db = drizzleOn(c)
      if (isAdmin(person)) return db.select().from(skills).orderBy(asc(skills.name), asc(skills.id))
      const current = await db.select({ id: agents.id }).from(agents).where(isNull(agents.archivedAt))
      const visible = new Set(current.map(a => a.id).filter(id => seesAgent(person, [], id)))
      // Exclude inaccessible recipes before fetching their bodies. Filtering
      // the IDs of the remaining rows can never turn a selection into [].
      const assigned = visible.size ? arrayOverlaps(skills.agents, [...visible]) : undefined
      const rows = await db.select().from(skills).where(and(active, or(allAgents, assigned))).orderBy(asc(skills.name))
      return rows.map(row => ({ ...row, agents: row.agents.filter(id => visible.has(id)) }))
    }, READ)
  }

  versions(actor: string, skillId: string): Promise<SkillVersion[]> {
    return transaction(this.pool, async c => {
      await actorIn(c, actor, true)
      if (!validId(skillId)) invalid()
      return drizzleOn(c).select().from(skillVersions).where(eq(skillVersions.skillId, skillId))
        .orderBy(desc(skillVersions.at), desc(skillVersions.id))
    }, READ)
  }

  save(actor: string, input: SkillInput, expectedAt?: number): Promise<Skill> {
    return this.write(actor, async db => {
      const values = skillRecipe(input)
      const old = input.id === undefined ? undefined : await current(db, input.id, expectedAt)
      await checkAssignments(db, values.agents, old)
      await checkName(db, values.name, old?.id)
      if (!old) {
        const at = Date.now()
        const [row] = await db.insert(skills).values({ ...values, id: randomUUID(), state: 'active', createdAt: at, updatedAt: at }).returning()
        return row!
      }
      const updatedAt = nextTime(old)
      if (old.name !== values.name || old.description !== values.description || old.body !== values.body) {
        await keep(db, old, actor, updatedAt)
      }
      const [row] = await db.update(skills).set({ ...values, state: 'active', updatedAt }).where(eq(skills.id, old.id)).returning()
      return row!
    })
  }

  archive(actor: string, id: string, archived: boolean, expectedAt: number): Promise<Skill> {
    return this.write(actor, async db => {
      if (typeof archived !== 'boolean') invalid()
      const old = await current(db, id, expectedAt)
      if (!archived) await checkName(db, old.name, id)
      const [row] = await db.update(skills).set({ state: archived ? 'archived' : 'active', updatedAt: nextTime(old) })
        .where(eq(skills.id, id)).returning()
      return row!
    })
  }

  remove(actor: string, id: string, expectedAt: number): Promise<void> {
    return this.write(actor, async db => {
      await current(db, id, expectedAt)
      await db.delete(skills).where(eq(skills.id, id))
    })
  }

  restore(actor: string, skillId: string, versionId: number, expectedAt: number): Promise<Skill> {
    return this.write(actor, async db => {
      const old = await current(db, skillId, expectedAt)
      if (!Number.isSafeInteger(versionId) || versionId < 1) invalid()
      const [v] = await db.select().from(skillVersions).where(and(eq(skillVersions.skillId, skillId), eq(skillVersions.id, versionId)))
      if (!v) throw new Refusal(L('core.index.thatVersionNoLongerExists'))
      const updatedAt = nextTime(old)
      await keep(db, old, actor, updatedAt)
      const name = await taken(db, v.name, skillId) ? old.name : v.name
      const [row] = await db.update(skills).set({ name, description: v.description, body: v.body, updatedAt })
        .where(eq(skills.id, skillId)).returning()
      return row!
    })
  }

  private async write<T>(actor: string, run: (db: Tx) => Promise<T>): Promise<T> {
    const out = await transaction(this.pool, async c => {
      await shareAdministration(c)
      await actorIn(c, actor, true)
      await c.query('SELECT pg_advisory_xact_lock($1)', [SKILLS_LOCK])
      return run(drizzleOn(c))
    })
    this.changed?.()
    return out
  }
}
