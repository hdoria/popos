import { type ChildProcess, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashSecret } from '../src/core/people-rules'
import { loadMigrations } from '../src/core/postgres/migrations'
import { PostgresComputers } from '../src/core/postgres/computers'
import { PostgresPeople } from '../src/core/postgres/people'
import { Runners } from '../src/core/runners/runners'
import { signOut } from '../src/main/sign-out'
import { WIRE } from '../src/runner/wire'
import type { Person } from '../src/shared/types'
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  ensureRoot,
  FIXTURE,
  ensureServer,
  freePort,
  loadProof,
  prepareProof,
  type ProofInstallation,
  proofInstallation,
  startInstallation,
  startServer,
  stopServer
} from './helpers/postgres-proof'
import { nothing, sender } from './helpers/slow-sender'
import type { Sender } from './helpers/slow-sender'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const SERVER = join(REPO, 'src', 'server', 'index.ts')

const url = (installation: ProofInstallation, role: 'admin' | 'app'): string => {
  const c = connection(installation, role)
  return `postgres://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`
}

function dataDir(serverKey = randomBytes(32).toString('base64')): string {
  const dir = mkdtempSync(join(tmpdir(), 'pg-web-'))
  writeFileSync(join(dir, 'server.key'), serverKey, { mode: 0o600 })
  return dir
}

function brandDir(dir: string): string {
  const brand = join(dir, 'brand')
  mkdirSync(brand)
  writeFileSync(join(brand, 'brand.json'), JSON.stringify({ name: 'Acme Works', shortName: 'Acme' }))
  return brand
}

const files = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' })
const sqliteFiles = (dir: string): string[] => files(dir).filter((f) => /\.db(-wal|-shm)?$/.test(f))

interface Started {
  port: number
  output: () => string
  exited: Promise<number | null>
  stop: () => Promise<void>
}

