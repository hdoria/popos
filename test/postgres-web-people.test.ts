// People, roles, invites and each person's theme through the web server on PostgreSQL (#34), as a page's bridge
// calls them (/events, /rpc), against a real PostgreSQL server and the built server (out/). The server decides each
// change from the database with the signed-in person's id, and the pages it touches hear of it after the commit:
// a member loses an action while their page is open, a removed person's pages all close at once (one still waiting
// for its opening too), and their key opens nothing more. A theme is each person's own, kept across a restart
// without touching their other preferences or anyone else's.
// Needs `npm run build` and Docker: runs only with POSTGRES_PROOF=1.
import { type ChildProcess, execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresPeople } from '../src/core/postgres/people'
import type { AccessView, PendingInvite, RoleView } from '../src/shared/administration'
import type { PeopleAndRoles } from '../src/shared/people-view'
import type { CoreEvent, Snapshot, Wire } from '../src/shared/rpc'
import { cleanProof, connection, discardRevocations, ensureRoot, ensureServer, freePort, proofInstallation, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')
const ready = PROOF && (process.env['GITHUB_ACTIONS'] === 'true' || existsSync(BUILT))

const waitFor = async (what: string, ok: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> => {
  for (const end = Date.now() + ms; !(await ok()); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error(`${what} never happened`)
}

interface Page {
  id: string
  events: () => CoreEvent[]
  ended: () => boolean
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>
  close: () => void
}

// One page as the bridge drives it: the line, then calls answered on it. `late`: its opening not asked for yet.
async function openPage(base: string, key: string, late = false): Promise<Page> {
  const headers = { cookie: `tucano=${key}`, origin: base }
  const ac = new AbortController()
  const r = await fetch(`${base}/events`, { headers, signal: ac.signal })
  if (r.status !== 200) throw new Error(`/events answered ${r.status}`)
  const wires: Wire[] = []
  let hello = ''
  let done = false
  const reader = r.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  void (async () => {
    try {
      for (;;) {
        const { done: end, value } = await reader.read()
        if (end) break
        buffer += decoder.decode(value, { stream: true })
        let cut: number
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          const event = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1] ?? ''
          if (event === 'hello') hello = data
          else if (!event) wires.push(JSON.parse(data) as Wire)
        }
      }
    } catch {
      // Aborted by the test.
    }
    done = true
  })()
  await waitFor('hello', () => !!hello)
  let seq = 0
  const page: Page = {
    id: hello,
    events: () => wires.flatMap((w) => ('event' in w ? [w.event] : [])),
    ended: () => done,
    call: async <T,>(method: string, params?: unknown): Promise<T> => {
      const id = ++seq
      const sent = await fetch(`${base}/rpc?c=${encodeURIComponent(hello)}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, method, params }) })
      if (sent.status !== 204) throw new Error(`/rpc answered ${sent.status}`)
      let answer: Wire | undefined
      await waitFor(`the answer to ${method}`, () => !!(answer = wires.find((w) => 'id' in w && w.id === id)), 20_000)
      const a = answer as { result?: unknown; error?: string }
      if (a.error !== undefined) throw new Error(a.error)
      return a.result as T
    },
    close: () => ac.abort()
  }
  if (!late) await page.call('snapshot', {})
  return page
}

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
  const stop = async (): Promise<void> => {
    if (!server || server.exitCode !== null) return
    const exited = new Promise((r) => server!.once('exit', r))
    server.kill('SIGTERM')
    await exited
  }
  const open = async (key: string, late = false): Promise<Page> => {
    const page = await openPage(base(), key, late)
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
    expect(methods).toEqual(expect.arrayContaining(['myAccess', 'peopleAndRoles', 'openInvites', 'invitePerson', 'revokeInvite', 'renewInvite', 'saveRole', 'deleteRole', 'setPersonRoles', 'setRole', 'removePerson', 'setMemberPermissions', 'setMyTheme']))
    // Settings stay off: only the theme is this person's to change, not the whole settings screen.
    expect(methods).not.toContain('updateSettings')

    expect(await member.call<AccessView>('myAccess')).toEqual({ id: bruno.id, role: 'member', roles: [], permissions: ['post', 'talk_to_agents', 'dm_agents', 'create_channels'] })
    const mine = await member.call<PeopleAndRoles>('peopleAndRoles')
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
    await expect(member.call('setMemberPermissions', { permissions: [] })).rejects.toThrow(/dono/)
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
    await owner.call('setPersonRoles', { id: carla.id, roles: [role.id] })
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
    await owner.call('setPersonRoles', { id: carla.id, roles: [] })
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
    await owner.call('setPersonRoles', { id: eva.id, roles: [agents.id, invites.id] })
    await owner.call('setPersonRoles', { id: fabio.id, roles: [agents.id] })
    const evaPage = await open(eva.key)
    const fabioPage = await open(fabio.key)
    expect((await evaPage.call<AccessView>('myAccess')).permissions).toEqual(expect.arrayContaining(['manage_agents', 'invite_members']))
    // Editing a role changes everyone who holds it.
    await owner.call('saveRole', { id: agents.id, name: 'Agentes e canais', permissions: ['manage_agents'] })
    expect((await fabioPage.call<AccessView>('myAccess')).roles).toEqual([{ id: agents.id, name: 'Agentes e canais' }])
    await owner.call('deleteRole', { id: agents.id })
    expect((await fabioPage.call<AccessView>('myAccess')).permissions).not.toContain('manage_agents')
    expect((await evaPage.call<AccessView>('myAccess')).permissions).toEqual(['post', 'talk_to_agents', 'dm_agents', 'create_channels', 'invite_members'])
    const view = await owner.call<PeopleAndRoles>('peopleAndRoles')
    expect(view.roles.map((r) => r.name)).not.toContain('Agentes e canais')

    // The owner chooses what every member holds; no one else does.
    await owner.call('setMemberPermissions', { permissions: ['post', 'talk_to_agents', 'dm_agents'] })
    expect((await fabioPage.call<AccessView>('myAccess')).permissions).toEqual(['post', 'talk_to_agents', 'dm_agents'])
    await expect(owner.call('setMemberPermissions', { permissions: ['manage_roles'] })).rejects.toThrow()
    await owner.call('setMemberPermissions', { permissions: ['post', 'talk_to_agents', 'dm_agents', 'create_channels'] })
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
    await expect(gabi.call('setMemberPermissions', { permissions: [] })).rejects.toThrow(/dono/)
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

  it('keeps each person’s theme their own, with their other preferences, across a restart', async () => {
    const julia = await enroll('Julia Ficticia', 'member', 'en')
    const one = await open(julia.key)
    const two = await open(julia.key)
    const owner = await open(ownerKey)
    const ownerTheme = (await owner.call<Snapshot>('snapshot', {})).settings.theme
    const heard = two.events().length
    await one.call('setMyTheme', { theme: 'dark' })
    // Their other page follows at once.
    await waitFor('the other page to hear', () => two.events().slice(heard).some((e) => e.type === 'settings' && e.settings.theme === 'dark'))
    expect(owner.events().some((e) => e.type === 'settings')).toBe(false)
    await expect(one.call('setMyTheme', { theme: 'sepia' })).rejects.toThrow()
    const prefs = (await admin.query<{ prefs: Record<string, unknown> }>('SELECT prefs FROM people WHERE id = $1', [julia.id])).rows[0]!.prefs
    expect(prefs).toMatchObject({ theme: 'dark', language: 'en', onboarding: { done: true } })

    for (const page of pages.splice(0)) page.close()
    await stop()
    await start()
    const back = await open(julia.key)
    const snap = await back.call<Snapshot>('snapshot', {})
    expect(snap.settings.theme).toBe('dark')
    expect(snap.settings.language).toBe('en')
    expect((await (await open(ownerKey)).call<Snapshot>('snapshot', {})).settings.theme).toBe(ownerTheme)
    await back.call('setMyTheme', { theme: 'system' })
    expect((await (await open(julia.key)).call<Snapshot>('snapshot', {})).settings.theme).toBe('system')
    // Nothing reached the OpenAI and no error was logged with a value in it.
    expect(out).not.toMatch(/api\.openai\.com|postgres:\/\//)
  })
})
