// A person's theme picked in two pages close together (#34): whatever answer of the database comes back late, every
// open page of theirs ends on the theme the database keeps. The pages and the people's methods run in this process
// (PostgresChatPages and servePeople, as src/server/index.ts wires them) over a real PostgreSQL, with one query's
// answer held back until the newer save reaches both pages.
// Needs Docker: runs only with POSTGRES_PROOF=1.
import { randomBytes, randomUUID } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdirSync, mkdtempSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { PostgresPeople } from '../src/core/postgres/people'
import { PostgresChatPages } from '../src/server/postgres-chat'
import { servePeople } from '../src/server/postgres-people'
import type { CoreEvent } from '../src/shared/rpc'
import type { Person } from '../src/shared/types'
import { openPage, type Page } from './helpers/postgres-page'
import { claimRegistry, cleanProof, connection, discardRevocations, ensureRoot, ensureServer, freePort, proofInstallation, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

describe.skipIf(!PROOF)('a theme picked in two pages close together on PostgreSQL', () => {
  let root = ''
  let registries = ''
  let db: ProofInstallation
  let admin: pg.Pool
  let server: Server
  let base = ''
  const pages: Page[] = []
  const people = new Map<string, Person>()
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
        if (key === 'query')
          return async (...args: unknown[]) => {
            const answer = await (target.query as (...a: unknown[]) => Promise<unknown>)(...args)
            const sql = typeof args[0] === 'string' ? args[0] : String((args[0] as { text?: unknown }).text)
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
})
