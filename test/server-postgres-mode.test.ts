import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { describe, expect, it } from 'vitest'
import { PostgresStartupError } from '../src/core/postgres/installation'
import { loadMigrations } from '../src/core/postgres/migrations'
import { activateOwner, checkDatabase, OWNER_KEY_FILE, revocationsDir, serverDatabase, startPostgres, writeKeyFile, type PostgresDatabase } from '../src/server/postgres-mode'

const DB_URL = 'postgres://chat_app:s3cret@db.internal:6543/chat'

async function closedPort(): Promise<number> {
  const server = createServer()
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (!address || typeof address === 'string') throw new Error('no port')
  return address.port
}

describe('the database a server starts on', () => {
  it('refuses to start without a URL: there is no SQLite to fall back on', () => {
    for (const env of [{ TUCANO_DATA: '/srv/tucano' }, { TUCANO_DATABASE_URL: '' }, { TUCANO_TOKEN: 'chosen' }]) {
      expect(() => serverDatabase(env)).toThrow(/TUCANO_DATABASE_URL is not set: the server keeps its installation in PostgreSQL only/)
      expect(() => serverDatabase(env)).not.toThrow(/chosen/)
    }
  })

  it('starts on PostgreSQL with a URL and an installation id, migrating with the same role unless told otherwise', () => {
    const database = serverDatabase({ TUCANO_DATABASE_URL: DB_URL, TUCANO_INSTALLATION_ID: 'acme-1' })
    expect(database).toMatchObject({ installation: { id: 'acme-1', name: 'acme-1' } })
    expect(database.connection).toMatchObject({ connectionString: DB_URL, host: 'db.internal', port: 6543 })
    expect(database.migrationConnection).toEqual(database.connection)
  })

  it('migrates with the role named for it, and keeps the name given', () => {
    const admin = 'postgresql://postgres:other@db.internal/chat'
    const database = serverDatabase({ TUCANO_DATABASE_URL: DB_URL, TUCANO_DATABASE_MIGRATION_URL: admin, TUCANO_INSTALLATION_ID: 'acme-1', TUCANO_INSTALLATION_NAME: ' Acme ' })
    expect(database).toMatchObject({ installation: { id: 'acme-1', name: 'Acme' }, migrationConnection: { connectionString: admin, host: 'db.internal' } })
  })

  it('refuses a PostgreSQL setting without the URL, and names it', () => {
    for (const env of [{ TUCANO_INSTALLATION_ID: 'acme-1' }, { TUCANO_DATABASE_MIGRATION_URL: DB_URL }, { TUCANO_INSTALLATION_NAME: 'Acme' }]) {
      expect(() => serverDatabase(env)).toThrow(/without TUCANO_DATABASE_URL/)
    }
  })

  it('refuses a server token, where the owner signs in with a key of their own', () => {
    expect(() => serverDatabase({ TUCANO_DATABASE_URL: DB_URL, TUCANO_INSTALLATION_ID: 'acme-1', TUCANO_TOKEN: 'chosen' })).toThrow(/TUCANO_TOKEN set with TUCANO_DATABASE_URL/)
    expect(() => serverDatabase({ TUCANO_DATABASE_URL: DB_URL, TUCANO_INSTALLATION_ID: 'acme-1', TUCANO_TOKEN: 'chosen' })).not.toThrow(/chosen/)
  })

  it('refuses an installation id a revocation registry cannot be named after', () => {
    for (const id of [undefined, '', 'acme/1', '../acme', 'a'.repeat(65)]) {
      expect(() => serverDatabase({ TUCANO_DATABASE_URL: DB_URL, TUCANO_INSTALLATION_ID: id })).toThrow(/TUCANO_INSTALLATION_ID/)
    }
  })

  it('refuses a URL that is not PostgreSQL, without repeating the password', () => {
    for (const [setting, value] of [
      ['TUCANO_DATABASE_URL', 'mysql://chat_app:s3cret@db.internal/chat'],
      ['TUCANO_DATABASE_URL', 'chat_app:s3cret@db.internal'],
      ['TUCANO_DATABASE_MIGRATION_URL', 'https://postgres:s3cret@db.internal/chat']
    ] as const) {
      const env = { TUCANO_DATABASE_URL: DB_URL, TUCANO_INSTALLATION_ID: 'acme-1', [setting]: value }
      expect(() => serverDatabase(env)).toThrow(setting)
      expect(() => serverDatabase(env)).not.toThrow(/s3cret/)
    }
  })
})

