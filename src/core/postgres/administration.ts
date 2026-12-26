// Administering an installation on PostgreSQL (docs/postgres-administration.md): custom roles, what every member
// holds, people's base and custom roles, renaming and removing people, and invites, with the rules of
// src/shared/administration.ts.
//
// Every method takes the id of whoever acts, as the server's sign-in found it, and reads that person again from the
// database: their role and permissions as they are now, never as the page or a cache says. Every change takes one
// advisory lock first, so changes to who may do what take turns: an invite made while its maker loses the
// permission to invite is either refused or taken back with that loss, never left behind. A change returns what the
// server must do once it committed (end a removed person's streams, read a changed person again), and returns only
// after the commit; one that throws wrote nothing.
//
// No role opens a conversation. A new keeper must already be a reader.
import { freeLost } from './browser-holds'
import { ensureKeeper, systemLine } from './channel-keeper'
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import type { Pool, PoolClient } from 'pg'
import {
  type AccessView,
  AdministrationRefusal,
  AUDIT_KINDS,
  type AuditEntry,
  type AuditKind,
  grantRefusal,
  type Holder,
  isPermission,
  isSensitive,
  MAX_PENDING_INVITES,
  MAX_ROLE_NAME,
  MAX_ROLES,
  type PendingInvite,
  type Permission,
  permissionsFor,
  PERMISSIONS,
  type PersonAdmin,
  type PersonNotice,
  reactivationRefusal,
  type RefusalCode,
  type RoleView,
  targetRefusal
} from '../../shared/administration'
import { EVERYTHING } from '../../shared/access'
import { L, lang } from '../../shared/lang'
import { isPersonPictureContent } from '../../shared/person-picture'
import { type PeopleAndRoles, readableBy } from '../../shared/people-view'
import { signInEmail } from '../../shared/sign-in-email'
import type { PersonAccess, Role } from '../../shared/types'
import { cleanName, hashSecret, INVITE_DAYS, MAX_NAME, nameLongError, nameTakenError, newInviteCode } from '../people-rules'
import { isAdmin, ownerError } from '../policy-people'
import type { PlanAccount } from '../engines/plan-accounts'
import { narrowAccountsOf, removeAccountsOf } from './ai-account-owners'
import { forgetCompanyAccount } from './company-accounts'
import { drizzleOn } from './drizzle'
import { dropInviteEmails } from './invite-email'
import type { InviteEmails, NewInvite } from './invite-email'
import { keepTeams, teamsAsked, teamsOfInvite, teamsOnInvites } from './invite-teams'
import { isMemberAccess, memberAccessIn, sameAccess } from './member-access'
import { emailOf, emailTaken, forgetEmailOf } from './person-emails'
import { pendingInvites } from './pending-invites'
import { NAME_LOCK, nameTaken } from './person-names'
import { clearPrivateContext, purgeRemoved } from './person-purge'
import { openSince, revokeKeysOf, type Stopped, stopEverythingOf, stopWorkOf } from './person-suspension'
import { people as peopleTable, workspacePicture } from './schema'
import { transaction } from './transaction'

// Any fixed number, not the migrations' or the names' (src/core/postgres/migrations.ts, person-names.ts).
export const ADMINISTRATION_LOCK = 7_318_043_212

const READ = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
const AUDIT_PAGE = 100
const AUDIT_MAX = 500
// Base roles' names, in the languages the app speaks: a custom role never reads as one of them.
const RESERVED = new Set(['owner', 'admin', 'member', 'dono', 'administrador', 'membro', 'everyone', 'todos'])

// Once committed, the server can refresh people and channels, reconnect the person whose
// conversation list changed, and show updated invitations.
export interface Effects {
  summaryFloor?: number
  changedChannels?: string[]
  keeperMessages?: Record<string, string>
  reopenFor?: string
  // The same for several people at once: whoever a team's change gave or took something from.
  reopen?: string[]
  notices: PersonNotice[]
  invitesRevoked: string[]
  // What went with the access of whoever was suspended, removed or left, for the server to end what is still under way.
  stopped?: Stopped
  // The subscriptions that went with their person, for the server to sign out of.
  accounts?: PlanAccount[]
}

const NONE: Effects = { notices: [], invitesRevoked: [] }

type Db = Pool | PoolClient

interface HolderRow {
  id: string
  name: string
  role: Role
  scoped: boolean
  active: boolean
  granted: string[]
  members: string[]
}

interface RoleRow {
  id: string
  name: string
  permissions: string[]
  created_at: string
  updated_at: string
}

interface InviteRow {
  hash: string
  role: Exclude<Role, 'owner'>
  name: string | null
  about: string
  access: unknown
  scoped: boolean
  created_by: string
  created_at: string
  expires_at: string
}

type Named = Holder & { name: string; scoped: boolean }

// What each person may do: their base role, what every member holds and their roles' keys.
const HOLDER = `
  SELECT p.id, p.name, p.role, p.access IS NOT NULL AS scoped, p.active,
    coalesce((SELECT array_agg(DISTINCT k) FROM person_roles pr JOIN roles r ON r.id = pr.role_id CROSS JOIN LATERAL unnest(r.permissions) AS k
      WHERE pr.person_id = p.id), '{}') AS granted,
    coalesce((SELECT permissions FROM member_permissions), '{}') AS members
  FROM people p`
// Everyone with access now: nobody removed, nobody suspended.
const HOLDERS = `${HOLDER} WHERE p.active`

const toHolder = (r: HolderRow): Named => ({ id: r.id, name: r.name, role: r.role, scoped: r.scoped, permissions: permissionsFor(r.role, [r.granted], r.members) })

const MESSAGES: Record<RefusalCode, () => string> = {
  'not-allowed': () => 'You may not do that.',
  'owner-only': ownerError,
  self: () => 'No one changes their own role, roles or name here.',
  'owner-target': () => L('core.policyPeople.tucanoOwnersAccessDoesnt'),
  'not-found': () => 'That no longer exists.',
  invalid: () => 'That request is not valid.',
  'name-taken': nameTakenError,
  'name-long': nameLongError,
  'email-invalid': () => L('core.people.invalidEmail'),
  'email-taken': () => L('core.people.emailTaken'),
  limit: () => 'There are too many already.',
  changed: () => 'That changed while you were editing it.'
}

export function refuse(code: RefusalCode, message = MESSAGES[code]()): never {
  throw new AdministrationRefusal(code, message)
}

export const check = (code: RefusalCode | undefined): void => void (code && refuse(code, code === 'not-found' ? L('core.people.thatPersonIsNoLongerHere') : undefined))

