// Who may do what at one point, kept apart from the copies of the database (docs/backup.md): the revocation registry
// leaves this out, so ops/backup.ts keeps a list beside each registry copy, and a restore takes away what the later
// list lacks. ops/backup.ts reads it on a host without node_modules, so nothing here may import a package at run time.
//
// The list holds the grants themselves (each role, the member defaults, each folder's own access), not only what they
// add up to for each person, so a grant nobody holds at that moment is cut too.
//
// Something new that gives people access, as teams did, goes in four places: a field of AccessList, accessSql (which
// must still answer on a database without its table), `lesser` (and `permissionsOf`, `folderLevels` or `seenBy` when it gives those) and `cutAccess` in restore.ts.
// test/postgres-standing.test.ts names every table and fails on a new one until someone has looked at it.
import { permissionsFor } from '../../shared/administration'
import type { DocLevel } from '../../shared/docs'
import type { PersonAccess, Role } from '../../shared/types'

export interface Standing {
  id: string
  role: Role
  removed: boolean
  purged: boolean
  suspended: boolean
  roles: string[]
  access: PersonAccess | null
}

export interface FolderGrants {
  id: string
  parent: string | null
  // Whether it says who sees it, or follows the folder above.
  own: boolean
  everyone: DocLevel | null
  people: Record<string, DocLevel>
  approval: boolean
}

// A team of people (docs/postgres-teams.md), with every grant it has, counting now or not.
export interface TeamGrants {
  id: string
  people: string[]
  managers: string[] // of those
  agents: string[]
  channels: string[]
}

export interface AccessList {
  format: 1
  people: Standing[]
  members: string[] // what every member may do
  roles: { id: string; permissions: string[] }[]
  folders: FolderGrants[] // the team's
  agents: string[] // the ones not archived
  teams: TeamGrants[]
  noTeams?: true // made by a checkout from before teams, so it can't tell whether there were any
  noSuspended?: true // and from before accounts could be suspended: it can't tell who was
}

const TEAMS_SQL = `(SELECT coalesce(jsonb_agg(jsonb_build_object('id', t.id,
    'people', ARRAY(SELECT person_id FROM team_people p WHERE p.team_id = t.id ORDER BY 1),
    'managers', ARRAY(SELECT person_id FROM team_people p WHERE p.team_id = t.id AND p.manager ORDER BY 1),
    'agents', ARRAY(SELECT agent_id FROM team_agents g WHERE g.team_id = t.id ORDER BY 1),
    'channels', ARRAY(SELECT conversation_id FROM team_channels g WHERE g.team_id = t.id ORDER BY 1)) ORDER BY t.id), '[]') FROM teams t)`

// One statement, so one point. jsonb writes the same content one way only, so an unchanged list has the same text.
const accessSql = (teams: string, suspended: string): string => `SELECT jsonb_build_object(
  'format', 1,
  'people', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', p.id, 'role', p.role, 'removed', p.removed_at IS NOT NULL, 'purged', p.purged_at IS NOT NULL, 'suspended', ${suspended}, 'access', p.access,
    'roles', ARRAY(SELECT role_id FROM person_roles r WHERE r.person_id = p.id ORDER BY 1)) ORDER BY p.id), '[]') FROM people p),
  'members', (SELECT to_jsonb(coalesce((SELECT permissions FROM member_permissions), '{}'))),
  'roles', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', id, 'permissions', permissions) ORDER BY id), '[]') FROM roles),
  'folders', (SELECT coalesce(jsonb_agg(jsonb_build_object('id', f.id, 'parent', f.parent_id, 'own', f.own_access, 'everyone', f.everyone, 'approval', f.needs_approval,
    'people', CASE WHEN f.own_access THEN (SELECT coalesce(jsonb_object_agg(a.person_id, a.level), '{}') FROM document_folder_access a WHERE a.folder_id = f.id) ELSE '{}' END) ORDER BY f.id), '[]')
    FROM document_folders f WHERE f.team),
  'agents', (SELECT coalesce(jsonb_agg(id ORDER BY id), '[]') FROM agents WHERE archived_at IS NULL),
  'teams', ${teams}
) AS list`

