// One server per installation's database (src/server/instance-lock.ts, docs/server.md), on real PostgreSQL: the
// lock taken with the application's credentials, a second taker refused, another installation's database apart,
// and the lock lost when PostgreSQL ends its session. Then the built server (out/main/server.js, after
// `npm run build`): refused before it migrates or claims anything while another holds the lock, and stopped with
// code 1 when its own lock's session is ended. These tests start real PostgreSQL servers in Docker, so they run
// only with POSTGRES_PROOF=1, as the PostgreSQL proof workflow does.
import { type ChildProcess, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { holdInstanceLock, INSTANCE_LOCK, INSTANCE_LOCK_APPLICATION, type InstanceLock, InstanceLockError } from '../src/server/instance-lock'
import { cleanProof, connection, defaultRevocations, discardRevocations, freePort, loadProof, prepareProof, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')
// In CI the proof job builds first: there a missing build fails rather than skips.
const built = process.env['GITHUB_ACTIONS'] === 'true' || existsSync(BUILT)

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 20_000): Promise<void> => {
  const deadline = Date.now() + ms
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 50))
  }
}

describe.skipIf(!PROOF)('one server per installation on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let admin: Pool // the migration credentials: looking from outside the application
  const held: InstanceLock[] = []
  const hold = async (installation: ProofInstallation, onLost: (e: InstanceLockError) => void = () => undefined): Promise<InstanceLock> => {
    const lock = await holdInstanceLock(connection(installation, 'app'), { onLost, checkEveryMs: 200, checkTimeoutMs: 2_000 })
    held.push(lock)
    return lock
  }
  // The sessions holding the lock in alpha's database, and whose they are.
  const holders = async (): Promise<{ pid: number; usename: string; application_name: string }[]> =>
    (
      await admin.query<{ pid: number; usename: string; application_name: string }>(
        `SELECT l.pid, a.usename, a.application_name FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
         WHERE l.locktype = 'advisory' AND l.granted AND l.objsubid = 1 AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
           AND l.classid::bigint = ($1::bigint >> 32) AND l.objid::bigint = ($1::bigint & 4294967295)`,
        [INSTANCE_LOCK]
      )
    ).rows

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-instance-lock-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    admin = new pg.Pool(connection(alpha, 'admin'))
    admin.on('error', () => undefined)
  }, 300_000)

  afterAll(async () => {
    for (const lock of held.splice(0)) await lock.release()
    await admin?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('is taken with the application credentials, and a second taker is refused while it is held', async () => {
    const first = await hold(alpha)
    expect(await holders()).toEqual([expect.objectContaining({ usename: 'chat_app', application_name: INSTANCE_LOCK_APPLICATION })])
    const second = holdInstanceLock(connection(alpha, 'app'), { onLost: () => undefined })
    await expect(second).rejects.toMatchObject({ reason: 'held' })
    const message = await second.catch((e: Error) => e.message)
    expect(message).toMatch(new RegExp(`Another server is already running on this installation's database at 127\\.0\\.0\\.1:${alpha.port} \\(PostgreSQL process ${(await holders())[0]!.pid}`))
    expect(message).not.toContain(alpha.secrets.appPassword)
    // The refused taker leaves no session behind.
    await until('the refused session to go', async () => (await admin.query(`SELECT 1 FROM pg_stat_activity WHERE application_name = $1`, [INSTANCE_LOCK_APPLICATION])).rowCount === 1)
    // Another installation's database is another lock.
    const other = await hold(beta)
    await other.release()
    // Released, the lock is free for the next server at once.
    await first.release()
    await until('the lock to be let go', async () => (await holders()).length === 0)
    const next = await hold(alpha)
    await next.release()
  })

  it('is lost, once, when PostgreSQL ends its session, and the next server can take it', async () => {
    const lost: InstanceLockError[] = []
    await hold(alpha, (e) => lost.push(e))
    const [holder] = await holders()
    await admin.query('SELECT pg_terminate_backend($1)', [holder!.pid])
    await until('the loss to be told', () => lost.length > 0)
    await new Promise((r) => setTimeout(r, 500))
    expect(lost).toHaveLength(1)
    expect(lost[0]!.reason).toBe('lost')
    expect(lost[0]!.message).not.toContain(alpha.secrets.appPassword)
    const next = await hold(alpha)
    await next.release()
  })

  describe.skipIf(!built)('the built server', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg-instance-lock-server-'))
    const data = join(dir, 'data')
    const home = join(dir, 'home')
    const children: ChildProcess[] = []

    afterAll(() => {
      for (const child of children) if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid!, 'SIGKILL')
      rmSync(dir, { recursive: true, force: true })
    })

    // The server of alpha as an operator runs it: application URL to serve, migration URL to migrate, its key.
    async function start(): Promise<{ output: () => string; exited: Promise<number | null> }> {
      mkdirSync(data, { recursive: true })
      mkdirSync(home, { recursive: true })
      writeFileSync(join(data, 'server.key'), alpha.secrets.serverKey, { mode: 0o600 })
      const url = (role: 'admin' | 'app'): string => {
        const c = connection(alpha, role)
        return `postgres://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`
      }
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('TUCANO_') && k !== 'BRAND_DIR' && !/OPENAI/.test(k)))
      const child = spawn(process.execPath, [BUILT], {
        cwd: REPO,
        env: {
          ...env, HOME: home, TUCANO_DATA: data, TUCANO_HOST: '127.0.0.1', TUCANO_PORT: String(await freePort()),
          TUCANO_DATABASE_URL: url('app'), TUCANO_DATABASE_MIGRATION_URL: url('admin'),
          TUCANO_INSTALLATION_ID: alpha.identity.id, TUCANO_INSTALLATION_NAME: alpha.name, TUCANO_REVOCATIONS: defaultRevocations(root)
        },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe']
      })
      children.push(child)
      let out = ''
      child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
      child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
      return { output: () => out, exited: new Promise((resolve) => child.once('exit', (code) => resolve(code))) }
    }

    it('refuses to start while another server holds the lock, before it migrates or claims anything', async () => {
      const other = await hold(alpha)
      const migrations = (await admin.query('SELECT version, applied_at FROM meta.schema_migrations ORDER BY version')).rows
      const registry = readdirSync(defaultRevocations(root)).sort()
      const server = await start()
      expect(await server.exited).toBe(1)
      expect(server.output()).toMatch(/Tucano server cannot start: Another server is already running on this installation's database at 127\.0\.0\.1:\d+ \(PostgreSQL process \d+/)
      expect(server.output()).not.toMatch(/Tucano server: http/)
      for (const secret of [alpha.secrets.appPassword, alpha.secrets.adminPassword]) expect(server.output()).not.toContain(secret)
      expect(server.output()).not.toMatch(/postgres:\/\//)
      expect((await admin.query('SELECT version, applied_at FROM meta.schema_migrations ORDER BY version')).rows).toEqual(migrations)
      expect(readdirSync(defaultRevocations(root)).sort()).toEqual(registry)
      expect(await holders()).toHaveLength(1)
      await other.release()
    }, 60_000)

    it('drains on SIGTERM and leaves the database ready for a replacement', async () => {
      const server = await start()
      await until('the server to listen', () => /Tucano server: http/.test(server.output()), 60_000)
      expect(await holders()).toHaveLength(1)
      children.at(-1)!.kill('SIGTERM')
      expect(await server.exited).toBe(0)
      await until('the lock to be let go', async () => (await holders()).length === 0)
      const replacement = await hold(alpha)
      await replacement.release()
      // The next test's server finds the lock free.
      await until('the lock to be let go', async () => {
        const left = await holders()
        return left.length === 0
      })
    }, 90_000)

    it('stops serving, with code 1, when its own lock is lost', async () => {
      const server = await start()
      await until('the server to listen', () => /Tucano server: http/.test(server.output()), 60_000)
      const [holder] = await holders()
      expect(holder).toMatchObject({ usename: 'chat_app', application_name: INSTANCE_LOCK_APPLICATION })
      await admin.query('SELECT pg_terminate_backend($1)', [holder!.pid])
      expect(await server.exited).toBe(1)
      expect(server.output()).toMatch(/Tucano server stopped: Lost the lock that keeps this server the only one on the installation's database at 127\.0\.0\.1:\d+/)
      for (const secret of [alpha.secrets.appPassword, alpha.secrets.adminPassword]) expect(server.output()).not.toContain(secret)
      // Gone with it: the next server can take the database.
      await until('the lock to be let go', async () => (await holders()).length === 0)
    }, 90_000)
  })
})