// The permissions asked for, once each, in the catalog's order; anything else is refused.
function permissionList(v: unknown): Permission[] {
  if (!Array.isArray(v) || !v.every(isPermission)) refuse('invalid')
  return PERMISSIONS.filter((p) => v.includes(p))
}

const union = (a: readonly Permission[], b: readonly Permission[]): Permission[] => PERMISSIONS.filter((p) => a.includes(p) || b.includes(p))

// What a change turns on and off, by id, each once: nothing both added and taken away.
export interface Change<T extends string> {
  add: T[]
  remove: T[]
}
export function changeOf<T extends string>(v: Change<T>, each: (x: unknown) => x is T, most = MAX_ROLES * 2): Change<T> {
  const list = (l: unknown): T[] => {
    if (Array.isArray(l) && l.length > most) refuse('limit')
    return Array.isArray(l) && l.every(each) ? [...new Set(l)] : refuse('invalid')
  }
  const add = list(v?.add)
  const remove = list(v?.remove)
  if (add.some((x) => remove.includes(x))) refuse('invalid')
  return { add, remove }
}
const isId = (x: unknown): x is string => typeof x === 'string' && x.length > 0
const applied = <T extends string>(current: readonly T[], c: Change<T>): T[] => [...current.filter((x) => !c.remove.includes(x)), ...c.add.filter((x) => !current.includes(x))]
const same = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x) => b.includes(x))

function roleName(v: unknown): string {
  const name = typeof v === 'string' ? cleanName(v) : ''
  if (!name) refuse('invalid')
  if (name.length > MAX_ROLE_NAME) refuse('name-long', `Use a name of up to ${MAX_ROLE_NAME} characters.`)
  if (RESERVED.has(name.toLowerCase())) refuse('name-taken', 'That name is a base role’s.')
  return name
}

export async function holders(db: Db): Promise<Map<string, Named>> {
  const { rows } = await db.query<HolderRow>(`${HOLDERS} ORDER BY p.created_at, p.name`)
  return new Map(rows.map((r) => [r.id, toHolder(r)]))
}

export async function holder(db: Db, id: unknown): Promise<Named | undefined> {
  if (typeof id !== 'string') return undefined
  const { rows } = await db.query<HolderRow>(`${HOLDERS} AND p.id = $1`, [id])
  return rows[0] && toHolder(rows[0])
}

// Whoever a change is about, suspended or not, with what they may do while they have access: who may act on them does
// not change with their suspension. Never for whoever acts.
async function targetOf(db: Db, id: unknown): Promise<(Named & { suspended: boolean }) | undefined> {
  if (typeof id !== 'string') return undefined
  const row = (await db.query<HolderRow>(`${HOLDER} WHERE p.removed_at IS NULL AND p.id = $1`, [id])).rows[0]
  return row && { ...toHolder(row), suspended: !row.active }
}

// Whether a link that signs in as `personId`, made by `by` at `madeAt`, still opens anything: its maker kept their access
// ever since and may still reactivate that person. Called under the administration lock, by whoever spends it.
export async function linkStands(c: PoolClient, by: unknown, personId: string, madeAt: number): Promise<boolean> {
  const maker = await holder(c, by)
  if (!maker || reactivationRefusal(maker, await targetOf(c, personId))) return false
  return !!(await c.query(`SELECT 1 FROM people WHERE id = $1 AND ${openSince('$2')}`, [maker.id, madeAt])).rowCount
}

// Whoever acts, as they are now: someone removed, suspended or never here may do nothing.
export async function actorOf(db: Db, id: unknown): Promise<Named> {
  return (await holder(db, id)) ?? refuse('not-allowed')
}

function need(actor: Holder, permission: Permission): void {
  if (!actor.permissions.includes(permission)) refuse('not-allowed')
}

// The people whose role or permissions differ between two readings, and those named as changed anyway.
function changedBetween(before: Map<string, Named>, after: Map<string, Named>, also: string[] = []): PersonNotice[] {
  const ids = [...before.keys()].filter((id) => {
    const a = before.get(id)!
    const b = after.get(id)
    return !b || a.role !== b.role || !same(a.permissions, b.permissions) || also.includes(id)
  })
  return ids.map((id) => ({ type: after.has(id) ? 'person-changed' : 'person-removed', id }))
}

export async function audit(c: PoolClient, e: { actor: string; kind: AuditKind; target: string; detail?: Record<string, unknown>; at: number }): Promise<void> {
  await c.query('INSERT INTO activity (id, at, person_id, kind, target, detail) VALUES ($1, $2, $3, $4, $5, $6)', [randomUUID(), e.at, e.actor, e.kind, e.target, e.detail ? JSON.stringify(e.detail) : null])
}

// Called under the administration lock, so only one new or expired invite can take the last place.
async function requireInviteSpace(c: PoolClient, now: number): Promise<void> {
  const open = await c.query<{ n: string }>('SELECT count(*) AS n FROM invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > $1', [now])
  if (Number(open.rows[0]!.n) >= MAX_PENDING_INVITES) refuse('limit')
}

// A role can authorize ordinary invitations. It cannot configure grants or let a restricted
// member obtain another, unrestricted account. A promoted member's stored selection is dormant.
function inviteRefusal(by: Named | undefined, role: InviteRow['role'], scoped: boolean): RefusalCode | undefined {
  if (!by?.permissions.includes('invite_members')) return 'not-allowed'
  if (role === 'admin' && by.role !== 'owner') return 'owner-only'
  if (!isAdmin(by) && (by.scoped || scoped)) return 'not-allowed'
}

// SQL NULL is the legacy unrestricted invitation. A malformed grant, including JSON null,
// is invalid even if it was stored by another version of the application.
async function inviteAccess(c: PoolClient, actor: Named, role: InviteRow['role'], asked: unknown): Promise<PersonAccess | null> {
  check(inviteRefusal(actor, role, asked !== undefined))
  if (asked === undefined) return null
  const next = await memberAccessIn(drizzleOn(c), actor, asked)
  if (typeof next === 'string') refuse(next)
  if (next.mode === 'all') return null
  if (role !== 'member') refuse('invalid')
  return next
}

// Under the administration lock when spending a code. The invite page gets the same check
// in its read-only snapshot. A bad code and a grant that is no longer valid look alike.
export async function validInvite(c: PoolClient, invite: Pick<InviteRow, 'role' | 'created_by' | 'scoped' | 'access'>): Promise<boolean> {
  try {
    await inviteAccess(c, await actorOf(c, invite.created_by), invite.role, invite.scoped ? invite.access : undefined)
    return true
  } catch (error) {
    if (error instanceof AdministrationRefusal) return false
    throw error
  }
}

