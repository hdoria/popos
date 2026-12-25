import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, realpathSync, rmSync, writeSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Pool, PoolConfig } from 'pg'
import { claimIdentity, connectionRefusal, keyFingerprint, openInstallation, PostgresStartupError } from '../core/postgres/installation'
import { migrate, type Migration } from '../core/postgres/migrations'
import { PostgresPeople } from '../core/postgres/people'
import { openPool } from '../core/postgres/pool'
import { claimRegistry } from '../core/postgres/registry-claim'
import { INSTALLATION_ID, type RevocationLog } from '../core/postgres/revocations'
import { restorePending } from '../core/restore-pending'
import type { Person } from '../shared/types'

export interface PostgresDatabase {
  connection: PoolConfig
  migrationConnection: PoolConfig
  installation: { id: string; name: string }
}

const URL_SETTING = 'TUCANO_DATABASE_URL'
const POSTGRES_SETTINGS = ['TUCANO_DATABASE_MIGRATION_URL', 'TUCANO_INSTALLATION_ID', 'TUCANO_INSTALLATION_NAME', 'TUCANO_REVOCATIONS']

// The database the server keeps its installation in, from its settings: PostgreSQL, always. Without a URL, or
// with a setting it can't take, it says what is wrong and nothing starts.
export function serverDatabase(env: NodeJS.ProcessEnv): PostgresDatabase {
  const url = env[URL_SETTING]
  if (!url) {
    const stray = POSTGRES_SETTINGS.filter((name) => env[name])
    if (stray.length) throw new Error(`${stray.join(', ')} set without ${URL_SETTING}: set ${URL_SETTING} to the installation's PostgreSQL database to start`)
    throw new Error(`${URL_SETTING} is not set: the server keeps its installation in PostgreSQL only. Set ${URL_SETTING} (postgres://user:password@host:5432/database) and TUCANO_INSTALLATION_ID to start (docs/server.md)`)
  }
  // The owner is a person, with a key of their own: a token would open nothing, so one set is a mistake to say,
  // not to ignore.
  if (env['TUCANO_TOKEN']) throw new Error(`TUCANO_TOKEN set with ${URL_SETTING}: no token signs anyone in, the owner is a person with a key of their own (server.js owner, then server.js pair). Unset TUCANO_TOKEN`)
  const id = env['TUCANO_INSTALLATION_ID'] ?? ''
  if (!INSTALLATION_ID.test(id)) throw new Error('TUCANO_INSTALLATION_ID must be 1 to 64 letters, digits or hyphens to start on PostgreSQL')
  const connection = postgresUrl(URL_SETTING, url)
  const migrationUrl = env['TUCANO_DATABASE_MIGRATION_URL']
  return {
    connection,
    migrationConnection: migrationUrl ? postgresUrl('TUCANO_DATABASE_MIGRATION_URL', migrationUrl) : connection,
    installation: { id, name: env['TUCANO_INSTALLATION_NAME']?.trim() || id }
  }
}

function postgresUrl(setting: string, value: string): PoolConfig {
  const url = URL.parse(value)
  if (url?.protocol !== 'postgres:' && url?.protocol !== 'postgresql:') throw new Error(`${setting} must be a URL like postgres://user:password@host:5432/database`)
  // Only for messages: pg reads everything from the connection string.
  return { connectionString: value, ...(url.hostname ? { host: url.hostname } : {}), ...(url.port ? { port: Number(url.port) } : {}) }
}

const where = (connection: PoolConfig): string => `${connection.host ?? 'localhost'}:${connection.port ?? 5432}`

// Migrations apply on databases where document search later fails: it needs the collation pg_c_utf8, there from
// PostgreSQL 17 on and only with UTF8 (docs/server.md). Said before anything is written.
export async function checkDatabase(admin: Pick<Pool, 'query'>, at: string): Promise<void> {
  const { rows } = await admin.query<{ number: number; version: string; encoding: string }>(
    `SELECT current_setting('server_version_num')::int AS number, current_setting('server_version') AS version, current_setting('server_encoding') AS encoding`)
  const { number, version, encoding } = rows[0]!
  if (number < 170000) throw new PostgresStartupError('schema', `The database at ${at} runs PostgreSQL ${version}: this server needs 17 or newer (docs/server.md)`)
  if (encoding !== 'UTF8') throw new PostgresStartupError('schema', `The database at ${at} is encoded in ${encoding}: this server needs UTF8 (docs/server.md)`)
}

export async function startPostgres(database: PostgresDatabase, { dataDir, key, migrations }: { dataDir: string; key: Uint8Array; migrations: Migration[] }): Promise<Pool> {
  if (restorePending(dataDir)) throw new Error(`A confirmed restore is waiting in ${dataDir}/restore. It restores SQLite files, which this server does not read: move that folder out of the data directory to start`)
  const identity = { ...database.installation, keyFingerprint: keyFingerprint(key) }
  const admin = openPool(database.migrationConnection)
  try {
    try {
      await admin.query('SELECT 1')
    } catch (error) {
      throw new PostgresStartupError('connection', `Cannot connect to PostgreSQL at ${where(database.migrationConnection)} to migrate it: ${(error as Error).message}`, { cause: error })
    }
    try {
      await checkDatabase(admin, where(database.migrationConnection))
      const { rows } = await admin.query<{ named: boolean }>(`SELECT to_regclass('meta.installation') IS NOT NULL AS named`)
      const named = rows[0]?.named === true
      if (named) await claimIdentity(admin, identity)
      await migrate(admin, migrations)
      if (!named) await claimIdentity(admin, identity)
    } catch (error) {
      if (error instanceof PostgresStartupError) throw error
      throw connectionRefusal(admin, error, database.migrationConnection, 'migrating it') ?? new PostgresStartupError('schema', `Cannot migrate the database at ${where(database.migrationConnection)}: ${(error as Error).message}`, { cause: error })
    }
  } finally {
    await admin.end().catch(() => undefined)
  }
  return openInstallation({ connection: database.connection, identity, migrations })
}

