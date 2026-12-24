// Concurrent changes to roles, invites and preferences through the web server (#34). Hold a database reply while a second
// connection commits, then check what the page sees. Only runs with Docker and POSTGRES_PROOF=1.
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import type { PendingInvite } from '../src/shared/administration'
import type { PeopleAndRoles } from '../src/shared/people-view'
import { oversees } from '../src/shared/people-view'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { PostgresPeople } from '../src/core/postgres/people'
import { PostgresTeams } from '../src/core/postgres/teams'
import { PostgresChatPages } from '../src/server/postgres-chat'
import { servePeople } from '../src/server/postgres-people'
import type { CoreEvent, Snapshot } from '../src/shared/rpc'
import type { Person } from '../src/shared/types'
import { openPage, type Page } from './helpers/postgres-page'
import { claimRegistry, cleanProof, connection, discardRevocations, ensureRoot, ensureServer, freePort, proofInstallation, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

describe.skipIf(!PROOF)('concurrent changes on the PostgreSQL people screen', () => {
  let root = ''
  let registries = ''
  let db: ProofInstallation
  let admin: pg.Pool
  let server: Server
  let base = ''
  const pages: Page[] = []
  const people = new Map<string, Person>()
  let duringRead: (() => Promise<void>) | undefined
  let reading: string[] | undefined
  let holdAfterCommit: (() => Promise<void>) | undefined
  let holdNextPhoto: (() => Promise<void>) | undefined
  let holdNextSave: (() => Promise<void>) | undefined

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-theme-order-')), 'proof')
    mkdirSync(root)
    registries = mkdtempSync(join(tmpdir(), 'pg-theme-order-registry-'))
    const { path, id } = ensureRoot(root)
    db = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(db)
    admin = new pg.Pool(connection(db, 'admin'))
    admin.on('error', () => undefined)
    await migrate(admin, loadMigrations())
    const registry = await claimRegistry(admin, db, registries)
    const pool = new Proxy(admin, {
      get(target, key) {
        if (key === 'connect' && reading) {
          const log = reading
          return async () => {
            const client = await target.connect()
            return new Proxy(client, {
              get(connection, name) {
                if (name !== 'query') return Reflect.get(connection, name, connection)
                return async (query: string | pg.QueryConfig, params?: unknown[]) => {
                  const result = await connection.query(query, params)
                  const sql = typeof query === 'string' ? query : query.text
                  log.push(sql.trim().split(/\s+/)[0]!.toUpperCase())
                  if (holdAfterCommit && /^COMMIT/.test(sql)) {
                    const hold = holdAfterCommit
                    holdAfterCommit = undefined
                    await hold()
                  }
                  if (duringRead && /^\s*SELECT/i.test(sql)) {
                    const change = duringRead
                    duringRead = undefined
                    await change()
                  }
                  return result
                }
              }
            })
          }
        }
        if (key === 'query')
          return async (...args: unknown[]) => {
            const answer = await (target.query as (...a: unknown[]) => Promise<unknown>)(...args)
            const sql = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: unknown }).text)
            if (holdNextPhoto && /^SELECT picture FROM people/.test(sql)) {
              const hold = holdNextPhoto
              holdNextPhoto = undefined
              await hold()
            }
            if (holdNextSave && /^UPDATE people SET prefs.*RETURNING name, prefs/s.test(sql)) {
              const hold = holdNextSave
              holdNextSave = undefined
              await hold()
            }
            return answer
          }
        const value = Reflect.get(target, key) as unknown
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      }
    })
    const chat = new PostgresChatPages(pool, registry, { installation: { name: 'Pomar' }, log: () => undefined })
    servePeople(chat, pool)
    const store = new PostgresPeople(admin)
    const owner = await store.activateOwner('Ana Ficticia', () => undefined)
    if ('error' in owner) throw new Error(owner.error)
    const invite = await store.createInvite(owner.person, { role: 'member' })
    const joined = await store.join(invite.code, 'Bruno Ficticio', Date.now(), { lang: 'pt' })
    if ('error' in joined) throw new Error(joined.error)
    for (const p of [owner.person, joined.person]) people.set(p.id, p)
    // The server's sign-in, in short: whom the header names.
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const who = people.get(String(req.headers['x-person'] ?? ''))
      if (!who || !chat.handles(url.pathname)) return void res.writeHead(401).end()
      chat.handle(req, res, url, who)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }, 300_000)

  afterAll(async () => {
    for (const page of pages) page.close()
    server?.closeAllConnections()
    await new Promise((r) => server?.close(r))
    await admin?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (registries) discardRevocations(registries)
  }, 120_000)

  const member = (): Person => [...people.values()].find((p) => p.role === 'member')!
  const themeOf = (events: CoreEvent[]): string | undefined => events.flatMap((e) => (e.type === 'settings' ? [e.settings.theme] : [])).at(-1)
  const kept = async (id: string): Promise<string> => (await admin.query<{ theme: string }>("SELECT prefs->>'theme' AS theme FROM people WHERE id = $1", [id])).rows[0]!.theme

  it('keeps the shared picture cleared when an older save returns last', async () => {
    const who = { 'x-person': [...people.values()].find(p => p.role === 'owner')!.id }
    const one = await openPage(base, who)
    const two = await openPage(base, who)
    const other = await openPage(base, { 'x-person': member().id })
    pages.push(one, two, other)
    const picture = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    reading = []
    holdAfterCommit = () => gate
    const first = one.call('setWorkspacePicture', { picture })
    try {
      await expect.poll(() => holdAfterCommit).toBeUndefined()
      expect((await other.call<Snapshot>('snapshot')).settings.workspacePicture).toBe(picture)
      await two.call('setWorkspacePicture', {})
    } finally {
      reading = undefined
      holdAfterCommit = undefined
      release()
      await first
    }
    for (const page of [one, two, other]) {
      expect((await page.call<Snapshot>('snapshot')).settings).not.toHaveProperty('workspacePicture')
      expect(page.events().filter(e => e.type === 'workspace_picture')).toEqual([{ type: 'workspace_picture', picture: null }])
    }
  }, 60_000)

  it('does not resend an earlier picture when its read finishes after removal', async () => {
    const who = { 'x-person': member().id }
    const one = await openPage(base, who)
    const two = await openPage(base, who)
    pages.push(one, two)
    const picture = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
    const before = [one, two].map((page) => page.events().length)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    holdNextPhoto = () => gate
    const first = one.call('setMyPicture', { picture })
    try {
      await expect.poll(() => !!holdNextPhoto).toBe(false)
      await two.call('setMyPicture', {})
    } finally {
      release()
      await first
    }
    await Promise.all([one.call('snapshot'), two.call('snapshot')])
    for (const [i, page] of [one, two].entries()) {
      expect(page.events().slice(before[i]).filter((e) => e.type === 'people' || e.type === 'person_picture'))
        .toEqual([{ type: 'person_picture', id: member().id, picture: null }])
    }
  }, 60_000)

  it.each([
    ['dark', 'light'],
    ['system', 'dark']
  ])('keeps both pages on the newest theme when %s returns after %s', async (older, newer) => {
    const who = { 'x-person': member().id }
    const one = await openPage(base, who)
    const two = await openPage(base, who)
    pages.push(one, two)
    const before = [one.events().length, two.events().length]
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    holdNextSave = () => gate
    const first = one.call('setMyTheme', { theme: older })
    try {
      // Prove the first write committed and its answer is still held before starting the second.
      await expect.poll(() => holdNextSave).toBeUndefined()
      expect(await kept(member().id)).toBe(older)
      await two.call('setMyTheme', { theme: newer })
      await expect.poll(() => themeOf(one.events().slice(before[0]))).toBe(newer)
      await expect.poll(() => themeOf(two.events().slice(before[1]))).toBe(newer)
    } finally {
      release()
      await first
    }
    // A reply on each stream follows all settings events sent by these calls.
    await Promise.all([one.call('snapshot'), two.call('snapshot')])
    expect(await kept(member().id)).toBe(newer)
    expect(themeOf(one.events().slice(before[0]))).toBe(newer)
    expect(themeOf(two.events().slice(before[1]))).toBe(newer)
    // Their other preferences stay as they were.
    expect((await admin.query<{ prefs: Record<string, unknown> }>('SELECT prefs FROM people WHERE id = $1', [member().id])).rows[0]!.prefs).toMatchObject({ language: 'pt', onboarding: { done: true } })
    await one.call('setMyTheme', { theme: 'system' })
  }, 60_000)

  it('merges folds from two tabs with a rename and a language change even when the theme reply arrives last', async () => {
    const owner = [...people.values()].find(p => p.role === 'owner')!
    const store = new PostgresPeople(admin)
    const invite = await store.createInvite(owner, { role: 'member' })
    const joined = await store.join(invite.code, 'Pia Ficticia', Date.now(), { lang: 'pt' })
    if ('error' in joined) throw new Error(joined.error)
    const { id } = joined.person
    people.set(id, joined.person)
    const one = await openPage(base, { 'x-person': id })
    const two = await openPage(base, { 'x-person': id })
    pages.push(one, two)
    const latest = (page: Page) => page.events().flatMap(e => e.type === 'settings' ? [e.settings] : []).at(-1)
    const keys = ['section:agents', 'section:channels']
    const expected = { workspaceName: 'Pia Prado', theme: 'dark', language: 'en', onboarding: { done: true } }
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    holdNextSave = () => gate
    const theme = one.call('setMyTheme', { theme: 'dark' })
    try {
      await expect.poll(() => holdNextSave).toBeUndefined()
      expect(await kept(id)).toBe('dark')
      await Promise.all([
        one.call('setMyFold', { key: keys[0], marked: true }),
        two.call('setMyFold', { key: keys[1], marked: true }),
        one.call('setMyLanguage', { language: 'en' }),
        two.call('setMyName', { name: expected.workspaceName })
      ])
      for (const page of [one, two]) {
        await expect.poll(() => latest(page)).toMatchObject(expected)
        await expect.poll(() => latest(page)?.folded?.slice().sort()).toEqual(keys)
      }
    } finally {
      release()
      await theme
    }
    // A snapshot reply on each stream follows even the delayed write's events.
    for (const page of [one, two]) {
      const { settings } = await page.call<Snapshot>('snapshot', {})
      expect(settings).toMatchObject(expected)
      expect(settings.folded?.slice().sort()).toEqual(keys)
      expect(latest(page)).toEqual(settings)
    }
  }, 60_000)

  // Commit a change on another connection after the first SELECT has fixed this request's snapshot.
  async function readAcrossChange<T>(read: () => Promise<T>, selects: number, change: () => Promise<void>): Promise<T> {
    const commands: string[] = []
    reading = commands
    duringRead = change
    try {
      const result = await read()
      expect(duringRead).toBeUndefined()
      expect(commands).toEqual(['BEGIN', ...Array(selects).fill('SELECT'), 'COMMIT'])
      return result
    } finally {
      reading = undefined
      duringRead = undefined
    }
  }

  it.each(['gain', 'loss', 'removal'] as const)('reads one version across a concurrent %s of access', async (change) => {
    const owner = [...people.values()].find((p) => p.role === 'owner')!
    const store = new PostgresPeople(admin)
    const invite = await store.createInvite(owner, { role: 'member' })
    const joined = await store.join(invite.code, `Reader ${change}`)
    if ('error' in joined) throw new Error(joined.error)
    const reader = joined.person
    people.set(reader.id, reader)
    const writer = new PostgresAdministration(admin)
    const { role } = await writer.createRole(owner.id, { name: `Role ${change}`, permissions: ['manage_roles'] })
    const grant = () => writer.changePersonRoles(owner.id, reader.id, { add: [role.id], remove: [] })
    if (change !== 'gain') await grant()

    const page = await openPage(base, { 'x-person': reader.id })
    pages.push(page)
    const view = () => page.call<PeopleAndRoles>('peopleAndRoles')
    const before = await view()
    const ownerDetails = (v: PeopleAndRoles) => v.people.find((p) => p.id === owner.id)?.permissions
    expect(!!ownerDetails(before)).toBe(change !== 'gain')
    expect(before.access).toStrictEqual(await page.call('myAccess'))

    const during = await readAcrossChange(view, 4, async () => {
      if (change === 'gain') await grant()
      if (change === 'removal') await writer.removePerson(owner.id, reader.id)
      if (change === 'loss') {
        await writer.changePersonRoles(owner.id, reader.id, { add: [], remove: [role.id] })
        await writer.createRole(owner.id, { name: 'Later', permissions: ['invite_members'] })
      }
    })
    expect(during).toStrictEqual(before)

    if (change === 'removal') {
      await expect(view()).rejects.toThrow(/permissão|permission/i)
      return
    }
    const after = await view()
    // What the page offers follows `access`: it says the same as the lists, before and after.
    for (const v of [during, after]) {
      expect(oversees(v.access)).toBe(!!ownerDetails(v))
      expect(v.access.roles.map((r) => r.id)).toStrictEqual(v.people.find((p) => p.id === reader.id)?.roles)
    }
    if (change === 'gain') {
      expect(ownerDetails(after)).toContain('manage_roles')
      expect(after.roles.find((r) => r.id === role.id)?.holders).toEqual([reader.id])
    } else {
      expect(ownerDetails(after)).toBeUndefined()
      expect(after.roles).toEqual([])
      expect(after.people.find((p) => p.id === reader.id)?.roles).toEqual([])
    }
  }, 60_000)

  it('lists invites in the same snapshot that allowed the reader to invite', async () => {
    const owner = [...people.values()].find((p) => p.role === 'owner')!
    const reader = member()
    const writer = new PostgresAdministration(admin)
    const { role } = await writer.createRole(owner.id, { name: 'Recruiting', permissions: ['invite_members'] })
    await writer.changePersonRoles(owner.id, reader.id, { add: [role.id], remove: [] })
    // Its team is one the reader manages, so its name comes with it.
    const teams = new PostgresTeams(admin)
    const { team } = await teams.createTeam(owner.id, { name: 'Field' })
    await teams.setManagers(owner.id, team.id, { add: [reader.id], remove: [] })
    const first = await writer.createInvite(owner.id, { role: 'member', teams: [team.id] })
    const page = await openPage(base, { 'x-person': reader.id })
    pages.push(page)
    const list = () => page.call<PendingInvite[]>('openInvites')
    const before = await list()
    expect(before.find((i) => i.id === first.id)?.teams).toStrictEqual(['Field'])

    const during = await readAcrossChange(list, 3, async () => {
      await writer.deleteRole(owner.id, role.id)
      await teams.deleteTeam(owner.id, team.id)
      await writer.revokeInvite(owner.id, first.id)
      await writer.createInvite(owner.id, { role: 'admin' })
    })
    expect(during).toStrictEqual(before)
    await expect(list()).rejects.toThrow(/permissão|permission/i)
  }, 60_000)
})
