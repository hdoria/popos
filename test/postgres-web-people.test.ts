// People, roles, invites and personal preferences through the web server on PostgreSQL (#34), as a page's bridge
// calls them (/events, /rpc), against a real PostgreSQL server and the built server (out/). The server decides each
// change from the database with the signed-in person's id, and the pages it touches hear of it after the commit:
// a member loses an action while their page is open, a removed person's pages all close at once (one still waiting
// for its opening too), and their key opens nothing more. Each person's theme, language and folds survive a restart
// without touching their other preferences or anyone else's.
// Needs `npm run build` and Docker: runs only with POSTGRES_PROOF=1.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresPeople } from '../src/core/postgres/people'
import type { AccessView, PendingInvite, RoleView } from '../src/shared/administration'
import { noAccess, type Doc, type DocFolder, type DocHit, type DocsTree } from '../src/shared/docs'
import type { PeopleAndRoles } from '../src/shared/people-view'
import type { Snapshot } from '../src/shared/rpc'
import { openPage as openLine, type Page, waitFor } from './helpers/postgres-page'
import { cleanProof, connection, discardRevocations, ensureRoot, ensureServer, freePort, proofInstallation, type ProofInstallation } from './helpers/postgres-proof'
import { wordFile } from './helpers/word-file'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')
const ready = PROOF && (process.env['GITHUB_ACTIONS'] === 'true' || existsSync(BUILT))