// Where the installation's revocation registry lives (src/core/postgres/revocations.ts): TUCANO_REVOCATIONS, or
// by default a directory next to the data directory (its path followed by -revocations), mode 0700 on POSIX.
// Never in the data directory, nor around it: the registry must outlive a copy of the data, and a
// copy of the data must not carry it. A link or a file in its place is refused.
export function revocationsDir(env: NodeJS.ProcessEnv, dataDir: string): string {
  const data = resolve(dataDir)
  const dir = resolve(env['TUCANO_REVOCATIONS'] || `${data}-revocations`)
  if (inside(dir, data) || inside(data, dir)) throw new Error(`TUCANO_REVOCATIONS must be a directory apart from the data directory (${data}), not ${dir}`)
  const stat = lstatSync(dir, { throwIfNoEntry: false })
  if (stat && (stat.isSymbolicLink() || !stat.isDirectory())) throw new Error(`TUCANO_REVOCATIONS: ${dir} is a link or not a directory`)
  if (!stat) mkdirSync(dir, { recursive: true, mode: 0o700 })
  return dir
}

// A path as the filesystem resolves it: through links, as far as it exists.
function realPath(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    return parent === path ? path : join(realPath(parent), basename(path))
  }
}

// Whether `path` is `dir` or anything under it, by whole path components and through links.
function inside(path: string, dir: string): boolean {
  const rel = relative(realPath(dir), realPath(path))
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`))
}

// The installation's revocation registry in `dir`, claimed for its database with the migration credentials
// (claimRegistry): started there only while the database names none, and refused when the one it names is
// missing, damaged, started over or another installation's. Every change that takes someone out of a channel
// is recorded there before it commits (src/core/postgres/chat.ts).
export async function claimRevocations(database: PostgresDatabase, key: Uint8Array, dir: string): Promise<RevocationLog> {
  const admin = openPool(database.migrationConnection)
  try {
    return await claimRegistry(admin, { ...database.installation, keyFingerprint: keyFingerprint(key) }, dir, `installation ${database.installation.id}`)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') throw new PostgresStartupError('connection', `Cannot connect to PostgreSQL at ${where(database.migrationConnection)} to claim the revocation registry`, { cause: error })
    throw connectionRefusal(admin, error, database.migrationConnection, 'claiming the revocation registry') ?? new PostgresStartupError('schema', `Cannot use the revocation registry in ${dir}: ${(error as Error).message}`, { cause: error })
  } finally {
    await admin.end().catch(() => undefined)
  }
}

// Written once in the data directory by `server.js owner`. Restarting never makes another key.
export const OWNER_KEY_FILE = 'owner.key'

// Create exclusively and force to disk. On Windows the data directory's ACL must protect the key.
export function writeKeyFile(path: string, key: string): void {
  let fd: number
  try {
    fd = openSync(path, 'wx', 0o600)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`${path} already exists: move it away to activate an owner`, { cause: error })
    throw error
  }
  try {
    writeSync(fd, `${key}\n`)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// `server.js owner <name>`: the first owner of an empty installation, with one key, written to OWNER_KEY_FILE
// in the data directory and never printed. The database is started as the server starts it (same checks of
// identity and key, and the revocation registry claimed), then the owner, the key and the general channel are
// made in one transaction, which commits only once the file
// is on disk. If anything fails the file is taken away again, so a key is on disk only when it opens something.
export async function activateOwner(database: PostgresDatabase, o: { dataDir: string; key: Uint8Array; migrations: Migration[]; name: string; revocations: string; now?: number }): Promise<{ person: Person; file: string }> {
  const pool = await startPostgres(database, o)
  try {
    await claimRevocations(database, o.key, o.revocations)
  } catch (error) {
    await pool.end().catch(() => undefined)
    throw error
  }
  const file = join(o.dataDir, OWNER_KEY_FILE)
  let written = false
  try {
    const out = await new PostgresPeople(pool).activateOwner(
      o.name,
      (key) => {
        writeKeyFile(file, key)
        written = true
      },
      o.now
    )
    if ('error' in out) throw new Error(out.error)
    return { person: out.person, file }
  } catch (error) {
    if (written) rmSync(file, { force: true })
    throw error
  } finally {
    await pool.end().catch(() => undefined)
  }
}

// The person with this id or name, while they have access, or the owner when nobody is named. Names are unique
// (person-names.ts).
export async function personHere(database: PostgresDatabase, who: string): Promise<{ id: string; name: string; owner: boolean }> {
  const pool = openPool(database.connection)
  try {
    const { rows } = await pool.query<{ id: string; name: string; owner: boolean; active: boolean }>(
      "SELECT id, name, role = 'owner' AS owner, active FROM people WHERE removed_at IS NULL AND CASE WHEN $1 = '' THEN role = 'owner' ELSE id = $1 OR lower(name) = lower($1) END", [who]
    )
    if (rows.length !== 1) throw new Error(who ? `Nobody with access here is called ${who}. No link was made` : 'There is no owner yet: activate one with `server.js owner <name>`. No link was made')
    if (!rows[0]!.active) throw new Error(`The account of ${rows[0]!.name} is suspended. Reactivate it in People and roles, which gives its new link. No link was made`)
    return rows[0]!
  } catch (error) {
    throw connectionRefusal(pool, error, database.connection, 'looking up who the link is for. No link was made') ?? error
  } finally {
    await pool.end().catch(() => undefined)
  }
}
