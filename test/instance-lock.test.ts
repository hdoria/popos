// The lock that keeps one server per installation's database (src/server/instance-lock.ts), against a stand-in for
// PostgreSQL: taken or refused, checked on its own session, and lost when that session fails, ends, goes quiet or
// no longer holds it. test/postgres-instance-lock.test.ts does the same on a real PostgreSQL.
import { EventEmitter } from 'node:events'
import type { ClientConfig } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { holdInstanceLock, INSTANCE_LOCK, INSTANCE_LOCK_APPLICATION, InstanceLockError, type LockClient } from '../src/server/instance-lock'

const CONNECTION = { connectionString: 'postgres://chat_app:s3cret@db.internal:5432/chat', host: 'db.internal', port: 5432 }

// A session that answers what it's told: the lock taken or not, held here or not, or a query that fails or hangs.
class FakeClient extends EventEmitter implements LockClient {
  config: ClientConfig
  connectFails?: Error
  taken = true
  held = true
  checkFails?: Error
  checkHangs = false
  ended = 0
  sent: { text: string; values?: unknown[] }[] = []
  constructor(config: ClientConfig) {
    super()
    this.config = config
  }
  async connect(): Promise<void> {
    if (this.connectFails) throw this.connectFails
  }
  async query<R extends Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }> {
    this.sent.push({ text, ...(values ? { values } : {}) })
    if (text.includes('pg_try_advisory_lock')) return { rows: [{ taken: this.taken } as unknown as R] }
    if (text.includes('pg_stat_activity')) return { rows: [{ pid: 4242, backend_start: new Date('2026-12-20T10:00:00Z') } as unknown as R] }
    if (this.checkHangs) return new Promise(() => undefined)
    if (this.checkFails) throw this.checkFails
    return { rows: [{ held: this.held } as unknown as R] }
  }
  async end(): Promise<void> {
    this.ended++
    this.emit('end')
  }
  checks(): number {
    return this.sent.filter((q) => q.text.includes('pg_backend_pid')).length
  }
}

function fake(setup: (c: FakeClient) => void = () => undefined): { make: (config: ClientConfig) => FakeClient; client: () => FakeClient } {
  let made: FakeClient | undefined
  return {
    make: (config) => {
      made = new FakeClient(config)
      setup(made)
      return made
    },
    client: () => made!
  }
}

afterEach(() => vi.useRealTimers())

describe('the instance lock', () => {
  it('is taken on a connection of its own, with the given credentials, kept alive and named', async () => {
    const f = fake()
    const lock = await holdInstanceLock({ ...CONNECTION, max: 20, idleTimeoutMillis: 1 }, { onLost: () => undefined, client: f.make })
    const c = f.client()
    expect(c.config).toMatchObject({ connectionString: CONNECTION.connectionString, keepAlive: true, application_name: INSTANCE_LOCK_APPLICATION, connectionTimeoutMillis: 5_000 })
    expect(c.config).not.toHaveProperty('max')
    expect(c.sent[0]).toEqual({ text: 'SELECT pg_try_advisory_lock($1::bigint) AS taken', values: [INSTANCE_LOCK] })
    // Then checked on the same session, at once.
    expect(c.checks()).toBe(1)
    await lock.release()
  })

  it('refuses when another server holds it, says which session, and never repeats the URL or password', async () => {
    const f = fake((c) => (c.taken = false))
    const taking = holdInstanceLock(CONNECTION, { onLost: () => undefined, client: f.make })
    await expect(taking).rejects.toBeInstanceOf(InstanceLockError)
    await expect(taking).rejects.toMatchObject({ reason: 'held' })
    const message = await taking.catch((e: Error) => e.message)
    expect(message).toMatch(/Another server is already running on this installation's database at db\.internal:5432 \(PostgreSQL process 4242, connected since 2026-12-20T10:00:00\.000Z\)/)
    expect(message).not.toMatch(/s3cret|postgres:\/\/|chat_app/)
    expect(f.client().ended).toBe(1)
  })

  it('says when the database cannot be reached, without the URL', async () => {
    const f = fake((c) => (c.connectFails = new Error('connect ECONNREFUSED 10.0.0.5:5432')))
    const taking = holdInstanceLock(CONNECTION, { onLost: () => undefined, client: f.make })
    await expect(taking).rejects.toMatchObject({ reason: 'connection' })
    expect(await taking.catch((e: Error) => e.message)).not.toMatch(/s3cret|postgres:\/\//)
  })

  it('refuses a lock its own session does not hold (a pooler in transaction mode)', async () => {
    const f = fake((c) => (c.held = false))
    const taking = holdInstanceLock(CONNECTION, { onLost: () => undefined, client: f.make })
    await expect(taking).rejects.toMatchObject({ reason: 'connection' })
    expect(await taking.catch((e: Error) => e.message)).toMatch(/session mode/)
  })

  it('is lost, once, when its connection fails or ends', async () => {
    for (const how of ['error', 'end'] as const) {
      const f = fake()
      const lost: InstanceLockError[] = []
      await holdInstanceLock(CONNECTION, { onLost: (e) => lost.push(e), client: f.make })
      if (how === 'error') f.client().emit('error', new Error('postgres://s3cret'))
      else f.client().emit('end')
      f.client().emit('end')
      expect(lost, how).toHaveLength(1)
      expect(lost[0]!.reason).toBe('lost')
      expect(lost[0]!.message).toMatch(/^Lost the lock that keeps this server the only one on the installation's database at db\.internal:5432/)
      expect(lost[0]!.message).not.toMatch(/s3cret|postgres:\/\//)
    }
  })

  it('is checked every few seconds, and lost when a check fails, goes unanswered or finds it gone', async () => {
    vi.useFakeTimers()
    const cases: [string, (c: FakeClient) => void, RegExp][] = [
      ['fails', (c) => (c.checkFails = new Error('postgres://s3cret')), /checking it failed\. Stopping/],
      ['hangs', (c) => (c.checkHangs = true), /checking it failed \(no answer in 1000 ms\)/],
      ['gone', (c) => (c.held = false), /this session no longer holds it/]
    ]
    for (const [name, breakIt, said] of cases) {
      const f = fake()
      const lost: InstanceLockError[] = []
      await holdInstanceLock(CONNECTION, { onLost: (e) => lost.push(e), client: f.make, checkEveryMs: 5_000, checkTimeoutMs: 1_000 })
      await vi.advanceTimersByTimeAsync(5_000)
      expect(f.client().checks(), name).toBe(2)
      expect(lost, name).toEqual([])
      breakIt(f.client())
      await vi.advanceTimersByTimeAsync(6_000)
      expect(lost, name).toHaveLength(1)
      expect(lost[0]!.message, name).toMatch(said)
      expect(f.client().ended, name).toBe(1)
      // No more checks once lost.
      const after = f.client().checks()
      await vi.advanceTimersByTimeAsync(30_000)
      expect(f.client().checks(), name).toBe(after)
    }
  })

  it('released, lets the session go and reports nothing afterwards', async () => {
    vi.useFakeTimers()
    const f = fake()
    const lost: InstanceLockError[] = []
    const lock = await holdInstanceLock(CONNECTION, { onLost: (e) => lost.push(e), client: f.make })
    await lock.release()
    await lock.release()
    expect(f.client().ended).toBe(1)
    f.client().emit('error', new Error('late'))
    const checks = f.client().checks()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.client().checks()).toBe(checks)
    expect(lost).toEqual([])
  })
})
