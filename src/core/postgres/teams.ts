// Teams of people on PostgreSQL (docs/postgres-teams.md), with the rules of src/shared/teams.ts. What a team gives
// is added by the database itself wherever someone's access is read (effective_access in 0053_teams.sql), so a change
// here holds from its commit everywhere.
//
// Every change takes the administration's lock and reads whoever acts again under it, as PostgresAdministration does.
// It returns whose pages must open again: only those whose agents or channels it changed.
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import type { PersonNotice } from '../../shared/administration'
import { type AccessGrant, type AccessOrigin, type EffectiveAccess, MAX_TEAM_CHANGE, MAX_TEAM_NAME, MAX_TEAMS, type TeamLosses, teamPersonRefusal, type TeamRight, teamRight, type TeamView } from '../../shared/teams'
import { cleanName } from '../people-rules'
import { actorOf, audit, type Change, changeOf, check, holder, holders, lockAdministration, permissionsIn, refuse } from './administration'
import { freeLost } from './browser-holds'
import { startBoard } from './team-board'
import { transaction } from './transaction'

export interface TeamEffects {
  notices: PersonNotice[]
  reopen: string[]
  invitesRevoked: string[]
}

const NONE: TeamEffects = { notices: [], reopen: [], invitesRevoked: [] }
const READ = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'

const OPEN_CHANNEL = `c.kind = 'channel' AND NOT c.closed AND NOT c.pair AND NOT c.archived`

const isRef = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 200 && !v.includes('\0')

type Actor = Awaited<ReturnType<typeof actorOf>>

async function rightIn(c: PoolClient, actor: Actor, teamId: string): Promise<TeamRight | undefined> {
  const { rows } = await c.query<{ manager: boolean }>('SELECT manager FROM team_people WHERE team_id = $1 AND person_id = $2', [teamId, actor.id])
  return teamRight(actor, rows[0]?.manager ?? false)
}

// Everyone `teams` answers with something now, were there a team to show.
export async function readersOfTeams(db: Pool | PoolClient): Promise<Set<string>> {
  const managers = new Set((await db.query<{ id: string }>('SELECT DISTINCT person_id AS id FROM team_people WHERE manager')).rows.map((r) => r.id))
  return new Set([...(await holders(db)).values()].filter((p) => teamRight(p, managers.has(p.id))).map((p) => p.id))
}

// Whether this person may add and remove the people of this team now, in the transaction of `c`.
export async function canManageTeam(c: PoolClient, actorId: string, teamId: string): Promise<boolean> {
  if (!isRef(teamId) || !(await c.query('SELECT 1 FROM teams WHERE id = $1', [teamId])).rowCount) return false
  const actor = await holder(c, actorId)
  const right = actor && (await rightIn(c, actor, teamId))
  return right === 'edit' || right === 'people'
}

function teamName(v: unknown): string {
  const name = typeof v === 'string' ? cleanName(v) : ''
  if (!name) refuse('invalid')
  if (name.length > MAX_TEAM_NAME) refuse('name-long')
  return name
}

// Runs a change and says whose agents or channels it changed, among these people. Only a member with a selection
// can be one of them: everyone else sees everything before and after.
async function changing(c: PoolClient, personIds: string[], write: () => Promise<void>): Promise<TeamEffects> {
  const read = async (): Promise<Map<string, string>> => {
    const { rows } = await c.query<{ id: string; agents: string[]; channels: string[] }>(
      `SELECT id, now->'agents' AS agents, now->'channels' AS channels FROM (
         SELECT id, effective_access(id, access) AS now FROM people
          WHERE id = ANY($1) AND active AND role = 'member' AND access->>'mode' = 'picked' OFFSET 0) p`,
      [personIds]
    )
    const sorted = (ids: unknown): unknown => (Array.isArray(ids) ? [...ids].sort() : [])
    return new Map(rows.map((r) => [r.id, JSON.stringify([sorted(r.agents), sorted(r.channels)])]))
  }
  const before = await read()
  await write()
  const after = await read()
  const reopen = [...before.keys()].filter((id) => before.get(id) !== after.get(id))
  return { notices: reopen.map((id) => ({ type: 'person-changed', id })), reopen, invitesRevoked: [] }
}

const peopleOf = async (c: PoolClient, teamId: string): Promise<string[]> =>
  (await c.query<{ person_id: string }>('SELECT person_id FROM team_people WHERE team_id = $1', [teamId])).rows.map((r) => r.person_id)

