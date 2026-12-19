// A chat's opening on PostgreSQL (docs/postgres-opening.md), compared with the SQLite core's snapshot on the
// same install: the chat baseline's scenario (docs/chat-baseline.md), grown to 100 and then 1,000
// conversations and copied row by row into PostgreSQL. Each person's opening must hold the same
// conversations, unread counts, first pages and people as on SQLite, apart from one gap SQLite has and
// PostgreSQL closes. The queries it sends must not grow with the conversations, and no message outside the
// person's access may come along. Then both stores' openings are timed under the same conditions; no time
// limit is asserted. These tests start real PostgreSQL servers in Docker, so they run only with
// POSTGRES_PROOF=1, as the PostgreSQL proof workflow does.
//   POSTGRES_OPENING_SIZES    conversations in the install, in growing order (default 100,1000)
//   POSTGRES_OPENING_WARMUP   openings per person and store before measuring (default 1)
//   POSTGRES_OPENING_SAMPLES  measured openings per person and store (default 3)
//   POSTGRES_OPENING_OUT      a file for the results as JSON (left out: none)
// scripts/postgres-opening.mjs runs this file with more samples and prints the results.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { DatabaseSync } from 'node:sqlite'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openingFor, unreadCounts, type Opening } from '../src/core/postgres/opening'
import { bootInstall, fillConversations, idOf, open, writeHistory, type Install, type Snap, type Who } from './helpers/chat-baseline'
import { comparable, copyInstall, countingPool, stats, type Comparable, type Sent } from './helpers/postgres-opening'
import { cleanProof, connection, defaultRevocations, discardRevocations, loadProof, prepareProof, type ProofInstallation, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const whole = (name: string, fallback: number): number => {
  const n = Number(process.env[name] ?? fallback)
  if (!Number.isInteger(n) || n < 1) throw new Error(`${name} must be a positive whole number`)
  return n
}
const SIZES = (process.env['POSTGRES_OPENING_SIZES'] ?? '100,1000').split(',').map((s) => Number(s.trim()))
if (SIZES.some((n, i) => !Number.isInteger(n) || n < 7 || (i > 0 && n <= SIZES[i - 1]!))) throw new Error('POSTGRES_OPENING_SIZES must be growing whole numbers of at least 7')
const WARMUP = whole('POSTGRES_OPENING_WARMUP', 1)
const SAMPLES = whole('POSTGRES_OPENING_SAMPLES', 3)
const EVERYONE: Who[] = ['owner', 'admin', 'member', 'peer']
const MEASURED: Who[] = ['owner', 'admin', 'member']

// A closed channel's people who came in the same millisecond come in the order they were added on SQLite and
// by id on PostgreSQL: both are compared by time, then id.
const sortedPeople = (c: Comparable): Comparable => ({
  ...c,
  conversations: c.conversations.map((x) => (x.people ? { ...x, people: [...x.people].sort((a, b) => a.since - b.since || (a.id < b.id ? -1 : 1)) } : x))
})

// Statements sent more than once in one opening: one per conversation, say.
const repeated = (sent: Sent[]): string[] => {
  const seen = new Map<string, number>()
  for (const s of sent) seen.set(s.sql, (seen.get(s.sql) ?? 0) + 1)
  return [...seen].filter(([, n]) => n > 1).map(([sql]) => sql)
}

interface Measured {
  conversations: number
  messages: number
  bytes: number
  queries: number[]
  ms: ReturnType<typeof stats>
}

const results: {
  size: number
  conversations: number
  messages: number
  prepareMs: { sqlite: number; copy: number }
  people: Record<string, { sqlite: Measured; postgres: Measured; postgresStatements: string[] }>
}[] = []

describe.skipIf(!PROOF)('a chat opening on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let admin: Pool // the migration credentials: the copy and looking from outside the application
  let app: Pool // the application's credentials, as its server opens the chat
  let install: Install
  let serverVersion = ''

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-opening-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation]
    admin = new pg.Pool(connection(alpha, 'admin'))
    admin.on('error', () => undefined)
    app = await startInstallation(alpha)
    serverVersion = (await app.query<{ server_version: string }>('SHOW server_version')).rows[0]!.server_version
    install = await bootInstall()
    writeHistory(install)
  }, 300_000)

  afterAll(async () => {
    await app?.end().catch(() => undefined)
    await admin?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    // The registries outlive the proof (a copy may need them); this test's copies are gone, so they go too.
    if (root) discardRevocations(defaultRevocations(root))
    if (process.env['POSTGRES_OPENING_OUT']) {
      const sqlite = (new DatabaseSync(':memory:').prepare('SELECT sqlite_version() AS v').get() as { v: string }).v
      writeFileSync(process.env['POSTGRES_OPENING_OUT'], JSON.stringify({ node: process.version, sqlite, postgres: serverVersion, warmup: WARMUP, samples: SAMPLES, results }, null, 2))
    }
  }, 120_000)

  const sqliteOpening = async (who: Who): Promise<Snap> => (await open(install.core, install.ids[who])).snap
  const postgresOpening = (who: Who): Promise<Opening> => openingFor(app, { id: install.ids[who] })

  for (const size of SIZES) {
    describe(`with ${size} conversations`, () => {
      // Preparing is apart from measuring: SQLite grows to this size, then PostgreSQL gets a copy of it.
      let prepareMs = { sqlite: 0, copy: 0 }
      beforeAll(async () => {
        const start = performance.now()
        fillConversations(install, size)
        const filled = performance.now()
        const { heritageAt, rows } = await copyInstall(join(install.core.dataDir, 'tucano.db'), admin)
        prepareMs = { sqlite: +(filled - start).toFixed(1), copy: +(performance.now() - filled).toFixed(1) }
        expect(heritageAt).toBe(install.heritageAt)
        expect(rows['conversations']).toBe(size)
        expect(Number((await app.query<{ at: string }>('SELECT min(created_at) AS at FROM invites')).rows[0]!.at)).toBe(install.heritageAt)
      }, 300_000)

      it("opens with what the SQLite core opens for each person, and nothing outside their access", async () => {
        const owner = await sqliteOpening('owner')
        const general = 'general'
        const pair = idOf(install, 'pair:member/peer')
        const project = idOf(install, '#project-x (member, admin)')
        for (const who of EVERYONE) {
          const sqlite = who === 'owner' ? owner : await sqliteOpening(who)
          const postgres = await postgresOpening(who)
          const expected = sortedPeople(comparable(sqlite))
          if (who !== 'owner') {
            // The gap SQLite has (docs/chat-baseline.md, known gaps): with the line in place of what came before
            // the limit, it drops the older page of #general, though the messages there from after the limit are
            // theirs. PostgreSQL offers it from where the owner's opening offers it, a time after the limit.
            expect(sqlite.since?.[general], who).toBeUndefined()
            expect(owner.since?.[general]).toBeGreaterThan(install.heritageAt)
            expected.since[general] = owner.since![general]!
          }
          expect(sortedPeople(comparable(postgres)), who).toEqual(expected)

          // Nothing from before the limit in a channel but for the owner; no one else's conversations.
          const wire = JSON.stringify(postgres)
          if (who !== 'owner') {
            expect(postgres.messages.filter((m) => m.conversationId === general && m.at < install.heritageAt && m.author.kind !== 'system'), who).toEqual([])
            expect(wire, who).not.toContain('before invite:')
            expect(postgres.messages.filter((m) => m.id.startsWith('heritage:')).map((m) => m.conversationId), who).toEqual([general])
          }
          if (who !== 'member' && who !== 'peer') expect(wire.includes(pair) || wire.includes('pair: '), who).toBe(false)
          if (who === 'owner' || who === 'peer') expect(wire.includes(project) || wire.includes('project-x:'), who).toBe(false)
          if (who !== 'owner') expect(wire, who).not.toContain('owner dm:')
        }

        // The first page of #general: the newest 100 outside threads and the one tied with the oldest of them,
        // the old thread brought back by its newest reply, and the routine's request with its reply.
        const texts = (await postgresOpening('member')).messages.filter((m) => m.conversationId === general).map((m) => m.text)
        expect(texts).toEqual(expect.arrayContaining(['general 010', 'general 011', 'general 110', 'old thread: release checklist', 'old thread: first reply', 'old thread: newest reply', 'Summarize the day', 'routine reply: nothing urgent today', 'reply after invite to a thread from before it']))
        expect(texts).not.toContain('general 009')
      }, 300_000)

      it('sends the same queries for each person however many conversations there are, and times both stores', async () => {
        const counted = countingPool(app)
        const sqliteRuns: Record<string, { ms: number[]; queries: Set<number>; shape?: { conversations: number; messages: number; bytes: number } }> = {}
        const postgresRuns: Record<string, { ms: number[]; queries: Set<number>; shape?: { conversations: number; messages: number; bytes: number }; statements?: string[] }> = {}
        for (let round = 0; round < WARMUP + SAMPLES; round++) {
          // Alternate who opens first, and which store goes first for each person.
          for (const who of round % 2 ? [...MEASURED].reverse() : MEASURED) {
            for (const store of round % 2 ? (['postgres', 'sqlite'] as const) : (['sqlite', 'postgres'] as const)) {
              if (store === 'sqlite') {
                const { snap, queries, ms } = await open(install.core, install.ids[who])
                if (round < WARMUP) continue
                const r = (sqliteRuns[who] ??= { ms: [], queries: new Set() })
                r.ms.push(ms)
                r.queries.add(queries.total)
                r.shape ??= { conversations: snap.conversations.length, messages: snap.messages.length, bytes: Buffer.byteLength(JSON.stringify(comparable(snap))) }
              } else {
                const start = performance.now()
                const { out, sent } = await counted.record(() => openingFor(counted.pool, { id: install.ids[who] }))
                const ms = performance.now() - start
                if (round < WARMUP) continue
                const r = (postgresRuns[who] ??= { ms: [], queries: new Set() })
                r.ms.push(ms)
                r.queries.add(sent.length)
                r.statements ??= sent.map((s) => s.sql)
                r.shape ??= { conversations: out.conversations.length, messages: out.messages.length, bytes: Buffer.byteLength(JSON.stringify(comparable(out))) }
                // No statement is sent once per conversation, and messages are read only for the conversations
                // the person may read, once those were picked.
                expect(repeated(sent), who).toEqual([])
                const paged = sent.findIndex((s) => s.sql.includes('WITH pages AS'))
                expect(paged, who).toBeGreaterThan(sent.findIndex((s) => s.sql.includes('FROM conversations c')))
                expect(sent[paged]!.values[0], who).toEqual(out.conversations.map((c) => c.id))
              }
            }
          }
        }
        const people: (typeof results)[number]['people'] = {}
        for (const who of MEASURED) {
          const s = sqliteRuns[who]!
          const p = postgresRuns[who]!
          // The same opening runs the same queries every time, on both stores.
          expect(s.queries.size, who).toBe(1)
          expect(p.queries.size, who).toBe(1)
          people[who] = {
            sqlite: { ...s.shape!, queries: [...s.queries], ms: stats(s.ms) },
            postgres: { ...p.shape!, queries: [...p.queries], ms: stats(p.ms) },
            postgresStatements: p.statements!
          }
        }
        const messages = Number((await admin.query<{ n: string }>('SELECT count(*) AS n FROM messages')).rows[0]!.n)
        results.push({ size, conversations: size, messages, prepareMs, people })
        console.log(JSON.stringify(results.at(-1), (k, v: unknown) => (k === 'postgresStatements' ? undefined : v), 2))
      }, 600_000)
    })
  }

  it.skipIf(SIZES.length < 2)('sends as many queries with the most conversations as with the fewest, for every person', () => {
    expect(results.map((r) => r.size)).toEqual(SIZES)
    for (const who of MEASURED) {
      const counts = results.map((r) => r.people[who]!.postgres.queries[0])
      expect(new Set(counts).size, `${who}: ${counts.join(', ')}`).toBe(1)
      expect(results.map((r) => r.people[who]!.postgres.conversations).at(-1)).toBeGreaterThan(results[0]!.people[who]!.postgres.conversations)
    }
  })

  it("never follows a reply's thread into a conversation the person can't read", async () => {
    // The schema doesn't stop a reply in #general from naming a message of #project-x as its thread. The newest
    // reply there brings its thread back, but only what was said in #general.
    const project = idOf(install, '#project-x (member, admin)')
    await admin.query(
      `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES ('stray-reply', 'general', 'person', $1, 'stray reply', $2, 'px-1')`,
      [install.ids.admin, install.heritageAt + 10_000_000_000]
    )
    try {
      for (const who of ['owner', 'peer'] as const) {
        const opening = await postgresOpening(who)
        expect(opening.messages.find((m) => m.id === 'stray-reply'), who).toMatchObject({ conversationId: 'general', threadId: 'px-1' })
        const wire = JSON.stringify(opening)
        expect(wire.includes('project-x:') || opening.messages.some((m) => m.conversationId === project), who).toBe(false)
      }
      // Who reads both gets each message in its own conversation, once.
      const member = await postgresOpening('member')
      expect(member.messages.filter((m) => m.id === 'px-1').map((m) => m.conversationId)).toEqual([project])
    } finally {
      await admin.query("DELETE FROM messages WHERE id = 'stray-reply'")
    }
  })

  it('catches an opening that asks once per conversation', async () => {
    // The check above, on an opening that reads each conversation's unread count on its own.
    const counted = countingPool(app)
    const id = install.ids.member
    const { sent } = await counted.record(async () => {
      const opening = await openingFor(counted.pool, { id })
      for (const c of opening.conversations) await unreadCounts(counted.pool, [c.id], [id])
    })
    expect(repeated(sent)).toHaveLength(1)
    expect(sent.length).toBeGreaterThan(SIZES.at(-1)! / 2)
  })
})
