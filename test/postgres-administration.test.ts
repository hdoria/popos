// Roles, people and invites administered on PostgreSQL (docs/postgres-administration.md): custom roles that add up,
// who may give what, removal, invites and their revocation, read from the database on every call. These tests start
// real PostgreSQL servers in Docker, so they run only with POSTGRES_PROOF=1, as the PostgreSQL proof workflow does.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashSecret } from '../src/core/people-rules'
import { type Effects, PostgresAdministration } from '../src/core/postgres/administration'
import { openInviteFor } from '../src/core/postgres/invite-rows'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { PostgresPeople } from '../src/core/postgres/people'
import { transaction } from '../src/core/postgres/transaction'
import { AdministrationRefusal, AUDIT_KINDS, type AuditEntry, MAX_PENDING_INVITES, MEMBER_DEFAULTS, type PendingInvite, PERMISSIONS, type RefusalCode } from '../src/shared/administration'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, scratchDatabase, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const DAY = 86_400_000

// The refusal a promise ends with, by its code.
async function refused(p: Promise<unknown>): Promise<RefusalCode> {
  try {
    await p
  } catch (error) {
    if (error instanceof AdministrationRefusal) return error.code
    throw error
  }
  throw new Error('it was not refused')
}

const changed = (...ids: string[]): Effects['notices'] => ids.map((id) => ({ type: 'person-changed' as const, id }))

