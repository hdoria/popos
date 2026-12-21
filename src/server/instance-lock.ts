// One server per installation's database. Two servers on one database would each recover what a stopped server
// left, run the same agents and migrate under each other. So the server takes a PostgreSQL advisory lock for its
// session before it migrates, recovers or starts anything, on a connection of its own with the application's
// credentials (TUCANO_DATABASE_URL), and keeps that connection for as long as it runs. A second server finds the
// lock taken and refuses to start. PostgreSQL lets the lock go when that session ends, so a server that stops,
// crashes or loses its connection frees the database for the next one.
//
// The lock is checked on that connection every few seconds. When the connection fails, ends, takes too long to
// answer or no longer holds the lock (a pooler in transaction mode hands the check to another session), the
// lock is lost: the server is told once and must stop serving at once, since another server may take it.
// Messages name where the database is (host and port), never its URL or a password.
import pg from 'pg'
import type { ClientConfig, PoolConfig } from 'pg'

// A fixed key, in the same series as the migrations' (src/core/postgres/migrations.ts). Session level: held
// until released or until the session ends, unlike the transaction locks the rest of the server takes.
export const INSTANCE_LOCK = 7_318_043_200

// What the connection is called in pg_stat_activity, so an operator can tell which session holds the lock.
export const INSTANCE_LOCK_APPLICATION = 'tucano-server instance lock'

export type InstanceLockFailure = 'connection' | 'held' | 'lost'

export class InstanceLockError extends Error {
  override name = 'InstanceLockError'
  readonly reason: InstanceLockFailure

  constructor(reason: InstanceLockFailure, message: string, options?: ErrorOptions) {
    super(message, options)
    this.reason = reason
  }
}

// The part of pg.Client the lock uses, so a test can stand in for PostgreSQL.
export interface LockClient {
  connect(): Promise<unknown>
  query<R extends Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>
  end(): Promise<void>
  on(event: 'error', listener: (error: Error) => void): unknown
  on(event: 'end', listener: () => void): unknown
}

export interface InstanceLock {
  // Ends the lock's session, which lets the lock go. Losing it afterwards is not reported.
  release(): Promise<void>
}

export interface HoldOptions {
  // Called once, when the lock is lost after it was taken. The server must stop serving.
  onLost: (error: InstanceLockError) => void
  // Time between two checks of the lock (default 5 s), and the longest a check may take (default 10 s).
  checkEveryMs?: number
  checkTimeoutMs?: number
  client?: (config: ClientConfig) => LockClient
}

// The lock in pg_locks: a single bigint key is split into classid (high 32 bits) and objid (low 32 bits),
// with objsubid 1. In this database only: the same key in another database is another lock.
const ourLock = (l: string): string => `${l}locktype = 'advisory' AND ${l}granted AND ${l}objsubid = 1
  AND ${l}database = (SELECT oid FROM pg_database WHERE datname = current_database())
  AND ${l}classid::bigint = ($1::bigint >> 32) AND ${l}objid::bigint = ($1::bigint & 4294967295)`
const HELD_HERE = `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE ${ourLock('')} AND pid = pg_backend_pid()) AS held`
const HOLDER = `SELECT l.pid, a.backend_start FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid WHERE ${ourLock('l.')} LIMIT 1`

const where = (connection: PoolConfig): string => `${connection.host ?? 'localhost'}:${connection.port ?? 5432}`

const defaultClient = (config: ClientConfig): LockClient => new pg.Client(config) as unknown as LockClient

