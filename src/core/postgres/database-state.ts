// What an installation's database holds at one point, so a restored copy can be compared with the original
// (docs/postgres-restore.md). ops/backup.ts reads it on a host without node_modules, so nothing here may import a
// package at run time.
import type { Pool } from 'pg'

// The schemas a copy holds: the installation's tables, and its identity and record of migrations.
const SCHEMAS = ['public', 'meta']

// A table's number of rows and a digest of their content.
export interface TableState {
  rows: number
  digest: string
}

export interface DatabaseState {
  installation: { id: string; name: string; keyFingerprint: string } | null
  migrations: { version: number; name: string; checksum: string }[]
  tables: Record<string, TableState>
}

// Read in the caller's transaction, as a role that reads every table. No table or migration is named here, so the
// state covers whatever the migrations created. A table's digest is the sum of its rows' own digests: any order
// gives the same one, and PostgreSQL never holds more than a row at a time.
export async function databaseState(db: Pick<Pool, 'query'>): Promise<DatabaseState> {
  const installation = (await db.query<{ id: string; name: string; key_fingerprint: string }>('SELECT id, name, key_fingerprint FROM meta.installation')).rows[0]
  const migrations = (await db.query<{ version: number; name: string; checksum: string }>('SELECT version, name, checksum FROM meta.schema_migrations ORDER BY version')).rows
  const { rows: names } = await db.query<{ name: string; quoted: string }>(
    `SELECT n.nspname || '.' || c.relname AS name, format('%I.%I', n.nspname, c.relname) AS quoted
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1::text[]) ORDER BY 1`,
    [SCHEMAS]
  )
  const tables: Record<string, TableState> = {}
  for (const { name, quoted } of names) {
    const { rows } = await db.query<{ rows: string; digest: string }>(
      `SELECT count(*)::text AS rows, coalesce(sum(('x' || left(md5(t::text), 16))::bit(64)::bigint::numeric), 0)::text AS digest FROM ${quoted} t`
    )
    tables[name] = { rows: Number(rows[0]!.rows), digest: rows[0]!.digest }
  }
  return {
    installation: installation ? { id: installation.id, name: installation.name, keyFingerprint: installation.key_fingerprint } : null,
    migrations: migrations.map((m) => ({ version: Number(m.version), name: m.name, checksum: m.checksum })),
    tables
  }
}

// How a restored database differs from what its copy says it holds, or undefined when it doesn't.
export function stateDifference(restored: DatabaseState, copy: DatabaseState): string | undefined {
  if (JSON.stringify(restored.installation) !== JSON.stringify(copy.installation)) return 'the installation identity differs'
  if (JSON.stringify(restored.migrations) !== JSON.stringify(copy.migrations)) return 'the migrations differ'
  const names = new Set([...Object.keys(restored.tables), ...Object.keys(copy.tables)])
  for (const name of [...names].sort()) {
    const a = restored.tables[name]
    const b = copy.tables[name]
    if (!a || !b) return `${name} is ${a ? 'not in the copy' : 'missing'}`
    if (a.rows !== b.rows) return `${name} holds ${a.rows} rows, not the copy's ${b.rows}`
    if (a.digest !== b.digest) return `${name} holds other rows than the copy`
  }
  return undefined
}
