// Two chat instances race for the same clock tick. The model is a stand-in, the queue and replies are real.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresChat, type ChatDelivery } from '../src/core/postgres/chat'
import { PersonalMemories } from '../src/core/postgres/memories'
import type { ReplyRequest } from '../src/core/postgres/openai-responses'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresRoutines } from '../src/core/postgres/routines'
import { RoutineClock } from '../src/server/postgres-routines'
import type { Message, RoutineInput } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member, general } = FIXTURE
const monday = (hour: number) => new Date(2026, 0, 5, hour).getTime()
const input: RoutineInput = {
  name: 'Digest', prompt: 'Summarize the requests for @other', agentId: 'scribe', conversationId: general,
  schedule: { days: [1], time: '09:00', times: ['09:00', '14:00'] }, enabled: true
}

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('dispatching routines on PostgreSQL', () => {
  let root = ''
  let installation: ProofInstallation
  let pool: Pool
  let store: PostgresRoutines
  let site: ReturnType<typeof agentChat>
  const calls: ReplyRequest[] = []
  const worker = () => agentChat(pool, {
    revocations: revocationsOf(installation),
    service: { model: 'fake', reply: async (request) => {
      calls.push(request)
      return { ok: true, text: 'Digest ready', cut: false }
    } }
  })
  const saved = async (person: string, id: string) => (await store.list(person)).find(r => r.id === id)
  const unread = async (id: string) => (await pool.query('SELECT person_id FROM unread WHERE message_id = $1', [id])).rows

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-routine-dispatch-')), 'proof')
    await prepareProof(root)
    installation = loadProof(root)[0]!
    pool = await startInstallation(installation)
    store = new PostgresRoutines(pool)
    await pool.query("INSERT INTO people (id, name, role, created_at) VALUES ('reader', 'Reader', 'member', 1)")
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES
      ('scribe', 'Scribe', 'scribe', 1, 1), ('other', 'Other', 'other', 1, 1)`)
    await pool.query("UPDATE conversations SET agent_ids = '{scribe,other}' WHERE id = $1", [general])
    await pool.query(`INSERT INTO conversations (id, kind, name, owner, created_at, summary, summary_at)
      VALUES ('dm', 'dm', 'scribe', $1, 1, 'Private recap', 2)`, [member])
    await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
      VALUES ('previous', 'dm', 'person', $1, 'Private discussion', 3)`, [member])
    // What each agent keeps there, which a scheduled message is not told.
    await pool.query(`INSERT INTO agent_memories (id, agent_id, conversation_id, message_id, body, read_at, read_seq, kept_by, kept_at)
      SELECT 'kept-' || id, 'scribe', conversation_id, id, 'Private memory', at, seq, $1, 4 FROM messages WHERE id IN ('previous', $2)`, [member, FIXTURE.welcome])
    await new PersonalMemories(pool, () => {}).save(member, { op: 'add', scope: 'me', text: 'Private note' }, Date.now())
  }, 300_000)

  beforeEach(async () => {
    calls.length = 0
    site = worker()
    await site.replies.start()
  })

  afterEach(async () => { await site?.replies.stop() })

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  async function answered(start: Message, notified: string) {
    await site.replies.idle()
    await site.chat.idle()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.input).toEqual([
      ...(start.conversationId === general ? [{ role: 'user', text: 'Owner of Alpha: Welcome to Alpha' }] : []),
      { role: 'user', text: start.text }
    ])
    expect(calls[0]!.tools ?? []).toEqual([])
    expect(JSON.stringify(calls[0])).not.toMatch(/Private (note|recap|discussion|memory)/)
    const thread = await site.chat.threadMessages({ id: notified }, { rootId: start.id })
    expect(thread).toMatchObject([start, { author: { kind: 'agent', id: 'scribe' }, threadId: start.id, text: 'Digest ready' }])
    expect(await unread(start.id)).toEqual([])
    expect(await unread(thread[1]!.id)).toEqual([{ person_id: notified }])
  }

  it('takes a due schedule at startup, posts once, and remembers its label after deletion', async () => {
    const r = await store.save(member, { ...input, conversationId: 'dm', prompt: 'Quarterly bulletin', schedule: { days: [1], time: '09:00', once: true } }, monday(8))
    const due = Date.now() - 1000
    await pool.query('UPDATE routines SET next_at = $2 WHERE id = $1', [r.id, due])
    const errors: unknown[] = []
    const clock = new RoutineClock({ chat: site.chat, tell: () => {} }, pool, e => { errors.push(e) })
    clock.start()
    clock.start()
    try {
      await vi.waitFor(() => {
        expect(errors).toEqual([])
        expect(calls).toHaveLength(1)
      }, { timeout: 3000 })
    } finally {
      await clock.stop()
    }
    await site.replies.idle()
    expect(await saved(member, r.id)).toMatchObject({ enabled: false })
    const search = () => site.chat.searchMessages({ id: member }, { q: 'Quarterly bulletin' })
    await store.save(member, { ...r, name: 'Renamed', enabled: false })
    expect(await search()).toMatchObject([{ author: r.name }])
    await store.remove(member, r.id)
    expect(await search()).toMatchObject([{ author: r.name }])
  })

  it('claims the latest missed slot once and sends only the pinned agent a request despite the other mention', async () => {
    const r = await store.save(owner, { ...input, scope: 'channel' }, monday(8))
    await store.watch(member, r.id, true)
    await expect(site.chat.runRoutine({ id: member }, r.id)).rejects.toBeInstanceOf(Refusal)
    // Inspect the committed queue before either worker can take the request.
    const other = worker()
    await Promise.all([site.replies.stop(), other.replies.stop()])
    const tick = (chat: PostgresChat) => chat.runRoutine({ id: owner }, r.id, monday(16), monday(9))
    const results = await Promise.all([tick(site.chat), tick(other.chat)])
    expect(results.filter(Boolean)).toHaveLength(1)
    expect(results).toContain(undefined)
    // A delayed copy of that tick must not consume even a later slot that's due by now.
    expect(await other.chat.runRoutine({ id: owner }, r.id, new Date(2026, 0, 12, 16).getTime(), monday(9))).toBeUndefined()
    const start = results.find(Boolean)!
    expect(start).toMatchObject({
      author: { kind: 'routine', id: r.id }, conversationId: general, at: monday(16), text: input.prompt,
      routine: { name: input.name, scheduledAt: monday(14), late: true }
    })
    expect(await saved(owner, r.id)).toMatchObject({ enabled: true, lastAt: monday(16), nextAt: new Date(2026, 0, 12, 9).getTime() })
    expect((await pool.query(`SELECT m.id, a.agent_id, a.requested_by, a.thread_id, a.status, a.shares_files, a.shares_personal_docs
      FROM messages m LEFT JOIN agent_replies a ON a.request_id = m.id WHERE m.author_id = $1`, [r.id])).rows).toEqual([
      { id: start.id, agent_id: 'scribe', requested_by: owner, thread_id: start.id, status: 'pending', shares_files: false, shares_personal_docs: false }
    ])
    expect(await unread(start.id)).toEqual([])
    await site.replies.start()
    await answered(start, member)
    expect((await site.chat.snapshot({ id: 'reader' })).messages).toContainEqual(start)
  })

  it.each([true, false])('runs a personal DM manually without moving the clock (enabled %s)', async (enabled) => {
    const r = await store.save(member, { ...input, conversationId: 'dm', enabled }, monday(8))
    await expect(site.chat.runRoutine({ id: owner }, r.id)).rejects.toBeInstanceOf(Refusal)
    const start = await site.chat.runRoutine({ id: member }, r.id, monday(10))
    expect(start).toMatchObject({
      author: { kind: 'routine', id: r.id }, conversationId: 'dm', text: r.prompt,
      routine: { name: r.name, scheduledAt: monday(10), late: false }
    })
    expect(await saved(member, r.id)).toEqual({ ...r, lastAt: monday(10) })
    await answered(start!, member)
    await expect(site.chat.threadMessages({ id: owner }, { rootId: start!.id })).rejects.toBeInstanceOf(Refusal)
  })

  it('disables a one-off after its scheduled start and notifies only its owner in a shared channel', async () => {
    const r = await store.save(member, { ...input, prompt: 'List decisions', schedule: { days: [1], time: '09:00', once: true } }, monday(8))
    const tick = () => site.chat.runRoutine({ id: member }, r.id, monday(9), monday(9))
    const start = await tick()
    expect(start?.routine).toEqual({ name: r.name, scheduledAt: monday(9), late: false })
    expect(await tick()).toBeUndefined()
    const done = await saved(member, r.id)
    expect(done).toMatchObject({ enabled: false, lastAt: monday(9) })
    expect(done).not.toHaveProperty('nextAt')
    await answered(start!, member)
  })

  it('checks the current right to call the agent before posting', async () => {
    const r = await store.save(member, input, monday(8))
    const { permissions } = (await pool.query('SELECT permissions FROM member_permissions')).rows[0]
    try {
      await pool.query("UPDATE member_permissions SET permissions = '{post}'")
      await expect(site.chat.runRoutine({ id: member }, r.id, monday(9))).rejects.toBeInstanceOf(Refusal)
      expect(await saved(member, r.id)).toEqual(r)
      const due = () => site.chat.runRoutine({ id: member }, r.id, monday(9), monday(9))
      expect(await due()).toBeUndefined()
      expect(await due()).toBeUndefined()
      const paused = await saved(member, r.id)
      expect(paused).toMatchObject({ enabled: false })
      expect(paused).not.toHaveProperty('nextAt')
      expect(paused).not.toHaveProperty('lastAt')
      expect((await pool.query('SELECT id FROM messages WHERE author_id = $1', [r.id])).rows).toEqual([])
      expect(calls).toEqual([])
    } finally {
      await pool.query('UPDATE member_permissions SET permissions = $1', [permissions])
    }
  })

  it('skips the only slot after the administrator who set it up loses that role', async () => {
    await pool.query("INSERT INTO people (id, name, role, created_at) VALUES ('former', 'Former admin', 'admin', 1)")
    const r = await store.save('former', { ...input, scope: 'channel', schedule: { days: [1], time: '09:00', once: true } }, monday(8))
    await pool.query("UPDATE people SET role = 'member' WHERE id = 'former'")
    expect(await site.chat.runRoutine({ id: 'former' }, r.id, monday(9), monday(9))).toBeUndefined()
    const next = await saved(owner, r.id)
    expect(next).toMatchObject({ enabled: false })
    expect(next).not.toHaveProperty('lastAt')
    expect(next).not.toHaveProperty('nextAt')
    expect(calls).toEqual([])
  })

  it('refuses a pending call when its agent leaves the channel before dispatch', async () => {
    await pool.query(`INSERT INTO conversations (id, kind, name, agent_ids, created_at)
      VALUES ('reports', 'channel', 'reports', '{scribe,other}', 1)`)
    const r = await store.save(member, { ...input, conversationId: 'reports' }, monday(8))
    await site.replies.stop()
    const start = await site.chat.runRoutine({ id: member }, r.id, monday(9), monday(9))
    await pool.query("UPDATE conversations SET agent_ids = '{other}' WHERE id = 'reports'")
    await site.replies.start()
    await site.replies.idle()
    expect(calls).toEqual([])
    expect((await pool.query('SELECT status, reason, answer_id FROM agent_replies WHERE request_id = $1', [start!.id])).rows)
      .toEqual([{ status: 'refused', reason: 'revoked', answer_id: null }])
  })

  it('rolls back the message and schedule when the agent fails to queue the reply', async () => {
    const r = await store.save(owner, input, monday(8))
    const heard: ChatDelivery[] = []
    const chat = new PostgresChat(pool, {
      revocations: revocationsOf(installation), deliver: out => { heard.push(...out) },
      agents: { service: () => 'available', sent: async () => {}, committed: () => {} }
    })
    await expect(chat.runRoutine({ id: owner }, r.id, monday(9), monday(9))).rejects.toBeInstanceOf(Refusal)
    await chat.idle()
    expect(await saved(owner, r.id)).toEqual(r)
    expect((await pool.query('SELECT id FROM messages WHERE author_id = $1', [r.id])).rows).toEqual([])
    expect(heard).toEqual([])
  })
})