// Takes the installation's lock, or says why it can't: the database can't be reached (`connection`), or
// another server holds it (`held`). Resolves once the lock is held and checked on its own session.
export async function holdInstanceLock(connection: PoolConfig, o: HoldOptions): Promise<InstanceLock> {
  const at = where(connection)
  const checkEveryMs = o.checkEveryMs ?? 5_000
  const checkTimeoutMs = o.checkTimeoutMs ?? 10_000
  // Only what a single connection takes: a pool's own settings (max, idle times) don't apply.
  const { connectionString, host, port, user, password, database, ssl, connectionTimeoutMillis } = connection
  const client = (o.client ?? defaultClient)({
    connectionString, host, port, user, password, database, ssl,
    connectionTimeoutMillis: connectionTimeoutMillis ?? 5_000,
    keepAlive: true,
    application_name: INSTANCE_LOCK_APPLICATION
  } as ClientConfig)

  let state: 'starting' | 'held' | 'released' | 'lost' = 'starting'
  let timer: NodeJS.Timeout | undefined
  const lose = (why: string, cause?: unknown): void => {
    if (state !== 'held') return
    state = 'lost'
    if (timer) clearTimeout(timer)
    void client.end().catch(() => undefined)
    o.onLost(new InstanceLockError('lost', `Lost the lock that keeps this server the only one on the installation's database at ${at}: ${why}. Stopping, so two servers never run at once`, cause === undefined ? undefined : { cause }))
  }
  // Without a listener, an error on this connection would end the process before the server says why.
  client.on('error', (error) => lose('the connection failed', error))
  client.on('end', () => lose('the connection ended'))

  const fail = async (error: InstanceLockError): Promise<never> => {
    state = 'released'
    await client.end().catch(() => undefined)
    throw error
  }
  try {
    await client.connect()
  } catch (error) {
    return fail(new InstanceLockError('connection', `Cannot connect to PostgreSQL at ${at} to take this installation's lock`, { cause: error }))
  }
  try {
    const { rows } = await client.query<{ taken: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS taken', [INSTANCE_LOCK])
    if (rows[0]?.taken !== true) {
      const holder = (await client.query<{ pid: number; backend_start: Date | null }>(HOLDER, [INSTANCE_LOCK]).catch(() => ({ rows: [] }))).rows[0]
      const who = holder ? ` (PostgreSQL process ${holder.pid}${holder.backend_start ? `, connected since ${new Date(holder.backend_start).toISOString()}` : ''})` : ''
      return fail(new InstanceLockError('held', `Another server is already running on this installation's database at ${at}${who}. Stop it before starting this one: two servers on one database would run the same agents and recoveries twice`))
    }
    // Taken, and held by this session: a pooler in transaction mode would have run the two statements on
    // different sessions, and the lock would belong to neither for long.
    const { rows: checked } = await client.query<{ held: boolean }>(HELD_HERE, [INSTANCE_LOCK])
    if (checked[0]?.held !== true) return fail(new InstanceLockError('connection', `The lock taken on the installation's database at ${at} is not held by the session that took it: connect TUCANO_DATABASE_URL straight to PostgreSQL or through a pooler in session mode. Close any transaction pool sessions still holding the old lock before retrying`))
  } catch (error) {
    if (error instanceof InstanceLockError) throw error
    return fail(new InstanceLockError('connection', `Cannot take this installation's lock on PostgreSQL at ${at}`, { cause: error }))
  }
  state = 'held'

  const check = async (): Promise<void> => {
    let late: NodeJS.Timeout | undefined
    const timeout = new Error('lock timeout')
    const tooLong = new Promise<never>((_, reject) => {
      late = setTimeout(() => reject(timeout), checkTimeoutMs)
      late.unref?.()
    })
    try {
      const { rows } = await Promise.race([client.query<{ held: boolean }>(HELD_HERE, [INSTANCE_LOCK]), tooLong])
      if (rows[0]?.held !== true) return lose('this session no longer holds it')
    } catch (error) {
      return lose(error === timeout ? `checking it failed (no answer in ${checkTimeoutMs} ms)` : 'checking it failed', error)
    } finally {
      clearTimeout(late)
    }
    schedule()
  }
  const schedule = (): void => {
    if (state !== 'held') return
    timer = setTimeout(() => void check(), checkEveryMs)
    // The server's listener keeps the process up; the checks alone shouldn't.
    timer.unref?.()
  }
  schedule()

  return {
    release: async () => {
      if (state !== 'held') return
      state = 'released'
      if (timer) clearTimeout(timer)
      await client.end().catch(() => undefined)
    }
  }
}
