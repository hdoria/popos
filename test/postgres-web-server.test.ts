import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { loadMigrations } from '../src/core/postgres/migrations'
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  ensureRoot,
  ensureServer,
  freePort,
  loadProof,
  prepareProof,
  type ProofInstallation,
  proofInstallation,
  startServer,
  stopServer
} from './helpers/postgres-proof'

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

const files = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' })
const sqliteFiles = (dir: string): string[] => files(dir).filter((f) => /\.db(-wal|-shm)?$/.test(f))

interface Started {
  port: number
  output: () => string
  exited: Promise<number | null>
  stop: () => Promise<void>
}

async function serve(dir: string, settings: Record<string, string>): Promise<Started> {
  const port = await freePort()
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUCANO_')))
  const child: ChildProcess = spawn('npx', ['-y', 'tsx@4.23.16', SERVER], {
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
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return
    process.kill(-child.pid!, 'SIGTERM')
    await exited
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

describe.skipIf(!PROOF)('the web server on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let empty: ProofInstallation
  const running: Started[] = []

  const settingsOf = (installation: ProofInstallation, on = installation): Record<string, string> => ({
    TUCANO_DATABASE_URL: url(on, 'app'),
    TUCANO_DATABASE_MIGRATION_URL: url(on, 'admin'),
    TUCANO_INSTALLATION_ID: installation.identity.id,
    TUCANO_INSTALLATION_NAME: installation.identity.name
  })

  const start = async (dir: string, settings: Record<string, string>): Promise<{ server: Started; result: 'listening' | number | null }> => {
    const server = await serve(dir, settings)
    running.push(server)
    return { server, result: await outcome(server) }
  }

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-web-proof-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    const { path, id } = ensureRoot(root)
    empty = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(empty)
  }, 300_000)

  afterAll(async () => {
    for (const server of running) await server.stop()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('starts on its own database without a SQLite file, refuses every request for now, and starts again', async () => {
    const dir = dataDir(alpha.secrets.serverKey)
    for (const round of ['first start', 'restart']) {
      const { server, result } = await start(dir, settingsOf(alpha))
      expect(result, `${round}:\n${server.output()}`).toBe('listening')
      expect(server.output()).toContain(`installation ${alpha.identity.id}`)
      const page = await fetch(`http://127.0.0.1:${server.port}/`)
      expect(page.status).toBe(503)
      expect(await page.text()).toMatch(/PostgreSQL/)
      const rpc = await fetch(`http://127.0.0.1:${server.port}/rpc?c=x`, { method: 'POST', body: '{}' })
      expect(rpc.status).toBe(503)
      await server.stop()
      expect(sqliteFiles(dir)).toEqual([])
    }
  }, 240_000)

  it('migrates an empty database and claims it for this installation and its server key', async () => {
    const admin = new pg.Pool(connection(empty, 'admin'))
    try {
      const { server, result } = await start(dataDir(empty.secrets.serverKey), { TUCANO_DATABASE_URL: url(empty, 'admin'), TUCANO_INSTALLATION_ID: empty.identity.id })
      expect(result, server.output()).toBe('listening')
      await server.stop()
      const versions = (await admin.query<{ version: number }>('SELECT version FROM meta.schema_migrations ORDER BY version')).rows.map((r) => r.version)
      expect(versions).toEqual(loadMigrations().map((m) => m.version))
      expect((await admin.query('SELECT id, key_fingerprint FROM meta.installation')).rows).toEqual([{ id: empty.identity.id, key_fingerprint: empty.identity.keyFingerprint }])

      const other = dataDir()
      const again = await start(other, { TUCANO_DATABASE_URL: url(empty, 'admin'), TUCANO_INSTALLATION_ID: empty.identity.id })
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
      const { server, result } = await start(dir, { TUCANO_DATABASE_URL: url(empty, 'admin'), TUCANO_INSTALLATION_ID: empty.identity.id })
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
    expect(files(dir).sort()).toEqual(['restore', join('restore', 'ready.json'), 'server-token', 'server.key'].sort())
  }, 240_000)

  it('refuses a PostgreSQL setting without its URL instead of starting on SQLite', async () => {
    const dir = dataDir()
    const { server, result } = await start(dir, { TUCANO_INSTALLATION_ID: alpha.identity.id })
    expect(result).toBe(1)
    expect(server.output()).toMatch(/without TUCANO_DATABASE_URL/)
    expect(sqliteFiles(dir)).toEqual([])
  }, 240_000)
})