// The teams, or one, with the agents and channels each gives now: an archived agent or a closed channel is left out,
// so its id never shows, and gives access again if it comes back.
async function views(c: PoolClient, right: (teamId: string) => TeamRight | undefined, teamId?: string): Promise<TeamView[]> {
  const { rows } = await c.query<Omit<TeamView, 'right' | 'createdAt' | 'updatedAt'> & { created_at: string; updated_at: string }>(
    `SELECT t.id, t.name, t.created_at, t.updated_at,
       coalesce((SELECT json_agg(json_build_object('id', p.id, 'manager', tp.manager) ORDER BY p.created_at, p.name)
         FROM team_people tp JOIN people p ON p.id = tp.person_id AND p.active WHERE tp.team_id = t.id), '[]') AS people,
       ARRAY(SELECT a.id FROM team_agents g JOIN agents a ON a.id = g.agent_id AND a.archived_at IS NULL
         WHERE g.team_id = t.id ORDER BY a.created_at, a.id) AS agents,
       ARRAY(SELECT c.id FROM team_channels g JOIN conversations c ON c.id = g.conversation_id AND ${OPEN_CHANNEL}
         WHERE g.team_id = t.id ORDER BY c.created_at, c.id) AS channels
     FROM teams t WHERE $1::text IS NULL OR t.id = $1 ORDER BY lower(t.name)`,
    [teamId ?? null]
  )
  return rows.flatMap(({ created_at, updated_at, ...t }) => {
    const mine = right(t.id)
    return mine ? [{ ...t, right: mine, createdAt: Number(created_at), updatedAt: Number(updated_at) }] : []
  })
}

export class PostgresTeams {
  constructor(private readonly pool: Pool) {}

  // ---------- reading ----------

  // Every team for the owner, admins and whoever manages members; for anyone else only the teams they manage.
  teams(actorId: string): Promise<TeamView[]> {
    return transaction(
      this.pool,
      async (c) => {
        const actor = await actorOf(c, actorId)
        const managed = await this.managedBy(c, actor)
        return views(c, (id) => teamRight(actor, managed.includes(id)))
      },
      READ
    )
  }

  canManageTeam(actorId: string, teamId: string): Promise<boolean> {
    return transaction(this.pool, (c) => canManageTeam(c, actorId, teamId), READ)
  }

  // The agents and open channels a person sees now, each with everything that gives it. Read by the person, by the
  // owner, admins and whoever manages members, and by a manager only for what the teams they manage give. The closed
  // channels and conversations someone is in come from being in them, never from here, so they are not listed.
  effectiveAccess(actorId: string, personId: string): Promise<EffectiveAccess> {
    return transaction(
      this.pool,
      async (c) => {
        const actor = await actorOf(c, actorId)
        const oversees = actor.id === personId || actor.permissions.includes('manage_members')
        const managed = oversees ? null : await this.managedBy(c, actor)
        if (managed && !managed.length) refuse('not-allowed')
        const person = isRef(personId) ? await holder(c, personId) : undefined
        const { rows: teams } = person
          ? await c.query<{ id: string; name: string }>(
              'SELECT t.id, t.name FROM team_people tp JOIN teams t ON t.id = tp.team_id WHERE tp.person_id = $1 AND ($2::text[] IS NULL OR t.id = ANY($2)) ORDER BY lower(t.name)',
              [person.id, managed]
            )
          : { rows: [] }
        // To a manager, someone outside their teams and someone who isn't here look the same.
        if (managed && !teams.length) refuse('not-allowed')
        if (!person) refuse('not-found')
        const { rows } = await c.query<{ access: { mode?: unknown; agents?: unknown; channels?: unknown } | null }>('SELECT access FROM people WHERE id = $1', [person.id])
        const chosen = rows[0]?.access
        const picked = person.role === 'member' && chosen?.mode === 'picked'
        const all: AccessOrigin | undefined = managed || picked ? undefined : { from: person.role === 'member' ? 'all' : 'role' }
        const given = (await c.query<{ team_id: string; id: string }>('SELECT team_id, agent_id AS id FROM team_agents WHERE team_id = ANY($1) UNION ALL SELECT team_id, conversation_id FROM team_channels WHERE team_id = ANY($1)', [teams.map((t) => t.id)])).rows
        const origins = (id: string, direct: unknown): AccessGrant[] => {
          const from: AccessOrigin[] = [
            ...(all ? [all] : []),
            ...(picked && !managed && Array.isArray(direct) && direct.includes(id) ? [{ from: 'direct' as const }] : []),
            ...teams.filter((t) => given.some((g) => g.team_id === t.id && g.id === id)).map((t) => ({ from: 'team' as const, ...t }))
          ]
          return from.length ? [{ id, origins: from }] : []
        }
        const agents = (await c.query<{ id: string }>('SELECT id FROM agents WHERE archived_at IS NULL AND NOT testing ORDER BY created_at, id')).rows
        const channels = (await c.query<{ id: string }>(`SELECT c.id FROM conversations c WHERE ${OPEN_CHANNEL} ORDER BY c.created_at, c.id`)).rows
        return { personId: person.id, agents: agents.flatMap((a) => origins(a.id, chosen?.agents)), channels: channels.flatMap((x) => origins(x.id, chosen?.channels)) }
      },
      READ
    )
  }