// What every way of taking invites back leaves behind: a record of each, and no message still to go.
async function tookBack(c: PoolClient, rows: { hash: string }[], p: { actor: string; now: number; reason: string }): Promise<string[]> {
  const revoked = rows.map((r) => r.hash).toSorted()
  await dropInviteEmails(c, revoked)
  for (const hash of revoked) await audit(c, { actor: p.actor, kind: 'invite.revoked', target: hash, detail: { reason: p.reason }, at: p.now })
  return revoked
}

// Take back unused invites in the same transaction as a loss of permission or access.
async function sweepInvites(c: PoolClient, actor: string, people: Map<string, Named>, now: number): Promise<string[]> {
  const pending = (await c.query<Pick<InviteRow, 'hash' | 'role' | 'created_by' | 'scoped'>>(
    'SELECT hash, role, created_by, access IS NOT NULL AS scoped FROM invites WHERE used_at IS NULL AND revoked_at IS NULL'
  )).rows
  const stale = pending
    .filter((r) => inviteRefusal(people.get(r.created_by), r.role, r.scoped))
    .map((r) => r.hash)
  if (!stale.length) return []
  const { rows } = await c.query<{ hash: string }>('UPDATE invites SET revoked_at = $2, email = NULL WHERE hash = ANY($1) AND used_at IS NULL AND revoked_at IS NULL RETURNING hash', [stale, now])
  return await tookBack(c, rows, { actor, now, reason: 'maker-may-not-invite' })
}

// Take back every invite still waiting for this address, late ones too, since those can be renewed. The address is
// someone's now, or was until they lost access, and none of them may bring that person in again. `within`: nobody
// proved the address, so only those this inviter could take back themselves (revokeInvite) go.
export async function revokeInvitesFor(c: PoolClient, email: string, p: { actor: string; now: number; reason: 'address-in-use' | 'person-removed'; within?: string }): Promise<string[]> {
  const { rows } = await c.query<{ hash: string }>(
    `UPDATE invites SET revoked_at = $2, email = NULL WHERE email = $1 AND used_at IS NULL AND revoked_at IS NULL
        AND (role <> 'admin' OR $3::text IS NULL OR EXISTS (SELECT 1 FROM people WHERE id = $3 AND role = 'owner'))
      RETURNING hash`,
    [email, p.now, p.within ?? null]
  )
  return await tookBack(c, rows, p)
}

const toRole = (r: RoleRow, holderIds: string[]): RoleView => ({
  id: r.id,
  name: r.name,
  permissions: PERMISSIONS.filter((p) => r.permissions.includes(p)),
  holders: holderIds,
  createdAt: Number(r.created_at),
  updatedAt: Number(r.updated_at)
})

// The custom roles, each with who holds it, and what every member holds, in the transaction of `c`.
async function rolesIn(c: PoolClient): Promise<{ members: Permission[]; roles: RoleView[] }> {
  const members = (await c.query<{ permissions: string[] }>('SELECT permissions FROM member_permissions')).rows[0]?.permissions ?? []
  const { rows } = await c.query<RoleRow & { holders: string[] }>(
    `SELECT r.id, r.name, r.permissions, r.created_at, r.updated_at,
       coalesce(array_agg(p.id ORDER BY p.created_at, p.name) FILTER (WHERE p.id IS NOT NULL), '{}') AS holders
     FROM roles r LEFT JOIN person_roles pr ON pr.role_id = r.id LEFT JOIN people p ON p.id = pr.person_id AND p.active
     GROUP BY r.id ORDER BY lower(r.name)`
  )
  return { members: PERMISSIONS.filter((p) => members.includes(p)), roles: rows.map((r) => toRole(r, r.holders)) }
}

const accessView = (h: Holder, roles: AccessView['roles']): AccessView => ({ id: h.id, role: h.role, roles, permissions: [...h.permissions] })

// Role rows are already sorted by name. Walk each membership once to keep that order for each person.
function withRoles(all: Map<string, Named>, roles: RoleView[]): PersonAdmin[] {
  const people = new Map<string, PersonAdmin>()
  for (const h of all.values()) people.set(h.id, { id: h.id, name: h.name, role: h.role, permissions: [...h.permissions], roles: [] })
  for (const role of roles) {
    for (const id of role.holders) people.get(id)?.roles.push(role.id)
  }
  return [...people.values()]
}

// The suspended accounts, with what each holds for when it is reactivated.
async function suspendedIn(c: PoolClient): Promise<PersonAdmin[]> {
  const { rows } = await c.query<HolderRow & { roles: string[] }>(
    `SELECT h.*, ARRAY(SELECT r.id FROM person_roles pr JOIN roles r ON r.id = pr.role_id WHERE pr.person_id = h.id ORDER BY lower(r.name)) AS roles
       FROM (${HOLDER} WHERE p.suspended_at IS NOT NULL) h ORDER BY lower(h.name)`
  )
  return rows.map((r) => ({ id: r.id, name: r.name, role: r.role, roles: r.roles, permissions: [...toHolder(r).permissions] }))
}

// The closed channels someone is in, whose readers' lists of people change with them.
async function closedChannelsOf(c: PoolClient, personId: string): Promise<string[]> {
  const { rows } = await c.query<{ id: string }>(
    `SELECT ch.id FROM conversations ch JOIN conversation_people cp ON cp.conversation_id = ch.id AND cp.person_id = $1
      WHERE ch.kind = 'channel' AND ch.closed AND NOT ch.pair ORDER BY ch.id`,
    [personId]
  )
  return rows.map((r) => r.id)
}

async function roleHolders(db: Db, roleId: string): Promise<string[]> {
  const { rows } = await db.query<{ id: string }>(
    'SELECT p.id FROM person_roles pr JOIN people p ON p.id = pr.person_id WHERE pr.role_id = $1 AND p.active ORDER BY p.created_at, p.name',
    [roleId]
  )
  return rows.map((r) => r.id)
}

// What this person may do now, read in the transaction of `c`: for checks inside another store's transaction.
// Nothing for someone removed or never here.
export async function permissionsIn(c: Db, personId: string): Promise<Permission[]> {
  return [...((await holder(c, personId))?.permissions ?? [])]
}

// Makes the transaction of `c` wait for, and then hold off, every change of who may do what until it ends.
export async function lockAdministration(c: PoolClient): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock($1)', [ADMINISTRATION_LOCK])
}

// Makes the transaction of `c` wait for a change of who may do what in progress, and holds off the next one until
// it ends, without holding off other transactions that do the same: for a check that must still hold at commit
// (writing, calling an agent, an agent's answer). Taken before any row lock, as every change takes its own.
export async function shareAdministration(c: PoolClient): Promise<void> {
  await c.query('SELECT pg_advisory_xact_lock_shared($1)', [ADMINISTRATION_LOCK])
}