async function serve(dir: string, settings: Record<string, string>, args: string[] = []): Promise<Started> {
  const port = await freePort()
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUCANO_')))
  const child: ChildProcess = spawn('npx', ['-y', 'tsx@4.23.16', SERVER, ...args], {
    cwd: REPO,
    env: { ...env, TUCANO_DATA: dir, TUCANO_HOST: '127.0.0.1', TUCANO_PORT: String(port), ...settings },
    // Its own process group: npx and tsx each start another process, and stopping it stops them all.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let out = ''
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
  child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
  // Once nobody writes to its output any more. On Linux npx goes first, and the server holds the database until it goes too.
  const gone = new Promise<void>((resolve) => {
    child.once('close', () => {
      resolve()
    })
  })
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return
    process.kill(-child.pid!, 'SIGTERM')
    await gone
  }
  return { port, output: () => out, exited, stop }
}

async function outcome(server: Started): Promise<'listening' | number | null> {
  const until = Date.now() + 90_000
  let code: number | null | undefined
  void server.exited.then((c) => (code = c))
  for (;;) {
    if (/Tucano server: http/.test(server.output())) return 'listening'
    if (code !== undefined) return code
    if (Date.now() > until) throw new Error(`The server neither listened nor stopped:\n${server.output()}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

const DAY = 86_400_000
const KEY = /p_[\w-]{43}/
const inFolderCookie = (key: string): string => `tucano-folder=${key}; HttpOnly; SameSite=Lax; Path=/os/; Max-Age=31536000; Secure`
const noRootCookie = (path: string): string => `tucano=; HttpOnly; SameSite=Lax; Path=${path}; Max-Age=0; Secure`
const at = (server: Started, path: string): string => `http://127.0.0.1:${server.port}${path}`
const withKey = (key: string): Record<string, string> => ({ cookie: `tucano=${key}` })
const keyFile = (dir: string): string => join(dir, 'owner.key')

// Who a key signs in as, by the server's own answer.
async function session(server: Started, key: string): Promise<{ status: number; person?: Pick<Person, 'id' | 'name' | 'role'> }> {
  const r = await fetch(at(server, '/session'), { headers: withKey(key) })
  return r.status === 200 ? { status: 200, person: ((await r.json()) as { person: Pick<Person, 'id' | 'name' | 'role'> }).person } : { status: r.status }
}

// A browser behind a proxy with HTTPS, with these cookies.
const open = async (server: Started, path: string, cookie: string): Promise<Response> => {
  const answer = await fetch(at(server, path), { headers: { cookie, 'x-forwarded-proto': 'https' } })
  return answer
}
const opens = async (server: Started, cookie: string): Promise<number> => {
  const { status } = await open(server, '/session', cookie)
  return status
}

// The answer a removed person's browser gets: the no-access page, never the unauthorized text. It may run the script
// that empties the tab and forgets the address asked for (src/server/forget-texts.ts).
async function signedOut(r: Response): Promise<boolean> {
  return r.status === 401 && /text\/html/.test(r.headers.get('content-type') ?? '') && /script-src 'sha256-/u.test(r.headers.get('content-security-policy') ?? '')
}

describe.skipIf(!PROOF)('the web server on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let empty: ProofInstallation
  // Where the prepared installations keep their revocation registries, and where the empty one starts its own:
  // each server is pointed at its installation's, as the data directories here are new for each start.
  let registries = ''
  let emptyRegistry = ''
  const running: Started[] = []

  const settingsOf = (installation: ProofInstallation, on = installation): Record<string, string> => ({
    TUCANO_DATABASE_URL: url(on, 'app'),
    TUCANO_DATABASE_MIGRATION_URL: url(on, 'admin'),
    TUCANO_INSTALLATION_ID: installation.identity.id,
    TUCANO_INSTALLATION_NAME: installation.identity.name,
    TUCANO_REVOCATIONS: registries
  })
  const emptySettings = (): Record<string, string> => ({ TUCANO_DATABASE_URL: url(empty, 'admin'), TUCANO_INSTALLATION_ID: empty.identity.id, TUCANO_REVOCATIONS: emptyRegistry })

  const start = async (dir: string, settings: Record<string, string>): Promise<{ server: Started; result: 'listening' | number | null }> => {
    const server = await serve(dir, settings)
    running.push(server)
    return { server, result: await outcome(server) }
  }

  // A command of the server's (owner, pair, link): its exit code and everything it printed.
  const run = async (dir: string, settings: Record<string, string>, args: string[]): Promise<{ code: number | null; out: string }> => {
    const child = await serve(dir, settings, args)
    running.push(child)
    let timer: NodeJS.Timeout | undefined
    const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(`${args.join(' ')} did not finish:\n${child.output()}`)), 120_000)))
    try {
      return { code: await Promise.race([child.exited, late]), out: child.output() }
    } finally {
      clearTimeout(timer)
    }
  }
  const listening = async (dir: string, settings: Record<string, string>): Promise<Started> => {
    const { server, result } = await start(dir, settings)
    expect(result, server.output()).toBe('listening')
    return server
  }

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-web-proof-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    registries = defaultRevocations(root)
    emptyRegistry = mkdtempSync(join(tmpdir(), 'pg-web-registry-'))
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    const { path, id } = ensureRoot(root)
    empty = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(empty)
  }, 300_000)

  afterAll(async () => {
    for (const server of running) await server.stop()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
    if (emptyRegistry) discardRevocations(emptyRegistry)
  }, 120_000)

  it('starts on its own database without a SQLite file or a token, asks for a key, and starts again', async () => {
    const dir = dataDir(alpha.secrets.serverKey)
    for (const round of ['first start', 'restart']) {
      const { server, result } = await start(dir, settingsOf(alpha))
      expect(result, `${round}:\n${server.output()}`).toBe('listening')
      // The listening URL and the database identity can arrive in separate stdout chunks.
      await expect.poll(server.output).toContain(`installation ${alpha.identity.id}`)
      // The sign-in page is reachable before any browser has paired.
      const page = await fetch(`http://127.0.0.1:${server.port}/`)
      expect(page.status).toBe(401)
      const rpc = await fetch(`http://127.0.0.1:${server.port}/rpc?c=x`, { method: 'POST', body: '{}' })
      expect(rpc.status).toBe(401)
      await server.stop()
      expect(sqliteFiles(dir)).toEqual([])
      expect(files(dir), 'no server token on PostgreSQL').not.toContain('server-token')
      // What a subscription's program could do to it, as the same user (docs/adr/0012): it opens them again.
      if (round === 'first start') {
        for (const mine of [join(dir, 'server.key'), dir, registries]) {
          chmodSync(mine, 0)
        }
      }
    }
  }, 240_000)

  it('migrates an empty database and claims it for this installation and its server key', async () => {
    const admin = new pg.Pool(connection(empty, 'admin'))
    try {
      const { server, result } = await start(dataDir(empty.secrets.serverKey), emptySettings())
      expect(result, server.output()).toBe('listening')
      await server.stop()
      const versions = (await admin.query<{ version: number }>('SELECT version FROM meta.schema_migrations ORDER BY version')).rows.map((r) => r.version)
      expect(versions).toEqual(loadMigrations().map((m) => m.version))
      expect((await admin.query('SELECT id, key_fingerprint FROM meta.installation')).rows).toEqual([{ id: empty.identity.id, key_fingerprint: empty.identity.keyFingerprint }])

      const other = dataDir()
      const again = await start(other, emptySettings())
      expect(again.result).toBe(1)
      expect(again.server.output()).toMatch(/set up with another server key/)
      expect(sqliteFiles(other)).toEqual([])
    } finally {
      await admin.end()
    }
  }, 240_000)

  it('refuses a database newer than its code', async () => {
    const admin = new pg.Pool(connection(empty, 'admin'))
    try {
      await admin.query(`INSERT INTO meta.schema_migrations (version, name, checksum) VALUES (9999, 'from_the_future', 'x')`)
      const dir = dataDir(empty.secrets.serverKey)
      const { server, result } = await start(dir, emptySettings())
      expect(result).toBe(1)
      expect(server.output()).toMatch(/migration 9999, which this code does not have/)
      expect(sqliteFiles(dir)).toEqual([])
    } finally {
      await admin.query('DELETE FROM meta.schema_migrations WHERE version = 9999')
      await admin.end()
    }
  }, 240_000)

  it("refuses another installation's database before migrating it", async () => {
    const admin = new pg.Pool(connection(beta, 'admin'))
    const versions = async (): Promise<number[]> => (await admin.query<{ version: number }>('SELECT version FROM meta.schema_migrations ORDER BY version')).rows.map((r) => r.version)
    const latest = (await admin.query<{ version: number; name: string; checksum: string }>('SELECT version, name, checksum FROM meta.schema_migrations ORDER BY version DESC LIMIT 1')).rows[0]!
    await admin.query('DELETE FROM meta.schema_migrations WHERE version = $1', [latest.version])
    try {
      const behind = await versions()
      const dir = dataDir(alpha.secrets.serverKey)
      const { server, result } = await start(dir, settingsOf(alpha, beta))
      expect(result).toBe(1)
      expect(server.output()).toMatch(new RegExp(`belongs to installation ${beta.identity.id}`))
      expect(await versions(), 'no migration ran on the other installation').toEqual(behind)
      expect(sqliteFiles(dir)).toEqual([])
    } finally {
      await admin.query('INSERT INTO meta.schema_migrations (version, name, checksum) VALUES ($1, $2, $3) ON CONFLICT (version) DO NOTHING', [latest.version, latest.name, latest.checksum])
      await admin.end()
    }
  }, 240_000)

  it('refuses to start while its database is down', async () => {
    const dir = dataDir(alpha.secrets.serverKey)
    await stopServer(alpha)
    try {
      const { server, result } = await start(dir, settingsOf(alpha))
      expect(result).toBe(1)
      expect(server.output()).toMatch(/Cannot connect to PostgreSQL at 127\.0\.0\.1:\d+/)
      expect(server.output()).not.toContain(alpha.secrets.appPassword)
      expect(server.output()).not.toContain(alpha.secrets.adminPassword)
      expect(sqliteFiles(dir)).toEqual([])
    } finally {
      await startServer(alpha)
    }
  }, 240_000)

  it('refuses a confirmed SQLite restore in its data directory and leaves it there', async () => {
    const dir = dataDir(alpha.secrets.serverKey)
    mkdirSync(join(dir, 'restore'))
    writeFileSync(join(dir, 'restore', 'ready.json'), JSON.stringify({ id: randomUUID() }))
    const { server, result } = await start(dir, settingsOf(alpha))
    expect(result).toBe(1)
    expect(server.output()).toMatch(/confirmed restore is waiting/)
    expect(files(dir).sort()).toEqual(['restore', join('restore', 'ready.json'), 'server.key'].sort())
  }, 240_000)

  it('refuses to start without its URL, there being no SQLite to start on, and writes nothing', async () => {
    for (const [settings, said] of [
      [{}, /TUCANO_DATABASE_URL is not set: the server keeps its installation in PostgreSQL only/],
      [{ TUCANO_INSTALLATION_ID: alpha.identity.id }, /without TUCANO_DATABASE_URL/]
    ] as const) {
      const dir = dataDir()
      const { server, result } = await start(dir, settings)
      expect(result).toBe(1)
      expect(server.output()).toMatch(said)
      expect(files(dir)).toEqual(['server.key'])
    }
  }, 240_000)
  it('activates the first owner of an empty installation once, with the key only in a file of its own', async () => {
    const settings = { ...emptySettings(), TUCANO_LOCALE: 'en' }
    const admin = new pg.Pool(connection(empty, 'admin'))
    const keys = async (): Promise<{ hash: string; person_id: string }[]> => (await admin.query<{ hash: string; person_id: string }>('SELECT hash, person_id FROM person_keys')).rows
    try {
      // Two operators at once, each with the installation's key: one owner, never two.
      const dirs = [dataDir(empty.secrets.serverKey), dataDir(empty.secrets.serverKey)] as const
      const names = ['Ana Ficticia', 'Bruno Ficticio'] as const
      const runs = await Promise.all([run(dirs[0], settings, ['owner', names[0]]), run(dirs[1], settings, ['owner', names[1]])])
      expect(runs.map((r) => r.code).sort(), runs.map((r) => r.out).join('\n---\n')).toEqual([0, 1])
      const won = runs[0].code === 0 ? 0 : 1
      const [dir, lost] = won === 0 ? dirs : [dirs[1], dirs[0]]
      expect(runs[won === 0 ? 1 : 0].out).toMatch(/already has people/)
      expect(existsSync(keyFile(lost))).toBe(false)
      for (const r of runs) expect(r.out, 'no key on the screen').not.toMatch(KEY)

      if (process.platform !== 'win32') expect(statSync(keyFile(dir)).mode & 0o777).toBe(0o600)
      const key = readFileSync(keyFile(dir), 'utf8').trim()
      expect(key).toMatch(new RegExp(`^${KEY.source}$`))
      const people = (await admin.query<{ id: string; name: string; role: string; removed: boolean }>('SELECT id, name, role, removed_at IS NOT NULL AS removed FROM people')).rows
      expect(people).toEqual([{ id: expect.any(String), name: names[won], role: 'owner', removed: false }])
      const ownerId = people[0]!.id
      expect(await keys()).toEqual([{ hash: hashSecret(key), person_id: ownerId }])
      expect(files(dir)).not.toContain('server-token')

      // Again, from a data directory without the file: refused, and nothing is written.
      const again = await run(lost, settings, ['owner', 'Carla Ficticia'])
      expect(again.code).toBe(1)
      expect(again.out).toMatch(/already has people/)
      expect(existsSync(keyFile(lost))).toBe(false)
      expect(await keys()).toHaveLength(1)

      // Reproduce the previous sign-in release: an activated owner with a valid key and no conversations.
      const channels = async () => (await admin.query('SELECT id, kind, name, closed, created_by FROM conversations')).rows
      expect(await channels()).toEqual([expect.objectContaining({ kind: 'channel', name: 'general', created_by: ownerId })])
      await admin.query('DELETE FROM conversations WHERE created_by = $1', [ownerId])
      expect(await channels()).toEqual([])
      let general: string | undefined
      for (const round of ['first start', 'restart']) {
        const server = await listening(dir, settings)
        expect(await session(server, key), round).toEqual({ status: 200, person: { id: ownerId, name: names[won], role: 'owner' } })
        const rooms = await channels()
        expect(rooms, round).toEqual([{ id: general ?? expect.any(String), kind: 'channel', name: 'general', closed: false, created_by: ownerId }])
        general = rooms[0]!.id
        await server.stop()
      }
      expect(readFileSync(keyFile(dir), 'utf8').trim()).toBe(key)
      expect(await keys()).toHaveLength(1)

      // Another server key is another installation: refused before anything is written.
      const other = dataDir()
      const foreign = await run(other, settings, ['owner', 'Davi Ficticio'])
      expect(foreign.code).toBe(1)
      expect(foreign.out).toMatch(/another server key/)
      expect(existsSync(keyFile(other))).toBe(false)

      // A removed owner is not replaced, and their key is signed out.
      await admin.query('UPDATE people SET removed_at = $1', [Date.now()])
      const fresh = dataDir(empty.secrets.serverKey)
      const replaced = await run(fresh, settings, ['owner', 'Eva Ficticia'])
      expect(replaced.code).toBe(1)
      expect(existsSync(keyFile(fresh))).toBe(false)
      expect((await admin.query("SELECT count(*)::int AS n FROM people WHERE role = 'owner'")).rows[0]).toEqual({ n: 1 })
      const server = await listening(dir, settings)
      expect(await signedOut(await fetch(at(server, '/'), { headers: withKey(key) }))).toBe(true)
      expect((await session(server, key)).status).toBe(401)
      await server.stop()
    } finally {
      await admin.end()
    }
  }, 600_000)

  it('signs no one in by the server token, and pairs a browser for the owner person', async () => {
    const dir = dataDir(alpha.secrets.serverKey)
    const link = await run(dir, settingsOf(alpha), ['link'])
    expect(link.code).toBe(1)
    expect(link.out).toMatch(/server token/)
    expect(link.out).not.toMatch(/token=/)

    // The upstream hosted sign-in cannot issue a PostgreSQL device. Never silently
    // accept an operator's request to enable it or persist an owner email.
    const email = await run(dir, settingsOf(alpha), ['email', 'owner@example.org'])
    const hosted = await run(dir, { ...settingsOf(alpha), TUCANO_ACCOUNT: 'on' }, [])
    for (const result of [email, hosted]) {
      expect(result.code).toBe(1)
      expect(result.out).toContain('Hosted Tucano account sign-in is unavailable')
      expect(result.out).not.toContain('owner@example.org')
    }
    expect(existsSync(join(dir, 'owner-email'))).toBe(false)
    const chosen = await start(dataDir(alpha.secrets.serverKey), { ...settingsOf(alpha), TUCANO_TOKEN: 'a-token-chosen-by-the-operator' })
    expect(chosen.result).toBe(1)
    expect(chosen.server.output()).toMatch(/TUCANO_TOKEN/)
    // The installation has its owner: another is never activated over them.
    const owner = await run(dir, settingsOf(alpha), ['owner', 'Intrusa Ficticia'])
    expect(owner.code).toBe(1)
    expect(owner.out).toMatch(/already has people/)
    expect(existsSync(keyFile(dir))).toBe(false)

    const server = await listening(dir, { ...settingsOf(alpha), BRAND_DIR: brandDir(dir) })
    const brand = await fetch(at(server, '/brand.json'))
    expect(brand.status).toBe(200)
    expect(await brand.json()).toMatchObject({ name: 'Acme Works', custom: true })
    const manifest = await fetch(at(server, '/manifest.webmanifest'))
    expect(manifest.status).toBe(200)
    expect(await manifest.json()).toMatchObject({ name: 'Acme Works', short_name: 'Acme' })
    const landing = await fetch(at(server, '/'))
    expect(landing.status).toBe(401)
    const help = await landing.text()
    expect(help).toContain('Acme Works')
    expect(help).toContain('server.js pair')
    expect(help).not.toContain('server.js link')
    for (const offered of ['/?token=anything', `/?token=${randomBytes(24).toString('base64url')}`]) {
      const r = await fetch(at(server, offered), { redirect: 'manual' })
      expect(r.status, offered).toBe(401)
      expect(r.headers.get('set-cookie')).toBeNull()
    }
    expect((await session(server, `p_${'A'.repeat(43)}`)).status).toBe(401)

    // `pair` on the server: a one-time link that signs a new browser in as the owner person.
    const pair = await run(dir, { ...settingsOf(alpha), TUCANO_URL: 'https://ana.example.com' }, ['pair'])
    expect(pair.code).toBe(0)
    const code = /\?code=([\w-]+)/.exec(pair.out)?.[1] ?? ''
    // The same code on every line: this app's link, the browser's, and the one the phones' app reads (Pairing.ts and
    // Pairing.swift take `tucano`, `https` and loopback `http`, never this app's scheme).
    const query = `url=https%3A%2F%2Fana.example.com&code=${code}`
    expect(pair.out.trim().split('\n').slice(1)).toStrictEqual([`popos://connect?${query}`, `https://ana.example.com/?code=${code}`, `On a phone, in the Tucano app: tucano://connect?${query}`])
    const peek = await fetch(at(server, `/?code=${code}`))
    expect(peek.status).toBe(200)
    const pairing = await peek.text()
    expect(pairing).toContain('Owner of Alpha')
    expect(pairing).toContain('Acme Works')
    const paired = await fetch(at(server, '/pair'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Test laptop', platform: 'web' }) })
    expect(paired.status).toBe(200)
    const { key } = (await paired.json()) as { key: string }
    expect(await session(server, key)).toEqual({ status: 200, person: { id: FIXTURE.owner, name: 'Owner of Alpha', role: 'owner' } })
    const twice = await fetch(at(server, '/pair'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) })
    expect(twice.status).toBe(410)

    // From a signed-in page: a code for that same person, spent by a browser's form and kept in a cookie.
    const made = await fetch(at(server, '/pair/new'), { method: 'POST', headers: withKey(key) })
    expect(made.status).toBe(200)
    const again = ((await made.json()) as { code: string }).code
    const form = await fetch(at(server, '/pair'), {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: at(server, ''), 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_0) Chrome/130.0' },
      body: new URLSearchParams({ code: again }).toString()
    })
    expect(form.status).toBe(302)
    expect(form.headers.get('x-content-type-options')).toBe('nosniff')
    const cookie = form.headers.get('set-cookie') ?? ''
    expect(cookie).toMatch(new RegExp(`^tucano=${KEY.source}; HttpOnly; SameSite=Lax; Path=/; Max-Age=31536000$`))
    const browser = /^tucano=([^;]+)/.exec(cookie)![1]!
    expect((await session(server, browser)).person).toMatchObject({ id: FIXTURE.owner, role: 'owner' })

    // Signed in: the app's page and the chat (test/postgres-web-chat.test.ts); what doesn't run on PostgreSQL yet
    // says so, and another site's page gets nothing.
    const app = await fetch(at(server, '/'), { headers: withKey(browser) })
    expect(app.status).toBe(200)
    const page = await app.text()
    // The bridge the page runs on, by its content and never kept: a page on an older one loses what the app added.
    const bridge = /<script src="\.(?<path>\/tucano-web\.js\?v=[0-9a-f]{16})"><\/script>/u.exec(page)?.groups?.path
    expect(bridge).toBeDefined()
    const served = await fetch(at(server, bridge!), { headers: withKey(browser) })
    expect(served.status).toBe(200)
    expect(served.headers.get('cache-control')).toBe('private, no-cache')
    expect(bridge).toContain(createHash('sha256').update(await served.text()).digest('hex').slice(0, 16))
    // What opens the page again when the network loses the rest: beside the page, whatever its folder, and kept by the browser.
    const reopens = /<script src="\.(?<path>\/lost-app\.js\?v=[0-9a-f]{16})"><\/script>/u.exec(page)?.groups?.path
    expect(reopens).toBeDefined()
    const kept = await fetch(at(server, reopens!), { headers: withKey(browser) })
    expect(kept.status).toBe(200)
    expect(kept.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(reopens).toContain(createHash('sha256').update(await kept.text()).digest('hex').slice(0, 16))
    expect(page).toContain('<title>Acme Works</title>')
    expect(page).toContain('id="brand-data"')
    expect(page).toContain('"name":"Acme Works"')
    expect((await fetch(at(server, '/rpc?c=x'), { method: 'POST', headers: withKey(browser), body: '{}' })).status).toBe(410)
    const line = new AbortController()
    const events = await fetch(at(server, '/events'), { headers: withKey(browser), signal: line.signal })
    expect(events.status).toBe(200)
    expect(events.headers.get('content-type')).toBe('text/event-stream')
    expect(events.headers.get('connection')).toBe('close')
    line.abort()
    // File routes require a session and reveal nothing about an unknown id.
    const NONE = '00000000-0000-0000-0000-000000000000'
    for (const kind of ['artifact', 'doc']) {
      const file = at(server, `/${kind}/${NONE}/x`)
      expect((await fetch(file)).status).toBe(401)
      expect((await fetch(file, { headers: withKey(browser) })).status).toBe(404)
    }
    // What needs the desktop's core is not served, signed in or not.
    for (const path of ['/folders', '/upload', `/app/${NONE}/`, '/local/x', '/node/link', '/preview/5173/', '/mcp', '/oauth/callback?state=x', '/whatsapp/webhook', `/hook/${NONE}`]) {
      for (const headers of [withKey(browser), {}]) {
        const r = await fetch(at(server, path), { method: path === '/upload' || path === '/mcp' ? 'POST' : 'GET', headers, ...(path === '/mcp' ? { body: '{}' } : {}) })
        expect(r.status, path).toBe(503)
        expect(await r.text(), path).toMatch(/PostgreSQL/)
      }
    }
    expect((await fetch(at(server, '/session'), { headers: { ...withKey(browser), origin: 'https://elsewhere.example' } })).status).toBe(403)
    expect((await fetch(at(server, '/pair/new'), { method: 'POST', headers: { ...withKey(browser), origin: 'https://elsewhere.example' } })).status).toBe(403)

    // Signing out, as the desktop app does when its person forgets this server: the key it came with and no other,
    // also when it asks again.
    const elsewhere = await fetch(at(server, '/sign-out'), { method: 'POST', headers: { ...withKey(key), origin: 'https://elsewhere.example' } })
    expect(elsewhere.status).toBe(403)
    const opened = await fetch(at(server, '/sign-out'), { headers: withKey(key) })
    expect(opened.status).toBe(405)
    await expect(session(server, key)).resolves.toMatchObject({ status: 200 })
    await expect(signOut(at(server, ''), key)).resolves.toBeTruthy()
    await expect(session(server, key)).resolves.toStrictEqual({ status: 401 })
    await expect(signOut(at(server, ''), key)).resolves.toBeTruthy()
    await expect(session(server, browser)).resolves.toMatchObject({ status: 200 })
    await server.stop()
  }, 600_000)

  it('lets one person in per invite, refuses late, revoked and foreign invites, and keeps each role after a restart', async () => {
    const pool = await startInstallation(alpha)
    const betaPool = await startInstallation(beta)
    const admin = new pg.Pool(connection(alpha, 'admin'))
    const servers: Started[] = []
    try {
      const people = new PostgresPeople(pool)
      const betaPeople = new PostgresPeople(betaPool)
      const owner = (await people.person(FIXTURE.owner))!
      const member = await people.createInvite(owner, { role: 'member' })
      const adminInvite = await people.createInvite(owner, { role: 'admin' })
      const late = await people.createInvite(owner, { role: 'member' }, Date.now() - 8 * DAY)
      const revoked = await people.createInvite(owner, { role: 'member' })
      await people.revokeInvite(owner, hashSecret(revoked.code))
      const foreign = await betaPeople.createInvite((await betaPeople.person(FIXTURE.owner))!, { role: 'member' })

      const dir = dataDir(alpha.secrets.serverKey)
      let server = await listening(dir, { ...settingsOf(alpha), BRAND_DIR: brandDir(dir) })
      const info = await fetch(at(server, `/?invite=${member.code}`), { headers: { accept: 'application/json' } })
      expect(info.status).toBe(200)
      expect(await info.json()).toMatchObject({ owner: 'Owner of Alpha', by: 'Owner of Alpha', role: 'member' })
      // An app that says its language reads what they join as, in the page's words. An older one reads what it knows.
      const asks = async (query: string): Promise<unknown> => {
        const answer = await fetch(at(server, `/?invite=${query}`), { headers: { accept: 'application/json' } })
        return await answer.json()
      }
      await expect(asks(member.code)).resolves.not.toHaveProperty('joinsAs')
      await expect(asks(`${member.code}&lang=en`)).resolves.toHaveProperty('joinsAs', expect.stringMatching(/^You join as a Member/u))
      await expect(asks('nothing&lang=en')).resolves.toStrictEqual({ owner: 'Owner of Alpha' })
      const html = await fetch(at(server, `/?invite=${member.code}`))
      expect(html.status).toBe(200)
      expect(html.headers.get('x-frame-options')).toBe('DENY')
      expect(await html.text()).toContain('Acme Works')

      // Two joins at once by the same invite: one person comes in.
      const join = (code: string, name: string): Promise<Response> =>
        fetch(at(server, '/join'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name, lang: 'en' }) })
      const both = await Promise.all([join(member.code, 'Carla Teste'), join(member.code, 'Davi Teste')])
      expect(both.map((r) => r.status).sort()).toEqual([200, 400])
      const answers = (await Promise.all(both.map((r) => r.json()))) as { key?: string; error?: string }[]
      const memberKey = answers.find((a) => a.key)!.key!
      expect(answers.find((a) => a.error)!.error).toMatch(/no longer valid/)
      const joined = (await admin.query<{ id: string; name: string }>("SELECT id, name FROM people WHERE name IN ('Carla Teste', 'Davi Teste')")).rows
      expect(joined).toHaveLength(1)
      expect((await admin.query('SELECT used_by FROM invites WHERE hash = $1', [hashSecret(member.code)])).rows).toEqual([{ used_by: joined[0]!.id }])
      expect(await session(server, memberKey)).toEqual({ status: 200, person: { id: joined[0]!.id, name: joined[0]!.name, role: 'member' } })

      // The invite page's form, in a browser: the key goes in a cookie.
      const form = await fetch(at(server, '/join'), {
        method: 'POST',
        redirect: 'manual',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: at(server, '') },
        body: new URLSearchParams({ code: adminInvite.code, name: 'Elisa Teste', about: '', lang: 'en' }).toString()
      })
      expect(form.status).toBe(302)
      expect(form.headers.get('set-cookie')).toMatch(/; HttpOnly; SameSite=Lax; Path=\//)
      const adminKey = new RegExp(`^tucano=(${KEY.source});`).exec(form.headers.get('set-cookie') ?? '')![1]!
      expect((await session(server, adminKey)).person?.role).toBe('admin')

      // Late, taken back, another installation's, or spent: no page and no one in.
      for (const [label, code] of [['late', late.code], ['revoked', revoked.code], ['foreign', foreign.code], ['spent', member.code]] as const) {
        expect((await fetch(at(server, `/?invite=${code}`))).status, label).toBe(410)
        const refused = await join(code, `Fulano ${label}`)
        expect(refused.status, label).toBe(400)
        expect(((await refused.json()) as { key?: string }).key, label).toBeUndefined()
      }
      expect((await admin.query("SELECT count(*)::int AS n FROM people WHERE name LIKE 'Fulano %'")).rows[0]).toEqual({ n: 0 })
      expect((await betaPool.query('SELECT used_at FROM invites WHERE hash = $1', [hashSecret(foreign.code)])).rows).toEqual([{ used_at: null }])

      // A role changed under a signed-in key counts on its next request: the server remembers no one.
      await admin.query("UPDATE people SET role = 'admin' WHERE id = $1", [joined[0]!.id])
      expect((await session(server, memberKey)).person?.role).toBe('admin')
      await admin.query("UPDATE people SET role = 'member' WHERE id = $1", [joined[0]!.id])
      expect((await session(server, memberKey)).person?.role).toBe('member')

      // Restarted: each key signs in again with the same role.
      await server.stop()
      server = await listening(dir, settingsOf(alpha))
      expect((await session(server, memberKey)).person?.role).toBe('member')
      expect((await session(server, adminKey)).person?.role).toBe('admin')

      // Alpha's key on beta's server opens nothing, and isn't taken for someone removed there.
      const betaServer = await listening(dataDir(beta.secrets.serverKey), settingsOf(beta))
      servers.push(betaServer)
      const there = await fetch(at(betaServer, '/session'), { headers: withKey(memberKey) })
      expect(there.status).toBe(401)
      expect(await signedOut(there)).toBe(false)

      // Removed: the key gets the removed answer and opens no page, here or for a new device.
      await admin.query('UPDATE people SET removed_at = $2 WHERE id = $1', [joined[0]!.id, Date.now()])
      expect(await signedOut(await fetch(at(server, '/'), { headers: withKey(memberKey) }))).toBe(true)
      expect((await session(server, memberKey)).status).toBe(401)
      expect((await fetch(at(server, '/pair/new'), { method: 'POST', headers: withKey(memberKey) })).status).toBe(401)
      expect((await session(server, adminKey)).person?.role).toBe('admin')
      servers.push(server)
    } finally {
      for (const s of servers) await s.stop()
      await Promise.all([pool.end(), betaPool.end(), admin.end()])
    }
  }, 600_000)

  // The other forms sent before signing in are in test/entry-too-large.test.ts, without a database.
  it('says at once that an invite form is too big, and cuts one that goes on', async () => {
    const server = await listening(dataDir(alpha.secrets.serverKey), settingsOf(alpha))
    const max = 16 * 1024
    const sending = async (length: number): Promise<Sender> => await sender(server.port, length, '/join', { 'content-type': 'application/json' })

    // As big as it takes: read, and with no name in it.
    const full = await fetch(at(server, '/join'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: nothing(max) })
    expect(full.status).toBe(400)
    await expect(full.json()).resolves.toHaveProperty('error', expect.stringMatching(/./u))

    const { answered, ended, socket } = await sending(128 * 1024)
    socket.write(nothing(max + 1))
    const heard = await answered()
    expect(heard).toMatch(/^HTTP\/1\.1 413 /u)
    expect(heard).toMatch(/^connection: close\r$/imu)
    expect(socket.closed).toBeFalsy()
    socket.write(nothing(128 * 1024 - max - 1))
    await expect(ended()).resolves.toBe('')

    // More than that is what the system itself holds of a connection.
    const { flood } = await sending(1024 * 1024 * 1024)
    await expect(flood()).resolves.toBeLessThan(32 * 1024 * 1024)
    await server.stop()
  }, 300_000)

  // How little, and for how long, is in test/early-answer.test.ts, without a database.
  it('reads little more of what it answered already, and hears out whoever showed a key', async () => {
    const dir = dataDir(alpha.secrets.serverKey)
    const server = await listening(dir, settingsOf(alpha))
    const MB = 1024 * 1024
    const nobody = await sender(server.port, 64 * MB, '/session')
    await expect(nobody.answered()).resolves.toMatch(/^HTTP\/1\.1 401 /u)
    // More than that is what the system itself holds of a connection.
    await expect(nobody.flood()).resolves.toBeLessThan(32 * MB)

    const pair = await run(dir, settingsOf(alpha), ['pair'])
    const code = /\?code=(?<code>[\w-]+)/u.exec(pair.out)?.groups?.code
    const paired = await fetch(at(server, '/pair'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Sending browser', platform: 'web' }) })
    const [mine = ''] = KEY.exec(await paired.text()) ?? []
    const { person } = await session(server, mine)
    const admin = new Pool({ connectionString: url(alpha, 'admin') })
    const computers = new PostgresComputers(admin, { runners: new Runners(), server: at(server, '/') })
    const { key } = await computers.add(person?.id ?? '', 'Sending computer')
    await admin.end()

    // More than a computer may say when it asks, and still sending: refused, and the server goes on.
    const long = await sender(server.port, MB, '/runner/next', { authorization: `Bearer ${key}`, [WIRE.who]: 'mine' })
    long.socket.write(nothing(100_000))
    await expect(long.answered()).resolves.toMatch(/^HTTP\/1\.1 400 /u)

    // A page whose line is gone, and an agents' computer whose job is: each sends a file, hears so and goes on.
    const page = await sender(server.port, MB, '/rpc?c=gone', withKey(mine))
    await expect(page.answered()).resolves.toMatch(/^HTTP\/1\.1 410 /u)
    const computer = await sender(server.port, MB, '/runner/answer?job=gone', { authorization: `Bearer ${key}`, [WIRE.who]: 'mine' })
    await expect(computer.answered()).resolves.toMatch(/^HTTP\/1\.1 404 /u)
    const goesOn = async ({ heard, socket }: Sender): Promise<void> => {
      socket.write(Buffer.alloc(MB))
      socket.write('GET /session HTTP/1.1\r\nhost: x\r\n\r\n')
      await expect.poll(heard).toMatch(/HTTP\/1\.1 401 /u)
    }
    await Promise.all([goesOn(page), goesOn(computer)])
    // Left open, they would hold it past this test, and the next one couldn't start.
    for (const { socket } of [long, page, computer]) {
      socket.destroy()
    }
    await server.stop()
  }, 300_000)

  it('moved into a folder of its address, changes the key of a browser that is in, without signing it out', async () => {
    const dir = dataDir(alpha.secrets.serverKey)
    // At the root nothing is changed.
    const atRoot = await listening(dir, settingsOf(alpha))
    const pair = await run(dir, settingsOf(alpha), ['pair'])
    const code = /\?code=(?<code>[\w-]+)/u.exec(pair.out)?.groups?.code
    const paired = await fetch(at(atRoot, '/pair'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Moving browser', platform: 'web' }) })
    const [old = ''] = KEY.exec(await paired.text()) ?? []
    expect(old).not.toBe('')
    const before = await open(atRoot, '/', `tucano=${old}`)
    expect(before.status).toBe(200)
    expect(before.headers.get('set-cookie')).toBeNull()
    await atRoot.stop()

    const server = await listening(dir, { ...settingsOf(alpha), TUCANO_URL: 'https://acme.example/os' })
    const page = await open(server, '/', `tucano=${old}`)
    expect(page.status).toBe(200)
    expect(page.headers.get('cache-control')).toBe('no-store')
    expect(page.headers.getSetCookie()).toStrictEqual([`tucano-moving=${old}; HttpOnly; SameSite=Lax; Path=/os/; Max-Age=31536000; Secure`, noRootCookie('/os/')])

    // It still comes under the root's name, so it is there: the browser gets a new one, and both open for now.
    const bridge = await open(server, '/tucano-web.js', `tucano-moving=${old}; tucano=${old}`)
    expect(bridge.status).toBe(200)
    const [passed, given = ''] = bridge.headers.getSetCookie()
    expect(passed).toBe('tucano-moving=; HttpOnly; SameSite=Lax; Path=/os/; Max-Age=0; Secure')
    const [key = ''] = KEY.exec(given) ?? []
    expect(given).toBe(inFolderCookie(key))
    expect(key).not.toBe(old)
    const inFolder = `tucano-folder=${key}`
    await expect(opens(server, `tucano=${old}`)).resolves.toBe(200)
    await expect(opens(server, inFolder)).resolves.toBe(200)

    const line = new AbortController()
    const events = await fetch(at(server, '/events'), { headers: { cookie: `${inFolder}; tucano=${old}`, 'x-forwarded-proto': 'https' }, signal: line.signal })
    expect(events.status).toBe(200)
    expect(events.headers.get('content-type')).toBe('text/event-stream')
    expect(events.headers.getSetCookie()).toStrictEqual([noRootCookie('/os/'), noRootCookie('/')])
    line.abort()
    await expect(opens(server, `tucano=${old}`)).resolves.toBe(401)
    await expect(opens(server, inFolder)).resolves.toBe(200)
    const again = await open(server, '/', inFolder)
    expect(again.headers.get('set-cookie')).toBeNull()
    expect(again.headers.get('cache-control')).toBe('no-cache')
    await server.stop()

    // A folder without https:// is no root: the server says so and doesn't start.
    const refused = await start(dir, { ...settingsOf(alpha), TUCANO_URL: 'acme.example/os' })
    expect(refused.result).toBe(1)
    expect(refused.server.output()).toContain('TUCANO_URL: acme.example/os has a folder')
  }, 300_000)

  it('stops on database loss and accepts the same device after a supervised restart', async () => {
    const admin = new pg.Pool(connection(alpha, 'admin'))
    admin.on('error', () => undefined)
    const key = `p_${randomBytes(32).toString('base64url')}`
    await admin.query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), FIXTURE.member, 'test', Date.now()])
    const dir = dataDir(alpha.secrets.serverKey)
    let server = await listening(dir, settingsOf(alpha))
    const ready = async () => (await fetch(at(server, '/readyz'), { method: 'HEAD' })).status
    try {
      expect(await ready()).toBe(204)
      expect((await session(server, key)).person?.role).toBe('member')
      await stopServer(alpha)
      try {
        await expect(server.exited).resolves.toBe(1)
        expect(server.output()).toContain('Lost the lock')
        expect(server.output()).not.toContain(key)
        expect(server.output()).not.toContain(alpha.secrets.appPassword)
        await expect(ready()).rejects.toThrow()
      } finally {
        await startServer(alpha)
      }
      server = await listening(dir, settingsOf(alpha))
      expect(await ready()).toBe(204)
      expect((await session(server, key)).person?.role).toBe('member')
    } finally {
      await server.stop()
      await admin.end()
    }
  }, 600_000)
})