  // Who would lose what if these people left the team, or it stopped giving these agents and channels; without a list,
  // all of them. Only members with a selection lose anything, and only what neither it nor another team gives. For the
  // owner and admins, to read before they confirm: nothing is locked, so it holds as of now.
  losses(actorId: string, teamId: string, only: { people?: string[]; agents?: string[]; channels?: string[] } = {}): Promise<TeamLosses> {
    return transaction(
      this.pool,
      async (c) => {
        for (const list of [only.people, only.agents, only.channels]) if (list && (list.length > MAX_TEAM_CHANGE || !list.every(isRef))) refuse('invalid')
        await this.editing(c, actorId, teamId)
        const { rows } = await c.query<{ kind: 'agents' | 'channels'; person: string; id: string }>(
          `WITH leaving AS (
             SELECT p.id, p.access FROM team_people t JOIN people p ON p.id = t.person_id
              WHERE t.team_id = $1 AND p.active AND p.role = 'member' AND p.access->>'mode' = 'picked' AND ($2::text[] IS NULL OR p.id = ANY($2)))
           SELECT 'agents' AS kind, l.id AS person, a.id, a.created_at FROM leaving l
             JOIN team_agents g ON g.team_id = $1 JOIN agents a ON a.id = g.agent_id AND a.archived_at IS NULL
            WHERE ($3::text[] IS NULL OR a.id = ANY($3))
              AND NOT coalesce(jsonb_typeof(l.access->'agents') = 'array' AND l.access->'agents' ? a.id, false)
              AND NOT EXISTS (SELECT 1 FROM team_people t JOIN team_agents o ON o.team_id = t.team_id AND o.agent_id = a.id WHERE t.person_id = l.id AND t.team_id <> $1)
           UNION ALL
           SELECT 'channels', l.id, c.id, c.created_at FROM leaving l
             JOIN team_channels g ON g.team_id = $1 JOIN conversations c ON c.id = g.conversation_id AND ${OPEN_CHANNEL}
            WHERE ($4::text[] IS NULL OR c.id = ANY($4))
              AND NOT coalesce(jsonb_typeof(l.access->'channels') = 'array' AND l.access->'channels' ? c.id, false)
              AND NOT EXISTS (SELECT 1 FROM team_people t JOIN team_channels o ON o.team_id = t.team_id AND o.conversation_id = c.id WHERE t.person_id = l.id AND t.team_id <> $1)
           ORDER BY created_at, id, person`,
          [teamId, only.people ?? null, only.agents ?? null, only.channels ?? null]
        )
        const count = (kind: 'agents' | 'channels'): TeamLosses['agents'] => {
          const lost = new Map<string, number>()
          for (const r of rows) if (r.kind === kind) lost.set(r.id, (lost.get(r.id) ?? 0) + 1)
          return [...lost].map(([id, people]) => ({ id, people }))
        }
        return { people: [...new Set(rows.map((r) => r.person))].sort(), agents: count('agents'), channels: count('channels') }
      },
      READ
    )
  }

  // ---------- the owner's and admins' ----------