describe('starting on PostgreSQL', () => {
  const database = (port: number): PostgresDatabase => serverDatabase({ TUCANO_DATABASE_URL: `postgres://chat_app:unused@127.0.0.1:${port}/chat`, TUCANO_INSTALLATION_ID: 'acme-1' })

  it('fails with a connection error when PostgreSQL cannot be reached', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pg-server-'))
    const starting = startPostgres(database(await closedPort()), { dataDir, key: Buffer.alloc(32, 1), migrations: loadMigrations() })
    await expect(starting).rejects.toBeInstanceOf(PostgresStartupError)
    await expect(starting).rejects.toMatchObject({ reason: 'connection' })
    expect(readdirSync(dataDir)).toEqual([])
  })

  it('refuses a confirmed SQLite restore before connecting, and leaves it where it is', async () => {
    for (const marker of ['ready.json', 'finish.json']) {
      const dataDir = mkdtempSync(join(tmpdir(), 'pg-server-'))
      mkdirSync(join(dataDir, 'restore'))
      writeFileSync(join(dataDir, 'restore', marker), '{}')
      const starting = startPostgres(database(await closedPort()), { dataDir, key: Buffer.alloc(32, 1), migrations: loadMigrations() })
      await expect(starting).rejects.toThrow(/confirmed restore is waiting/)
      await expect(starting).rejects.not.toBeInstanceOf(PostgresStartupError)
      expect(readdirSync(join(dataDir, 'restore'))).toEqual([marker])
    }
  })
})

describe('what the database must be', () => {
  const reports = (number: number, version: string, encoding: string) =>
    checkDatabase({ query: async () => ({ rows: [{ number, version, encoding }] }) } as unknown as Pool, 'db:5432')

  it('takes PostgreSQL 17 or newer in UTF8 and names what it refuses', async () => {
    await reports(170000, '17.0', 'UTF8')
    await reports(180007, '18.7', 'UTF8')
    await expect(reports(160016, '16.16 (Debian)', 'UTF8')).rejects.toThrow('The database at db:5432 runs PostgreSQL 16.16 (Debian): this server needs 17 or newer')
    await expect(reports(180007, '18.7', 'LATIN1')).rejects.toThrow('The database at db:5432 is encoded in LATIN1: this server needs UTF8')
  })
})

describe("the owner's key file", () => {
  it('creates a new file, sets mode 0600 on POSIX and never overwrites it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg-owner-'))
    const file = join(dir, OWNER_KEY_FILE)
    writeKeyFile(file, 'p_first')
    expect(readFileSync(file, 'utf8')).toBe('p_first\n')
    // On Windows, Node's mode bits do not distinguish owner, group and others.
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600)
    expect(() => writeKeyFile(file, 'p_second')).toThrow(/already exists/)
    expect(readFileSync(file, 'utf8')).toBe('p_first\n')
  })

  it('is not written when PostgreSQL cannot be reached', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'pg-owner-'))
    const parsed = serverDatabase({ TUCANO_DATABASE_URL: `postgres://chat_app:unused@127.0.0.1:${await closedPort()}/chat`, TUCANO_INSTALLATION_ID: 'acme-1' })
    const revocations = mkdtempSync(join(tmpdir(), 'pg-owner-registry-'))
    await expect(activateOwner(parsed, { dataDir, key: Buffer.alloc(32, 1), migrations: loadMigrations(), name: 'Ana Ficticia', revocations })).rejects.toMatchObject({ reason: 'connection' })
    expect(readdirSync(dataDir)).toEqual([])
    expect(readdirSync(revocations)).toEqual([])
  })
})

describe('where the revocation registry lives', () => {
  it('defaults to a sibling directory with mode 0700 on POSIX and accepts TUCANO_REVOCATIONS', () => {
    const base = mkdtempSync(join(tmpdir(), 'pg-registry-'))
    const data = join(base, 'data')
    mkdirSync(data)
    const dir = revocationsDir({}, data)
    expect(dir).toBe(`${data}-revocations`)
    if (process.platform !== 'win32') expect(statSync(dir).mode & 0o777).toBe(0o700)
    const chosen = join(base, 'elsewhere', 'registries')
    expect(revocationsDir({ TUCANO_REVOCATIONS: chosen }, data)).toBe(chosen)
    expect(existsSync(chosen)).toBe(true)
  })

  it('is never in the data directory, around it, a link or a file', () => {
    const base = mkdtempSync(join(tmpdir(), 'pg-registry-'))
    const data = join(base, 'data')
    mkdirSync(data)
    expect(() => revocationsDir({ TUCANO_REVOCATIONS: join(data, 'revocations') }, data)).toThrow(/TUCANO_REVOCATIONS/)
    expect(() => revocationsDir({ TUCANO_REVOCATIONS: data }, data)).toThrow(/TUCANO_REVOCATIONS/)
    expect(() => revocationsDir({ TUCANO_REVOCATIONS: base }, data)).toThrow(/TUCANO_REVOCATIONS/)
    symlinkSync(data, join(base, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    expect(() => revocationsDir({ TUCANO_REVOCATIONS: join(base, 'link') }, data)).toThrow(/TUCANO_REVOCATIONS/)
    writeFileSync(join(base, 'file'), '')
    expect(() => revocationsDir({ TUCANO_REVOCATIONS: join(base, 'file') }, data)).toThrow(/TUCANO_REVOCATIONS/)
    expect(readdirSync(data)).toEqual([])
  })

  it('is a PostgreSQL setting: set alone, the server refuses and names it', () => {
    expect(() => serverDatabase({ TUCANO_REVOCATIONS: '/srv/registries' })).toThrow(/TUCANO_REVOCATIONS set without TUCANO_DATABASE_URL/)
  })
})