// What everyone here may do now, by id, in one reading in the transaction of `c`.
export async function permissionsOfEveryone(c: Db): Promise<Map<string, Permission[]>> {
  return new Map([...(await holders(c))].map(([id, h]) => [id, [...h.permissions]]))
}

export class PostgresAdministration {
  // `emails`: sends an invite to whoever it is for. Whoever calls kicks the queue, after the commit.
  private readonly emails: Pick<InviteEmails, 'queue'> | undefined

  constructor(private readonly pool: Pool, emails?: Pick<InviteEmails, 'queue'>) {
    this.emails = emails
  }

  // ---------- reading ----------

  // Whether this person may do this now. False for someone removed, never here, or a permission no one checks.
  async can(personId: string, permission: Permission): Promise<boolean> {
    if (!isPermission(permission)) return false
    return (await holder(this.pool, personId))?.permissions.includes(permission) ?? false
  }

  // What this person may do and which roles give it; nothing for someone removed or never here.
  access(personId: string): Promise<AccessView | undefined> {
    return transaction(
      this.pool,
      async (c) => {
        const h = await holder(c, personId)
        if (!h) return undefined
        const { rows } = await c.query<{ id: string; name: string }>('SELECT r.id, r.name FROM person_roles pr JOIN roles r ON r.id = pr.role_id WHERE pr.person_id = $1 ORDER BY lower(r.name)', [personId])
        return accessView(h, rows)
      },
      READ
    )
  }

  // The people screen, read and filtered in the same snapshot as the reader's own access, which goes with it.
  peopleAndRoles(actorId: string): Promise<PeopleAndRoles> {
    return transaction(
      this.pool,
      async (c) => {
        const all = await holders(c)
        const reader = all.get(actorId) ?? refuse('not-allowed')
        const { roles, members } = await rolesIn(c)
        const held = roles.filter((r) => r.holders.includes(reader.id)).map((r) => ({ id: r.id, name: r.name }))
        return { access: accessView(reader, held), ...readableBy(reader, { people: withRoles(all, roles), suspended: await suspendedIn(c), roles, members }) }
      },
      READ
    )
  }

  // The invites no one used or took back yet, newest first, for whoever may invite. Never their codes.
  invites(actorId: string, now = Date.now()): Promise<PendingInvite[]> {
    return transaction(
      this.pool,
      async (c) => {
        const actor = await actorOf(c, actorId)
        need(actor, 'invite_members')
        const pending = await pendingInvites(c, now, { emails: this.emails !== undefined, mayScope: isAdmin(actor) })
        const teamed = await teamsOnInvites(c, actor)
        return pending.map((i) => {
          const teams = teamed.get(i.id)
          return { ...i, ...(teams === undefined ? {} : { teams }), ...(teams === undefined && teamed.has(i.id) ? { canRenew: false as const } : {}) }
        })
      },
      READ
    )
  }

  // Who did what to whom, newest first, for whoever manages members: only what administration records.
  async audit(actorId: string, page: { limit?: number; before?: Pick<AuditEntry, 'at' | 'id'> } = {}): Promise<AuditEntry[]> {
    need(await actorOf(this.pool, actorId), 'manage_members')
    const { before } = page
    if (before !== undefined && (!before || !Number.isSafeInteger(before.at) || typeof before.id !== 'string' || !before.id)) refuse('invalid')
    const limit = Math.min(Math.max(Math.trunc(page.limit ?? AUDIT_PAGE), 1), AUDIT_MAX)
    const { rows } = await this.pool.query<{ id: string; at: string; person_id: string | null; kind: AuditKind; target: string; detail: string | null }>(
      `SELECT id, at, person_id, kind, target, detail FROM activity
       WHERE kind = ANY($1) AND ($2::bigint IS NULL OR (at, id) < ($2, $3::text))
       ORDER BY at DESC, id DESC LIMIT $4`,
      [AUDIT_KINDS, before?.at, before?.id, limit]
    )
    return rows.map((r) => ({ id: r.id, at: Number(r.at), ...(r.person_id ? { actor: r.person_id } : {}), kind: r.kind, target: r.target, ...(r.detail ? { detail: JSON.parse(r.detail) as Record<string, unknown> } : {}) }))
  }

  // ---------- roles ----------