// The list as the database has it now. The host's checkout makes the copies and can be newer than the server that
// migrates the database (docs/new-client.md), so a table or column that came later may not be there yet: then there are no teams, and
// no one could be suspended.
export async function readAccessList(db: { query<R extends object>(sql: string): Promise<{ rows: R[] }> }): Promise<AccessList> {
  const { teams, suspended } = (await db.query<{ teams: boolean; suspended: boolean }>(
    "SELECT to_regclass('teams') IS NOT NULL AS teams, EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('people') AND attname = 'suspended_at' AND NOT attisdropped) AS suspended"
  )).rows[0]!
  return (await db.query<{ list: AccessList }>(accessSql(teams ? TEAMS_SQL : "'[]'::jsonb", suspended ? 'p.suspended_at IS NOT NULL' : 'false'))).rows[0]!.list
}

export const parseAccessList = (text: string): AccessList => checkAccessList(JSON.parse(text))

// One made by another version may lack what came later.
export function checkAccessList(value: unknown): AccessList {
  const list = value as Partial<AccessList> | null
  if (list?.format !== 1 || ![list.people, list.members, list.roles, list.folders, list.agents, list.teams ?? []].every(Array.isArray)) throw new Error('The list of who may do what was made by another version. Use the checkout it was made with, or a newer one')
  const told = list.people!.every((p) => typeof p?.suspended === 'boolean')
  return {
    ...list,
    ...(list.teams ? {} : { teams: [], noTeams: true }),
    ...(told ? {} : { people: list.people!.map((p) => ({ ...p, suspended: p.suspended === true })), noSuspended: true })
  } as AccessList
}

const RANK = { view: 1, edit: 2 } as const
type Level = DocLevel | null
const least = (a: Level, b: Level): Level => (!a || !b ? null : RANK[a] < RANK[b] ? a : b)
const most = (a: Level, b: Level): Level => (!a || (b && RANK[b] > RANK[a]) ? b : a)
const both = (a: readonly string[], b: readonly string[] | undefined): string[] => (Array.isArray(a) && Array.isArray(b) ? a.filter((x) => b.includes(x)) : [])

export function permissionsOf(list: AccessList, id: string): string[] {
  const person = list.people.find((p) => p.id === id)
  if (!person || person.removed || person.suspended) return []
  return permissionsFor(person.role, list.roles.filter((r) => person.roles.includes(r.id)).map((r) => r.permissions), list.members)
}

// The agents and channels a member with a selection sees, their teams' included; undefined for whoever sees everything.
export function seenBy(list: AccessList, id: string): Pick<PersonAccess, 'agents' | 'channels'> | undefined {
  const person = list.people.find((p) => p.id === id)
  if (!person || person.role !== 'member' || !picked(person.access)) return undefined
  const from = [person.access, ...list.teams.filter((t) => t.people.includes(id))]
  const all = (what: 'agents' | 'channels'): string[] => [...new Set(from.flatMap((x) => (Array.isArray(x[what]) ? x[what] : [])))].sort()
  return { agents: all('agents'), channels: all('channels') }
}

// What holds in a folder: its own grants, or those of the nearest folder above that has some (src/shared/doc-access.ts).
function grantsIn(list: AccessList): (id: string) => { everyone: Level; people: Record<string, DocLevel>; approval: boolean } | undefined {
  const byId = new Map(list.folders.map((f) => [f.id, f]))
  return (id) => {
    let at = byId.get(id)
    if (!at) return undefined
    let from: FolderGrants | undefined
    let approval = false
    for (const seen = new Set<string>(); at && !seen.has(at.id); at = at.parent === null ? undefined : byId.get(at.parent)) {
      seen.add(at.id)
      if (at.own) from ??= at
      approval ||= at.approval
    }
    return { everyone: from?.everyone ?? null, people: from?.people ?? {}, approval }
  }
}

// What each folder gives a person by its grants. The owner and admins see every team folder whatever these say.
export function folderLevels(list: AccessList): (folder: string, person: string) => Level {
  const grants = grantsIn(list)
  return (folder, person) => {
    const g = grants(folder)
    return g ? most(g.everyone, g.people[person] ?? null) : null
  }
}

const picked = (a: PersonAccess | null): a is PersonAccess => a?.mode === 'picked'
function narrower(here: PersonAccess | null, later: PersonAccess | null): PersonAccess | null {
  if (!picked(later)) return here
  if (!picked(here)) return later
  return { mode: 'picked', sectors: both(here.sectors, later.sectors), agents: both(here.agents, later.agents), channels: both(here.channels, later.channels) }
}