describe.skipIf(!ready)('people, roles, invites and themes on the web server on PostgreSQL', () => {
  let root = ''
  let db: ProofInstallation
  let admin: pg.Pool
  let server: ChildProcess | undefined
  let data = ''
  let revocations = ''
  let port = 0
  let out = ''
  const pages: Page[] = []
  const base = (): string => `http://127.0.0.1:${port}`

  const env = (): NodeJS.ProcessEnv => {
    const c = connection(db, 'admin')
    const kept = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUCANO_') && !/OPENAI|GEMINI/.test(name)))
    return {
      ...kept,
      TUCANO_DATA: data,
      TUCANO_REVOCATIONS: revocations,
      TUCANO_HOST: '127.0.0.1',
      TUCANO_PORT: String(port),
      TUCANO_LOCALE: 'pt',
      TUCANO_DATABASE_URL: `postgres://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`,
      TUCANO_INSTALLATION_ID: db.identity.id,
      TUCANO_INSTALLATION_NAME: 'Empresa Ficticia'
    }
  }
  const start = async (): Promise<void> => {
    out = ''
    server = spawn(process.execPath, [BUILT], { env: env(), stdio: ['ignore', 'pipe', 'pipe'] })
    server.stdout!.on('data', (d: Buffer) => (out += d.toString()))
    server.stderr!.on('data', (d: Buffer) => (out += d.toString()))
    await waitFor('the server to listen', () => {
      if (server!.exitCode !== null) throw new Error(`The server stopped:\n${out}`)
      return /Tucano server: http/.test(out)
    }, 60_000)
  }
  const cli = (...args: string[]): string => execFileSync(process.execPath, [BUILT, ...args], { env: env(), encoding: 'utf8', timeout: 60_000, stdio: 'pipe' })
  const stop = async (): Promise<void> => {
    if (!server || server.exitCode !== null) return
    const exited = new Promise((r) => server!.once('exit', r))
    server.kill('SIGTERM')
    await exited
  }
  const open = async (key: string, late = false): Promise<Page> => {
    const page = await openLine(base(), { cookie: `tucano=${key}` }, late)
    pages.push(page)
    return page
  }

  let ownerKey = ''
  let ownerId = ''
  // Someone new, by an invite the owner made in the database (as #25's tests do).
  const enroll = async (name: string, role: 'member' | 'admin', lang?: string): Promise<{ id: string; key: string }> => {
    const people = new PostgresPeople(admin)
    const invite = await people.createInvite({ id: ownerId }, { role })
    const joined = await people.join(invite.code, name, Date.now(), lang ? { lang } : {})
    if ('error' in joined) throw new Error(joined.error)
    return { id: joined.person.id, key: joined.key }
  }

  beforeAll(async () => {
    for (const name of ['OPENAI_API_KEY', 'TUCANO_OPENAI_API_KEY', 'GEMINI_API_KEY']) delete process.env[name]
    root = join(mkdtempSync(join(tmpdir(), 'pg-people-')), 'proof')
    mkdirSync(root)
    const { path, id } = ensureRoot(root)
    db = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(db)
    admin = new pg.Pool(connection(db, 'admin'))
    admin.on('error', () => undefined)
    data = mkdtempSync(join(tmpdir(), 'pg-people-data-'))
    revocations = mkdtempSync(join(tmpdir(), 'pg-people-registry-'))
    writeFileSync(join(data, 'server.key'), db.secrets.serverKey, { mode: 0o600 })
    port = await freePort()
    execFileSync(process.execPath, [BUILT, 'owner', 'Ana Ficticia'], { env: env(), encoding: 'utf8', timeout: 60_000 })
    ownerKey = readFileSync(join(data, 'owner.key'), 'utf8').trim()
    ownerId = (await admin.query<{ id: string }>("SELECT id FROM people WHERE role = 'owner'")).rows[0]!.id
    await start()
  }, 300_000)

  afterAll(async () => {
    for (const page of pages) page.close()
    await stop()
    await admin?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (revocations) discardRevocations(revocations)
  }, 120_000)

  it('lists the methods, gives each person their own access, and others’ only to whoever oversees them', async () => {
    const bruno = await enroll('Bruno Ficticio', 'member')
    const owner = await open(ownerKey)
    const member = await open(bruno.key)
    const methods = (await owner.call<Snapshot>('snapshot', {})).postgres!.methods
    expect(methods).toEqual(expect.arrayContaining(['myAccess', 'peopleAndRoles', 'openInvites', 'invitePerson', 'revokeInvite', 'renewInvite', 'saveRole', 'deleteRole', 'setPersonRoles', 'setPersonAccess', 'setRole', 'removePerson', 'setMemberPermissions', 'setMyTheme']))
    expect(methods).toEqual(expect.arrayContaining(['setMySkin', 'setMyLanguage', 'setMyFold', 'setWorkspacePicture']))
    // The separate personal preferences do not give access to the general settings editor.
    expect(methods).toEqual(expect.arrayContaining(['activity', 'removedPeople', 'purgePerson', 'leave']))
    expect(methods).not.toContain('updateSettings')

    expect(await member.call<AccessView>('myAccess')).toEqual({ id: bruno.id, role: 'member', roles: [], permissions: ['post', 'talk_to_agents', 'dm_agents', 'create_channels'] })
    const mine = await member.call<PeopleAndRoles>('peopleAndRoles')
    expect(mine.access).toStrictEqual(await member.call<AccessView>('myAccess'))
    expect(mine.people.map((p) => p.name)).toEqual(['Ana Ficticia', 'Bruno Ficticio'])
    expect(mine.people.find((p) => p.id === ownerId)).toEqual({ id: ownerId, name: 'Ana Ficticia', role: 'owner' })
    const full = await owner.call<PeopleAndRoles>('peopleAndRoles')
    expect(full.people.find((p) => p.id === bruno.id)).toMatchObject({ role: 'member', roles: [], permissions: ['post', 'talk_to_agents', 'dm_agents', 'create_channels'] })
    expect(full.members).toEqual(['post', 'talk_to_agents', 'dm_agents', 'create_channels'])

    // A member without the permissions is refused at the server, whatever the page offers.
    await expect(member.call('openInvites')).rejects.toThrow(/permissão/)
    await expect(member.call('invitePerson', { role: 'member' })).rejects.toThrow(/permissão/)
    await expect(member.call('saveRole', { name: 'Vendas', permissions: ['post'] })).rejects.toThrow(/permissão/)
    await expect(member.call('removePerson', { id: ownerId })).rejects.toThrow()
    await expect(member.call('setMemberPermissions', { add: [], remove: ['post'] })).rejects.toThrow(/dono/)
    await expect(member.call('setRole', { id: bruno.id, role: 'admin' })).rejects.toThrow()
    await expect(member.call('saveRole', { name: 'x', permissions: ['root'] })).rejects.toThrow()
  })

  it('gives a member an action with a custom role and takes it back with their page open, invites included', async () => {
    const carla = await enroll('Carla Ficticia', 'member')
    const owner = await open(ownerKey)
    const member = await open(carla.key)
    const role = await owner.call<RoleView>('saveRole', { name: 'Recrutamento', permissions: ['invite_members'] })
    expect(role).toMatchObject({ name: 'Recrutamento', permissions: ['invite_members'], holders: [] })
    const heard = member.events().length
    await owner.call('setPersonRoles', { id: carla.id, add: [role.id], remove: [] })
    // Told after the commit: the page reads its access again.
    await waitFor('the member to hear of the change', () => member.events().slice(heard).some((e) => e.type === 'people'))
    expect((await member.call<AccessView>('myAccess')).permissions).toContain('invite_members')
    expect((await member.call<AccessView>('myAccess')).roles).toEqual([{ id: role.id, name: 'Recrutamento' }])

    const made = await member.call<{ id: string; code: string; expiresAt: number }>('invitePerson', { role: 'member', name: 'Davi Ficticio' })
    expect(made.code).toMatch(/\S{8,}/)
    // Only the owner invites admins, whatever role gives invite_members.
    await expect(member.call('invitePerson', { role: 'admin' })).rejects.toThrow(/dono/)
    const listed = await member.call<PendingInvite[]>('openInvites')
    expect(listed.map((i) => i.id)).toContain(made.id)
    // Never the code: only its hash, as its id.
    expect(JSON.stringify(listed)).not.toContain(made.code)
    const renewed = await member.call<{ id: string; code: string }>('renewInvite', { id: made.id })
    expect(renewed.id).not.toBe(made.id)
    expect((await member.call<PendingInvite[]>('openInvites')).map((i) => i.id)).not.toContain(made.id)

    const before = member.events().length
    await owner.call('setPersonRoles', { id: carla.id, add: [], remove: [role.id] })
    await waitFor('the member to hear the permission went', () => member.events().slice(before).some((e) => e.type === 'people'))
    expect((await member.call<AccessView>('myAccess')).permissions).not.toContain('invite_members')
    await expect(member.call('invitePerson', { role: 'member' })).rejects.toThrow(/permissão/)
    // The invite they made can no longer let anyone in.
    await waitFor('the invites to change', () => member.events().slice(before).some((e) => e.type === 'invites'))
    expect((await owner.call<PendingInvite[]>('openInvites')).map((i) => i.id)).not.toContain(renewed.id)
  })

  it('gives several roles to one person and takes a role from its whole group at once', async () => {
    const owner = await open(ownerKey)
    const [eva, fabio] = [await enroll('Eva Ficticia', 'member'), await enroll('Fabio Ficticio', 'member')]
    const agents = await owner.call<RoleView>('saveRole', { name: 'Agentes', permissions: ['manage_agents'] })
    const invites = await owner.call<RoleView>('saveRole', { name: 'Convites', permissions: ['invite_members'] })
    await owner.call('setPersonRoles', { id: eva.id, add: [agents.id, invites.id], remove: [] })
    await owner.call('setPersonRoles', { id: fabio.id, add: [agents.id], remove: [] })
    const evaPage = await open(eva.key)
    const fabioPage = await open(fabio.key)
    expect((await evaPage.call<AccessView>('myAccess')).permissions).toEqual(expect.arrayContaining(['manage_agents', 'invite_members']))
    // Editing a role changes everyone who holds it.
    await owner.call('saveRole', { id: agents.id, name: 'Agentes e canais', permissions: ['manage_agents'], wasName: agents.name, wasPermissions: agents.permissions })
    expect((await fabioPage.call<AccessView>('myAccess')).roles).toEqual([{ id: agents.id, name: 'Agentes e canais' }])
    await owner.call('deleteRole', { id: agents.id })
    expect((await fabioPage.call<AccessView>('myAccess')).permissions).not.toContain('manage_agents')
    expect((await evaPage.call<AccessView>('myAccess')).permissions).toEqual(['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'invite_members'])
    const view = await owner.call<PeopleAndRoles>('peopleAndRoles')
    expect(view.roles.map((r) => r.name)).not.toContain('Agentes e canais')

    // The owner chooses what every member holds; no one else does.
    await owner.call('setMemberPermissions', { add: [], remove: ['create_channels'] })
    expect((await fabioPage.call<AccessView>('myAccess')).permissions).toEqual(['post', 'talk_to_agents', 'dm_agents'])
    await expect(owner.call('setMemberPermissions', { add: ['manage_roles'], remove: [] })).rejects.toThrow()
    await owner.call('setMemberPermissions', { add: ['create_channels'], remove: [] })
  })

  it('lets only the owner change a base role or invite an admin, and an admin manage members', async () => {
    const owner = await open(ownerKey)
    const made = await owner.call<{ code: string }>('invitePerson', { role: 'admin', name: 'Gabi Ficticia' })
    const joined = await new PostgresPeople(admin).join(made.code, 'Gabi Ficticia')
    if ('error' in joined) throw new Error(joined.error)
    const gabi = await open(joined.key)
    expect((await gabi.call<AccessView>('myAccess')).role).toBe('admin')
    const hugo = await enroll('Hugo Ficticio', 'member')
    await expect(gabi.call('setRole', { id: hugo.id, role: 'admin' })).rejects.toThrow(/dono/)
    await expect(gabi.call('invitePerson', { role: 'admin' })).rejects.toThrow(/dono/)
    await expect(gabi.call('setMemberPermissions', { add: [], remove: ['post'] })).rejects.toThrow(/dono/)
    // Their own role and the owner's are no one's to change.
    await expect(gabi.call('removePerson', { id: ownerId })).rejects.toThrow()
    await expect(owner.call('setRole', { id: ownerId, role: 'member' })).rejects.toThrow()

    const hugoPage = await open(hugo.key)
    const heard = hugoPage.events().length
    await owner.call('setRole', { id: hugo.id, role: 'admin' })
    await waitFor('the base role to reach the page', () =>
      hugoPage.events().slice(heard).some((e) => e.type === 'people' && e.people.some((p) => p.id === hugo.id && p.role === 'admin'))
    )
    expect((await hugoPage.call<AccessView>('myAccess')).permissions).toContain('manage_roles')
    await owner.call('setRole', { id: hugo.id, role: 'member' })
    // An admin removes a member.
    await gabi.call('removePerson', { id: hugo.id })
    await waitFor('the removed page to close', () => hugoPage.ended())
  })

  it('keeps a change made elsewhere when a page saves what it showed before it', async () => {
    const owner = await open(ownerKey)
    const lia = await enroll('Lia Ficticia', 'member')
    // Changes the page never hears of: made in the database by another server, say.
    const elsewhere = new PostgresAdministration(admin)
    const sales = await owner.call<RoleView>('saveRole', { name: 'Vendas', permissions: ['invite_members'] })
    const bots = await owner.call<RoleView>('saveRole', { name: 'Robôs', permissions: ['manage_agents'] })
    await owner.call('setPersonRoles', { id: lia.id, add: [sales.id], remove: [] })
    const roles = async (): Promise<string[]> => (await admin.query<{ role_id: string }>('SELECT role_id FROM person_roles WHERE person_id = $1', [lia.id])).rows.map((r) => r.role_id)

    // The page showed Lia with Vendas; meanwhile Vendas was taken from her. Adding Robôs gives it back to no one.
    await elsewhere.setPersonRoles(ownerId, lia.id, [])
    await owner.call('setPersonRoles', { id: lia.id, add: [bots.id], remove: [] })
    expect(await roles()).toEqual([bots.id])
    // Taking away what was already gone, or giving what is already there, changes nothing else.
    await owner.call('setPersonRoles', { id: lia.id, add: [bots.id], remove: [sales.id] })
    expect(await roles()).toEqual([bots.id])
    await expect(owner.call('setPersonRoles', { id: lia.id, add: [sales.id], remove: [sales.id] })).rejects.toThrow()
    // The whole set, as before, is no longer taken.
    await expect(owner.call('setPersonRoles', { id: lia.id, roles: [sales.id] })).rejects.toThrow()

    // A role edited from what the page showed, after it changed elsewhere: refused, and what changed stays.
    await elsewhere.updateRole(ownerId, bots.id, { permissions: ['manage_agents', 'invite_members'] })
    await expect(owner.call('saveRole', { id: bots.id, name: 'Robôs e agentes', permissions: ['manage_agents'], wasName: bots.name, wasPermissions: bots.permissions })).rejects.toThrow(/mudou/)
    const role = (await admin.query<{ name: string; permissions: string[] }>('SELECT name, permissions FROM roles WHERE id = $1', [bots.id])).rows[0]!
    expect(role).toEqual({ name: 'Robôs', permissions: ['invite_members', 'manage_agents'] })
    // Saved from what it is now, it goes through; an edit that doesn't say what it saw is refused.
    await owner.call('saveRole', { id: bots.id, name: 'Robôs e agentes', permissions: ['manage_agents'], wasName: 'Robôs', wasPermissions: ['manage_agents', 'invite_members'] })
    await expect(owner.call('saveRole', { id: bots.id, name: 'Outro', permissions: [] })).rejects.toThrow()

    // What every member holds: each change says what it turns on or off, so one made elsewhere stays.
    const members = async (): Promise<string[]> => (await admin.query<{ permissions: string[] }>('SELECT permissions FROM member_permissions')).rows[0]!.permissions
    await elsewhere.setMemberPermissions(ownerId, ['post', 'talk_to_agents', 'dm_agents'])
    await owner.call('setMemberPermissions', { add: [], remove: ['dm_agents'] })
    expect(await members()).toEqual(['post', 'talk_to_agents'])
    await owner.call('setMemberPermissions', { add: ['dm_agents', 'create_channels'], remove: [] })
    expect(await members()).toEqual(['post', 'talk_to_agents', 'dm_agents', 'create_channels'])
    await expect(owner.call('setMemberPermissions', { add: ['manage_roles'], remove: [] })).rejects.toThrow()
    await expect(owner.call('setMemberPermissions', { permissions: [] })).rejects.toThrow()
  })

  it('reopens each existing tab under the new selection and keeps the same device key', async () => {
    const owner = await open(ownerKey)
    const visible = await owner.call<string>('createChannel', { name: 'picked-room' })
    const hidden = await owner.call<string>('createChannel', { name: 'hidden-room' })
    const all = { mode: 'all', agents: [], sectors: [], channels: [] }
    const picked = { ...all, mode: 'picked', channels: [visible] }
    const invite = await owner.call<{ code: string }>('invitePerson', { role: 'member', access: picked })
    const joined = await new PostgresPeople(admin).join(invite.code, 'Pat Ficticia')
    if ('error' in joined) throw new Error(joined.error)
    const first = await open(joined.key)
    const other = await open(joined.key, true)
    const snapshot = (page: Page) => page.call<Snapshot>('snapshot', {})
    const initial = await snapshot(first)
    expect(initial.conversations.map(c => c.id)).toEqual([visible])
    expect(initial.people.find(p => p.id === joined.person.id)?.access).toEqual(picked)
    await expect(first.call('sendMessage', { conversationId: hidden, text: 'refused' })).rejects.toThrow()
    const seeAll = { id: joined.person.id, access: all, wasAccess: picked }
    await expect(first.call('setPersonAccess', seeAll)).rejects.toThrow()
    await expect(owner.call('setPersonAccess', { id: joined.person.id, access: all })).rejects.toThrow()
    await expect(owner.call('setPersonAccess', { ...seeAll, wasAccess: all })).rejects.toThrow()
    expect(first.ended()).toBe(false)
    await owner.call('setPersonAccess', seeAll)
    await waitFor('both tabs to reopen with the new selection', () => first.ended() && other.ended())
    const more = await open(joined.key)
    expect((await snapshot(more)).conversations.map(c => c.id)).toContain(hidden)
    await owner.call('setPersonAccess', { id: joined.person.id, access: picked, wasAccess: all })
    await waitFor('the expanded view to close', () => more.ended())
    const restricted = await open(joined.key)
    expect((await snapshot(restricted)).conversations.map(c => c.id)).toEqual([visible])
    await owner.call('setRole', { id: joined.person.id, role: 'admin' })
    await waitFor('the promoted person to reopen', () => restricted.ended())
    const promoted = await open(joined.key)
    expect((await snapshot(promoted)).conversations.map(c => c.id)).toContain(hidden)
    await owner.call('setRole', { id: joined.person.id, role: 'member' })
    await waitFor('the wider view to close on demotion', () => promoted.ended())
    expect((await snapshot(await open(joined.key))).conversations.map(c => c.id)).toEqual([visible])
    await owner.call('setChannelPeople', { id: visible, people: [ownerId] })
    const manager = await enroll('Jade Ficticia', 'admin')
    const view = await snapshot(await open(manager.key))
    expect(view.people.find(p => p.id === joined.person.id)?.access?.channels).toEqual([])
    expect(JSON.stringify(view)).not.toContain(visible)
    await owner.call('setChannelPeople', { id: visible, people: null })
  }, 60_000)

  it('closes every page of someone removed at once, one waiting for its opening too, and refuses their key after', async () => {
    const ines = await enroll('Ines Ficticia', 'member')
    const owner = await open(ownerKey)
    const first = await open(ines.key)
    const second = await open(ines.key)
    // A third page whose opening is still on its way when the removal commits.
    const pending = await open(ines.key, true)
    await owner.call('removePerson', { id: ines.id })
    await waitFor('every page of theirs to close', () => first.ended() && second.ended() && pending.ended())
    const headers = { cookie: `tucano=${ines.key}`, origin: base() }
    expect((await fetch(`${base()}/events`, { headers })).status).toBe(401)
    expect((await fetch(`${base()}/rpc?c=${first.id}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id: 1, method: 'myAccess' }) })).status).toBe(401)
    expect((await fetch(`${base()}/session`, { headers })).status).toBe(401)
    expect((await fetch(`${base()}/`, { headers })).status).toBe(401)
    // The others hear who is left.
    await waitFor('the owner to hear', () => owner.events().some((e) => e.type === 'people' && !e.people.some((p) => p.id === ines.id)))
  })

  it('suspends an account with its pages open and lets it in again only by the link of the reactivation', async () => {
    const nina = await enroll('Nina Ficticia', 'member')
    const owner = await open(ownerKey)
    const pages = [await open(nina.key), await open(nina.key, true)]
    const oldCode = /\?code=([\w-]+)/.exec(cli('pair', '60', 'Nina Ficticia'))![1]!
    const enter = async (code: string): Promise<{ status: number; key?: string }> => {
      const r = await fetch(`${base()}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Notebook', platform: 'test' }) })
      return { status: r.status, ...(r.status === 200 ? { key: ((await r.json()) as { key: string }).key } : {}) }
    }
    const status = async (key: string, path = '/session'): Promise<number> => (await fetch(base() + path, { headers: { cookie: `tucano=${key}`, origin: base() } })).status
    const room = await owner.call<string>('createChannel', { name: 'recados' })
    await pages[0]!.call('sendMessage', { conversationId: room, text: 'Bom dia' })
    await expect(pages[0]!.call('suspendPerson', { id: ownerId })).rejects.toThrow()
    await owner.call('suspendPerson', { id: nina.id })
    await waitFor('every page of theirs to close', () => pages.every((p) => p.ended()))
    for (const path of ['/events', '/session', '/']) expect(await status(nina.key, path), path).toBe(401)
    expect((await enter(oldCode)).status).not.toBe(200)
    // Neither the operator's command, by name or by id.
    for (const who of ['Nina Ficticia', nina.id]) expect(() => cli('pair', '60', who)).toThrow(/suspended/)
    // Who is left hears of a team without them, and of their name for what they wrote.
    const seen = await owner.call<Snapshot>('snapshot', {})
    expect(seen.people.some((p) => p.id === nina.id)).toBe(false)
    expect(seen.former).toContainEqual(expect.objectContaining({ id: nina.id, name: 'Nina Ficticia' }))
    expect((await owner.call<PeopleAndRoles>('peopleAndRoles')).suspended!.map((p) => p.id)).toEqual([nina.id])
    expect(await owner.call('removedPeople')).not.toContainEqual(expect.objectContaining({ id: nina.id }))

    // The suspension outlives a restart.
    await stop()
    await start()
    expect(await status(nina.key)).toBe(401)
    const again = await open(ownerKey)
    const to = await again.call<{ code: string; browser: string }>('reactivatePerson', { id: nina.id })
    expect(new URL(to.browser).searchParams.get('code')).toBe(to.code)
    for (const kind of ['person.suspended', 'person.reactivated']) expect(await again.call('activity', { kind }), kind).toContainEqual(expect.objectContaining({ personId: ownerId, target: nina.id }))
    expect(await status(nina.key)).toBe(401)
    expect((await enter(oldCode)).status).not.toBe(200)
    const { key } = await enter(to.code)
    expect(await status(key!)).toBe(200)
    expect((await enter(to.code)).status).not.toBe(200)
    const back = await open(key!)
    expect((await back.call<Snapshot>('snapshot', {})).people.some((p) => p.id === nina.id)).toBe(true)
  }, 90_000)

  it('hands a removed keeper’s closed channel to its longest-standing reader and tells only its readers', async () => {
    const keeper = await enroll('Otavio Ficticio', 'member')
    const reader = await enroll('Bento Ficticio', 'member')
    const name = 'Vera Ficticia'
    const successor = await enroll(name, 'member')
    const outside = await open((await enroll('Dalva Ficticia', 'admin')).key)
    const maker = await open(keeper.key)
    const id = await maker.call<string>('createChannel', { name: 'conselho-reservado', people: [successor.id] })
    // Bento joined the installation first, but Vera joined the channel first.
    await maker.call('setChannelPeople', { id, people: [reader.id, successor.id] })
    const readers = await Promise.all([open(successor.key), open(reader.key)])
    const active = [successor.id, reader.id].sort()
    await outside.call('removePerson', { id: keeper.id })
    await waitFor('the removed keeper’s session to close', maker.ended)

    for (const page of readers) {
      const changes = () => page.events().flatMap(e => e.type === 'conversation' && e.conversation.id === id ? [e.conversation] : [])
      const lines = () => page.events().flatMap(e => e.type === 'message' && e.message.conversationId === id ? [e.message] : [])
      await waitFor('the new keeper and the announcement', () => changes().some(c => c.createdBy === successor.id) && lines().length > 0)
      const saved = await page.call<Snapshot>('snapshot', {})
      for (const channel of [changes().at(-1), saved.conversations.find(c => c.id === id)]) {
        expect(channel?.createdBy).toBe(successor.id)
        expect(channel?.people?.map(p => p.id).sort()).toEqual(active)
      }
      expect(lines()).toMatchObject([{ author: { kind: 'system' }, text: expect.stringContaining(name) }])
      expect(saved.messages.filter(m => m.conversationId === id)).toEqual(lines())
    }
    await expect(outside.call('olderMessages', { conversationId: id, before: Date.now() + 1 })).rejects.toThrow()
    expect(JSON.stringify(await outside.call<Snapshot>('snapshot', {}))).not.toContain(id)
    expect(JSON.stringify(outside.events())).not.toContain(id)
  }, 60_000)

  it('acknowledges a voluntary departure, closes every open page and remembers the purge', async () => {
    const alex = await enroll('Alex Ficticio', 'member')
    const owner = await open(ownerKey)
    const first = await open(alex.key)
    const second = await open(alex.key)
    const pending = await open(alex.key, true)
    await expect(owner.call('leave')).rejects.toThrow()
    await expect(first.call('purgePerson', { id: alex.id })).rejects.toThrow()
    await expect(first.call('leave')).resolves.toBeUndefined()
    await waitFor('all departing pages to close', () => first.ended() && second.ended() && pending.ended())
    const headers = { cookie: `tucano=${alex.key}`, origin: base() }
    for (const path of ['/events', '/session', '/']) expect((await fetch(base() + path, { headers })).status).toBe(401)
    await expect(owner.call('purgePerson', { id: alex.id })).rejects.toThrow()
    expect(await owner.call('removedPeople')).toContainEqual(expect.objectContaining({ id: alex.id, purgedAt: expect.any(Number) }))
    expect(await owner.call('activity', { kind: 'person.left' })).toContainEqual(expect.objectContaining({ personId: alex.id, target: alex.id }))
  })

  it('updates photos on connected pages and keeps private tasks off other boards across restart', async () => {
    const who = await enroll('Silvia Ficticia', 'member')
    const mine = await open(who.key)
    const second = await open(who.key)
    const other = await open(ownerKey)
    const picture = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
    await mine.call('setMyPicture', { picture })
    for (const page of [mine, second, other]) {
      await waitFor('the profile picture', () => page.events().some((e) => e.type === 'person_picture' && e.id === who.id && e.picture === picture))
    }
    const task = await mine.call<{ id: string }>('saveTask', { task: { title: 'Private example' } })
    await waitFor('the other tab to hear', () => second.events().some((e) => e.type === 'tasks' && e.for === who.id))
    expect(other.events().some((e) => e.type === 'tasks')).toBe(false)
    expect(await other.call('tasks')).toEqual([])
    await expect(other.call('startTask', { id: task.id })).rejects.toThrow()
    for (const page of pages.splice(0)) page.close()
    await stop()
    await start()
    const back = await open(who.key)
    const viewer = await open(ownerKey)
    const opened = await viewer.call<Snapshot>('snapshot', {})
    expect(opened.people.find(p => p.id === who.id)?.picture).toBe(picture)
    expect(JSON.stringify(opened)).not.toContain('Private example')
    expect(await back.call('tasks')).toEqual([expect.objectContaining({ id: task.id, title: 'Private example' })])
    await back.call('setMyPicture', {})
    await waitFor('the photo to go', () => viewer.events().some((e) => e.type === 'person_picture' && e.id === who.id && e.picture === null))
    expect((await viewer.call<Snapshot>('snapshot', {})).people.find(p => p.id === who.id)).not.toHaveProperty('picture')
    await back.call('removeTask', { id: task.id })
    expect(await back.call('tasks')).toEqual([])
  })

  it('shares the workspace picture across pages and restarts, and shows it only on live invites', async () => {
    const manager = await enroll('Dora Ficticia', 'admin')
    const member = await enroll('Aline Ficticia', 'member')
    const owner = await open(ownerKey)
    const editor = await open(manager.key)
    const reader = await open(member.key)
    const tabs = [owner, editor, reader, await open(member.key)]
    const settings = async (page: Page) => (await page.call<Snapshot>('snapshot', {})).settings
    const announced = async (targets: Page[], ...expected: (string | null)[]) => {
      const changes = (page: Page) => page.events().filter(e => e.type === 'workspace_picture')
      await waitFor('every page to hear the workspace picture change', () => targets.every(page => changes(page).length >= expected.length))
      for (const page of targets) expect(changes(page)).toEqual(expected.map(picture => ({ type: 'workspace_picture', picture })))
    }
    const logo = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
    // Keep the WebP header and whole base64 groups on both sides of the 40,000-character limit.
    const large = logo.slice(0, -2).padEnd(39_999, 'A')
    expect(await settings(reader)).not.toHaveProperty('workspacePicture')
    await owner.call('setWorkspacePicture', { picture: large })
    await announced(tabs, large)
    expect((await settings(reader)).workspacePicture).toBe(large)

    await expect(reader.call('setWorkspacePicture', { picture: logo })).rejects.toThrow()
    await expect(reader.call('setWorkspacePicture', {})).rejects.toThrow()
    for (const picture of ['', 'https://example.com/logo.png', 'data:image/png;base64,bm90IGFuIGltYWdl', 'data:image/png;base64,/9j/4AAQSkZJRgABAQ==', large + 'AAAA']) {
      await expect(editor.call('setWorkspacePicture', { picture })).rejects.toThrow()
    }
    expect((await settings(reader)).workspacePicture).toBe(large)
    await editor.call('setWorkspacePicture', { picture: logo })
    await announced(tabs, large, logo)
    expect((await settings(owner)).workspacePicture).toBe(logo)

    for (const page of pages.splice(0)) page.close()
    await stop()
    await start()
    const back = await open(ownerKey)
    const readers = [back, await open(manager.key), await open(member.key)]
    for (const page of readers) expect((await settings(page)).workspacePicture).toBe(logo)

    const { code } = await back.call<{ code: string }>('invitePerson', { role: 'member' })
    const link = (token: string) => `${base()}/?invite=${encodeURIComponent(token)}`
    const preview = async (token: string) => {
      const response = await fetch(link(token), { headers: { accept: 'application/json' } })
      expect(response.status).toBe(200)
      return response.json()
    }
    expect(await preview(code)).toMatchObject({ role: 'member', picture: logo })
    const live = await fetch(link(code))
    expect(live.status).toBe(200)
    expect(await live.text()).toContain(`src="${logo}"`)
    const joined = await fetch(`${base()}/join`, {
      method: 'POST', headers: { 'content-type': 'application/json', origin: base() },
      body: JSON.stringify({ code, name: 'Celia Ficticia', lang: 'pt' })
    })
    expect(joined.status).toBe(200)
    readers.push(await open((await joined.json() as { key: string }).key))
    for (const token of [code, randomUUID()]) {
      expect(await preview(token)).not.toHaveProperty('picture')
      const dead = await fetch(link(token))
      expect(dead.status).toBe(410)
      expect(await dead.text()).not.toContain(logo)
    }

    await back.call('setWorkspacePicture', {})
    await announced(readers, null)
    for (const page of readers) expect(await settings(page)).not.toHaveProperty('workspacePicture')
  }, 90_000)

  it('keeps theme, language and sidebar folds on the same person’s pages across a restart', async () => {
    const julia = await enroll('Julia Ficticia', 'member', 'en')
    const one = await open(julia.key)
    const two = await open(julia.key)
    const owner = await open(ownerKey)
    const settings = async (page: Page) => (await page.call<Snapshot>('snapshot', {})).settings
    const latest = (page: Page) => page.events().flatMap(e => e.type === 'settings' ? [e.settings] : []).at(-1)
    const ownerSettings = await settings(owner)
    const tabs = [one, two]
    const keys = ['section:channels', 'section:people-talks', 'section:agents', '+sector:archived']
    expect(await settings(one)).not.toHaveProperty('folded')
    const heard = two.events().length
    await one.call('setMyTheme', { theme: 'dark' })
    // Their other page follows at once.
    await waitFor('the other page to hear', () => two.events().slice(heard).some((e) => e.type === 'settings' && e.settings.theme === 'dark'))
    expect(owner.events().some((e) => e.type === 'settings')).toBe(false)
    await expect(one.call('setMyTheme', { theme: 'sepia' })).rejects.toThrow()
    // Nobody starts with a look saved: the page falls back to the plain one.
    expect(await settings(one)).not.toHaveProperty('skin')
    await one.call('setMySkin', { skin: 'praia' })
    await waitFor('the other page to hear the look', () => latest(two)?.skin === 'praia')
    await expect(one.call('setMySkin', { skin: 'neon' })).rejects.toThrow()
    await expect(one.call('setMyLanguage', { language: 'qps' })).rejects.toThrow()
    await expect(one.call('setMyFold', { key: 'section:arbitrary', marked: true })).rejects.toThrow()
    await expect(one.call('setMyFold', { key: 'section:agents', marked: 'false' })).rejects.toThrow()
    await expect(one.call('updateSettings', { paused: true })).rejects.toThrow()
    const unchanged = await settings(two)
    expect(unchanged).not.toHaveProperty('folded')
    expect(unchanged).toMatchObject({ theme: 'dark', skin: 'praia', language: 'en' })

    // Extra fields cannot choose the target person or edit an unrelated preference.
    await two.call('setMyLanguage', { language: 'pt', id: ownerId, paused: true, theme: 'light' })
    await waitFor('both pages to hear the new language', () => tabs.every(page => latest(page)?.language === 'pt'))
    for (const key of keys) await one.call('setMyFold', { key, marked: true })
    await two.call('setMyFold', { key: 'section:channels', marked: true, id: ownerId, language: 'en' })
    for (const page of tabs) {
      const current = await settings(page)
      expect(current).toMatchObject({ theme: 'dark', language: 'pt' })
      expect(current.folded?.slice().sort()).toEqual([...keys].sort())
      expect(latest(page)).toEqual(current)
    }
    expect(await settings(owner)).toEqual(ownerSettings)
    expect(latest(owner)).toBeUndefined()
    const prefs = (await admin.query<{ prefs: Record<string, unknown> }>('SELECT prefs FROM people WHERE id = $1', [julia.id])).rows[0]!.prefs
    expect(prefs).toMatchObject({ theme: 'dark', skin: 'praia', language: 'pt', onboarding: { done: true } })
    expect(prefs['folded']).toHaveLength(keys.length)
    expect(prefs).not.toHaveProperty('paused')

    for (const page of pages.splice(0)) page.close()
    await stop()
    await start()
    const back = await open(julia.key)
    const snap = await back.call<Snapshot>('snapshot', {})
    expect(snap.settings.theme).toBe('dark')
    expect(snap.settings.skin).toBe('praia')
    expect(snap.settings.language).toBe('pt')
    expect(snap.settings.folded?.slice().sort()).toEqual([...keys].sort())
    expect(await settings(await open(ownerKey))).toEqual(ownerSettings)
    await back.call('setMyLanguage', { language: 'en' })
    await back.call('setMyFold', { key: 'section:channels', marked: false })
    expect((await settings(back)).folded?.slice().sort()).toEqual(keys.slice(1).sort())
    for (const key of keys.slice(1)) await back.call('setMyFold', { key, marked: false })
    expect(latest(back)).not.toHaveProperty('folded')
    await back.call('setMyTheme', { theme: 'system' })
    const reloaded = await settings(await open(julia.key))
    expect(reloaded).toMatchObject({ theme: 'system', language: 'en' })
    expect(reloaded).not.toHaveProperty('folded')
    // Nothing reached the OpenAI and no error was logged with a value in it.
    expect(out).not.toMatch(/api\.openai\.com|postgres:\/\//)
  }, 90_000)

  it('shows joins only to the inviter and dismisses one notice on their tabs across a restart', async () => {
    const issuer = await enroll('Nara Ficticia', 'admin')
    const observer = await enroll('Rui Ficticio', 'admin')
    const owner = await open(ownerKey)
    const otherAdmin = await open(observer.key)
    const first = await open(issuer.key)
    const second = await open(issuer.key)
    const snapshot = (page: Page) => page.call<Snapshot>('snapshot', {})
    const notices = async (page: Page) => (await page.call<Snapshot['inbox']>('inbox')).joined
    const dismiss = (page: Page, personId: string) => page.call('joinedNoticeSeen', { personId })
    // The owner made other invitations, including the ones for these two administrators.
    const ownersNotices = await notices(owner)
    expect((await snapshot(first)).postgres!.methods).toContain('joinedNoticeSeen')
    expect(await notices(first)).toBeUndefined()

    const accept = async (name: string) => {
      const invite = await first.call<{ id: string; code: string }>('invitePerson', { role: 'member', name })
      const response = await fetch(`${base()}/join`, {
        method: 'POST', headers: { 'content-type': 'application/json', origin: base() },
        body: JSON.stringify({ code: invite.code, name, lang: 'pt' })
      })
      expect(response.status).toBe(200)
      const { key } = await response.json() as { key: string }
      const page = await open(key)
      const { id: personId } = await page.call<AccessView>('myAccess')
      const { rows } = await admin.query<{ used_at: string }>(
        'SELECT used_at FROM invites WHERE hash = $1 AND created_by = $2 AND used_by = $3', [invite.id, issuer.id, personId])
      return { page, notice: { personId, at: Number(rows[0]!.used_at) } }
    }
    const a = await accept('Olivia Ficticia')
    expect((await snapshot(first)).inbox.joined).toStrictEqual([a.notice])
    const b = await accept('Tania Ficticia')
    expect(await notices(second)).toStrictEqual([b.notice, a.notice])
    const outsiders = [owner, otherAdmin, a.page, b.page]
    const tabs = [first, second]
    const offsets = new Map([...tabs, ...outsiders].map(page => [page, page.events().length]))
    const changes = (page: Page) => page.events().slice(offsets.get(page)).filter(e => e.type === 'inbox')
    for (const page of outsiders) {
      const expected = page === owner ? ownersNotices : undefined
      expect((await snapshot(page)).inbox.joined).toStrictEqual(expected)
      expect(await notices(page)).toStrictEqual(expected)
      await expect(dismiss(page, a.notice.personId)).resolves.toBeUndefined()
      await expect(dismiss(page, randomUUID())).resolves.toBeUndefined()
    }
    expect(await notices(first)).toStrictEqual([b.notice, a.notice])
    for (const page of [...tabs, ...outsiders]) expect(changes(page)).toEqual([])

    // Two tabs can close the same notice. Only the committed change wakes them.
    await expect(Promise.all(tabs.map(page => dismiss(page, a.notice.personId)))).resolves.toStrictEqual([undefined, undefined])
    await waitFor('both inviter tabs to refresh their inbox', () => tabs.every(page => changes(page).length > 0))
    for (const page of tabs) {
      expect(await notices(page)).toStrictEqual([b.notice])
      expect(changes(page)).toStrictEqual([{ type: 'inbox' }])
    }
    for (const page of outsiders) {
      expect(await notices(page)).toStrictEqual(page === owner ? ownersNotices : undefined)
      expect(changes(page)).toEqual([])
    }

    for (const page of pages.splice(0)) page.close()
    await stop()
    await start()
    const back = await open(issuer.key)
    expect((await snapshot(back)).inbox.joined).toStrictEqual([b.notice])
    expect(await notices(back)).toStrictEqual([b.notice])
    const backOwner = await open(ownerKey)
    await backOwner.call('removePerson', { id: b.notice.personId })
    expect((await snapshot(back)).inbox.joined).toBeUndefined()
    expect(await notices(back)).toBeUndefined()
    await backOwner.call('removePerson', { id: issuer.id })
    await waitFor('the removed inviter’s session to end', back.ended)
    await expect(dismiss(back, a.notice.personId)).rejects.toThrow('/rpc answered 401')
  }, 90_000)

  it('shows a document awaiting approval only to its reviewers in both inbox and snapshot', async () => {
    const author = await enroll('Helena Ficticia', 'member')
    const reviewer = await enroll('Livia Ficticia', 'admin')
    const admin = await open(reviewer.key)
    const outside = await open((await enroll('Dario Ficticio', 'member')).key)
    const editor = await open(author.key)
    const owner = await open(ownerKey)
    const folder = await owner.call<DocFolder>('docFolderSave', {
      parentId: null, name: 'Contratos em revisão', rule: '', needsApproval: true,
      access: { ...noAccess(), people: { [author.id]: 'edit' } }
    })
    const doc = await editor.call<Doc>('docAdd', {
      folderId: folder.id, name: 'minuta.docx', data: (await wordFile()).toString('base64')
    })
    expect(doc).toMatchObject({ folderId: folder.id, status: 'review', version: 1, statusBy: `person:${author.id}` })
    const hidden = await outside.call<DocsTree>('docs')
    expect(hidden.folders.map(f => f.id)).not.toContain(folder.id)
    expect(hidden.docs.map(d => d.id)).not.toContain(doc.id)
    const search = (page: Page) => page.call<DocHit[]>('docSearch', { q: 'pangolim' })
    expect(await search(editor)).toMatchObject([{ doc: { id: doc.id }, snippet: 'Cláusula sobre o pangolim' }])
    expect(await search(outside)).toEqual([])

    const check = async (page: Page, waiting: boolean) => {
      const inbox = await page.call<Snapshot['inbox']>('inbox')
      const snapshot = await page.call<Snapshot>('snapshot', {})
      for (const view of [inbox, snapshot.inbox]) {
        const entries = (view.documents ?? []).filter(item => item.doc.id === doc.id)
        expect(entries).toEqual(waiting ? [{ doc, folderPath: [folder.name] }] : [])
      }
    }
    const approve = { id: doc.id, version: doc.version, ok: true }
    for (const page of [editor, outside]) {
      await check(page, false)
      await expect(page.call('docDecide', approve)).rejects.toThrow()
    }
    await check(owner, true)
    await check(admin, true)
    expect(await admin.call<Doc>('docDecide', approve)).toMatchObject({
      id: doc.id, status: 'official', officialVersion: doc.version, statusBy: `person:${reviewer.id}`
    })
    await check(owner, false)
    await check(admin, false)
    expect((await editor.call<DocsTree>('docs')).docs.find(d => d.id === doc.id)).toMatchObject({ status: 'official', officialVersion: doc.version })
  }, 60_000)
})
