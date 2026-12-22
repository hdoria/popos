// The Drizzle schema (src/core/postgres/schema.ts) against a PostgreSQL database the SQL migrations built, read from
// its catalog: the same tables in public and meta, and for each its columns (type, nullability, default, identity),
// primary key, unique constraints, foreign keys (columns, target, ON DELETE and ON UPDATE), checks and indexes
// (uniqueness, method, columns or expressions, order, predicate). Then Drizzle reads every table with the
// application's credentials, in the stores' own transaction.
//
// Not compared: constraint names other than checks' (Drizzle names primary and foreign keys its own way and never
// sends them, since it creates nothing here), check and predicate expressions beyond their text as PostgreSQL prints
// it, identity sequence options, operator classes and collations, grants, and the rows a migration seeds. These tests
// start real PostgreSQL servers in Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { is, SQL, sql } from 'drizzle-orm'
import { getTableConfig, type IndexedColumn, PgDialect, PgTable } from 'drizzle-orm/pg-core'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { drizzleOn } from '../src/core/postgres/drizzle'
import { loadMigrations } from '../src/core/postgres/migrations'
import * as schema from '../src/core/postgres/schema'
import { transaction } from '../src/core/postgres/transaction'
import { cleanProof, connection, defaultRevocations, discardRevocations, loadProof, prepareProof, type ProofInstallation, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

const TABLES: PgTable[] = Object.values(schema as Record<string, unknown>).flatMap((v) => (is(v, PgTable) ? [v] : []))
const dialect = new PgDialect()
const text = (s: SQL): string => {
  const { sql: out, params } = dialect.sqlToQuery(s)
  if (params.length) throw new Error(`a schema expression takes no parameters: ${out}`)
  return out
}
const qualified = (t: PgTable): string => {
  const { schema: ns, name } = getTableConfig(t)
  return `${ns ?? 'public'}.${name}`
}
const ACTION: Record<string, string> = { a: 'no action', r: 'restrict', c: 'cascade', n: 'set null', d: 'set default' }
const byName = <T extends { name: string }>(rows: T[]): T[] => [...rows].sort((a, b) => a.name.localeCompare(b.name))

describe.skipIf(!PROOF)('the Drizzle schema of PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let admin: Pool // the migration credentials, to read the catalog
  let app: Pool // the application's, as a server opens it
  const rows = async <T extends pg.QueryResultRow>(text: string, values: unknown[] = []): Promise<T[]> => (await admin.query<T>(text, values)).rows

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-drizzle-schema-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation]
    admin = new pg.Pool(connection(alpha, 'admin'))
    admin.on('error', () => undefined)
    app = await startInstallation(alpha)
  }, 300_000)

  afterAll(async () => {
    await app?.end().catch(() => undefined)
    await admin?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('describes every table the migrations and their runner create, and no other', async () => {
    const found = await rows<{ name: string }>(`
      SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname IN ('public', 'meta') ORDER BY 1`)
    expect(TABLES.map(qualified).sort()).toEqual(found.map((r) => r.name))
  })

  it.each(TABLES.map((t) => [qualified(t), t] as const))('%s: columns, types, nullability, defaults and identity', async (name, table) => {
    const db = await rows<{ name: string; type: string; not_null: boolean; def: string | null; identity: string; generated: string }>(
      `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull AS not_null,
              pg_get_expr(d.adbin, d.adrelid) AS def, a.attidentity AS identity, a.attgenerated AS generated
       FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
       WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
      [name]
    )
    const { columns } = getTableConfig(table)
    expect(columns.map((c) => c.name).sort()).toEqual(db.map((c) => c.name).sort())
    for (const c of columns) {
      const row = db.find((r) => r.name === c.name)!
      const where = `${name}.${c.name}`
      expect(c.getSQLType(), where).toBe(row.type)
      expect(c.notNull, where).toBe(row.not_null)
      expect(c.generatedIdentity?.type === 'always' ? 'a' : c.generatedIdentity?.type === 'byDefault' ? 'd' : '', where).toBe(row.identity)
      expect(c.generated ? 's' : '', `${where} is generated`).toBe(row.generated)
      if (c.generated) {
        expect(text(c.generated.as as SQL), where).toBe(row.def)
        continue
      }
      expect(c.default !== undefined, `${where} has a default`).toBe(row.def !== null)
      if (row.def === null) continue
      if (is(c.default, SQL)) {
        expect(text(c.default), where).toBe(row.def)
      } else {
        // The value each default gives, cast back to text by PostgreSQL on both sides.
        const [given] = await rows<{ db: string; drizzle: string }>(`SELECT (${row.def})::text AS db, $1::${row.type}::text AS drizzle`, [c.mapToDriverValue(c.default)])
        expect(given!.drizzle, where).toBe(given!.db)
      }
    }
  })

  it.each(TABLES.map((t) => [qualified(t), t] as const))('%s: primary key, unique constraints, foreign keys and checks', async (name, table) => {
    const constraints = await rows<{ name: string; kind: string; columns: string[]; target: string | null; target_columns: string[] | null; on_delete: string; on_update: string; def: string }>(
      `SELECT con.conname AS name, con.contype AS kind,
              ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.i)::text[] AS columns,
              CASE WHEN con.contype = 'f' THEN con.confrelid::regclass::text END AS target,
              CASE WHEN con.contype = 'f' THEN ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(n, i) JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.i)::text[] END AS target_columns,
              con.confdeltype AS on_delete, con.confupdtype AS on_update, pg_get_constraintdef(con.oid) AS def
       FROM pg_constraint con WHERE con.conrelid = $1::regclass AND con.contype <> 'n' ORDER BY con.conname`,
      [name]
    )
    // PostgreSQL 18 also lists each NOT NULL as a constraint; nullability is compared with the columns.
    const of = (kind: string) => constraints.filter((c) => c.kind === kind)
    const config = getTableConfig(table)
    expect(of('p').length + of('u').length + of('f').length + of('c').length, 'only these kinds of constraint').toBe(constraints.length)

    const primary = config.primaryKeys.length ? config.primaryKeys.map((k) => k.columns.map((c) => c.name)) : [config.columns.filter((c) => c.primary).map((c) => c.name)]
    expect(primary.filter((k) => k.length)).toEqual(of('p').map((c) => c.columns))

    const uniques = [...config.uniqueConstraints.map((u) => u.columns.map((c) => c.name)), ...config.columns.filter((c) => c.isUnique).map((c) => [c.name])]
    expect(uniques.map(String).sort()).toEqual(of('u').map((c) => String(c.columns)).sort())

    const qualify = (t: string): string => (t.includes('.') ? t : `public.${t}`)
    const foreign = config.foreignKeys.map((fk) => {
      const r = fk.reference()
      return { columns: r.columns.map((c) => c.name), target: qualified(r.foreignTable), targetColumns: r.foreignColumns.map((c) => c.name), onDelete: fk.onDelete ?? 'no action', onUpdate: fk.onUpdate ?? 'no action' }
    })
    const key = (f: { columns: string[] }) => String(f.columns)
    expect(foreign.sort((a, b) => key(a).localeCompare(key(b)))).toEqual(
      of('f')
        .map((c) => ({ columns: c.columns, target: qualify(c.target!), targetColumns: c.target_columns!, onDelete: ACTION[c.on_delete], onUpdate: ACTION[c.on_update] }))
        .sort((a, b) => key(a).localeCompare(key(b)))
    )

    expect(byName(config.checks.map((c) => ({ name: c.name, def: `CHECK (${text(c.value)})` })))).toEqual(byName(of('c').map((c) => ({ name: c.name, def: c.def }))))
  })

  it.each(TABLES.map((t) => [qualified(t), t] as const))('%s: indexes', async (name, table) => {
    // The indexes that back no constraint: a primary key's or a unique constraint's are compared above.
    const db = await rows<{ name: string; unique: boolean; method: string; columns: string[]; descending: boolean[]; predicate: string | null }>(
      `SELECT c.relname AS name, ix.indisunique AS unique, am.amname AS method,
              ARRAY(SELECT pg_get_indexdef(ix.indexrelid, k, true) FROM generate_series(1, ix.indnkeyatts) k ORDER BY k)::text[] AS columns,
              ARRAY(SELECT (ix.indoption[k - 1] & 1) = 1 FROM generate_series(1, ix.indnkeyatts) k ORDER BY k) AS descending,
              pg_get_expr(ix.indpred, ix.indrelid) AS predicate
       FROM pg_index ix JOIN pg_class c ON c.oid = ix.indexrelid JOIN pg_am am ON am.oid = c.relam
       WHERE ix.indrelid = $1::regclass AND NOT EXISTS (SELECT 1 FROM pg_constraint con WHERE con.conindid = ix.indexrelid)`,
      [name]
    )
    const drizzle = getTableConfig(table).indexes.map(({ config: i }) => ({
      name: i.name!,
      unique: i.unique,
      method: i.method ?? 'btree',
      columns: i.columns.map((c) => (is(c, SQL) ? text(c) : (c as IndexedColumn).name!)),
      descending: i.columns.map((c) => !is(c, SQL) && (c as IndexedColumn).indexConfig.order === 'desc'),
      predicate: i.where ? text(i.where) : null
    }))
    expect(byName(drizzle)).toEqual(byName(db))
  })

  it('reads every table with Drizzle, with the application credentials, in a transaction of the stores', async () => {
    const counts = await transaction(app, async (c) => {
      const db = drizzleOn(c)
      const out: Record<string, number> = {}
      for (const t of TABLES) out[qualified(t)] = (await db.select().from(t)).length
      return out
    })
    expect(Object.keys(counts).sort()).toEqual(TABLES.map(qualified).sort())
    expect(counts['meta.installation']).toBe(1)
    const applied = await transaction(app, (c) => drizzleOn(c).select({ version: schema.schemaMigrations.version, checksum: schema.schemaMigrations.checksum }).from(schema.schemaMigrations).orderBy(schema.schemaMigrations.version))
    expect(applied).toEqual(loadMigrations().map(({ version, checksum }) => ({ version, checksum })))
  })

  it('runs on the connection and in the transaction of its caller, and goes with its rollback', async () => {
    const id = `drizzle-${Math.random()}`
    const refused = await transaction(app, async (c) => {
      const db = drizzleOn(c)
      const plain = (await c.query<{ pid: number; xid: string }>('SELECT pg_backend_pid() AS pid, txid_current()::text AS xid')).rows[0]!
      const ours = (await db.execute<{ pid: number; xid: string }>(sql`SELECT pg_backend_pid() AS pid, txid_current()::text AS xid`)).rows[0]!
      expect(ours).toEqual(plain)
      await db.insert(schema.activity).values({ id, at: 1, kind: 'test' })
      expect((await c.query('SELECT 1 FROM activity WHERE id = $1', [id])).rowCount).toBe(1)
      return 'refused'
    })
    expect(refused).toBe('refused')
    expect((await admin.query('SELECT 1 FROM activity WHERE id = $1', [id])).rowCount).toBe(0)
  })
})