  createTeam(actorId: string, p: { name: string }, now = Date.now()): Promise<{ team: TeamView } & TeamEffects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      if (teamRight(actor, false) !== 'edit') refuse('not-allowed')
      const name = teamName(p.name)
      if (Number((await c.query<{ n: string }>('SELECT count(*) AS n FROM teams')).rows[0]!.n) >= MAX_TEAMS) refuse('limit')
      await this.freeName(c, name)
      const id = randomUUID()
      await c.query('INSERT INTO teams (id, name, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)', [id, name, actor.id, now])
      await startBoard(c, id)
      await audit(c, { actor: actor.id, kind: 'team.created', target: id, at: now })
      return { team: (await views(c, () => 'edit', id))[0]!, ...NONE }
    })
  }

  // `seen`: the name as whoever edits it read it; if it changed since, nothing is written ('changed').
  renameTeam(actorId: string, teamId: string, p: { name: string; seen: string }, now = Date.now()): Promise<{ team: TeamView } & TeamEffects> {
    return this.change(async (c) => {
      const { actor, name: was } = await this.editing(c, actorId, teamId)
      if (p.seen !== was) refuse('changed')
      const name = teamName(p.name)
      if (name !== was) {
        await this.freeName(c, name, teamId)
        await c.query('UPDATE teams SET name = $2, updated_at = $3 WHERE id = $1', [teamId, name, now])
        await audit(c, { actor: actor.id, kind: 'team.renamed', target: teamId, at: now })
      }
      return { team: (await views(c, () => 'edit', teamId))[0]!, ...NONE }
    })
  }

  // A team gone, with who was in it and what it gave, in the same statement.
  deleteTeam(actorId: string, teamId: string, now = Date.now()): Promise<TeamEffects> {
    return this.change(async (c) => {
      const { actor } = await this.editing(c, actorId, teamId)
      const people = await peopleOf(c, teamId)
      const effects = await changing(c, people, async () => void (await c.query('DELETE FROM teams WHERE id = $1', [teamId])))
      await audit(c, { actor: actor.id, kind: 'team.deleted', target: teamId, detail: { people: people.length }, at: now })
      return effects
    })
  }

  // Who manages the team. Someone made its manager comes into it, if they weren't in; one who no longer manages stays.
  setManagers(actorId: string, teamId: string, change: Change<string>, now = Date.now()): Promise<TeamEffects> {
    return this.change(async (c) => {
      const asked = changeOf(change, isRef, MAX_TEAM_CHANGE)
      const { actor } = await this.editing(c, actorId, teamId)
      const managers = (await c.query<{ person_id: string }>('SELECT person_id FROM team_people WHERE team_id = $1 AND manager', [teamId])).rows.map((r) => r.person_id)
      const added = asked.add.filter((id) => !managers.includes(id))
      const removed = asked.remove.filter((id) => managers.includes(id))
      if (!added.length && !removed.length) return NONE
      for (const id of [...added, ...removed]) {
        const target = await holder(c, id)
        check(teamPersonRefusal(actor, 'edit', target && { ...target, managing: managers.includes(id) }, 'add'))
        // An admin already manages every team.
        if (added.includes(id) && target!.role !== 'member') refuse('invalid')
      }
      const effects = await changing(c, added, async () => {
        await c.query('UPDATE team_people SET manager = false WHERE team_id = $1 AND person_id = ANY($2)', [teamId, removed])
        await c.query(
          `INSERT INTO team_people (team_id, person_id, manager, added_by, added_at) SELECT $1, id, true, $3, $4 FROM unnest($2::text[]) AS id
           ON CONFLICT (team_id, person_id) DO UPDATE SET manager = true`,
          [teamId, added, actor.id, now]
        )
      })
      await audit(c, { actor: actor.id, kind: 'team.managers', target: teamId, detail: { added, removed }, at: now })
      return effects
    })
  }

  // What the team gives: active agents, released to the team, and open team channels. An agent in test, a closed channel, a conversation between two people, a
  // DM and an id that doesn't exist are refused alike, so asking tells nothing about them.
  setGrants(actorId: string, teamId: string, change: { agents: Change<string>; channels: Change<string> }, now = Date.now()): Promise<TeamEffects> {
    return this.change(async (c) => {
      const agents = changeOf(change.agents, isRef, MAX_TEAM_CHANGE)
      const channels = changeOf(change.channels, isRef, MAX_TEAM_CHANGE)
      const { actor } = await this.editing(c, actorId, teamId)
      const open = await c.query('SELECT 1 FROM agents WHERE id = ANY($1) AND archived_at IS NULL AND NOT testing', [agents.add])
      const rooms = await c.query(`SELECT 1 FROM conversations c WHERE c.id = ANY($1) AND ${OPEN_CHANNEL}`, [channels.add])
      if (open.rowCount !== agents.add.length || rooms.rowCount !== channels.add.length) refuse('invalid')
      let detail: Record<string, unknown> = {}
      let written = 0
      const effects = await changing(c, await peopleOf(c, teamId), async () => {
        const count = async (sql: string, values: unknown[]): Promise<number> => {
          const n = (await c.query(sql, values)).rowCount ?? 0
          written += n
          return n
        }
        // Counts, as in person.access: which agents and channels stays out of the log.
        detail = {
          agents: {
            added: await count('INSERT INTO team_agents (team_id, agent_id, granted_by, granted_at) SELECT $1, id, $3, $4 FROM unnest($2::text[]) AS id ON CONFLICT DO NOTHING', [teamId, agents.add, actor.id, now]),
            removed: await count('DELETE FROM team_agents WHERE team_id = $1 AND agent_id = ANY($2)', [teamId, agents.remove])
          },
          channels: {
            added: await count('INSERT INTO team_channels (team_id, conversation_id, granted_by, granted_at) SELECT $1, id, $3, $4 FROM unnest($2::text[]) AS id ON CONFLICT DO NOTHING', [teamId, channels.add, actor.id, now]),
            removed: await count('DELETE FROM team_channels WHERE team_id = $1 AND conversation_id = ANY($2)', [teamId, channels.remove])
          }
        }
      })
      if (!written) return NONE
      await audit(c, { actor: actor.id, kind: 'team.grants', target: teamId, detail, at: now })
      return effects
    })
  }

  // ---------- its managers' too ----------

  // People put in the team and taken out, all or none. Someone already in, or already out, changes nothing.
  setPeople(actorId: string, teamId: string, change: Change<string>, now = Date.now()): Promise<TeamEffects> {
    return this.change(async (c) => {
      const asked = changeOf(change, isRef, MAX_TEAM_CHANGE)
      if (!isRef(teamId)) refuse('not-allowed')
      const actor = await actorOf(c, actorId)
      const right = await rightIn(c, actor, teamId)
      if (right !== 'edit' && right !== 'people') refuse('not-allowed')
      if (!(await c.query('SELECT 1 FROM teams WHERE id = $1', [teamId])).rowCount) refuse('not-found')
      const inside = new Map((await c.query<{ person_id: string; manager: boolean }>('SELECT person_id, manager FROM team_people WHERE team_id = $1', [teamId])).rows.map((r) => [r.person_id, r.manager]))
      const added = asked.add.filter((id) => !inside.has(id))
      const removed = asked.remove.filter((id) => inside.has(id))
      if (!added.length && !removed.length) return NONE
      for (const id of [...added, ...removed]) {
        const target = await holder(c, id)
        check(teamPersonRefusal(actor, right, target && { ...target, managing: inside.get(id) ?? false }, added.includes(id) ? 'add' : 'remove'))
      }
      const effects = await changing(c, [...added, ...removed], async () => {
        await c.query('DELETE FROM team_people WHERE team_id = $1 AND person_id = ANY($2)', [teamId, removed])
        await c.query('INSERT INTO team_people (team_id, person_id, added_by, added_at) SELECT $1, id, $3, $4 FROM unnest($2::text[]) AS id', [teamId, added, actor.id, now])
      })
      await audit(c, { actor: actor.id, kind: 'team.people', target: teamId, detail: { added, removed }, at: now })
      return effects
    })
  }

  // The teams this person manages: none for an admin, who may edit them all.
  private async managedBy(c: PoolClient, actor: Actor): Promise<string[]> {
    if (actor.role !== 'member') return []
    return (await c.query<{ team_id: string }>('SELECT team_id FROM team_people WHERE person_id = $1 AND manager', [actor.id])).rows.map((r) => r.team_id)
  }

  // The owner or an admin, and the team they change.
  private async editing(c: PoolClient, actorId: string, teamId: string): Promise<{ actor: Actor; name: string }> {
    const actor = await actorOf(c, actorId)
    if (teamRight(actor, false) !== 'edit') refuse('not-allowed')
    const { rows } = isRef(teamId) ? await c.query<{ name: string }>('SELECT name FROM teams WHERE id = $1', [teamId]) : { rows: [] }
    return { actor, name: (rows[0] ?? refuse('not-found')).name }
  }

  private async freeName(c: PoolClient, name: string, except?: string): Promise<void> {
    if ((await c.query('SELECT 1 FROM teams WHERE lower(name) = lower($1) AND id IS DISTINCT FROM $2', [name, except ?? null])).rowCount) refuse('name-taken')
  }

  private change<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, async (c) => {
      await lockAdministration(c)
      const done = await fn(c)
      await freeLost(c, permissionsIn)
      return done
    })
  }
}
