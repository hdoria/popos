// Comparing a chat's opening on PostgreSQL with the SQLite core's (docs/postgres-opening.md): the same install
// copied row by row into PostgreSQL, a pool that counts the queries an opening sends, and what both openings
// can be compared on.
import { DatabaseSync } from 'node:sqlite'
import type { Pool, PoolClient, QueryConfig } from 'pg'
import type { Conversation, Message, Person } from '../../src/shared/types'

type Row = Record<string, unknown>

// The tables an opening reads, emptied, then filled with what the SQLite install at `file` holds: people,
// invites, conversations and their people, messages in the order they were written, unread marks and
// routines. Ids and times are kept. SQLite notes its history limit when the first invite is made, and
// PostgreSQL takes it from that invite's time, so the copy gives the first invite the noted time. Runs with
// the migration credentials, in one transaction.
export async function copyInstall(file: string, admin: Pool): Promise<{ heritageAt: number; rows: Record<string, number> }> {
  const sqlite = new DatabaseSync(file, { readOnly: true })
  const all = (sql: string): Row[] => sqlite.prepare(sql).all() as Row[]
  const json = (v: unknown): unknown => (typeof v === 'string' ? JSON.parse(v) : null)
  let heritageAt: number
  const tables: [string, string, Row[]][] = []
  try {
    heritageAt = Number((sqlite.prepare("SELECT value FROM meta WHERE key = 'heritageAt'").get() as Row | undefined)?.['value'] ?? 0)
    const invites = all('SELECT * FROM invites ORDER BY created_at, rowid')
    const first = invites[0]
    tables.push(
      ['people', 'id text, name text, role text, about text, picture text, access jsonb, created_at bigint, removed_at bigint', all('SELECT * FROM people ORDER BY rowid').map((r) => ({ ...r, access: json(r['access']) }))],
      [
        'invites',
        'hash text, role text, name text, about text, access jsonb, created_by text, created_at bigint, expires_at bigint, used_at bigint, used_by text',
        invites.map((r) => ({ ...r, access: json(r['access']), created_at: r === first && heritageAt ? heritageAt : r['created_at'] }))
      ],
      ['conversations', 'id text, kind text, name text, closed boolean, pair boolean, owner text, created_by text, created_at bigint', all('SELECT * FROM conversations ORDER BY rowid').map((r) => ({ ...r, closed: r['closed'] === 1, pair: r['pair'] === 1 }))],
      ['conversation_people', 'conversation_id text, person_id text, joined_at bigint', all('SELECT * FROM conversation_people ORDER BY rowid')],
      ['messages', 'id text, conversation_id text, author_kind text, author_id text, text text, at bigint, thread_id text', all('SELECT * FROM messages ORDER BY rowid')],
      ['unread', 'person_id text, message_id text', all('SELECT DISTINCT person_id, message_id FROM unread ORDER BY rowid')],
      [
        'routines',
        'id text, name text, agent_id text, conversation_id text, owner text, scope text, prompt text, days text, time text, enabled boolean, next_at bigint, last_at bigint, created_at bigint',
        all('SELECT * FROM routines ORDER BY rowid').map((r) => ({ ...r, owner: r['owner'] ?? r['created_by'] ?? null, scope: r['scope'] ?? 'me', enabled: r['enabled'] === 1 }))
      ]
    )
  } finally {
    sqlite.close()
  }
  const client = await admin.connect()
  const rows: Record<string, number> = {}
  try {
    await client.query('BEGIN')
    await client.query(`TRUNCATE ${tables.map(([t]) => t).join(', ')}, person_keys, activity, read_state RESTART IDENTITY CASCADE`)
    for (const [table, columns, list] of tables) {
      const names = columns.split(', ').map((c) => c.split(' ')[0]).join(', ')
      // Inserted in the order they were written: a message's seq follows SQLite's rowid.
      const out = await client.query(
        `INSERT INTO ${table} (${names}) SELECT ${names} FROM jsonb_to_recordset($1::jsonb) AS r(${columns}, n int) ORDER BY n`,
        [JSON.stringify(list.map((r, n) => ({ ...r, n })))]
      )
      rows[table] = out.rowCount ?? 0
    }
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    client.release()
  }
  return { heritageAt, rows }
}