describe.skipIf(!PROOF)('administering people, roles and invites on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let sql: Pool // the migration credentials, for looking from outside the application
  const pools: Pool[] = []
  // A server of an installation: its own pool, its people and its administration.
  const server = async (installation: ProofInstallation): Promise<{ pool: Pool; people: PostgresPeople; admin: PostgresAdministration }> => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    return { pool, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool) }
  }
  let here: Awaited<ReturnType<typeof server>>
  let elsewhere: Awaited<ReturnType<typeof server>> // a second server of the same installation
  let n = 0
  // Someone new, come in through an invite: their id and their key.
  const newcomer = async (role: 'member' | 'admin' = 'member'): Promise<{ id: string; key: string; name: string }> => {
    const name = `Person ${String.fromCharCode(65 + (n % 26))}${++n}`
    const { code } = await here.admin.createInvite(FIXTURE.owner, { role })
    const out = await here.people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return { id: out.person.id, key: out.key, name }
  }

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-administration-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
    here = await server(alpha)
    elsewhere = await server(alpha)
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('adds up a member’s roles, and another server reads each change at once, with nothing left once a role is gone', async () => {
    const rita = await newcomer()
    expect(await here.admin.access(rita.id)).toEqual({ id: rita.id, role: 'member', roles: [], permissions: [...MEMBER_DEFAULTS] })
    const hiring = await here.admin.createRole(FIXTURE.owner, { name: 'Hiring', permissions: ['invite_members'] })
    const bots = await here.admin.createRole(FIXTURE.owner, { name: 'Agents', permissions: ['manage_agents', 'invite_members'] })
    expect(hiring.role).toMatchObject({ name: 'Hiring', permissions: ['invite_members'], holders: [] })

    const given = await here.admin.setPersonRoles(FIXTURE.owner, rita.id, [hiring.role.id, bots.role.id])
    expect(given).toEqual({ notices: changed(rita.id), invitesRevoked: [] })
    expect(await elsewhere.admin.access(rita.id)).toEqual({
      id: rita.id,
      role: 'member',
      roles: [{ id: bots.role.id, name: 'Agents' }, { id: hiring.role.id, name: 'Hiring' }],
      permissions: ['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'invite_members', 'manage_agents']
    })
    expect(await elsewhere.admin.can(rita.id, 'manage_agents')).toBe(true)

    // Editing a role changes everyone who holds it, at once, wherever they are read; the server hears only of those
    // whose permissions changed. Hiring still lets Rita invite, so dropping it from Agents changes nothing for her.
    const edited = await here.admin.updateRole(FIXTURE.owner, bots.role.id, { permissions: ['manage_agents'] })
    expect(edited.notices).toEqual([])
    expect(edited.role.permissions).toEqual(['manage_agents'])
    expect(await elsewhere.admin.can(rita.id, 'invite_members')).toBe(true)
    expect((await here.admin.updateRole(FIXTURE.owner, bots.role.id, { permissions: [] })).notices).toEqual(changed(rita.id))
    expect(await elsewhere.admin.can(rita.id, 'manage_agents')).toBe(false)

    const gone = await here.admin.deleteRole(FIXTURE.owner, hiring.role.id)
    expect(gone.notices).toEqual(changed(rita.id))
    expect(await elsewhere.admin.can(rita.id, 'invite_members')).toBe(false)
    expect((await sql.query('SELECT 1 FROM person_roles WHERE role_id = $1', [hiring.role.id])).rowCount).toBe(0)
    expect((await elsewhere.admin.peopleAndRoles(FIXTURE.owner)).roles.map((r) => r.name)).not.toContain('Hiring')

    // Every member's share: what everyone gets, changed for all of them at once.
    const before = await here.admin.peopleAndRoles(FIXTURE.owner)
    expect(before.members).toEqual(['post', 'talk_to_agents', 'dm_agents', 'create_channels'])
    const all = await here.admin.setMemberPermissions(FIXTURE.owner, [])
    expect(all.notices.map((x) => x.id)).toEqual(expect.arrayContaining([FIXTURE.member, rita.id]))
    expect(await elsewhere.admin.can(FIXTURE.member, 'create_channels')).toBe(false)
    expect(await refused(here.admin.setMemberPermissions(FIXTURE.owner, ['manage_members']))).toBe('invalid')
    expect(await elsewhere.admin.can(FIXTURE.member, 'dm_agents')).toBe(false)
    await here.admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
    expect(await elsewhere.admin.can(FIXTURE.member, 'create_channels')).toBe(true)
    expect(await elsewhere.admin.can(FIXTURE.member, 'dm_agents')).toBe(true)
  }, 60_000)

  it('never lets anyone raise their own permissions or give what they cannot do, and keeps sensitive ones for the owner', async () => {
    const lead = await newcomer()
    const peer = await newcomer()
    const managing = await here.admin.createRole(FIXTURE.owner, { name: 'Managing', permissions: ['manage_roles', 'manage_members', 'invite_members'] })
    await here.admin.setPersonRoles(FIXTURE.owner, lead.id, [managing.role.id])

    expect(await refused(here.admin.createRole(lead.id, { name: 'Bots', permissions: ['manage_agents'] }))).toBe('not-allowed')
    expect(await refused(here.admin.createRole(lead.id, { name: 'Bosses', permissions: ['manage_members'] }))).toBe('owner-only')
    const helpers = await here.admin.createRole(lead.id, { name: 'Helpers', permissions: ['invite_members'] })
    expect(await refused(here.admin.setPersonRoles(lead.id, lead.id, [managing.role.id, helpers.role.id]))).toBe('self')
    expect(await refused(here.admin.updateRole(lead.id, managing.role.id, { permissions: ['manage_roles', 'manage_members', 'invite_members', 'manage_agents'] }))).toBe('owner-only')
    expect(await refused(here.admin.updateRole(lead.id, helpers.role.id, { permissions: ['invite_members', 'manage_agents'] }))).toBe('not-allowed')
    expect(await refused(here.admin.setPersonRoles(lead.id, peer.id, [managing.role.id]))).toBe('owner-only')
    expect(await refused(here.admin.setBaseRole(lead.id, peer.id, 'admin'))).toBe('owner-only')
    expect(await refused(here.admin.createInvite(lead.id, { role: 'admin' }))).toBe('owner-only')
    // What they hold they may hand on, to someone else.
    expect((await here.admin.setPersonRoles(lead.id, peer.id, [helpers.role.id])).notices).toEqual(changed(peer.id))
    expect(await here.admin.can(peer.id, 'invite_members')).toBe(true)

    // Someone who holds a sensitive permission is the owner's to change.
    expect(await refused(here.admin.renamePerson(peer.id, lead.id, 'Someone'))).toBe('not-allowed')
    const admin = await newcomer('admin')
    expect(await refused(here.admin.removePerson(admin.id, lead.id))).toBe('owner-only')
    expect(await refused(here.admin.setPersonRoles(admin.id, lead.id, []))).toBe('owner-only')
    // What every member holds is the owner's alone to change.
    expect(await refused(here.admin.setMemberPermissions(admin.id, ['post']))).toBe('owner-only')
    expect(await refused(here.admin.setMemberPermissions(lead.id, ['post']))).toBe('owner-only')

    // The role the page sends is never what counts: the stored one is.
    const stale = { id: peer.id, name: peer.name, role: 'admin' as const, about: '' }
    await expect(here.people.createInvite(stale, { role: 'admin' })).rejects.toThrow()
  }, 60_000)

  it('lets an admin manage members but not other admins, the owner or themselves; only the owner promotes', async () => {
    const admin = await newcomer('admin')
    const other = await newcomer('admin')
    const member = await newcomer()
    expect((await here.admin.renamePerson(admin.id, member.id, `${member.name} Renamed`)).notices).toEqual(changed(member.id))
    expect((await here.admin.peopleAndRoles(member.id)).people.find((p) => p.id === member.id)?.name).toBe(`${member.name} Renamed`)
    expect(await refused(here.admin.renamePerson(admin.id, member.id, 'Owner of Alpha'))).toBe('name-taken')
    expect(await refused(here.admin.renamePerson(admin.id, member.id, 'x'.repeat(61)))).toBe('name-long')
    expect(await refused(here.admin.renamePerson(admin.id, other.id, 'Other'))).toBe('owner-only')
    expect(await refused(here.admin.removePerson(admin.id, FIXTURE.owner))).toBe('owner-target')
    expect(await refused(here.admin.renamePerson(admin.id, admin.id, 'Me'))).toBe('self')
    expect(await refused(here.admin.setBaseRole(FIXTURE.owner, FIXTURE.owner, 'member'))).toBe('self')
    expect(await refused(here.admin.setBaseRole(admin.id, member.id, 'admin'))).toBe('owner-only')

    // Promoting drops the custom roles: back to member, they hold only what every member holds.
    const agents = await here.admin.createRole(FIXTURE.owner, { name: 'Agent keepers', permissions: ['manage_agents'] })
    await here.admin.setPersonRoles(FIXTURE.owner, member.id, [agents.role.id])
    expect((await here.admin.setBaseRole(FIXTURE.owner, member.id, 'admin')).notices).toEqual(changed(member.id))
    expect(await here.admin.access(member.id)).toMatchObject({ role: 'admin', roles: [], permissions: [...PERMISSIONS] })
    await here.admin.setBaseRole(FIXTURE.owner, member.id, 'member')
    expect(await here.admin.access(member.id)).toMatchObject({ role: 'member', roles: [], permissions: [...MEMBER_DEFAULTS] })
    expect(await refused(here.admin.setPersonRoles(FIXTURE.owner, other.id, [agents.role.id]))).toBe('invalid')
  }, 60_000)

  it('ends a removed person’s access at once: their keys, roles and invites, and refuses them as an actor', async () => {
    const leaving = await newcomer()
    const hiring = await here.admin.createRole(FIXTURE.owner, { name: 'Recruiters', permissions: ['invite_members'] })
    await here.admin.setPersonRoles(FIXTURE.owner, leaving.id, [hiring.role.id])
    const theirs = await here.admin.createInvite(leaving.id, { role: 'member', about: 'Starts on Monday' })
    expect(await here.people.authenticate(leaving.key)).toMatchObject({ id: leaving.id })

    const out = await here.admin.removePerson(FIXTURE.owner, leaving.id)
    expect(out).toEqual({ notices: [{ type: 'person-removed', id: leaving.id }], invitesRevoked: [theirs.id], stopped: { replies: [], routines: false } })
    expect(await elsewhere.people.authenticate(leaving.key)).toBeUndefined()
    expect(await elsewhere.people.removedKey(leaving.key)).toBe(true)
    expect(await elsewhere.people.inviteOpen(theirs.code)).toBe(false)
    expect(await elsewhere.admin.access(leaving.id)).toBeUndefined()
    expect(await elsewhere.admin.can(leaving.id, 'create_channels')).toBe(false)
    expect((await sql.query('SELECT 1 FROM person_roles WHERE person_id = $1', [leaving.id])).rowCount).toBe(0)

    expect(await refused(here.admin.removePerson(FIXTURE.owner, leaving.id))).toBe('not-found')
    expect(await refused(here.admin.createInvite(leaving.id, { role: 'member' }))).toBe('not-allowed')
    expect(await refused(here.admin.peopleAndRoles(leaving.id))).toBe('not-allowed')
    // Their name stays theirs, in case they come back.
    const someone = await newcomer()
    expect(await refused(here.admin.renamePerson(FIXTURE.owner, someone.id, leaving.name))).toBe('name-taken')
  }, 60_000)

  it('lists, takes back and renews invites; whoever made one may not see its code again', async () => {
    const first = await here.admin.createInvite(FIXTURE.owner, { role: 'member', name: 'Nadia Nunes', about: 'Sales' }, 1_000)
    expect(first.id).toBe(hashSecret(first.code))
    const listed = (await here.admin.invites(FIXTURE.owner, 2_000)).find((i) => i.id === first.id)
    expect(listed).toEqual({ id: first.id, role: 'member', name: 'Nadia Nunes', about: 'Sales', createdBy: FIXTURE.owner, createdAt: 1_000, expiresAt: 1_000 + 7 * DAY, expired: false })
    expect(JSON.stringify(await here.admin.invites(FIXTURE.owner))).not.toContain(first.code)

    // Past its week it can still be renewed: a new code says the same for another week, and the old one stops.
    const later = 1_000 + 8 * DAY
    expect((await here.admin.invites(FIXTURE.owner, later)).find((i) => i.id === first.id)?.expired).toBe(true)
    const renewed = await here.admin.renewInvite(FIXTURE.owner, first.id, later)
    expect(renewed).toMatchObject({ expiresAt: later + 7 * DAY, invitesRevoked: [first.id], notices: [] })
    expect(await here.people.inviteOpen(first.code, later)).toBe(false)
    expect(await here.people.inviteOpen(renewed.code, later)).toBe(true)
    expect(await here.people.inviteInfo(renewed.code, later)).toMatchObject({ name: 'Nadia Nunes', about: 'Sales', role: 'member' })
    expect(await refused(here.admin.renewInvite(FIXTURE.owner, first.id, later))).toBe('not-found')

    expect(await here.admin.revokeInvite(FIXTURE.owner, renewed.id, later)).toEqual({ notices: [], invitesRevoked: [renewed.id] })
    expect(await here.people.inviteOpen(renewed.code, later)).toBe(false)
    // Already taken back, given another link or never here: nothing was cancelled, and the person hears so.
    const again = [renewed.id, first.id, 'never-here'].map(async (id) => await refused(here.admin.revokeInvite(FIXTURE.owner, id, later)))
    expect(await Promise.all(again)).toEqual(['not-found', 'not-found', 'not-found'])

    // An admin's invite is the owner's.
    const admin = await newcomer('admin')
    const forAdmin = await here.admin.createInvite(FIXTURE.owner, { role: 'admin' })
    expect(await refused(here.admin.revokeInvite(admin.id, forAdmin.id))).toBe('owner-only')
    expect(await refused(here.admin.renewInvite(admin.id, forAdmin.id))).toBe('owner-only')
    expect(await refused(here.admin.invites(FIXTURE.member))).toBe('not-allowed')
    // Whoever may not take invites back hears the same of one open, one closed and one never here.
    const asked = [forAdmin.id, renewed.id, 'never-here'].map(async (id) => await refused(here.admin.revokeInvite(FIXTURE.member, id)))
    expect(await Promise.all(asked)).toEqual(['not-allowed', 'not-allowed', 'not-allowed'])
    await here.admin.revokeInvite(FIXTURE.owner, forAdmin.id)
  }, 60_000)

  it('lists the invites of the same millisecond by the bytes of their hash, and an entry by email takes the first', async () => {
    const at = Date.now()
    const email = 'tie@example.com'
    // By their bytes. A language's order would put the lowercase one before the uppercase one.
    const hashes = ['-tie', 'Btie', '_tie', 'atie']
    await sql.query(
      "INSERT INTO invites (hash, role, email, created_by, created_at, expires_at) SELECT unnest($1::text[]), 'member', $2, $3, $4::bigint, $4::bigint + 1",
      [hashes.toReversed(), email, FIXTURE.owner, at]
    )
    try {
      const listed = await here.admin.invites(FIXTURE.owner, at)
      expect(listed.filter((i) => i.email === email).map((i) => i.id)).toStrictEqual(hashes)
      await expect(transaction(here.pool, async (c) => await openInviteFor(c, email, at))).resolves.toMatchObject({ hash: '-tie' })
      await sql.query("UPDATE invites SET revoked_at = $1 WHERE hash = '-tie'", [at])
      await expect(transaction(here.pool, async (c) => await openInviteFor(c, email, at))).resolves.toMatchObject({ hash: 'Btie' })
    } finally {
      await sql.query('UPDATE invites SET revoked_at = $2 WHERE email = $1 AND revoked_at IS NULL', [email, at])
    }
  }, 60_000)

  it('lists pending invites as the plain SQL reading does: newest first, ties by hash, lapsed ones marked, used and taken back ones gone', async () => {
    // The same reading in plain SQL, to compare against on the same installation.
    const plain = async (now: number): Promise<PendingInvite[]> =>
      (await sql.query('SELECT hash, role, name, about, created_by, created_at, expires_at FROM invites WHERE used_at IS NULL AND revoked_at IS NULL ORDER BY created_at DESC, hash COLLATE "C"')).rows.map((r) => ({
        id: r.hash,
        role: r.role,
        ...(r.name ? { name: r.name } : {}),
        about: r.about,
        createdBy: r.created_by,
        createdAt: Number(r.created_at),
        expiresAt: Number(r.expires_at),
        expired: Number(r.expires_at) <= now
      }))
    const at = Date.now()
    const week = 7 * DAY
    const older = await here.admin.createInvite(FIXTURE.owner, { role: 'member', about: 'Oldest' }, at - 2 * week)
    const tied = [await here.admin.createInvite(FIXTURE.owner, { role: 'admin', name: 'Tia Tavares' }, at - week), await here.admin.createInvite(FIXTURE.owner, { role: 'member' }, at - week)]
    const newest = await here.admin.createInvite(FIXTURE.owner, { role: 'member', name: 'Nico Neves', about: 'Design' }, at)
    const used = await here.admin.createInvite(FIXTURE.owner, { role: 'member' }, at)
    expect('error' in (await here.people.join(used.code, `Used ${at}`))).toBe(false)
    const revoked = await here.admin.createInvite(FIXTURE.owner, { role: 'member' }, at)
    await here.admin.revokeInvite(FIXTURE.owner, revoked.id, at)
    await sql.query(`UPDATE invites SET access = '{"channels":["conversation-closed"]}' WHERE hash = $1`, [newest.id])
    const mine = new Set([older, ...tied, newest, used, revoked].map((i) => i.id))

    // At the moment the tied ones lapse: the oldest lapsed before, the tied ones lapse right now, the newest has a week.
    const listed = await here.admin.invites(FIXTURE.owner, at)
    expect(listed).toStrictEqual(await plain(at))
    const own = listed.filter((i) => mine.has(i.id))
    expect(own.map((i) => i.expired)).toEqual([false, true, true, true])
    expect(own[0]).toStrictEqual({ id: newest.id, role: 'member', name: 'Nico Neves', about: 'Design', createdBy: FIXTURE.owner, createdAt: at, expiresAt: at + week, expired: false })
    expect(own.slice(1, 3).map((i) => i.id)).toStrictEqual(tied.map((i) => i.id).toSorted())
    expect(own[3]).toStrictEqual({ id: older.id, role: 'member', about: 'Oldest', createdBy: FIXTURE.owner, createdAt: at - 2 * week, expiresAt: at - week, expired: true })
    // A millisecond earlier the tied ones still let people in.
    expect((await here.admin.invites(FIXTURE.owner, at - 1)).filter((i) => tied.some((t) => t.id === i.id)).map((i) => i.expired)).toEqual([false, false])
    const response = JSON.stringify(listed)
    expect(response).not.toContain('conversation-closed')
    for (const invite of [older, ...tied, newest]) expect(response).not.toContain(invite.code)

    // Refused to whoever lost the permission to invite and to whoever left, as to whoever never had it.
    const hiring = await here.admin.createRole(FIXTURE.owner, { name: 'Listing', permissions: ['invite_members'] })
    const lost = await newcomer()
    const gone = await newcomer()
    await here.admin.setPersonRoles(FIXTURE.owner, lost.id, [hiring.role.id])
    await here.admin.setPersonRoles(FIXTURE.owner, gone.id, [hiring.role.id])
    expect((await elsewhere.admin.invites(lost.id, at)).map((i) => i.id)).toEqual(listed.map((i) => i.id))
    await here.admin.setPersonRoles(FIXTURE.owner, lost.id, [])
    await here.admin.removePerson(FIXTURE.owner, gone.id)
    expect(await refused(elsewhere.admin.invites(lost.id, at))).toBe('not-allowed')
    expect(await refused(elsewhere.admin.invites(gone.id, at))).toBe('not-allowed')

    await here.admin.deleteRole(FIXTURE.owner, hiring.role.id)
    for (const i of [older, ...tied, newest]) await here.admin.revokeInvite(FIXTURE.owner, i.id, at)
  }, 60_000)

  it('takes back the invites of whoever loses the permission to invite, whatever took it away', async () => {
    const hiring = await here.admin.createRole(FIXTURE.owner, { name: 'Talent', permissions: ['invite_members'] })
    const recruiter = await newcomer()
    await here.admin.setPersonRoles(FIXTURE.owner, recruiter.id, [hiring.role.id])
    const viaRoles = await here.admin.createInvite(recruiter.id, { role: 'member' })
    expect((await here.admin.setPersonRoles(FIXTURE.owner, recruiter.id, [])).invitesRevoked).toEqual([viaRoles.id])
    expect(await here.people.inviteOpen(viaRoles.code)).toBe(false)

    await here.admin.setPersonRoles(FIXTURE.owner, recruiter.id, [hiring.role.id])
    const viaEdit = await here.admin.createInvite(recruiter.id, { role: 'member' })
    expect((await here.admin.updateRole(FIXTURE.owner, hiring.role.id, { permissions: ['manage_agents'] })).invitesRevoked).toEqual([viaEdit.id])

    const admin = await newcomer('admin')
    const viaDemotion = await here.admin.createInvite(admin.id, { role: 'member' })
    expect((await here.admin.setBaseRole(FIXTURE.owner, admin.id, 'member')).invitesRevoked).toEqual([viaDemotion.id])
    expect(await here.people.inviteOpen(viaDemotion.code)).toBe(false)
    // The owner's own invites stay.
    const owners = await here.admin.createInvite(FIXTURE.owner, { role: 'member' })
    await here.admin.deleteRole(FIXTURE.owner, hiring.role.id)
    expect(await here.people.inviteOpen(owners.code)).toBe(true)
    await here.admin.revokeInvite(FIXTURE.owner, owners.id)
  }, 60_000)

  it('leaves no invite of someone who lost the permission, however the two changes interleave', async () => {
    const recruiter = await newcomer()
    for (let round = 0; round < 8; round++) {
      const role = await here.admin.createRole(FIXTURE.owner, { name: `Round ${round}`, permissions: ['invite_members'] })
      await here.admin.setPersonRoles(FIXTURE.owner, recruiter.id, [role.role.id])
      // From two servers at once: the recruiter invites while the owner deletes the role that lets them.
      const [invite] = await Promise.allSettled([elsewhere.admin.createInvite(recruiter.id, { role: 'member' }), here.admin.deleteRole(FIXTURE.owner, role.role.id)])
      if (invite.status === 'fulfilled') expect(await here.people.inviteOpen(invite.value.code)).toBe(false)
      else expect((invite.reason as AdministrationRefusal).code).toBe('not-allowed')
    }
    const open = await sql.query('SELECT 1 FROM invites WHERE created_by = $1 AND used_at IS NULL AND revoked_at IS NULL', [recruiter.id])
    expect(open.rowCount).toBe(0)
  }, 60_000)

  it('lets only one of two renewals of the same invite through, and one of two roles of the same name', async () => {
    const invite = await here.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const both = await Promise.allSettled([here.admin.renewInvite(FIXTURE.owner, invite.id), elsewhere.admin.renewInvite(FIXTURE.owner, invite.id)])
    expect(both.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(both.filter((r) => r.status === 'rejected').map((r) => ((r as PromiseRejectedResult).reason as AdministrationRefusal).code)).toEqual(['not-found'])
    const open = await sql.query('SELECT hash FROM invites WHERE created_by = $1 AND used_at IS NULL AND revoked_at IS NULL', [FIXTURE.owner])
    expect(open.rowCount).toBe(1)
    await here.admin.revokeInvite(FIXTURE.owner, open.rows[0].hash)

    const named = await Promise.allSettled([here.admin.createRole(FIXTURE.owner, { name: 'Twins', permissions: [] }), elsewhere.admin.createRole(FIXTURE.owner, { name: 'twins', permissions: [] })])
    expect(named.map((r) => (r.status === 'fulfilled' ? 'made' : (r.reason as AdministrationRefusal).code)).sort()).toEqual(['made', 'name-taken'])
  }, 60_000)

  it('rolls everything back when a change fails halfway: no person removed, no role or invite lost', async () => {
    const kept = await newcomer()
    const role = await here.admin.createRole(FIXTURE.owner, { name: 'Kept', permissions: ['invite_members'] })
    await here.admin.setPersonRoles(FIXTURE.owner, kept.id, [role.role.id])
    const invite = await here.admin.createInvite(kept.id, { role: 'member' })
    // The audit entry is written last: failing it fails the whole removal.
    await sql.query(`CREATE FUNCTION fail_removal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'person.removed' THEN RAISE EXCEPTION 'disk full'; END IF; RETURN NEW; END $$`)
    await sql.query('CREATE TRIGGER fail_removal BEFORE INSERT ON activity FOR EACH ROW EXECUTE FUNCTION fail_removal()')
    try {
      await expect(here.admin.removePerson(FIXTURE.owner, kept.id)).rejects.toThrow(/disk full/)
    } finally {
      await sql.query('DROP TRIGGER fail_removal ON activity')
      await sql.query('DROP FUNCTION fail_removal()')
    }
    expect(await here.people.authenticate(kept.key)).toMatchObject({ id: kept.id })
    expect(await here.admin.can(kept.id, 'invite_members')).toBe(true)
    expect(await here.people.inviteOpen(invite.code)).toBe(true)
    await here.admin.revokeInvite(FIXTURE.owner, invite.id)
  }, 60_000)

  it('never opens a closed channel through a role or the admin role', async () => {
    const all = await here.admin.createRole(FIXTURE.owner, { name: 'Everything', permissions: [...PERMISSIONS] })
    const curious = await newcomer()
    await here.admin.setPersonRoles(FIXTURE.owner, curious.id, [all.role.id])
    const asMember = await here.people.snapshot({ id: curious.id })
    expect(asMember.conversations.map((c) => c.id)).not.toContain(FIXTURE.closed)
    expect(asMember.messages.map((m) => m.id)).not.toContain(FIXTURE.secret)
    await here.admin.setBaseRole(FIXTURE.owner, curious.id, 'admin')
    const asAdmin = await here.people.snapshot({ id: curious.id })
    expect(asAdmin.conversations.map((c) => c.id)).not.toContain(FIXTURE.closed)
    expect(asAdmin.messages.map((m) => m.id)).not.toContain(FIXTURE.secret)
    expect((await sql.query('SELECT 1 FROM conversation_people WHERE person_id = $1', [curious.id])).rowCount).toBe(0)
  }, 60_000)

  it('records who did what to whom, without names, codes or what people wrote', async () => {
    const quiet = await newcomer()
    const role = await here.admin.createRole(FIXTURE.owner, { name: 'Secret project', permissions: ['manage_agents'] })
    await here.admin.setPersonRoles(FIXTURE.owner, quiet.id, [role.role.id])
    await here.admin.renamePerson(FIXTURE.owner, quiet.id, 'Quiet Quinn')
    const invite = await here.admin.createInvite(FIXTURE.owner, { role: 'member', name: 'Private Name', about: 'Private about' })
    await here.admin.removePerson(FIXTURE.owner, quiet.id)

    const entries = await here.admin.audit(FIXTURE.owner, { limit: 500 })
    const kinds = entries.filter((e) => e.target === quiet.id || e.target === role.role.id || e.target === invite.id).map((e) => e.kind)
    expect(kinds).toEqual(expect.arrayContaining(['role.created', 'person.roles', 'person.renamed', 'invite.created', 'person.removed']))
    const mine = entries.find((e) => e.kind === 'person.removed' && e.target === quiet.id)
    expect(mine).toMatchObject({ actor: FIXTURE.owner })
    const text = JSON.stringify(entries)
    for (const secret of ['Quiet Quinn', quiet.name, 'Secret project', 'Private Name', 'Private about', invite.code]) expect(text).not.toContain(secret)
    expect(await refused(here.admin.audit(FIXTURE.member))).toBe('not-allowed')
    await here.admin.revokeInvite(FIXTURE.owner, invite.id)
  }, 60_000)

  it('keeps each installation’s roles, people and invites to itself, under the same ids', async () => {
    const there = await server(beta)
    const role = await here.admin.createRole(FIXTURE.owner, { name: 'Alpha only', permissions: ['manage_agents'] })
    await here.admin.setPersonRoles(FIXTURE.owner, FIXTURE.member, [role.role.id])
    expect(await here.admin.can(FIXTURE.member, 'manage_agents')).toBe(true)
    expect(await there.admin.can(FIXTURE.member, 'manage_agents')).toBe(false)
    expect((await there.admin.peopleAndRoles(FIXTURE.owner)).roles).toEqual([])
    expect(await refused(there.admin.setPersonRoles(FIXTURE.owner, FIXTURE.member, [role.role.id]))).toBe('not-found')

    const invite = await here.admin.createInvite(FIXTURE.owner, { role: 'member' })
    expect(await there.people.inviteOpen(invite.code)).toBe(false)
    expect(await refused(there.admin.revokeInvite(FIXTURE.owner, invite.id))).toBe('not-found')
    expect(await here.people.inviteOpen(invite.code)).toBe(true)
    await here.admin.revokeInvite(FIXTURE.owner, invite.id)
    await here.admin.setPersonRoles(FIXTURE.owner, FIXTURE.member, [])
  }, 60_000)

  it('reconnects when PostgreSQL closes an idle scratch connection', async () => {
    const { pool, drop } = await scratchDatabase(alpha, sql)
    try {
      // Fail before triggering an unhandled event that would print the client credentials.
      expect(pool.listenerCount('error')).toBeGreaterThan(0)
      await pool.query("SET idle_session_timeout = '100ms'")
      await expect.poll(() => pool.totalCount, { timeout: 5_000 }).toBe(0)
      expect((await pool.query('SELECT 1 AS n')).rows).toEqual([{ n: 1 }])
    } finally {
      await drop()
    }
  }, 60_000)

  it('migrates a database of the earlier schema in place, keeping its people and invites', async () => {
    const { pool: old, drop } = await scratchDatabase(alpha, sql)
    try {
      const all = loadMigrations()
      expect(all[4]).toMatchObject({ version: 5, name: 'roles_and_administration' })
      expect(await migrate(old, all.slice(0, 4))).toEqual([1, 2, 3, 4])
      await old.query(`INSERT INTO people (id, name, role, created_at) VALUES ('p-owner', 'Old Owner', 'owner', 1), ('p-member', 'Old Member', 'member', 2)`)
      await old.query(`INSERT INTO invites (hash, role, created_by, created_at, expires_at) VALUES ('h-pending', 'member', 'p-owner', 3, 9999999999999)`)

      expect(await migrate(old, all.slice(0, 5))).toEqual([5])
      expect(await migrate(old, all.slice(0, 5))).toEqual([])
      // The code reads the schema of now, as every server does once it has migrated.
      await migrate(old, all)
      const admin = new PostgresAdministration(old)
      expect(await admin.access('p-member')).toEqual({ id: 'p-member', role: 'member', roles: [], permissions: ['post', 'talk_to_agents', 'dm_agents', 'create_channels'] })
      expect((await old.query('SELECT permissions FROM member_permissions')).rows).toEqual([{ permissions: [...MEMBER_DEFAULTS] }])
      expect((await admin.invites('p-owner')).map((i) => i.id)).toEqual(['h-pending'])
      const role = await admin.createRole('p-owner', { name: 'Later', permissions: ['invite_members'] })
      await admin.setPersonRoles('p-owner', 'p-member', [role.role.id])
      expect(await admin.can('p-member', 'invite_members')).toBe(true)
      await expect(old.query(`INSERT INTO roles (id, name, permissions, created_at, updated_at) VALUES ('r', 'Bad', '{administrator}', 1, 1)`)).rejects.toMatchObject({ code: '23514' })
    } finally {
      await drop()
    }
  }, 60_000)

  it('pages the audit through entries of the same millisecond without skipping or repeating any', async () => {
    // 6 invites made and taken back in one millisecond: 12 entries at the same time, across several pages of 5.
    const at = Date.now()
    for (let i = 0; i < 6; i++) {
      const invite = await here.admin.createInvite(FIXTURE.owner, { role: 'member' }, at)
      await here.admin.revokeInvite(FIXTURE.owner, invite.id, at)
    }
    const all = (await sql.query<{ id: string }>('SELECT id FROM activity WHERE kind = ANY($1) ORDER BY at DESC, id DESC', [AUDIT_KINDS])).rows.map((r) => r.id)
    const pages: AuditEntry[][] = []
    let before: { at: number; id: string } | undefined
    for (let guard = 0; guard <= all.length; guard++) {
      const page = await here.admin.audit(FIXTURE.owner, { limit: 5, ...(before ? { before } : {}) })
      if (!page.length) break
      pages.push(page)
      const last = page.at(-1)!
      before = { at: last.at, id: last.id }
    }
    const seen = pages.flat().map((e) => e.id)
    expect(new Set(seen).size).toBe(seen.length)
    expect(seen).toEqual(all)
    // Some page ends in the middle of the same millisecond the next one starts with.
    expect(pages.slice(1).some((page, i) => page[0]!.at === pages[i]!.at(-1)!.at)).toBe(true)
    expect(await refused(here.admin.audit(FIXTURE.owner, { before: { at: 'soon', id: 1 } as never }))).toBe('invalid')
  }, 60_000)

  it('renews an invite past its week only while there is room for one more, and one still valid takes its own place', async () => {
    const active = async (): Promise<number> => Number((await sql.query<{ n: string }>('SELECT count(*) AS n FROM invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > $1', [Date.now()])).rows[0]!.n)
    const pending = async (): Promise<number> => Number((await sql.query<{ n: string }>('SELECT count(*) AS n FROM invites WHERE used_at IS NULL AND revoked_at IS NULL')).rows[0]!.n)
    const past = Date.now() - 8 * DAY
    const lapsed = [await here.admin.createInvite(FIXTURE.owner, { role: 'member' }, past), await here.admin.createInvite(FIXTURE.owner, { role: 'member' }, past)]
    const fill: { id: string; code: string }[] = []
    try {
      for (let left = MAX_PENDING_INVITES - 1 - (await active()); left > 0; left--) fill.push(await here.admin.createInvite(FIXTURE.owner, { role: 'member' }))
      expect(await active()).toBe(MAX_PENDING_INVITES - 1)

      // One place left, asked for by two renewals at once, from two servers: one gets it.
      const both = await Promise.allSettled([here.admin.renewInvite(FIXTURE.owner, lapsed[0]!.id), elsewhere.admin.renewInvite(FIXTURE.owner, lapsed[1]!.id)])
      expect(both.map((r) => (r.status === 'fulfilled' ? 'renewed' : (r.reason as AdministrationRefusal).code)).sort()).toEqual(['limit', 'renewed'])
      expect(await active()).toBe(MAX_PENDING_INVITES)
      const left = lapsed[both.findIndex((r) => r.status === 'rejected')]!
      // The refused renewal changed nothing: its invite is still there to renew or take back, and no code was added.
      expect((await sql.query('SELECT revoked_at FROM invites WHERE hash = $1', [left.id])).rows).toEqual([{ revoked_at: null }])
      const kept = await pending()
      expect(await refused(here.admin.renewInvite(FIXTURE.owner, left.id))).toBe('limit')
      expect(await refused(here.admin.createInvite(FIXTURE.owner, { role: 'member' }))).toBe('limit')
      expect(await pending()).toBe(kept)

      // At the limit, an invite still valid is renewed in its own place.
      const renewed = await here.admin.renewInvite(FIXTURE.owner, fill[0]!.id)
      expect(await active()).toBe(MAX_PENDING_INVITES)
      expect(await here.people.inviteOpen(fill[0]!.code)).toBe(false)
      expect(await here.people.inviteOpen(renewed.code)).toBe(true)

      // A renewal that fails halfway leaves the old code good and adds none.
      await sql.query(`CREATE FUNCTION fail_renewal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'invite.renewed' THEN RAISE EXCEPTION 'disk full'; END IF; RETURN NEW; END $$`)
      await sql.query('CREATE TRIGGER fail_renewal BEFORE INSERT ON activity FOR EACH ROW EXECUTE FUNCTION fail_renewal()')
      try {
        await expect(here.admin.renewInvite(FIXTURE.owner, fill[1]!.id)).rejects.toThrow(/disk full/)
      } finally {
        await sql.query('DROP TRIGGER fail_renewal ON activity')
        await sql.query('DROP FUNCTION fail_renewal()')
      }
      expect(await here.people.inviteOpen(fill[1]!.code)).toBe(true)
      expect(await active()).toBe(MAX_PENDING_INVITES)
      expect(await pending()).toBe(kept)
    } finally {
      await sql.query('UPDATE invites SET revoked_at = $1 WHERE used_at IS NULL AND revoked_at IS NULL', [Date.now()])
    }
  }, 60_000)
})
