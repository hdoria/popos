// Starting an installation whose data lives in PostgreSQL. Startup fails, and says why, when the
// server can't be reached or refuses the credentials, when the schema is not the one this code
// expects, or when the database belongs to another installation. There is no fallback: writing to
// a local SQLite store instead would leave two histories that diverge.
import { createHash } from 'node:crypto'
import type { Pool, PoolClient, PoolConfig } from 'pg'
import { type AppliedMigration, type Migration, pendingMigrations } from './migrations'
import { openPool, whyLost } from './pool'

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

const where = (connection: PoolConfig): string => `${connection.host ?? 'localhost'}:${connection.port ?? 5432}`

// The refusal of a step on `pool` that failed because its connection did, with the code it was lost with; undefined when
// it failed for another reason. Refused as the schema's, it would send someone to look for a fault that isn't there.
export function connectionRefusal(pool: Pool, error: unknown, connection: PoolConfig, doing: string): PostgresStartupError | undefined {
  const code = whyLost(pool, error)
  return code === undefined ? undefined : new PostgresStartupError('connection', `The connection to PostgreSQL at ${where(connection)} failed (${code}) while ${doing}`, { cause: error })
}

// The pool, once the installation has checked it is talking to its own, up-to-date database.
export async function openInstallation({ connection, identity, migrations }: OpenOptions): Promise<Pool> {
  // A connection lost, idle or in use, is told in the log with its code (pool.ts). In use, the statement running on it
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
