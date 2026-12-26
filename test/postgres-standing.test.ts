// Access taken away after a copy stays taken away when it is restored (src/core/postgres/standing.ts): the rule on
// lists made at random, against the rules the app itself goes by, and the same on PostgreSQL with changes made as an
// administrator makes them. The PostgreSQL part runs only with POSTGRES_PROOF=1.
import { existsSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { applyStanding, type Lowered } from '../src/core/postgres/restore'
import { type AccessList, type FolderGrants, lesser, parseAccessList, permissionsOf, readAccessList, seenBy } from '../src/core/postgres/standing'
import { PostgresTeams } from '../src/core/postgres/teams'
import { restricted } from '../src/shared/access'
import { PERMISSIONS } from '../src/shared/administration'
import { approvalNeeded, personMay } from '../src/shared/doc-access'
import type { DocFolder, DocLevel } from '../src/shared/docs'
import type { PersonAccess } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, scratchDatabase } from './helpers/postgres-proof'

// The app's own reading of a list.
const shared = (list: AccessList): Pick<DocFolder, 'id' | 'parentId' | 'privateTo' | 'needsApproval' | 'access'>[] =>
  list.folders.map((f) => ({
    id: f.id, parentId: f.parent, privateTo: null, needsApproval: f.approval,
    access: f.own ? { ...(f.everyone ? { everyone: f.everyone } : {}), people: f.people, sectors: {}, agents: {} } : null
  }))
function level(list: AccessList, person: string, folder: string): 0 | 1 | 2 {
  const who = list.people.find((p) => p.id === person)
  if (!who || who.removed) return 0
  const folders = shared(list)
  return personMay(who, folders, folder, 'edit') ? 2 : personMay(who, folders, folder, 'view') ? 1 : 0
}
const all = ['a1', 'a2', 'c1', 'c2']
function seen(list: AccessList, person: string): string[] {
  const who = list.people.find((p) => p.id === person)
  if (!who || who.removed) return []
  if (!restricted({ role: who.role, access: who.access ?? undefined })) return all
  return [who.access!, ...list.teams.filter((t) => t.people.includes(person))].flatMap((x) => [...x.agents, ...x.channels])
}

// For the lists made at random, which ask it over a hundred thousand times. An `expect` costs far more than the rule it
// checks, so only what may be wrong gets to one, and that one decides and reports it.
const same = (got: unknown, wanted: unknown, where: number | string): void => {
  if (!isDeepStrictEqual(got, wanted)) {
    expect(got, `lists ${where}`).toStrictEqual(wanted)
  }
}

