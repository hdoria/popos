// Starting an installation whose data lives in PostgreSQL. Startup fails, and says why, when the
// server can't be reached or refuses the credentials, when the schema is not the one this code
// expects, or when the database belongs to another installation. There is no fallback: writing to
// a local SQLite store instead would leave two histories that diverge.
import { createHash } from 'node:crypto'
import { Pool } from 'pg'
import type { PoolClient, PoolConfig } from 'pg'
import { type AppliedMigration, type Migration, pendingMigrations } from './migrations'

export type StartupFailure = 'connection' | 'schema' | 'identity'

export class PostgresStartupError extends Error {
  override name = 'PostgresStartupError'
  readonly reason: StartupFailure

  constructor(reason: StartupFailure, message: string, options?: ErrorOptions) {
    super(message, options)
    this.reason = reason
  }
}

// Who an installation is: its id, a name for people, and the fingerprint of its server key. The
// key itself stays with the installation; the database keeps only the fingerprint.
export interface InstallationIdentity {
  id: string
  name: string
  keyFingerprint: string
}

export interface OpenOptions {
  connection: PoolConfig
  identity: InstallationIdentity
  migrations: Migration[]
}

export function keyFingerprint(key: Uint8Array): string {
  return createHash('sha256').update(key).digest('hex')
}

const REPEAT_MS = 60_000
const NO_CODE = 'no code given'

// What PostgreSQL says when it ends a session or takes none, and what the network says of a connection. Not all of
// class 08: 08P01 is also a query given the wrong number of values, and leaves the connection up.
const CONNECTION_CODE =
  /^(?:0800[01346]|57P0[1-5]|25P0[34]|EAI_AGAIN|ECONNABORTED|ECONNREFUSED|ECONNRESET|EHOSTDOWN|EHOSTUNREACH|ENETDOWN|ENETUNREACH|ENOTFOUND|EPIPE|ETIMEDOUT)$/u

// The code each pool last lost a connection with while someone had it.
const lostInUse = new WeakMap<Pool, string>()

function codeOf(error: unknown): string | undefined {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined
  return typeof code === 'string' && /^[A-Z0-9_]{1,24}$/u.test(code) ? code : undefined
}

// Only the code: the error's own words can carry a query, an address or a name. A database that restarts drops every
// connection at once, so the same line comes at most once a minute.
function reporter(): (code: string) => void {
  const said = new Map<string, number>()
  return (code) => {
    const now = performance.now()
    const last = said.get(code)
    if (last === undefined || now - last >= REPEAT_MS) {
      said.set(code, now)
      // oxlint-disable-next-line no-console -- the server's log is its output
      console.error('[server] lost a connection to PostgreSQL:', code)
    }
  }
}

// The one place that makes a pool of connections to an installation's PostgreSQL (test/postgres-pool.test.ts holds the
// rest of src/ to it). A lost connection tells it by an event, and one nobody listens to ends the process. pg's pool
// listens to its idle connections only, so each connection gets a listener of its own here, at the server's start as
// much as while it runs.
export function openPool(connection: PoolConfig): Pool {
  const pool = new Pool({ connectionTimeoutMillis: 5000, ...connection })
  const say = reporter()
  const lost = new WeakMap<PoolClient, string>()
  // The first to tell has the reason: the end of the session comes after it, as another error without a code.
  const lose = (client: PoolClient, error: unknown): void => {
    if (!lost.has(client)) {
      const code = codeOf(error) ?? NO_CODE
      lost.set(client, code)
      say(code)
    }
  }
  const heard = (client: PoolClient, said: unknown): void => {
    if (CONNECTION_CODE.test(codeOf(said) ?? '')) {
      lose(client, said)
    }
  }
  pool.on('connect', (client) => {
    client.on('error', (error) => {
      lose(client, error)
    })
    // The connection's own error comes without the reason when a statement was running, which takes it, and when
    // PostgreSQL crashed or was stopped at once, which says it in a notice.
    client.connection.on('errorMessage', (error: unknown) => {
      heard(client, error)
    })
    client.on('notice', (notice) => {
      heard(client, notice)
    })
  })
  pool.on('error', () => {
    // An idle connection lost is replaced on next use, and its own listener has told it already.
  })
  pool.on('release', (_error, client) => {
    const code = lost.get(client)
    if (code !== undefined) {
      lostInUse.set(pool, code)
    }
  })
  return pool
}

