// Compare PostgreSQL openings against the recorded four-person contract (docs/postgres-opening.md).
// With POSTGRES_PROOF=1 this starts disposable servers in Docker. Query counts are checked, latency is reported.
//   POSTGRES_OPENING_SIZES    conversations in the install, in growing order (default 100,1000)
//   POSTGRES_OPENING_WARMUP   openings per person before measuring (default 1)
//   POSTGRES_OPENING_SAMPLES  measured openings per person (default 3)
//   POSTGRES_OPENING_OUT      a file for the results as JSON (left out: none)
// scripts/postgres-opening.mjs runs this file with more samples and prints the results.
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresChat, type ChatDelivery } from '../src/core/postgres/chat'
import { openingFor, unreadCounts, type Opening } from '../src/core/postgres/opening'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresRoutines } from '../src/core/postgres/routines'
import { lang, setLang } from '../src/shared/lang'
import views from './fixtures/chat-baseline/views.json' with { type: 'json' }
import { comparable, countingPool, stats, type Sent } from './helpers/postgres-opening'
import { FIRST_INVITE, historicalView, referenceOpening, seedOpening, VIEWERS, type Who } from './helpers/postgres-opening-fixture'
import { cleanProof, connection, defaultRevocations, discardRevocations, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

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
const MEASURED: Who[] = ['owner', 'admin', 'member']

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
  statements: string[]
  queries: number
  ms: ReturnType<typeof stats>
}

const results: {
  size: number
  conversations: number
  messages: number
  prepareMs: number
  people: Record<string, Measured>
}[] = []