// What `here` gives, less whatever `later` doesn't: never more than either, for anyone. Removals and base roles are
// repeated before this (applyStanding), and so are suspensions, so `here` already has them.
//
// Roles and member defaults are cut one by one. Someone who held a permission through a role in the copy and holds it
// through another way later loses it here: less than they had, never more. Folders come out exact, person by person.
export function lesser(here: AccessList, later: AccessList): AccessList {
  const then = new Map(later.people.map((p) => [p.id, p]))
  const missing = here.people.filter((p) => !then.has(p.id))
  if (missing.length) throw new Error(`The list of who may do what lacks ${missing.length} of the people in the copy. It is not a later one`)
  // Someone who joined after the copy isn't in it, so no grant can name them.
  const present = new Set(here.people.filter((p) => !p.removed && !then.get(p.id)!.removed).map((p) => p.id))
  // Only someone promoted after the copy had everything later. Who was an admin already loses nothing by a cut now, and
  // must not be left with grants they never had for the day they are made a member.
  const promoted = new Set(here.people.filter((p) => p.role === 'member' && present.has(p.id) && then.get(p.id)!.role !== 'member').map((p) => p.id))
  const roles = new Map(later.roles.map((r) => [r.id, r.permissions]))
  const teams = new Map(later.teams.map((t) => [t.id, t]))

  type Grants = Pick<FolderGrants, 'everyone' | 'people'>
  // Only what is above everyone's level, in one order, so two that give the same compare equal.
  const plain = (everyone: Level, people: Record<string, Level>): Grants => ({
    everyone,
    people: Object.fromEntries(Object.entries(people).filter((e): e is [string, DocLevel] => present.has(e[0]) && !!e[1] && e[1] !== everyone && most(e[1], everyone) === e[1]).sort(([a], [b]) => (a < b ? -1 : 1)))
  })
  const same = (a: Grants, b: Grants): boolean => JSON.stringify(a) === JSON.stringify(b)
  const [grantsHere, grantsLater] = [grantsIn(here), grantsIn(later)]
  const cut = new Map(here.folders.map((f) => {
    const [a, b] = [grantsHere(f.id)!, grantsLater(f.id)]
    const named = new Set([...Object.keys(a.people), ...Object.keys(b?.people ?? {}), ...(b ? promoted : [])])
    const people = Object.fromEntries([...named].map((id) => {
      const theirs = !b ? null : promoted.has(id) ? 'edit' : most(b.everyone, b.people[id] ?? null)
      return [id, least(most(a.everyone, a.people[id] ?? null), theirs)]
    }))
    return [f.id, { was: plain(a.everyone, a.people), is: plain(least(a.everyone, b?.everyone ?? null), people), approval: a.approval || !!b?.approval }]
  }))
  const nothing = { is: plain(null, {}), approval: false }

  return {
    format: 1,
    people: here.people.map((p) => {
      const t = then.get(p.id)!
      // Suspended in either: a reactivation after the copy is not repeated, as nothing given later is.
      const suspended = !p.removed && (p.suspended || t.suspended)
      if (promoted.has(p.id)) return { ...p, suspended }
      return { ...p, suspended, roles: both(p.roles, t.roles), access: narrower(p.access, t.access) }
    }),
    members: both(here.members, later.members),
    roles: here.roles.map((r) => ({ ...r, permissions: both(r.permissions, roles.get(r.id)) })),
    folders: here.folders.map((f) => {
      const now = cut.get(f.id)!
      const above = (f.parent === null ? undefined : cut.get(f.parent)) ?? nothing
      const approval = f.approval || (now.approval && !above.approval)
      if (f.own ? same(now.is, now.was) : same(now.is, above.is)) return { ...f, approval }
      return { ...f, ...now.is, own: true, approval }
    }),
    agents: both(here.agents, later.agents),
    // A team deleted since is gone. In the others, whoever left, stopped managing or lost what it gave stays without it.
    // Promotion ends managing, so someone promoted since and still in the team keeps it, like the rest of what they had.
    teams: here.teams.flatMap((t) => {
      const now = teams.get(t.id)
      return now ? [{ id: t.id, people: both(t.people, now.people), managers: t.managers.filter((id) => now.managers.includes(id) || (promoted.has(id) && now.people.includes(id))), agents: both(t.agents, now.agents), channels: both(t.channels, now.channels) }] : []
    })
  }
}