  // A new role, by whoever manages roles, holding only what they may give.
  createRole(actorId: string, p: { name: string; permissions: Permission[] }, now = Date.now()): Promise<{ role: RoleView } & Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      need(actor, 'manage_roles')
      const name = roleName(p.name)
      const permissions = permissionList(p.permissions)
      check(grantRefusal(actor, permissions))
      if (Number((await c.query<{ n: string }>('SELECT count(*) AS n FROM roles')).rows[0]!.n) >= MAX_ROLES) refuse('limit')
      if ((await c.query('SELECT 1 FROM roles WHERE lower(name) = lower($1)', [name])).rowCount) refuse('name-taken', 'Another role has that name.')
      const { rows } = await c.query<RoleRow>(
        'INSERT INTO roles (id, name, permissions, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $5) RETURNING id, name, permissions, created_at, updated_at',
        [randomUUID(), name, permissions, actor.id, now]
      )
      const role = rows[0]!
      await audit(c, { actor: actor.id, kind: 'role.created', target: role.id, detail: { permissions }, at: now })
      return { role: toRole(role, []), ...NONE }
    })
  }

  // A role's new name or permissions. Whoever holds it can do what it now gives from the commit on, and no more.
  // `seen`: the role as whoever edits it read it; if it changed since, nothing is written ('changed').
  updateRole(actorId: string, roleId: string, p: { name?: string; permissions?: Permission[]; seen?: { name: string; permissions: Permission[] } }, now = Date.now()): Promise<{ role: RoleView } & Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      need(actor, 'manage_roles')
      const old = (await c.query<RoleRow>('SELECT id, name, permissions, created_at, updated_at FROM roles WHERE id = $1', [roleId])).rows[0] ?? refuse('not-found')
      const was = permissionList(old.permissions)
      if (p.seen && (p.seen.name !== old.name || !same(permissionList(p.seen.permissions), was))) refuse('changed')
      const permissions = p.permissions === undefined ? was : permissionList(p.permissions)
      const name = p.name === undefined ? old.name : roleName(p.name)
      check(grantRefusal(actor, union(was, permissions)))
      if (name.toLowerCase() !== old.name.toLowerCase() && (await c.query('SELECT 1 FROM roles WHERE lower(name) = lower($1)', [name])).rowCount) refuse('name-taken', 'Another role has that name.')
      const before = await holders(c)
      const role = (await c.query<RoleRow>('UPDATE roles SET name = $2, permissions = $3, updated_at = $4 WHERE id = $1 RETURNING id, name, permissions, created_at, updated_at', [roleId, name, permissions, now])).rows[0]!
      const after = await holders(c)
      const invitesRevoked = await sweepInvites(c, actor.id, after, now)
      await audit(c, { actor: actor.id, kind: 'role.updated', target: roleId, detail: { from: was, to: permissions, renamed: name !== old.name }, at: now })
      return { role: toRole(role, await roleHolders(c, roleId)), notices: changedBetween(before, after), invitesRevoked }
    })
  }

  // A role gone, and taken from everyone who held it in the same transaction.
  deleteRole(actorId: string, roleId: string, now = Date.now()): Promise<Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      need(actor, 'manage_roles')
      const old = (await c.query<RoleRow>('SELECT id, name, permissions, created_at, updated_at FROM roles WHERE id = $1', [roleId])).rows[0] ?? refuse('not-found')
      const was = permissionList(old.permissions)
      check(grantRefusal(actor, was))
      const held = await roleHolders(c, roleId)
      const before = await holders(c)
      await c.query('DELETE FROM roles WHERE id = $1', [roleId])
      const after = await holders(c)
      const invitesRevoked = await sweepInvites(c, actor.id, after, now)
      await audit(c, { actor: actor.id, kind: 'role.deleted', target: roleId, detail: { permissions: was, holders: held.length }, at: now })
      return { notices: changedBetween(before, after, held), invitesRevoked }
    })
  }

  // What every member holds without a role: the owner's to change, never to a sensitive permission.
  setMemberPermissions(actorId: string, permissions: Permission[], now = Date.now()): Promise<Effects> {
    return this.change((c) => this.memberPermissions(c, actorId, () => permissions, now))
  }

  // What every member holds, changed by what is turned on and off, read under the lock: a change made meanwhile by
  // someone else stays.
  changeMemberPermissions(actorId: string, change: Change<Permission>, now = Date.now()): Promise<Effects> {
    return this.change((c) => {
      const asked = changeOf(change, isPermission)
      return this.memberPermissions(c, actorId, (was) => applied(was, asked), now)
    })
  }

  private async memberPermissions(c: PoolClient, actorId: string, wanted: (was: Permission[]) => Permission[], now: number): Promise<Effects> {
    const actor = await actorOf(c, actorId)
    if (actor.role !== 'owner') refuse('owner-only')
    const was = permissionList((await c.query<{ permissions: string[] }>('SELECT permissions FROM member_permissions')).rows[0]?.permissions ?? [])
    const next = permissionList(wanted(was))
    if (next.some(isSensitive)) refuse('invalid', 'What every member holds never includes managing members or roles.')
    const before = await holders(c)
    await c.query('INSERT INTO member_permissions (singleton, permissions, updated_at) VALUES (true, $1, $2) ON CONFLICT (singleton) DO UPDATE SET permissions = $1, updated_at = $2', [next, now])
    const after = await holders(c)
    const invitesRevoked = await sweepInvites(c, actor.id, after, now)
    await audit(c, { actor: actor.id, kind: 'members.permissions', target: 'members', detail: { from: was, to: next }, at: now })
    return { notices: changedBetween(before, after), invitesRevoked }
  }

  // ---------- people ----------

  // A member's custom roles, all at once: whoever manages roles gives and takes only what they may give, never their
  // own, never an admin's (who holds everything already).
  setPersonRoles(actorId: string, personId: string, roleIds: string[], now = Date.now()): Promise<Effects> {
    return this.change((c) => {
      if (!Array.isArray(roleIds) || !roleIds.every((id) => typeof id === 'string') || roleIds.length > MAX_ROLES) refuse('invalid')
      return this.personRoles(c, actorId, personId, () => roleIds, now)
    })
  }

  // A member's roles changed by those given and taken away, against the ones they hold under the lock: a role taken
  // from them meanwhile by someone else is never given back by a page that still showed it.
  changePersonRoles(actorId: string, personId: string, change: Change<string>, now = Date.now()): Promise<Effects> {
    return this.change((c) => {
      const asked = changeOf(change, isId)
      return this.personRoles(c, actorId, personId, (current) => applied(current, asked), now)
    })
  }

  private async personRoles(c: PoolClient, actorId: string, personId: string, roleIds: (current: string[]) => string[], now: number): Promise<Effects> {
    const before = await holders(c)
    const actor = before.get(actorId) ?? refuse('not-allowed')
    const target = before.get(personId)
    check(targetRefusal(actor, target, 'manage_roles'))
    if (target!.role !== 'member') refuse('invalid', 'Admins already hold every permission.')
    const current = (await c.query<{ role_id: string; permissions: string[] }>('SELECT pr.role_id, r.permissions FROM person_roles pr JOIN roles r ON r.id = pr.role_id WHERE pr.person_id = $1', [personId])).rows
    const wanted = [...new Set(roleIds(current.map((x) => x.role_id)))]
    if (wanted.length > MAX_ROLES) refuse('invalid')
    const found = (await c.query<RoleRow>('SELECT id, name, permissions FROM roles WHERE id = ANY($1)', [wanted])).rows
    if (found.length !== wanted.length) refuse('not-found')
    const added = found.filter((r) => !current.some((x) => x.role_id === r.id))
    const removed = current.filter((x) => !wanted.includes(x.role_id))
    if (!added.length && !removed.length) return NONE
    check(grantRefusal(actor, permissionList([...added, ...removed].flatMap((r) => r.permissions))))
    if (removed.length) await c.query('DELETE FROM person_roles WHERE person_id = $1 AND role_id = ANY($2)', [personId, removed.map((r) => r.role_id)])
    for (const r of added) await c.query('INSERT INTO person_roles (person_id, role_id, granted_by, granted_at) VALUES ($1, $2, $3, $4)', [personId, r.id, actor.id, now])
    const after = await holders(c)
    const invitesRevoked = await sweepInvites(c, actor.id, after, now)
    await audit(c, { actor: actor.id, kind: 'person.roles', target: personId, detail: { added: added.map((r) => r.id), removed: removed.map((r) => r.role_id) }, at: now })
    return { notices: changedBetween(before, after, [personId]), invitesRevoked }
  }

  // Access is independent of custom permissions. The page sends the editable selection it
  // saw. A concurrent edit or a channel the member just created must not be overwritten.
  setPersonAccess(actorId: string, personId: string, access: PersonAccess, now = Date.now(), wasAccess?: PersonAccess): Promise<Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      if (!isAdmin(actor)) refuse('not-allowed')
      if (!isId(personId) || personId.includes('\0') || personId.length > 200) refuse('invalid')
      const target = await holder(c, personId)
      check(targetRefusal(actor, target, 'manage_members'))
      if (target!.role !== 'member') refuse('invalid', L('core.people.adminsAndTheOwnerAlwaysSee'))
      const db = drizzleOn(c)
      const current = target!.scoped
        ? (await db.select({ access: peopleTable.access }).from(peopleTable).where(eq(peopleTable.id, personId)))[0]?.access
        : EVERYTHING
      if (!isMemberAccess(current)) refuse('invalid')
      const next = await memberAccessIn(db, actor, access, current, wasAccess)
      if (typeof next === 'string') refuse(next)
      if (sameAccess(next, current)) return NONE
      await db.update(peopleTable).set({ access: next.mode === 'picked' ? next : null }).where(eq(peopleTable.id, personId))
      const invitesRevoked = next.mode === 'picked' ? await sweepInvites(c, actor.id, await holders(c), now) : []
      await audit(c, {
        actor: actor.id, kind: 'person.access', target: personId, at: now,
        // Counts describe the reviewed selection, never retained hidden grants.
        detail: { mode: access.mode, agents: access.agents.length, channels: access.channels.length }
      })
      return { notices: [{ type: 'person-changed', id: personId }], invitesRevoked, reopenFor: personId }
    })
  }

  // Member ⇄ admin, the owner's alone. Custom roles are dropped either way. Keep the member's
  // selection in place so it applies again on demotion. Base admins always see the whole team.
  setBaseRole(actorId: string, personId: string, role: Exclude<Role, 'owner'>, now = Date.now()): Promise<Effects> {
    return this.change(async (c) => {
      if (role !== 'admin' && role !== 'member') refuse('invalid', L('core.people.pickAdminOrMember'))
      const before = await holders(c)
      const actor = before.get(actorId) ?? refuse('not-allowed')
      const target = await targetOf(c, personId)
      check(targetRefusal(actor, target, 'manage_members'))
      if (actor.role !== 'owner') refuse('owner-only')
      if (target!.role === role) return NONE
      const { rows } = await c.query<{ mode: string | null }>("UPDATE people SET role = $2 WHERE id = $1 RETURNING access->>'mode' AS mode", [personId, role])
      await c.query('DELETE FROM person_roles WHERE person_id = $1', [personId])
      // Managing a team goes with the custom roles: made a member again, they manage one only if someone says so again.
      await c.query('UPDATE team_people SET manager = false WHERE person_id = $1 AND manager', [personId])
      // So does lending their own subscription to everyone, which they could no longer take back.
      if (role === 'member') {
        await narrowAccountsOf(drizzleOn(c), personId, { at: now, by: actor.id })
      }
      const after = await holders(c)
      const invitesRevoked = await sweepInvites(c, actor.id, after, now)
      await audit(c, { actor: actor.id, kind: 'person.role', target: personId, detail: { from: target!.role, to: role }, at: now })
      return { notices: changedBetween(before, after, [personId]), invitesRevoked, ...(rows[0]!.mode === 'picked' ? { reopenFor: personId } : {}) }
    })
  }

  // Someone else's name, by whoever manages members. A name already someone's, here or removed, stays theirs.
  renamePerson(actorId: string, personId: string, name: string, now = Date.now()): Promise<Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      check(targetRefusal(actor, await holder(c, personId), 'manage_members'))
      const clean = typeof name === 'string' ? cleanName(name) : ''
      if (!clean) refuse('invalid', L('core.people.tellUsYourName'))
      if (clean.length > MAX_NAME) refuse('name-long')
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      if (await nameTaken(c, clean, personId)) refuse('name-taken')
      await c.query('UPDATE people SET name = $2 WHERE id = $1', [personId, clean])
      await audit(c, { actor: actor.id, kind: 'person.renamed', target: personId, at: now })
      return { notices: [{ type: 'person-changed', id: personId }], invitesRevoked: [] }
    })
  }

  // A person's own name and, when given, what they do in their own words (setMyName): anyone with access, only on
  // themselves, as the sign-in found them. Under the names' lock, as a join and renamePerson, so no two people end up
  // with one name; under the administration's, so a removal in progress finishes first and the removed person
  // renames no one. The installation's name is not the owner's: it stays as it was, whoever renames themselves.
  // The row's settings count (`themeRev`, src/server/postgres-people.ts) goes up with the name, since a page's
  // settings carry it: the settings this write returns reach the pages in the order the writes committed.
  renameSelf(actorId: string, p: { name: string; about?: string }, now = Date.now()): Promise<{ name: string; prefs: Record<string, unknown> } & Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      const clean = typeof p.name === 'string' ? cleanName(p.name) : ''
      if (!clean) refuse('invalid', L('core.people.tellUsYourName'))
      if (clean.length > MAX_NAME) refuse('name-long')
      const about = typeof p.about === 'string' ? p.about.trim().slice(0, 500) : null
      await c.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      if (clean !== actor.name && (await nameTaken(c, clean, actor.id))) refuse('name-taken')
      const { rows } = await c.query<{ name: string; prefs: Record<string, unknown> }>(
        `UPDATE people SET name = $2, about = coalesce($3, about), prefs = prefs || jsonb_build_object('themeRev',
           CASE WHEN jsonb_typeof(prefs->'themeRev') = 'number' THEN (prefs->>'themeRev')::bigint ELSE 0 END + 1)
         WHERE id = $1 AND active RETURNING name, prefs`,
        [actor.id, clean, about]
      )
      const row = rows[0] ?? refuse('not-allowed')
      if (clean !== actor.name) await audit(c, { actor: actor.id, kind: 'person.renamed', target: actor.id, at: now })
      return { ...row, notices: [{ type: 'person-changed', id: actor.id }], invitesRevoked: [] }
    })
  }

  // Keep a revision even for a removal. An earlier commit may return to the server later.
  setWorkspacePicture(actorId: string, picture: string | null): Promise<number> {
    if (picture !== null && !isPersonPictureContent(picture)) refuse('invalid', L('core.index.thatImageWontDoUseAPngJpeg'))
    return this.change(async (c) => {
      if (!isAdmin(await actorOf(c, actorId))) refuse('not-allowed')
      const [saved] = await drizzleOn(c)
        .insert(workspacePicture)
        .values({ picture, revision: 1 })
        .onConflictDoUpdate({
          target: workspacePicture.singleton,
          set: { picture, revision: sql`${workspacePicture.revision} + 1` }
        })
        .returning({ revision: workspacePicture.revision })
      return saved!.revision
    })
  }

  // A person's own picture (setMyPicture), or none to take it off: anyone with access, only on themselves, as the
  // sign-in found them; never anyone else's. Only a small inline PNG, JPEG or WebP whose bytes are what it says
  // (src/shared/person-picture.ts). Under the administration's lock, as renameSelf, so a removal in progress finishes
  // first and a removed person sets nothing. Not audited, as on SQLite: a picture says nothing of who may do what.
  async setOwnPicture(actorId: string, picture: string | null): Promise<Effects> {
    if (picture !== null && !isPersonPictureContent(picture)) refuse('invalid', L('core.index.thatImageWontDoUseAPngJpeg'))
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      const done = await drizzleOn(c)
        .update(peopleTable)
        .set({ picture })
        .where(and(eq(peopleTable.id, actor.id), peopleTable.active))
        .returning({ id: peopleTable.id })
      if (!done.length) refuse('not-allowed')
      return { notices: [{ type: 'person-changed', id: actor.id }], invitesRevoked: [] }
    })
  }

  // Someone's access ends now, by whoever manages members: their keys open nothing from the commit on (the sign-in
  // reads `active`), their custom roles go, and so do the invites they made that no one used yet.
  removePerson(actorId: string, personId: string, now = Date.now()): Promise<Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      check(targetRefusal(actor, await targetOf(c, personId), 'manage_members'))
      const effects = await this.endAccess(c, actor.id, personId, now)
      await clearPrivateContext(c, personId)
      await audit(c, { actor: actor.id, kind: 'person.removed', target: personId, at: now })
      return effects
    })
  }

  // Someone's access stops now and everything of theirs stays, by whoever may remove them (docs/postgres-suspension.md).
  // Their channels keep them too, and stay theirs to look after: nobody else gains anything by it.
  suspendPerson(actorId: string, personId: string, now = Date.now()): Promise<Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      const target = await targetOf(c, personId)
      check(targetRefusal(actor, target, 'manage_members'))
      if (target!.suspended) refuse('changed')
      // First, so a device being paired or signed out (they hold this row) finishes before its keys are read.
      await c.query('UPDATE people SET suspended_at = $2 WHERE id = $1', [personId, now])
      const stopped = await stopEverythingOf(c, personId, now)
      await narrowAccountsOf(drizzleOn(c), personId, { at: now, by: actor.id })
      const invitesRevoked = await sweepInvites(c, actor.id, await holders(c), now)
      await audit(c, { actor: actor.id, kind: 'person.suspended', target: personId, at: now })
      return { notices: [{ type: 'person-removed', id: personId }], invitesRevoked, stopped, changedChannels: await closedChannelsOf(c, personId) }
    })
  }

  // The account opens again, by the owner or an admin who may act on it (reactivationRefusal). What they see and may do is read from what they hold now:
  // their teams, roles and selection as others left them meanwhile. No old key, code, invite, reply or routine comes
  // back; whoever serves the pages hands out a new way in (src/server/postgres-people.ts).
  reactivatePerson(actorId: string, personId: string, now = Date.now()): Promise<Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      const target = await targetOf(c, personId)
      check(reactivationRefusal(actor, target))
      if (!target!.suspended) refuse('changed')
      // The suspension took them all. One written since, by whatever path, does not open the account either.
      await revokeKeysOf(c, personId, now)
      // The clock once this change's turn came: a code made while it waited is refused with the others.
      await c.query('UPDATE people SET suspended_at = NULL, reactivated_at = $2 WHERE id = $1', [personId, Math.max(now, Date.now())])
      await audit(c, { actor: actor.id, kind: 'person.reactivated', target: personId, at: now })
      return { notices: [{ type: 'person-changed', id: personId }], invitesRevoked: [], changedChannels: await closedChannelsOf(c, personId) }
    })
  }

  // Leaving ends access and erases private data in the same transaction.
  leave(actorId: string, now = Date.now()): Promise<Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      if (actor.role === 'owner') refuse('owner-target', L('core.people.ownerCantLeaveTheirOwnTucano'))
      const effects = await this.endAccess(c, actor.id, actor.id, now)
      await purgeRemoved(c, actor.id, now)
      await audit(c, { actor: actor.id, kind: 'person.left', target: actor.id, at: now })
      return effects
    })
  }

  // The person's access already ended. Only the owner may erase what remains private.
  purgePerson(actorId: string, personId: string, now = Date.now()): Promise<Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      if (actor.role !== 'owner') refuse('owner-only')
      await purgeRemoved(c, personId, now)
      await audit(c, { actor: actor.id, kind: 'person.purged', target: personId, at: now })
      return NONE
    })
  }

  private async endAccess(c: PoolClient, actorId: string, personId: string, now: number): Promise<Effects> {
    const removed = await c.query("UPDATE people SET removed_at = $2, suspended_at = NULL, picture = NULL WHERE id = $1 AND removed_at IS NULL AND role <> 'owner'", [personId, now])
    if (!removed.rowCount) refuse('not-found')
    // Keep the membership rows for the historical limits. The remaining readers need a new
    // list even when the departing person did not look after the channel.
    const { rows } = await c.query<{ id: string; keeper: boolean }>(
      `SELECT ch.id, ch.created_by = $1 AS keeper FROM conversations ch
        WHERE ch.kind = 'channel' AND ch.closed AND NOT ch.pair AND
          (ch.created_by = $1 OR EXISTS (SELECT 1 FROM conversation_people cp WHERE cp.conversation_id = ch.id AND cp.person_id = $1))
        ORDER BY ch.id FOR NO KEY UPDATE`,
      [personId]
    )
    const keeperMessages: Record<string, string> = Object.create(null)
    for (const { id, keeper } of rows) {
      if (!keeper) continue
      const next = await ensureKeeper(c, id, now)
      if (next) {
        const text = L('core.index.personnamedLooksAfterThis', { personNamed: next.name })
        keeperMessages[id] = (await systemLine(c, id, text, now)).id
      }
    }
    // Shared routines stay in the channel. An administrator must take over before they run again. What else was under way
    // is read here too: leaving then erases the private conversations, with the replies in them.
    const stopped = await stopWorkOf(c, personId, now)
    // Only the address they confirmed is known here. An invite for another one of theirs stays (docs/adr/0013).
    const email = await emailOf(c, personId)
    const theirs = email === undefined ? [] : await revokeInvitesFor(c, email, { actor: actorId, now, reason: 'person-removed' })
    await forgetEmailOf(c, personId)
    await forgetCompanyAccount(c, personId)
    await c.query('DELETE FROM person_roles WHERE person_id = $1', [personId])
    await c.query('DELETE FROM team_people WHERE person_id = $1', [personId])
    const invitesRevoked = [...theirs, ...(await sweepInvites(c, actorId, await holders(c), now))].toSorted()
    // Their own sign-ins with an AI provider: nobody is left here who may use them.
    const accounts = await removeAccountsOf(drizzleOn(c), personId, { at: now, by: actorId })
    return {
      notices: [{ type: 'person-removed', id: personId }], invitesRevoked, stopped,
      ...(accounts.length ? { accounts } : {}),
      ...(rows.length ? { changedChannels: rows.map((r) => r.id) } : {}),
      ...(Object.keys(keeperMessages).length ? { keeperMessages } : {})
    }
  }

  // ---------- invites ----------

  // A new invite for a member, by whoever may invite, or for an admin, by the owner. Its code is shown once: only its
  // hash is kept, and is its id. With an email, whoever proves to read it may accept the invite too. It is never
  // written on an account that exists: only its own person confirms one there (email-sign-in.ts). With teams, whoever
  // accepts it comes into those (invite-teams.ts).
  createInvite(actorId: string, p: { role: Exclude<Role, 'owner'>; name?: string; email?: string; about?: string; access?: PersonAccess; teams?: string[] }, now = Date.now()): Promise<NewInvite & Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      need(actor, 'invite_members')
      if (p.role !== 'admin' && p.role !== 'member') refuse('invalid', L('core.people.pickAdminOrMember'))
      const access = await inviteAccess(c, actor, p.role, p.access)
      const teams = await teamsAsked(c, actor, p.role, p.teams)
      if (typeof teams === 'string') {
        refuse(teams)
      }
      const name = cleanName(typeof p.name === 'string' ? p.name : '')
      if (name.length > MAX_NAME) refuse('name-long')
      if (name && (await nameTaken(c, name))) refuse('name-taken')
      const email = p.email === undefined || p.email === '' ? null : (signInEmail(p.email) ?? refuse('email-invalid'))
      if (email !== null && (await emailTaken(c, email))) {
        refuse('email-taken')
      }
      await requireInviteSpace(c, now)
      const code = newInviteCode()
      const id = hashSecret(code)
      const expiresAt = now + INVITE_DAYS * 86_400_000
      const invite = await c.query<{ first: boolean }>(
        `INSERT INTO invites (hash, role, name, about, created_by, created_at, expires_at, access, email) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         RETURNING NOT EXISTS (SELECT 1 FROM invites WHERE hash <> $1) AS first`,
        [id, p.role, name || null, (typeof p.about === 'string' ? p.about : '').trim().slice(0, 500), actor.id, now, expiresAt, access, email]
      )
      await keepTeams(c, id, teams)
      await audit(c, { actor: actor.id, kind: 'invite.created', target: id, detail: { role: p.role, ...(teams.length > 0 ? { teams } : {}) }, at: now })
      return { id, code, expiresAt, ...(await this.emailInvite(c, { email, id, maker: actor.id, now })), ...NONE, ...(invite.rows[0]!.first ? { summaryFloor: now } : {}) }
    })
  }

  // Taking back an invite no one used yet; an admin's is the owner's. One already used, taken back, renewed or never
  // here is refused: after a renewal the new link still works, and whoever asked would believe it doesn't.
  revokeInvite(actorId: string, inviteId: string, now = Date.now()): Promise<Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      need(actor, 'invite_members')
      const invite = (await c.query<{ role: Role }>('SELECT role FROM invites WHERE hash = $1 AND used_at IS NULL AND revoked_at IS NULL FOR UPDATE', [inviteId])).rows[0]
      if (!invite) return refuse('not-found', L('core.people.thatInviteIsNoLongerValid'))
      if (invite.role === 'admin' && actor.role !== 'owner') refuse('owner-only')
      await c.query('UPDATE invites SET revoked_at = $2, email = NULL WHERE hash = $1', [inviteId, now])
      await dropInviteEmails(c, [inviteId])
      await audit(c, { actor: actor.id, kind: 'invite.revoked', target: inviteId, at: now })
      return { notices: [], invitesRevoked: [inviteId] }
    })
  }

  // Another code for an invite no one used yet (lost, or past its week): the old code stops, the new one says the
  // same for another week, made by whoever renewed it, who must be able to put someone in each of its teams.
  renewInvite(actorId: string, inviteId: string, now = Date.now()): Promise<NewInvite & Effects> {
    return this.change(async (c) => {
      const actor = await actorOf(c, actorId)
      need(actor, 'invite_members')
      const old =
        (await c.query<InviteRow & { email: string | null }>('SELECT hash, role, name, email, about, access, access IS NOT NULL AS scoped, created_by, created_at, expires_at FROM invites WHERE hash = $1 AND used_at IS NULL AND revoked_at IS NULL FOR UPDATE', [inviteId])).rows[0] ??
        refuse('not-found', L('core.people.thatInviteIsNoLongerValid'))
      const access = await inviteAccess(c, actor, old.role, old.scoped ? old.access : undefined)
      const teams = await teamsAsked(c, actor, old.role, await teamsOfInvite(c, inviteId))
      if (typeof teams === 'string') {
        refuse(teams)
      }
      if (Number(old.expires_at) <= now) await requireInviteSpace(c, now)
      const code = newInviteCode()
      const id = hashSecret(code)
      const expiresAt = now + INVITE_DAYS * 86_400_000
      await c.query('UPDATE invites SET revoked_at = $2, email = NULL WHERE hash = $1', [inviteId, now])
      await dropInviteEmails(c, [inviteId])
      await c.query('INSERT INTO invites (hash, role, name, about, access, created_by, created_at, expires_at, email) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [id, old.role, old.name, old.about, access, actor.id, now, expiresAt, old.email])
      await keepTeams(c, id, teams)
      await audit(c, { actor: actor.id, kind: 'invite.renewed', target: id, detail: { from: inviteId, role: old.role, ...(teams.length > 0 ? { teams } : {}) }, at: now })
      return { id, code, expiresAt, ...(await this.emailInvite(c, { email: old.email, id, maker: actor.id, now })), notices: [], invitesRevoked: [inviteId] }
    })
  }

  // The message that takes this invite to whoever it is for, in the installation's language: theirs isn't known yet.
  private async emailInvite(c: PoolClient, { email, ...invite }: { email: string | null; id: string; maker: string; now: number }): Promise<Pick<NewInvite, 'mail'>> {
    if (email === null || !this.emails) {
      return {}
    }
    return { mail: await this.emails.queue(c, { ...invite, email, lang: lang() }) }
  }

  // A change, after every other change of who may do what that started before it, committed before it returns.
  private change<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    return transaction(this.pool, async (c) => {
      await lockAdministration(c)
      const done = await fn(c)
      await freeLost(c, permissionsIn)
      return done
    })
  }
}