describe.skipIf(!PROOF)('a chat opening on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let admin: Pool // the migration credentials: seeding the disposable database
  let app: Pool // the application's credentials, as its server opens the chat
  const previousLang = lang()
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
    setLang('en') // the recorded history notice is in English
  }, 300_000)

  afterAll(async () => {
    setLang(previousLang)
    await app?.end().catch(() => undefined)
    await admin?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    // The registries outlive the proof (a copy may need them); this test's copies are gone, so they go too.
    if (root) discardRevocations(defaultRevocations(root))
    if (process.env['POSTGRES_OPENING_OUT']) {
      writeFileSync(process.env['POSTGRES_OPENING_OUT'], JSON.stringify({ node: process.version, postgres: serverVersion, warmup: WARMUP, samples: SAMPLES, results }, null, 2))
    }
  }, 120_000)

  const postgresOpening = (id: Who): Promise<Opening> => openingFor(app, { id })

  describe('the seven conversations of the original chat baseline', () => {
    const pair = 'member-and-peer'
    const before = Number.MAX_SAFE_INTEGER
    let chat: PostgresChat
    let deliveries: ChatDelivery[]

    beforeEach(async () => {
      await seedOpening(admin, 7)
      deliveries = []
      chat = new PostgresChat(app, { revocations: revocationsOf(alpha), deliver: (batch) => void deliveries.push(...batch) })
    })

    it('reproduces each recorded view after the two reads and on reopening', async () => {
      // The original channel had a fixed agent. The benchmark omits assignments.
      await admin.query("UPDATE conversations SET agent_ids = '{scribe}' WHERE id = 'general'")
      const routines = new PostgresRoutines(app)
      await chat.markRead({ id: 'admin' }, { conversationId: 'general' })
      await chat.markRead({ id: 'member' }, { conversationId: pair })
      await chat.idle()
      const privateMessages = VIEWERS.flatMap((id) => referenceOpening(id, 7).messages.filter((m) => m.conversationId !== 'general'))
      for (const id of VIEWERS) {
        const opening = await chat.snapshot({ id })
        const recorded = views[id]
        // SQLite dropped this cursor when replacing the root with the history notice.
        const conversations = recorded.conversations.map((c) => c.label === '#general' ? { ...c, older: true } : c)
        expect(historicalView(opening, await routines.list(id)), id).toStrictEqual({ ...recorded, conversations })
        expect(await chat.snapshot({ id }), id).toStrictEqual(opening)
        const wire = JSON.stringify(opening)
        const visible = new Set(opening.conversations.map((c) => c.id))
        for (const m of privateMessages) expect(wire.includes(m.text), `${id}: ${m.id}`).toBe(visible.has(m.conversationId))
      }
    })

    it('pages from the opening and from the newest message without losing a tie or disclosing earlier history', async () => {
      const numbered = Array.from({ length: 110 }, (_, i) => `general ${String(i + 1).padStart(3, '0')}`)
      for (const id of VIEWERS) {
        const opening = await chat.snapshot({ id })
        const edge = opening.since?.['general']
        expect(edge, id).toBe(FIRST_INVITE + 21_000)
        const first = await chat.olderMessages({ id }, { conversationId: 'general', before })
        expect(first.since, id).toBe(edge)
        expect(first.messages.map((m) => m.text), id).toEqual(numbered.slice(9))
        expect(first.messages.slice(0, 2).map((m) => m.at), id).toEqual([edge, edge])
        expect(first.messages, id).toStrictEqual(opening.messages.filter((m) => m.conversationId === 'general' && !m.threadId && m.at >= edge!))

        const older = await chat.olderMessages({ id }, { conversationId: 'general', before: first.since })
        expect(older.since, id).toBe(0)
        const start = id === 'owner'
          ? ['before invite: budget draft', 'before invite: budget notes', 'before invite: launch plan']
          : ['Earlier history visible to the owner only']
        expect(older.messages.map((m) => m.text), id).toEqual([
          ...start, 'reply after invite to a thread from before it', 'old thread: release checklist', 'old thread: first reply',
          'Summarize the day', 'routine reply: nothing urgent today', ...numbered.slice(0, 9), 'old thread: newest reply'
        ])
        if (id !== 'owner') {
          expect(older.messages[0], id).toMatchObject({ id: 'heritage:general', author: { kind: 'system' }, at: FIRST_INVITE })
          expect(older.messages.every((m) => m.at >= FIRST_INVITE), id).toBe(true)
        }
      }
    })

    it('shows the pre-invite root only to the owner and its later reply to everyone', async () => {
      for (const id of VIEWERS) {
        const thread = await chat.threadMessages({ id }, { rootId: 'pre-root' })
        const root = id === 'owner' ? 'pre-root' : 'heritage:general'
        const expected = referenceOpening(id, 7).messages.filter((m) => m.id === root || m.id === 'pre-root-reply')
        expect(thread, id).toStrictEqual(expected)
      }
    })

    it('refuses outsiders and delivers a private message only to the two participants', async () => {
      for (const id of ['owner', 'admin']) {
        await expect(chat.olderMessages({ id }, { conversationId: pair, before })).rejects.toBeInstanceOf(Refusal)
        await expect(chat.threadMessages({ id }, { rootId: 'pair-1' })).rejects.toBeInstanceOf(Refusal)
        await expect(chat.markRead({ id }, { conversationId: pair })).rejects.toBeInstanceOf(Refusal)
        await expect(chat.sendMessage({ id }, { conversationId: pair, text: 'let me in' })).rejects.toBeInstanceOf(Refusal)
      }
      await expect(chat.olderMessages({ id: 'owner' }, { conversationId: 'project-x', before })).rejects.toBeInstanceOf(Refusal)
      await expect(chat.olderMessages({ id: 'peer' }, { conversationId: 'ops', before })).rejects.toBeInstanceOf(Refusal)
      const text = 'pair: live message after the opening'
      await chat.sendMessage({ id: 'peer' }, { conversationId: pair, text })
      await chat.idle()
      expect(deliveries.filter(({ event }) => event.type === 'message' && event.message.text === text).map((d) => d.to).sort()).toEqual(['member', 'peer'])
      expect(deliveries.filter((d) => d.to !== 'member' && d.to !== 'peer')).toEqual([])
      for (const id of VIEWERS) expect(JSON.stringify(await chat.snapshot({ id })).includes(text), id).toBe(id === 'member' || id === 'peer')
    })

    it('counts only the opening even while the same pool runs a background query', async () => {
      const counted = countingPool(app)
      const { sent } = await counted.record(() => Promise.all([openingFor(counted.pool, { id: 'member' }), app.query('SELECT 1 AS background')]))
      expect(sent.filter((s) => s.sql.includes('WITH pages AS'))).toHaveLength(1)
      expect(sent.some((s) => s.sql.includes('background'))).toBe(false)
    })
  })

  for (const size of SIZES) {
    describe(`with ${size} conversations`, () => {
      let prepareMs: number
      let messages: number
      beforeAll(async () => {
        const start = performance.now()
        await seedOpening(admin, size)
        prepareMs = +(performance.now() - start).toFixed(1)
        const { rows: [counts] } = await app.query(`SELECT
          (SELECT count(*)::int FROM people) AS people,
          (SELECT count(*)::int FROM conversations) AS conversations,
          (SELECT count(*)::int FROM messages) AS messages,
          (SELECT min(created_at) FROM invites) AS first_invite`)
        messages = counts.messages
        expect(counts).toEqual({ people: 4, conversations: size, messages: 135 + 4 * (size - 7), first_invite: String(FIRST_INVITE) })
      }, 300_000)

      it('matches each recorded opening and excludes everything outside that person’s access', async () => {
        const owner = referenceOpening('owner', size)
        const general = 'general'
        const pair = 'member-and-peer'
        const project = 'project-x'
        for (const who of VIEWERS) {
          const postgres = await postgresOpening(who)
          const expected = who === 'owner' ? owner : referenceOpening(who, size)
          if (who !== 'owner') {
            // The reference lost the cursor when it replaced earlier history with a notice.
            // PostgreSQL offers the older, still visible messages from the owner's page boundary.
            expect(expected.since[general], who).toBeUndefined()
            expect(owner.since[general]).toBeGreaterThan(FIRST_INVITE)
            expected.since[general] = owner.since[general]!
          }
          expect(comparable(postgres), who).toStrictEqual(expected)
          expect(postgres.agents.map((a) => a.id), who).toEqual(['scribe', 'planner'])
          expect(postgres.since, who).toEqual({ general: FIRST_INVITE + 21_000 })

          // Nothing from before the limit in a channel but for the owner; no one else's conversations.
          const wire = JSON.stringify(postgres)
          if (who !== 'owner') {
            expect(postgres.messages.filter((m) => m.conversationId === general && m.at < FIRST_INVITE && m.author.kind !== 'system'), who).toEqual([])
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

      it('counts and times the queries for each person', async () => {
        const counted = countingPool(app)
        const people: Record<string, Measured> = {}
        const samples: Record<string, number[]> = {}
        for (let round = 0; round < WARMUP + SAMPLES; round++) {
          for (const who of round % 2 ? [...MEASURED].reverse() : MEASURED) {
            const start = performance.now()
            const { out, sent } = await counted.record(() => openingFor(counted.pool, { id: who }))
            const ms = performance.now() - start
            if (round < WARMUP) continue
            ;(samples[who] ??= []).push(ms)
            const statements = sent.map((s) => s.sql)
            people[who] ??= {
              conversations: out.conversations.length, messages: out.messages.length,
              bytes: Buffer.byteLength(JSON.stringify(comparable(out))),
              statements, queries: sent.length, ms: stats([ms])
            }
            expect(statements, who).toEqual(people[who]!.statements)
            expect(repeated(sent), who).toEqual([])
            const visible = sent.findIndex((s) => s.sql.includes('FROM conversations c'))
            const paged = sent.findIndex((s) => s.sql.includes('WITH pages AS'))
            expect(visible, who).toBeGreaterThan(-1)
            expect(paged, who).toBeGreaterThan(visible)
            expect(sent[paged]!.values[0], who).toEqual(out.conversations.map((c) => c.id))
          }
        }
        for (const who of MEASURED) people[who]!.ms = stats(samples[who]!)
        results.push({ size, conversations: size, messages, prepareMs, people })
        console.log(JSON.stringify(results.at(-1), (k, v: unknown) => (k === 'statements' ? undefined : v), 2))
      }, 600_000)
    })
  }

  it.skipIf(SIZES.length < 2)('sends as many queries with the most conversations as with the fewest, for every person', () => {
    expect(results.map((r) => r.size)).toEqual(SIZES)
    for (const who of MEASURED) {
      const counts = results.map((r) => r.people[who]!.queries)
      expect(new Set(counts).size, `${who}: ${counts.join(', ')}`).toBe(1)
      expect(results.map((r) => r.people[who]!.conversations).at(-1)).toBeGreaterThan(results[0]!.people[who]!.conversations)
    }
  })

  it("never follows a reply's thread into a conversation the person can't read", async () => {
    // The schema doesn't stop a reply in #general from naming a message of #project-x as its thread. The newest
    // reply there brings its thread back, but only what was said in #general.
    const project = 'project-x'
    await admin.query(
      `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES ('stray-reply', 'general', 'person', $1, 'stray reply', $2, 'px-1')`,
      ['admin', FIRST_INVITE + 10_000_000_000]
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
    const id = 'member'
    const { sent } = await counted.record(async () => {
      const opening = await openingFor(counted.pool, { id })
      for (const c of opening.conversations) await unreadCounts(counted.pool, [c.id], [id])
    })
    expect(repeated(sent)).toHaveLength(1)
    expect(sent.length).toBeGreaterThan(SIZES.at(-1)! / 2)
  })
})
