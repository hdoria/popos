import pg from 'pg'
import type { Pool, PoolConfig } from 'pg'
import { claimIdentity, keyFingerprint, openInstallation, PostgresStartupError } from '../core/postgres/installation'
import { migrate, type Migration } from '../core/postgres/migrations'
import { INSTALLATION_ID } from '../core/postgres/revocations'
import { restorePending } from '../core/restore'

export type ServerDatabase = { kind: 'sqlite' } | PostgresDatabase

export interface PostgresDatabase {
  kind: 'postgres'
  connection: PoolConfig
  migrationConnection: PoolConfig
  installation: { id: string; name: string }
}

const URL_SETTING = 'TUCANO_DATABASE_URL'
const POSTGRES_SETTINGS = ['TUCANO_DATABASE_MIGRATION_URL', 'TUCANO_INSTALLATION_ID', 'TUCANO_INSTALLATION_NAME']

export function serverDatabase(env: NodeJS.ProcessEnv): ServerDatabase {
  const url = env[URL_SETTING]
  if (!url) {
    const stray = POSTGRES_SETTINGS.filter((name) => env[name])
    if (stray.length) throw new Error(`${stray.join(', ')} set without ${URL_SETTING}: set ${URL_SETTING} to start on PostgreSQL, or unset them to start on SQLite`)
    return { kind: 'sqlite' }
  }
  const id = env['TUCANO_INSTALLATION_ID'] ?? ''
  if (!INSTALLATION_ID.test(id)) throw new Error('TUCANO_INSTALLATION_ID must be 1 to 64 letters, digits or hyphens to start on PostgreSQL')
  const connection = postgresUrl(URL_SETTING, url)
  const migrationUrl = env['TUCANO_DATABASE_MIGRATION_URL']
  return {
    kind: 'postgres',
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

export async function startPostgres(database: PostgresDatabase, { dataDir, key, migrations }: { dataDir: string; key: Uint8Array; migrations: Migration[] }): Promise<Pool> {
  if (restorePending(dataDir)) throw new Error(`A confirmed restore is waiting in ${dataDir}/restore. It restores SQLite files, which an installation on PostgreSQL does not read: move that folder out of the data directory to start`)
  const identity = { ...database.installation, keyFingerprint: keyFingerprint(key) }
  const admin = new pg.Pool({ connectionTimeoutMillis: 5_000, ...database.migrationConnection })
  admin.on('error', () => undefined)
  try {
    try {
      await admin.query('SELECT 1')
    } catch (error) {
      throw new PostgresStartupError('connection', `Cannot connect to PostgreSQL at ${where(database.migrationConnection)} to migrate it: ${(error as Error).message}`, { cause: error })
    }
    try {
      const { rows } = await admin.query<{ named: boolean }>(`SELECT to_regclass('meta.installation') IS NOT NULL AS named`)
      const named = rows[0]?.named === true
      if (named) await claimIdentity(admin, identity)
      await migrate(admin, migrations)
      if (!named) await claimIdentity(admin, identity)
    } catch (error) {
      if (error instanceof PostgresStartupError) throw error
      throw new PostgresStartupError('schema', `Cannot migrate the database at ${where(database.migrationConnection)}: ${(error as Error).message}`, { cause: error })
    }
  } finally {
    await admin.end().catch(() => undefined)
  }
  return openInstallation({ connection: database.connection, identity, migrations })
}