// What the connection was lost with when `error` came of that, else undefined. After a connection is lost between two
// statements, the next one says only that it's "not queryable": the reason is what the pool heard. For a pool that
// does one thing at a time, as at the server's start.
export function whyLost(pool: Pool, error: unknown): string | undefined {
  const code = codeOf(error)
  if (code === undefined) {
    return lostInUse.get(pool)
  }
  return CONNECTION_CODE.test(code) ? code : undefined
}

const where = (connection: PoolConfig): string => `${connection.host ?? 'localhost'}:${connection.port ?? 5432}`

// The refusal of a step on `pool` that failed because its connection did, with the code it was lost with; undefined when
// it failed for another reason. Refused as the schema's, it would send someone to look for a fault that isn't there.
export function connectionRefusal(pool: Pool, error: unknown, connection: PoolConfig, doing: string): PostgresStartupError | undefined {
  const code = whyLost(pool, error)
  return code === undefined ? undefined : new PostgresStartupError('connection', `The connection to PostgreSQL at ${where(connection)} failed (${code}) while ${doing}`, { cause: error })
}

// The pool, once the installation has checked it is talking to its own, up-to-date database.
export async function openInstallation({ connection, identity, migrations }: OpenOptions): Promise<Pool> {
  // A connection lost, idle or in use, is told in the log with its code (openPool). In use, the statement running on it
  // or the next one fails too, and the next one doesn't say why.
  const pool = openPool(connection)
  try {
    let client: PoolClient
    try {
      client = await pool.connect()
    } catch (error) {
      throw new PostgresStartupError('connection', `Cannot connect to PostgreSQL at ${where(connection)}: ${(error as Error).message}`, { cause: error })
    }
    try {
      await checkSchema(client, migrations)
      await checkIdentity(client, identity)
    } finally {
      client.release()
    }
    return pool
  } catch (error) {
    await pool.end().catch(() => undefined)
    // checkSchema takes any failure to read the schema for a missing one, a connection lost there included.
    const failed = error instanceof PostgresStartupError && error.reason === 'schema' ? error.cause : error
    throw failed instanceof PostgresStartupError ? failed : (connectionRefusal(pool, failed, connection, 'checking the installation') ?? error)
  }
}

// Records the identity in a database that has none yet; one that already belongs to another
// installation is refused. Run with the migration credentials, after migrating.
export async function claimIdentity(pool: Pool, identity: InstallationIdentity): Promise<void> {
  await pool.query(
    'INSERT INTO meta.installation (id, name, key_fingerprint, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT (singleton) DO NOTHING',
    [identity.id, identity.name, identity.keyFingerprint, Date.now()]
  )
  const client = await pool.connect()
  try {
    await checkIdentity(client, identity)
  } finally {
    client.release()
  }
}

async function checkSchema(client: PoolClient, migrations: Migration[]): Promise<void> {
  let applied: AppliedMigration[]
  try {
    applied = (await client.query<AppliedMigration>('SELECT version, checksum FROM meta.schema_migrations')).rows
  } catch (error) {
    throw new PostgresStartupError('schema', `The database has no schema yet: run its migrations first (${(error as Error).message})`, { cause: error })
  }
  let pending: Migration[]
  try {
    pending = pendingMigrations(migrations, applied)
  } catch (error) {
    throw new PostgresStartupError('schema', (error as Error).message, { cause: error })
  }
  if (pending.length) throw new PostgresStartupError('schema', `The database is missing migrations ${pending.map((m) => m.version).join(', ')}: run them first`)
}

async function checkIdentity(client: PoolClient, identity: InstallationIdentity): Promise<void> {
  const { rows } = await client.query<{ id: string; key_fingerprint: string }>('SELECT id, key_fingerprint FROM meta.installation')
  const own = rows[0]
  if (!own) throw new PostgresStartupError('identity', 'The database has no installation identity yet')
  if (own.id !== identity.id) throw new PostgresStartupError('identity', `The database belongs to installation ${own.id}, not to ${identity.id}`)
  if (own.key_fingerprint !== identity.keyFingerprint) throw new PostgresStartupError('identity', `The database of installation ${own.id} was set up with another server key`)
}