describe('what a restore takes away', () => {
  let seed = 7
  const random = (): number => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647
  const some = <T>(xs: readonly T[], p = 0.5): T[] => xs.filter(() => random() < p)
  const one = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!
  const levels = [null, 'view', 'edit'] as const
  const folder = (id: string, parents: string[]): FolderGrants => {
    const own = random() < 0.5
    const people = own ? Object.fromEntries(some(['ana', 'bia', 'caio']).map((p) => [p, one(['view', 'edit'] as const)])) : {}
    return { id, parent: random() < 0.3 ? null : (one(parents) ?? null), own, everyone: own ? one(levels) : null, people, approval: random() < 0.2 }
  }
  const access = (): PersonAccess | null => (random() < 0.5 ? null : { mode: 'picked', sectors: [], agents: some(['a1', 'a2']), channels: some(['c1', 'c2']) })
  const list = (): AccessList => ({
    format: 1,
    people: [
      { id: 'olga', role: 'owner', removed: false, purged: false, suspended: false, roles: [], access: null },
      ...['ana', 'bia', 'caio'].map((id) => ({ id, role: 'member' as const, removed: false, purged: false, suspended: random() < 0.2, roles: some(['r1', 'r2']), access: access() }))
    ],
    members: some(PERMISSIONS.slice(0, 7)),
    roles: ['r1', 'r2'].map((id) => ({ id, permissions: some(PERMISSIONS) })),
    folders: [folder('f1', []), folder('f2', ['f1']), folder('f3', ['f1', 'f2']), folder('f4', ['f2', 'f3'])],
    agents: some(['a1', 'a2'], 0.8),
    teams: some(['t1', 't2'], 0.8).map((id) => {
      const people = some(['ana', 'bia', 'caio'])
      return { id, people, managers: some(people, 0.3), agents: some(['a1', 'a2']), channels: some(['c1', 'c2']) }
    })
  })

  it('never leaves anyone more than the copy or the later list gives, and folders exactly the least of both', () => {
    let cuts = 0
    for (let n = 0; n < 3_000; n++) {
      const here = list()
      const later = list()
      if (random() < 0.3) later.folders = later.folders.filter((f) => f.id !== 'f1').map((f) => (f.parent === 'f1' ? { ...f, parent: null } : f))
      if (random() < 0.3) later.roles.pop()
      const bia = later.people.find((p) => p.id === 'bia')!
      if (random() < 0.3) Object.assign(bia, { role: 'admin', roles: [] })
      // Someone who joined after the copy must not be named in it.
      later.people.push({ id: 'nova', role: 'member', removed: false, purged: false, suspended: false, roles: ['r1'], access: null })
      for (const f of later.folders) if (f.own) f.people['nova'] = 'edit'
      const now = lesser(here, later)
      for (const { id } of here.people) {
        const [was, then, is] = [here, later, now].map((l) => l.people.find((p) => p.id === id)!.suspended)
        same(is, was || then, n)
        if (is) same(permissionsOf(now, id), [], n)
        const may = permissionsOf(now, id)
        for (const p of may) same(permissionsOf(here, id).includes(p) && permissionsOf(later, id).includes(p), true, n)
        cuts += Number(may.length < permissionsOf(here, id).length)
        for (const what of seen(now, id)) same(seen(here, id).includes(what) && seen(later, id).includes(what), true, n)
        // The owner sees every team folder, whatever the grants say.
        if (id !== 'olga') for (const f of here.folders) same(level(now, id, f.id), Math.min(level(here, id, f.id), level(later, id, f.id)), `${n} ${id} ${f.id}`)
      }
      for (const f of here.folders) {
        const needs = approvalNeeded(shared(here), f.id) || (later.folders.some((x) => x.id === f.id) && approvalNeeded(shared(later), f.id))
        if (needs) same(approvalNeeded(shared(now), f.id), true, n)
      }
      same(now.agents, here.agents.filter((a) => later.agents.includes(a)), n)
      same(JSON.stringify(now).includes('nova'), false, n)
      for (const t of now.teams) {
        const [was, then] = [here, later].map((l) => l.teams.find((x) => x.id === t.id)!)
        const promoted = (id: string): boolean => later.people.find((p) => p.id === id)!.role === 'admin'
        for (const id of was!.managers) same(t.managers.includes(id), then!.people.includes(id) && (then!.managers.includes(id) || promoted(id)), n)
        for (const id of t.managers) same(t.people.includes(id) && was!.managers.includes(id), true, n)
      }
      same(lesser(now, later), now, n)
      same(lesser(here, structuredClone(here)), here, n)
    }
    expect(cuts).toBeGreaterThan(500)
    // 0.3 s on an idle machine, and up to 13.5 s on one of GitHub's with eight other programs for each core.
  }, 60_000)

  it('leaves an admin nothing for later: made a member, they hold no more than they would have', () => {
    const as = (l: AccessList, role: 'admin' | 'member'): AccessList => ({ ...l, people: l.people.map((p) => (p.id === 'bia' ? { ...p, role } : p)) })
    for (let n = 0; n < 3_000; n++) {
      const [here, later] = [as(list(), 'admin'), as(list(), 'admin')]
      const [was, then, now] = [here, later, lesser(here, later)].map((l) => as(l, 'member')) as [AccessList, AccessList, AccessList]
      for (const f of here.folders) expect(level(now, 'bia', f.id), `${n} ${f.id}`).toBe(Math.min(level(was, 'bia', f.id), level(then, 'bia', f.id)))
      for (const what of seen(now, 'bia')) expect(seen(was, 'bia').includes(what) && seen(then, 'bia').includes(what)).toBe(true)
      for (const p of permissionsOf(now, 'bia')) expect(permissionsOf(was, 'bia').includes(p) && permissionsOf(then, 'bia').includes(p)).toBe(true)
    }
  })

  it('refuses a list that lacks someone in the copy, or of another version', () => {
    const here = list()
    expect(() => lesser(here, { ...here, people: here.people.slice(1) })).toThrow(/lacks 1 of the people/)
    expect(parseAccessList(JSON.stringify(here))).toEqual(here)
    // Made before there were teams.
    expect(parseAccessList(JSON.stringify({ ...here, teams: undefined }))).toEqual({ ...here, teams: [], noTeams: true })
    // Made before accounts could be suspended, or lacking it for one person: it can't tell who was.
    const untold = { ...here, people: here.people.map(({ suspended: _, ...p }) => p) }
    expect(parseAccessList(JSON.stringify(untold))).toEqual({ ...here, people: here.people.map((p) => ({ ...p, suspended: false })), noSuspended: true })
    expect(parseAccessList(JSON.stringify({ ...here, people: [...here.people.slice(1), untold.people[0]] })).noSuspended).toBe(true)
    expect(parseAccessList(JSON.stringify(here)).noSuspended).toBeUndefined()
    for (const text of ['[]', 'null', '{"format":2}', '{"format":1,"people":[]}']) expect(() => parseAccessList(text)).toThrow(/another version/)
  })

  // A new table may give people access. Then it goes in the list (src/core/postgres/standing.ts says where) or in what
  // docs/backup.md says a restore does not repeat, and here either way.
  it('has looked at every table', () => {
    const listed = ['people', 'person_roles', 'roles', 'member_permissions', 'document_folders', 'document_folder_access', 'agents', 'teams', 'team_people', 'team_agents', 'team_channels']
    // An address people sign in with may have been replaced since: everyone confirms theirs again. So may the company's provider.
    // What a device is told of while the app is closed goes with its key.
    // A subscription waits for a new sign-in: the old one is in no copy. An AI provider's key waits for a check, so the default model it answers for waits too. So do the key agents search the web with, whose switches are off, and a connector, with its tools. A runner's key may have been taken away since: it is connected again.
    // A browser an agent uses stays, with nobody to use it.
    const cleared = [
      'browser_sessions', 'browser_session_people', 'browser_session_teams',
      'call_people', 'connectors', 'connector_tools', 'connector_access', 'runners', 'computer_access', 'ai_accounts', 'ai_connections', 'ai_default', 'person_keys', 'push_devices', 'person_emails', 'company_sign_in', 'company_accounts', 'email_codes', 'email_limits', 'known_browsers', 'email_outbox', 'invites', 'invite_teams', 'document_folder_agent_access', 'skills', 'routines', 'agent_replies', 'call_asks', 'agent_questions', 'tool_approvals', 'web_search',
      'whatsapp_numbers', 'whatsapp_access', 'whatsapp_chats', 'whatsapp_events', 'whatsapp_messages'
    ]
    const registry = ['conversations', 'conversation_people', 'channel_revocations', 'agent_revocations']
    // Read by whoever reads where it is, or by its owner alone. What was deleted or moved since is back (docs/backup.md).
    const content = [
      'activity', 'agent_memories', 'agent_pause', 'ai_limit', 'ai_months', 'ai_usage', 'allowed_destinations', 'calls', 'channel_summaries', 'document_arrivals', 'document_attachments', 'document_dates', 'document_events', 'document_versions', 'documents', 'made_receipts', 'message_attachments', 'message_notices', 'message_reactions', 'message_receipts', 'messages',
      'personal_memories', 'read_state', 'reply_receipts', 'routine_used_sources', 'routine_watchers', 'skill_versions', 'spoken_lines', 'tasks', 'team_card_comments', 'team_cards', 'team_columns', 'unread', 'wiki_changes', 'wiki_findings', 'wiki_instructions', 'wiki_pages', 'wiki_review_state', 'wiki_sources',
      'wiki_versions', 'workspace_picture'
    ]
    const none = ['meta.installation', 'meta.revocation_registry', 'revoked_keys']
    const dir = join(import.meta.dirname, '..', 'db', 'migrations')
    const tables = readdirSync(dir).filter((f) => f.endsWith('.sql')).flatMap((f) => [...readFileSync(join(dir, f), 'utf8').matchAll(/CREATE TABLE (?:IF NOT EXISTS )?([\w.]+)/g)].map((m) => m[1]!))
    expect([...new Set(tables)].sort()).toEqual([...listed, ...cleared, ...registry, ...content, ...none].sort())
  })
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('a copy on PostgreSQL and what changed after it', () => {
  let root = ''
  let alpha: ProofInstallation
  let original: pg.Pool
  let copy: pg.Pool
  let report: Lowered
  const pool = (database?: string): pg.Pool => {
    const p = new pg.Pool({ ...connection(alpha, 'admin'), ...(database ? { database } : {}) })
    p.on('error', () => undefined)
    return p
  }
  const listOf = (db: pg.Pool): Promise<AccessList> => readAccessList(db)
  const may = async (id: string): Promise<string[]> => (await new PostgresAdministration(copy).access(id))!.permissions
  const folder = (id: string, parent: string | null, own: boolean, everyone: DocLevel | null): Promise<unknown> =>
    original.query('INSERT INTO document_folders (id, parent_id, name, created_at, team, own_access, everyone) VALUES ($1, $2, $1, 1, true, $3, $4)', [id, parent, own, everyone])
  const grant = (id: string, person: string, level: DocLevel): Promise<unknown> => original.query('INSERT INTO document_folder_access (folder_id, person_id, level, granted_at) VALUES ($1, $2, $3, 1)', [id, person, level])

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-standing-')), 'proof')
    await prepareProof(root)
    alpha = loadProof(root)[0]!
    original = pool()
    for (const id of ['ana', 'bia', 'caio', 'davi', 'eva']) await original.query("INSERT INTO people (id, name, role, created_at) VALUES ($1, initcap($1) || ' Ficticia', $2, 1)", [id, id === 'bia' ? 'admin' : 'member'])
    let admin = new PostgresAdministration(original)
    const { role: people } = await admin.createRole(FIXTURE.owner, { name: 'People', permissions: ['invite_members', 'manage_members'] })
    const { role: bots } = await admin.createRole(FIXTURE.owner, { name: 'Bots', permissions: ['manage_agents'] })
    await admin.setPersonRoles(FIXTURE.owner, 'caio', [people.id])
    await admin.setPersonRoles(FIXTURE.owner, 'ana', [bots.id])
    await folder('contracts', null, true, null)
    await grant('contracts', 'ana', 'edit')
    await grant('contracts', 'caio', 'edit')
    await folder('signed', 'contracts', false, null)
    await folder('handbook', null, true, 'edit')
    await folder('salaries', 'handbook', false, null)
    for (const id of ['lia', 'leo']) await original.query('INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ($1, $1, $1, 1, 1)', [id])

    let teams = new PostgresTeams(original)
    const none = { add: [], remove: [] }
    const give = async (name: string, add: string[], managers: string[]): Promise<string> => {
      const { id } = (await teams.createTeam(FIXTURE.owner, { name })).team
      await teams.setPeople(FIXTURE.owner, id, { add, remove: [] })
      await teams.setManagers(FIXTURE.owner, id, { add: managers, remove: [] })
      await teams.setGrants(FIXTURE.owner, id, { agents: { add: ['lia', 'leo'], remove: [] }, channels: { add: [FIXTURE.general], remove: [] } })
      return id
    }
    for (const id of ['fabi', 'gil', 'hugo', 'iris']) {
      await original.query("INSERT INTO people (id, name, role, created_at) VALUES ($1, initcap($1) || ' Ficticia', 'member', 1)", [id])
      await admin.setPersonAccess(FIXTURE.owner, id, { mode: 'picked', sectors: [], agents: [], channels: [] })
    }
    const [sales, support, field] = [await give('Vendas', ['fabi', 'gil', 'hugo'], ['gil', 'hugo']), await give('Suporte', ['gil'], ['gil']), await give('Campo', ['fabi'], [])]

    // Closed, whatever a team gives: nobody is said to still have it.
    await original.query("INSERT INTO conversations (id, kind, name, label, created_at, closed) VALUES ('shut', 'channel', 'fechado', 'fechado', 1, true)")
    // Sees everything in the copy, and later only what a team gives.
    await original.query("UPDATE people SET access = NULL WHERE id = 'iris'")

    // Suspended in the copy: one still is later, one was reactivated, one removed.
    for (const id of ['sofia', 'tina', 'ugo', 'vera', 'rita']) await original.query("INSERT INTO people (id, name, role, created_at) VALUES ($1, initcap($1) || ' Ficticia', $2, 1)", [id, id === 'tina' ? 'admin' : 'member'])
    for (const id of ['ugo', 'vera', 'rita']) await admin.suspendPerson(FIXTURE.owner, id)
    await original.query("INSERT INTO person_keys (hash, person_id, created_at) VALUES ('sofia-key', 'sofia', 1)")

    // The copy: the database as it was, whole.
    await original.end()
    const server = pool('postgres')
    await server.query(`CREATE DATABASE at_backup TEMPLATE ${String(connection(alpha, 'admin').database)}`)
    await server.end()
    original = pool()
    copy = pool('at_backup')

    admin = new PostgresAdministration(original)
    await admin.updateRole(FIXTURE.owner, people.id, { permissions: [] })
    await admin.setMemberPermissions(FIXTURE.owner, ['post', 'talk_to_agents', 'dm_agents'])
    // The same permission by another way, which a restore can't follow.
    await admin.setPersonRoles(FIXTURE.owner, 'ana', [])
    await admin.setPersonRoles(FIXTURE.owner, 'ana', [(await admin.createRole(FIXTURE.owner, { name: 'New bots', permissions: ['manage_agents'] })).role.id])
    await admin.setPersonAccess(FIXTURE.owner, 'davi', { mode: 'picked', sectors: [], agents: ['lia'], channels: [] })
    await admin.setBaseRole(FIXTURE.owner, 'bia', 'member')
    await admin.removePerson(FIXTURE.owner, 'eva')
    await admin.suspendPerson(FIXTURE.owner, 'sofia')
    // An admin made a member while suspended: both are repeated.
    await admin.suspendPerson(FIXTURE.owner, 'tina')
    await admin.setBaseRole(FIXTURE.owner, 'tina', 'member')
    await admin.reactivatePerson(FIXTURE.owner, 'ugo')
    await admin.removePerson(FIXTURE.owner, 'rita')
    await original.query("DELETE FROM document_folder_access WHERE folder_id = 'contracts' AND person_id = 'caio'")
    await original.query("UPDATE document_folder_access SET level = 'view' WHERE folder_id = 'contracts' AND person_id = 'ana'")
    await original.query("UPDATE document_folders SET own_access = true, everyone = NULL WHERE id = 'salaries'")
    await original.query("UPDATE document_folders SET everyone = 'view' WHERE id = 'handbook'")
    await grant('salaries', 'ana', 'view')
    await original.query("UPDATE agents SET archived_at = 2 WHERE id = 'leo'")
    teams = new PostgresTeams(original)
    await teams.setPeople(FIXTURE.owner, sales, { add: [], remove: ['fabi'] })
    await teams.setManagers(FIXTURE.owner, sales, { add: [], remove: ['gil'] })
    await admin.setBaseRole(FIXTURE.owner, 'hugo', 'admin')
    await admin.setPersonAccess(FIXTURE.owner, 'iris', { mode: 'picked', sectors: [], agents: [], channels: [] })
    await teams.setGrants(FIXTURE.owner, sales, { agents: { add: [], remove: ['lia'] }, channels: { add: [], remove: [FIXTURE.general] } })
    await teams.setGrants(FIXTURE.owner, support, { agents: none, channels: { add: [], remove: [FIXTURE.general] } })
    await teams.setPeople(FIXTURE.owner, support, { add: ['fabi', 'iris'], remove: [] })
    await teams.deleteTeam(FIXTURE.owner, field)
    await original.query("INSERT INTO team_channels (team_id, conversation_id, granted_at) VALUES ($1, 'shut', 1)", [support])
    report = await applyStanding(copy, parseAccessList(JSON.stringify(await listOf(original))))
  }, 300_000)

  afterAll(async () => {
    for (const p of [original, copy]) await p?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('cuts a permission that came through a role or from every member, and the person can no longer use it', async () => {
    expect(await may('caio')).toEqual(['post', 'talk_to_agents', 'dm_agents'])
    await expect(new PostgresAdministration(copy).removePerson('caio', 'davi')).rejects.toMatchObject({ code: 'not-allowed' })
    expect(await may('ana')).toEqual(['post', 'talk_to_agents', 'dm_agents'])
    // A role nobody holds is cut too.
    expect((await copy.query("SELECT permissions FROM roles WHERE name = 'People'")).rows).toEqual([{ permissions: [] }])
  })

  it('cuts folders for one person, for everyone, and one that only followed the folder above', async () => {
    const list = await listOf(copy)
    const levels = Object.fromEntries(['ana', 'caio', 'bia'].map((id) => [id, ['contracts', 'signed', 'handbook', 'salaries'].map((f) => level(list, id, f))]))
    expect(levels).toEqual({ ana: [1, 1, 1, 1], caio: [0, 0, 1, 0], bia: [0, 0, 1, 0] })
    // Still following: what the owner opens above opens it too.
    expect(list.folders.find((f) => f.id === 'signed')!.own).toBe(false)
  })

  it('narrows what a member sees, archives the agent and repeats the removal and the demotion', async () => {
    const list = await listOf(copy)
    expect(list.people.find((p) => p.id === 'davi')!.access).toEqual({ mode: 'picked', sectors: [], agents: ['lia'], channels: [] })
    expect(list.agents).toEqual(expect.not.arrayContaining(['leo']))
    expect(list.people.find((p) => p.id === 'eva')!.removed).toBe(true)
    expect(list.people.find((p) => p.id === 'bia')!.role).toBe('member')
  })

  it('takes out of teams who left, what they stopped giving and who stopped managing, and puts nobody in', async () => {
    const list = await listOf(copy)
    expect(list.teams).toHaveLength(2)
    expect(list.teams).toEqual(expect.arrayContaining([
      // Promoted since, which ended the managing: a member again here, as in the copy, and still managing.
      expect.objectContaining({ people: ['gil', 'hugo'], managers: ['hugo'], agents: ['leo'], channels: [] }),
      expect.objectContaining({ people: ['gil'], managers: ['gil'], agents: ['leo', 'lia'], channels: [] })
    ]))
    expect(seenBy(list, 'fabi')).toEqual({ agents: [], channels: [] })
    const { rows } = await copy.query("SELECT id, effective_access(id, access)->'agents' AS agents, effective_access(id, access)->'channels' AS channels FROM people WHERE id IN ('fabi', 'gil') ORDER BY id")
    expect(rows).toEqual([{ id: 'fabi', agents: [], channels: [] }, { id: 'gil', agents: ['lia'], channels: [] }])
  })

  it('says all of it by name', () => {
    expect(report.teams).toEqual(['Campo'])
    expect(report.cut.find((c) => c.name === 'Fabi Ficticia')).toMatchObject({ sees: true, still: ['lia'], teams: [{ name: 'Vendas', in: false }] })
    expect(report.cut.find((c) => c.name === 'Gil Ficticia')).toMatchObject({ sees: true, still: [], teams: [{ name: 'Vendas', in: true }] })
    expect(report.cut.find((c) => c.name === 'Iris Ficticia')).toMatchObject({ sees: true, still: ['lia'], teams: [] })
    expect(report).toMatchObject({ removed: expect.arrayContaining(['Eva Ficticia', 'Rita Ficticia']) as string[], demoted: expect.arrayContaining(['Bia Ficticia', 'Tina Ficticia']) as string[], agents: ['leo'], members: ['create_channels'] })
    const cut = (name: string): Lowered['cut'][number] => report.cut.find((c) => c.name === `${name} Ficticia`)!
    expect(cut('Caio')).toMatchObject({
      permissions: expect.arrayContaining(['invite_members', 'manage_members', 'create_channels']) as string[], more: [], sees: false,
      folders: [{ path: 'contracts', now: null }, { path: 'handbook', now: 'view' }, { path: 'handbook/salaries', now: null }, { path: 'contracts/signed', now: null }]
    })
    expect(cut('Ana').more).toEqual(['manage_agents'])
    expect(cut('Davi').sees).toBe(true)
  })

  it('suspends again who was suspended after the copy, and leaves suspended who was reactivated since', async () => {
    expect([...report.suspended].sort()).toEqual(['Sofia Ficticia', 'Tina Ficticia'])
    expect(report.stillSuspended).toEqual(['Ugo Ficticia'])
    expect(report.noSuspended).toBe(false)
    const { rows } = await copy.query("SELECT id, role, suspended_at IS NOT NULL AS suspended, active FROM people WHERE id IN ('sofia', 'tina', 'ugo', 'vera', 'rita', 'davi') ORDER BY id")
    const out = { suspended: true, active: false, role: 'member' }
    expect(rows).toEqual([
      { id: 'davi', role: 'member', suspended: false, active: true }, { id: 'rita', role: 'member', suspended: false, active: false },
      ...['sofia', 'tina', 'ugo', 'vera'].map((id) => ({ id, ...out }))
    ])
    expect((await copy.query("SELECT 1 FROM person_keys WHERE person_id = 'sofia'")).rows).toEqual([])
    expect(await new PostgresAdministration(copy).access('sofia')).toBeUndefined()
  })

  it('changes nothing for a list that lacks nothing', async () => {
    const before = await listOf(copy)
    expect(await applyStanding(copy, before)).toEqual({ removed: [], purged: [], suspended: [], stillSuspended: [], noSuspended: false, demoted: [], agents: [], teams: [], noTeams: false, members: [], cut: [] })
    expect(await listOf(copy)).toEqual(before)
  })

  it('says it could not tell whether the teams still existed, for a list that has none of its own', async () => {
    const old = await listOf(copy) as Partial<AccessList>
    delete old.teams
    const said = await applyStanding(copy, old as AccessList)
    expect(said).toMatchObject({ noTeams: true, teams: expect.arrayContaining(['Vendas', 'Suporte']) as string[] })
    expect((await listOf(copy)).teams).toEqual([])
  })

  it('says it could not tell who was suspended, for a list from before suspensions, and reactivates nobody', async () => {
    const old = JSON.parse(JSON.stringify(await listOf(copy))) as AccessList
    for (const p of old.people) delete (p as Partial<typeof p>).suspended
    expect(await applyStanding(copy, old)).toMatchObject({ noSuspended: true, suspended: [], stillSuspended: [] })
    expect((await listOf(copy)).people.filter((p) => p.suspended).map((p) => p.id)).toEqual(['sofia', 'tina', 'ugo', 'vera'])
  })

  // The backup is older than the migration, and the list newer: the server migrates it before it reads the list.
  it('suspends someone in a database restored from before suspensions', async () => {
    const scratch = await scratchDatabase(alpha, original)
    try {
      await migrate(scratch.pool, loadMigrations().filter((m) => m.version < 54))
      await scratch.pool.query("INSERT INTO people (id, name, role, created_at) VALUES ('olga', 'Olga Ficticia', 'owner', 1), ('ana', 'Ana Ficticia', 'member', 1), ('caio', 'Caio Ficticia', 'member', 1)")
      const list = parseAccessList(JSON.stringify(await readAccessList(scratch.pool)))
      expect(list.people.map((p) => p.suspended)).toEqual([false, false, false])
      // It had no suspensions, which it can tell.
      expect(list.noSuspended).toBeUndefined()
      await migrate(scratch.pool, loadMigrations())
      const later = { ...list, people: list.people.map((p) => ({ ...p, suspended: p.id === 'ana' })) }
      expect(await applyStanding(scratch.pool, later)).toMatchObject({ suspended: ['Ana Ficticia'], noSuspended: false })
      expect((await scratch.pool.query('SELECT id FROM people WHERE active ORDER BY id')).rows).toEqual([{ id: 'caio' }, { id: 'olga' }])
    } finally {
      await scratch.drop()
    }
  }, 60_000)

  // The host's checkout makes the copies, and can be newer than the server that migrates the database.
  it('still lists who may do what in a database from before teams', async () => {
    const scratch = await scratchDatabase(alpha, original)
    try {
      await migrate(scratch.pool, loadMigrations().filter((m) => m.version < 53))
      await scratch.pool.query("INSERT INTO people (id, name, role, created_at) VALUES ('ana', 'Ana Ficticia', 'member', 1)")
      const list = parseAccessList(JSON.stringify(await readAccessList(scratch.pool)))
      expect(list).toMatchObject({ people: [{ id: 'ana', role: 'member' }], teams: [] })
      expect(list.noTeams).toBeUndefined()
    } finally {
      await scratch.drop()
    }
  }, 60_000)
})
