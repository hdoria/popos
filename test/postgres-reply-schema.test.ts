import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { COUNTS } from '../ops/installations'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { cleanProof, connection, defaultRevocations, discardRevocations, loadProof, prepareProof, scratchDatabase } from './helpers/postgres-proof'

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('PostgreSQL reply attempts', () => {
  let root: string
  let admin: pg.Pool
  let scratch: Awaited<ReturnType<typeof scratchDatabase>>

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-reply-schema-'))
    await prepareProof(root)
    const [alpha] = loadProof(root)
    admin = new pg.Pool(connection(alpha!, 'admin'))
    scratch = await scratchDatabase(alpha!, admin)
  }, 300_000)

  afterAll(async () => {
    await scratch?.drop()
    await admin?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('keeps old replies as first attempts and permits only a single chain with fresh sharing defaults', async () => {
    const { pool } = scratch
    const all = loadMigrations()
    await migrate(pool, all.filter((m) => m.version < 34))
    await pool.query(`
      INSERT INTO people (id, name, role, created_at) VALUES ('p', 'Reader', 'owner', 1);
      INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ('c', 'dm', 'a', 'p', 1);
      INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('a', 'Writer', 'writer', 1, 1);
      INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ('m', 'c', 'person', 'p', 'Question', 1);
      INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, created_at, status, shares_files, shares_personal_docs)
        VALUES ('first', 'a', 'c', 'm', 'p', 1, 'done', true, true)`)
    await migrate(pool, all)
    expect((await pool.query('SELECT parent_reply_id, truncated, retry_note, shares_files, shares_personal_docs FROM agent_replies')).rows)
      .toEqual([{ parent_reply_id: null, truncated: false, retry_note: null, shares_files: true, shares_personal_docs: true }])

    const insert = (id: string, parent: string | null, note: string | null = null) => pool.query(
      `INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, created_at, parent_reply_id, retry_note)
       VALUES ($1, 'a', 'c', 'm', 'p', 2, $2, $3)`, [id, parent, note])
    await expect(insert('duplicate', null)).rejects.toMatchObject({ code: '23505' })
    await expect(insert('orphan', 'missing')).rejects.toMatchObject({ code: '23503' })
    await expect(insert('self', 'self')).rejects.toMatchObject({ code: '23514' })
    await expect(pool.query("UPDATE agent_replies SET retry_note = 'note' WHERE id = 'first'")).rejects.toMatchObject({ code: '23514' })
    for (const note of ['', 'x'.repeat(1001)]) await expect(insert('bad', 'first', note)).rejects.toMatchObject({ code: '23514' })
    await pool.query("UPDATE agent_replies SET truncated = true WHERE id = 'first'")
    await insert('second', 'first', 'x'.repeat(1000))
    await expect(insert('sibling', 'first')).rejects.toMatchObject({ code: '23505' })
    for (const column of ['shares_files', 'shares_personal_docs', 'truncated']) {
      await expect(pool.query(`UPDATE agent_replies SET ${column} = true WHERE id = 'second'`)).rejects.toMatchObject({ code: '23514' })
    }
    await pool.query("UPDATE agent_replies SET status = 'failed', reason = 'timeout' WHERE id = 'second'")
    await insert('third', 'second', 'x')
    await pool.query("UPDATE agent_replies SET status = 'cancelled' WHERE id = 'third'")
    await insert('fourth', 'third')
    await pool.query("DELETE FROM agent_replies WHERE id = 'first'")
    expect((await pool.query('SELECT id FROM agent_replies')).rows).toEqual([])
  }, 60_000)

  it('counts what waits and runs, and the age of the oldest that waits, for the list of installations', async () => {
    const client = await scratch.pool.connect()
    try {
      const query = { rowMode: 'array', text: COUNTS } as const
      const none = await client.query<string[]>(query)
      expect(none.rows[0]?.slice(1)).toStrictEqual(['0', '0', '0'])
      expect(Number(none.rows[0]?.[0])).toBeGreaterThan(0)
      const now = Date.now()
      const ids = ['old', 'new', 'runs', 'ended']
      await client.query("INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) SELECT id, 'c', 'person', 'p', 'Question', 1 FROM unnest($1::text[]) id", [ids])
      await client.query(`INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, status, created_at)
        SELECT id, 'a', 'c', id, 'p', status, at FROM unnest($1::text[], $2::text[], $3::bigint[]) AS r (id, status, at)`, [ids, ['pending', 'pending', 'running', 'done'], [now - 700_000, now, now - 900_000, 1]])
      await client.query('SET default_transaction_read_only = on')
      const some = await client.query<string[]>(query)
      expect(some.rows[0]?.slice(1, 3)).toStrictEqual(['2', '1'])
      expect(Number(some.rows[0]?.[3])).toBeGreaterThanOrEqual(700_000)
      expect(Number(some.rows[0]?.[3])).toBeLessThan(760_000)
    } finally {
      client.release(true)
    }
  }, 60_000)
})