// A statement an opening sent, with its values.
export interface Sent {
  sql: string
  values: unknown[]
}

// A pool whose connections note every statement sent while `log` is set. Statements outside an opening go
// unnoted.
export function countingPool(pool: Pool): { pool: Pool; record: <T>(fn: () => Promise<T>) => Promise<{ out: T; sent: Sent[] }> } {
  let log: Sent[] | undefined
  const note = (args: unknown[]): void => {
    const [first, second] = args as [string | QueryConfig, unknown[] | undefined]
    const sql = typeof first === 'string' ? first : first.text
    log?.push({ sql: sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim(), values: (typeof first === 'string' ? second : first.values) ?? [] })
  }
  const wrapClient = (client: PoolClient): PoolClient =>
    new Proxy(client, {
      get(target, prop, receiver) {
        if (prop === 'query') return (...args: unknown[]) => (note(args), (target.query as (...a: unknown[]) => unknown)(...args))
        const value = Reflect.get(target, prop, receiver) as unknown
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
      }
    })
  const counted = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'connect') return async () => wrapClient(await target.connect())
      if (prop === 'query') return (...args: unknown[]) => (note(args), (target.query as (...a: unknown[]) => unknown)(...args))
      const value = Reflect.get(target, prop, receiver) as unknown
      return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value
    }
  })
  return {
    pool: counted,
    record: async (fn) => {
      const sent: Sent[] = []
      log = sent
      try {
        return { out: await fn(), sent }
      } finally {
        log = undefined
      }
    }
  }
}

// What both stores' openings hold and can be compared on. A conversation's agents, topic and summary, a
// message's run, routine or title, and a person's devices are not in the PostgreSQL schema yet.
export interface Comparable {
  you: string
  people: Pick<Person, 'id' | 'name' | 'role' | 'about' | 'access'>[]
  conversations: Pick<Conversation, 'id' | 'kind' | 'name' | 'label' | 'owner' | 'createdBy' | 'people' | 'pair' | 'createdAt' | 'lastAt' | 'unread'>[]
  messages: Pick<Message, 'id' | 'conversationId' | 'author' | 'text' | 'at' | 'threadId'>[]
  since: Record<string, number>
}

const defined = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T

// Conversations made in the same millisecond come in the order they were made on SQLite and by id on
// PostgreSQL: both are sorted by time, then id.
export function comparable(o: { you: string; people: Person[]; conversations: Conversation[]; messages: Message[]; since?: Record<string, number> }): Comparable {
  return {
    you: o.you,
    people: o.people.map((p) => defined({ id: p.id, name: p.name, role: p.role, about: p.about, access: p.access })),
    conversations: o.conversations
      .map((c) => defined({ id: c.id, kind: c.kind, name: c.name, label: c.label, owner: c.owner, createdBy: c.createdBy, people: c.people, pair: c.pair, createdAt: c.createdAt, lastAt: c.lastAt, unread: c.unread ?? 0 }))
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    messages: o.messages.map((m) => defined({ id: m.id, conversationId: m.conversationId, author: m.author, text: m.text, at: m.at, threadId: m.threadId })),
    since: o.since ?? {}
  }
}

export const stats = (ms: number[]): { median: number; p95: number; min: number; max: number } => {
  const s = [...ms].sort((a, b) => a - b)
  const n = s.length
  const round = (x: number): number => +x.toFixed(2)
  return { median: round((s[Math.floor((n - 1) / 2)]! + s[Math.floor(n / 2)]!) / 2), p95: round(s[Math.ceil(n * 0.95) - 1]!), min: round(s[0]!), max: round(s[n - 1]!) }
}
