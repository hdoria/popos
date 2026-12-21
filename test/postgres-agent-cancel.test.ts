// Stopping an agent's reply on PostgreSQL (docs/postgres-agents.md#stopping-a-reply): only whoever asked, while they
// still read the conversation, and nobody else's id is told apart from one that doesn't exist. A waiting reply is
// never sent, one with the service has its call ended, whatever comes back later writes nothing, the person's slot is
// freed, only their pages hear it, and a restart sends nothing again. The AI service is a transport of the test's own,
// through the server's own client: nothing reaches OpenAI. Real PostgreSQL servers in Docker, so only with
// POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresChannels } from '../src/core/postgres/channels'
import type { ChatDelivery } from '../src/core/postgres/chat'
import { type HttpAnswer, openAiService, type Transport } from '../src/core/postgres/openai-responses'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresAgentPages } from '../src/server/postgres-agents'
import { type AgentLimits, AgentRefusal } from '../src/shared/agents'
import type { CoreEvent } from '../src/shared/rpc'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const KEY = 'sk-test-not-a-real-key-0000'

interface Call {
  aborted: () => boolean
  answer: (body: unknown) => void
}

const text = (t: string): unknown => ({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] }] })
const proposal = (name: string): unknown => ({ status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'create_channel', arguments: JSON.stringify({ name }), status: 'completed' }] })

// A service the test answers by hand. `deaf`: it ignores the abort and answers whenever the test says, as a provider
// whose answer was already on its way would.
function heldService(o: { deaf?: boolean; auto?: string } = {}) {
  const calls: Call[] = []
  const transport: Transport = (_url, init) =>
    new Promise<HttpAnswer>((resolve, reject) => {
      const call: Call = { aborted: () => init.signal.aborted, answer: (body) => resolve({ status: 200, json: async () => body }) }
      if (!o.deaf) init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      calls.push(call)
      if (o.auto !== undefined) call.answer(text(o.auto))
    })
  const next = async (n: number): Promise<Call> => {
    for (const end = Date.now() + 10_000; calls.length < n; await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error(`the service was never called ${n} times`)
    return calls[n - 1]!
  }
  return { service: openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport)!, calls, next }
}

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (error) {
    if (error instanceof AgentRefusal) return error.code
    if (error instanceof Refusal) return `refusal: ${error.message}`
    return `error: ${(error as Error).message}`
  }
  return 'ok'
}

const until = async (check: () => Promise<boolean>): Promise<void> => {
  for (const end = Date.now() + 10_000; !(await check()); await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error('never happened')
}

describe.skipIf(!PROOF)('stopping an agent reply on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool
  const pools: Pool[] = []
  const servers: { replies: { stop: () => Promise<void> } }[] = []

  const server = async (more: { service?: ReturnType<typeof heldService>['service']; limits?: Partial<AgentLimits>; start?: boolean } = {}) => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const told: [string, string][] = []
    const deliver = (out: ChatDelivery[]): void => {
      for (const d of out) heard.set(d.to, [...(heard.get(d.to) ?? []), d.event])
    }
    const revocations = revocationsOf(alpha)
    const wired = agentChat(pool, {
      revocations,
      deliver,
      ...(more.service ? { service: more.service } : {}),
      limits: { timeoutMs: 5_000, ...more.limits },
      changed: (person, conversation) => void told.push([person, conversation])
    })
    servers.push(wired)
    if (more.start !== false) await wired.replies.start()
    const settle = async (): Promise<void> => {
      await wired.replies.idle()
      await wired.chat.idle()
    }
    return { pool, revocations, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool), heard, told, settle, ...wired }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server): Promise<string> => {
    const { code: invite } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(invite, `Cancel person ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const replyOf = async (requestId: string): Promise<{ id: string; status: string; reason: string | null; finished_at: string | null }> =>
    (await sql.query('SELECT id, status, reason, finished_at FROM agent_replies WHERE request_id = $1', [requestId])).rows[0]
  const agentTexts = async (conversationId: string): Promise<string[]> =>
    (await sql.query(`SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq`, [conversationId])).rows.map((r: { text: string }) => r.text)

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(mkdtempSync(join(tmpdir(), 'pg-agent-cancel-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterEach(async () => {
    for (const s of servers.splice(0)) await s.replies.stop()
  })

  afterAll(async () => {
    for (const s of servers.splice(0)) await s.replies.stop().catch(() => undefined)
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('never sends a waiting reply once cancelled, frees its slot, tells only whoever asked, and a restart sends nothing', async () => {
    const fake = heldService()
    const s = await server({ service: fake.service, limits: { running: 1, pendingPerPerson: 2 } })
    const ana = await newcomer(s)
    const desk = await s.agents.create(FIXTURE.owner, { name: 'Queue Desk', handle: 'queue-desk' })
    const dm = await s.agents.openDm(ana, desk.id)

    const first = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'first, takes the only slot' })
    const held = await fake.next(1)
    const second = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'second, waits in line' })
    const waiting = await replyOf(second!.id)
    expect(waiting.status).toBe('pending')
    // At the limit: a third is refused until something ends.
    expect(await code(s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'third, over the limit' }))).toBe('busy')

    s.told.length = 0
    s.heard.clear()
    await s.replies.cancel(ana, waiting.id)
    expect(await replyOf(second!.id)).toMatchObject({ status: 'cancelled', reason: null })
    expect((await replyOf(second!.id)).finished_at).not.toBeNull()
    expect(s.told).toEqual([[ana, dm.id]])
    // Its slot is free at once; the reply in the service goes on.
    const third = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'third, fits now' })
    // Idempotent: again, and twice at once, changes nothing and says nothing more.
    s.told.length = 0
    await Promise.all([s.replies.cancel(ana, waiting.id), s.replies.cancel(ana, waiting.id)])
    expect(s.told).toEqual([])

    held.answer(text('answer to the first'))
    const thirdCall = await fake.next(2)
    thirdCall.answer(text('answer to the third'))
    await s.settle()
    // The cancelled one never went: two calls in all, two answers, and the done one stays done if cancelled now.
    expect(fake.calls).toHaveLength(2)
    expect(await agentTexts(dm.id)).toEqual(['answer to the first', 'answer to the third'])
    const done = await replyOf(first!.id)
    await s.replies.cancel(ana, done.id)
    expect(await replyOf(first!.id)).toMatchObject({ status: 'done' })
    expect((await replyOf(third!.id)).status).toBe('done')
    // The page's list says it as cancelled, without a reason.
    expect((await s.replies.replies(ana, dm.id)).find((r) => r.id === waiting.id)).toMatchObject({ status: 'cancelled' })
    expect((await s.replies.replies(ana, dm.id)).find((r) => r.id === waiting.id)).not.toHaveProperty('reason')
    // Nobody else heard anything of her DM.
    expect([...s.heard.keys()].filter((k) => k !== ana)).toEqual([])

    // A restart: a reply cancelled while waiting stays cancelled and is never sent.
    await s.replies.stop()
    const blocker = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'queued while stopped' })
    const queued = await replyOf(blocker!.id)
    expect(queued.status).toBe('pending')
    await s.replies.cancel(ana, queued.id)
    const again = heldService({ auto: 'should never be asked' })
    const restarted = await server({ service: again.service })
    await restarted.settle()
    expect(again.calls).toHaveLength(0)
    expect(await replyOf(blocker!.id)).toMatchObject({ status: 'cancelled' })
  }, 90_000)

  it('ends a reply with the service: its call is aborted and nothing it says, a note or a proposal, is written', async () => {
    const fake = heldService()
    const s = await server({ service: fake.service })
    const ana = await newcomer(s)
    const desk = await s.agents.create(FIXTURE.owner, { name: 'Flight Desk', handle: 'flight-desk' })
    const dm = await s.agents.openDm(ana, desk.id)

    const asked = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'a long question' })
    const call = await fake.next(1)
    const reply = await replyOf(asked!.id)
    expect(reply.status).toBe('running')
    await s.replies.cancel(ana, reply.id)
    await s.settle()
    expect(call.aborted()).toBe(true)
    expect(await replyOf(asked!.id)).toMatchObject({ status: 'cancelled', reason: null })
    // Not even the timeout note the abort would otherwise leave.
    expect(await agentTexts(dm.id)).toEqual([])
  }, 60_000)

  it('writes nothing that comes back late, even where the call could not be aborted here', async () => {
    const fake = heldService({ deaf: true })
    const s = await server({ service: fake.service })
    // Another server of the same installation cancels: it has no call to abort, only the database to go by.
    const other = await server({ start: false })
    const ana = await newcomer(s)
    const desk = await s.agents.create(FIXTURE.owner, { name: 'Late Desk', handle: 'late-desk' })
    const dm = await s.agents.openDm(ana, desk.id)

    const asked = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'propose a channel' })
    const call = await fake.next(1)
    const reply = await replyOf(asked!.id)
    await other.replies.cancel(ana, reply.id)
    expect(call.aborted()).toBe(false)
    call.answer(proposal('late-room'))
    await s.settle()
    expect(await replyOf(asked!.id)).toMatchObject({ status: 'cancelled', reason: null })
    expect(await agentTexts(dm.id)).toEqual([])
    expect((await sql.query('SELECT count(*)::int AS n FROM tool_approvals WHERE reply_id = $1', [reply.id])).rows[0].n).toBe(0)
    expect((await sql.query(`SELECT count(*)::int AS n FROM conversations WHERE name = 'late-room'`)).rows[0].n).toBe(0)

    // The same with a plain answer.
    const asked2 = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'just text' })
    const call2 = await fake.next(2)
    await other.replies.cancel(ana, (await replyOf(asked2!.id)).id)
    call2.answer(text('too late'))
    await s.settle()
    expect(await agentTexts(dm.id)).toEqual([])
  }, 60_000)

  it('lets only whoever asked stop it, while they read the conversation, and tells no one whose an id is', async () => {
    const fake = heldService()
    const s = await server({ service: fake.service, limits: { running: 1, timeoutMs: 30_000 } })
    const ana = await newcomer(s)
    const bia = await newcomer(s)
    const scribe = await s.agents.create(FIXTURE.owner, { name: 'Gate Scribe', handle: 'gate-scribe' })
    // Holds the only slot, so what follows waits.
    const ownerDm = await s.agents.openDm(FIXTURE.owner, scribe.id)
    await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: ownerDm.id, text: 'hold the slot' })
    const slot = await fake.next(1)

    const inGeneral = await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@gate-scribe in the open' })
    const open = await replyOf(inGeneral!.id)
    const anaDm = await s.agents.openDm(ana, scribe.id)
    const inDm = await s.chat.sendMessage({ id: ana }, { conversationId: anaDm.id, text: 'private' })
    const privateReply = await replyOf(inDm!.id)
    const now = Date.now()
    await s.chat.setChannelPeople({ id: FIXTURE.owner }, { id: FIXTURE.closed, people: [FIXTURE.owner, ana] }, now)
    const inClosed = await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.closed, text: '@gate-scribe in the closed room' }, now)
    const closed = await replyOf(inClosed!.id)

    // Someone else, the owner included, gets the same answer as for an id that never was.
    const missing = await code(s.replies.cancel(bia, 'no-such-reply'))
    expect(missing).toBe('not-found')
    expect(await code(s.replies.cancel(bia, open.id))).toBe(missing)
    expect(await code(s.replies.cancel(FIXTURE.owner, open.id))).toBe(missing)
    expect(await code(s.replies.cancel(FIXTURE.owner, privateReply.id))).toBe(missing)
    expect(await code(s.replies.cancel('nobody-at-all', open.id))).toBe('not-allowed')
    // Out of the closed room, she no longer stops what she asked there.
    await s.chat.setChannelPeople({ id: FIXTURE.owner }, { id: FIXTURE.closed, people: [FIXTURE.owner] })
    expect(await code(s.replies.cancel(ana, closed.id))).toBe(missing)
    expect((await sql.query('SELECT status FROM agent_replies WHERE id = ANY($1) ORDER BY id', [[open.id, privateReply.id, closed.id]])).rows.map((r: { status: string }) => r.status)).toEqual(['pending', 'pending', 'pending'])

    // She stops her own in the channel: only her pages hear of it.
    s.told.length = 0
    s.heard.clear()
    await s.replies.cancel(ana, open.id)
    expect(s.told).toEqual([[ana, FIXTURE.general]])
    expect((await sql.query('SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND author_kind = $2', [FIXTURE.general, 'agent'])).rows[0].n).toBe(0)

    // Through the page's method, with the id the server's sign-in found.
    const pages = new PostgresAgentPages(s.pool, { chat: s.chat, agents: s.agents, replies: s.replies, tools: s.tools, log: () => undefined })
    const method = new Map(pages.methods()).get('cancelAgentReply')!
    expect(await code(method({ person: { id: bia } as never, params: { id: privateReply.id }, now: Date.now() }))).toBe('not-found')
    expect(await code(method({ person: { id: ana } as never, params: { id: 42 }, now: Date.now() }))).toMatch(/^refusal: /)
    expect(await code(method({ person: { id: ana } as never, params: { id: privateReply.id }, now: Date.now() }))).toBe('ok')
    expect((await replyOf(inDm!.id)).status).toBe('cancelled')

    slot.answer(text('slot freed'))
    await s.settle()
    // Neither cancelled reply was sent; the closed room's reply ends as revoked, as before.
    expect(fake.calls).toHaveLength(1)
    expect((await replyOf(inClosed!.id)).status).toBe('refused')
  }, 90_000)

  it('keeps one outcome when a cancel races the queue: cancelled with nothing written, or answered once', async () => {
    const fake = heldService({ auto: 'quick answer' })
    const s = await server({ service: fake.service, limits: { pendingPerPerson: 3 } })
    const ana = await newcomer(s)
    const desk = await s.agents.create(FIXTURE.owner, { name: 'Race Desk', handle: 'race-desk' })
    const dm = await s.agents.openDm(ana, desk.id)
    const outcomes: string[] = []
    for (let i = 0; i < 12; i++) {
      const before = (await agentTexts(dm.id)).length
      const asked = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: `race ${i}` })
      const reply = await replyOf(asked!.id)
      // Some cancels land before the claim, some during dispatch, some after the answer.
      if (i % 3) await new Promise((r) => setTimeout(r, i % 4))
      await s.replies.cancel(ana, reply.id)
      await s.settle()
      const after = await replyOf(asked!.id)
      const written = (await agentTexts(dm.id)).length - before
      outcomes.push(after.status)
      if (after.status === 'cancelled') expect(written).toBe(0)
      else expect([after.status, written]).toEqual(['done', 1])
    }
    // Nothing is left counting against her.
    await until(async () => (await sql.query(`SELECT count(*)::int AS n FROM agent_replies WHERE requested_by = $1 AND status IN ('pending', 'running')`, [ana])).rows[0].n === 0)
    expect(outcomes.some((o) => o === 'cancelled')).toBe(true)
  }, 120_000)

  it('only aborts the deleted DM after commit and discards both waiting and late answers', async () => {
    const fake = heldService({ deaf: true })
    const s = await server({ service: fake.service, limits: { running: 1 } })
    const who = { id: await newcomer(s) }
    const desk = await s.agents.create(FIXTURE.owner, { name: 'Draft Desk', handle: 'draft-desk' })
    const { id } = await s.agents.openDm(who.id, desk.id)
    const channels = new PostgresChannels(s.pool, s.chat, (ids) => s.replies.deleted(ids))
    const first = await s.chat.sendMessage(who, { conversationId: id, text: 'running' })
    const held = await fake.next(1)
    const next = await s.chat.sendMessage(who, { conversationId: id, text: 'waiting' })
    await s.chat.idle()
    s.heard.clear()
    // The owner cannot tell this private conversation from a missing id.
    await channels.deleteConversation({ id: FIXTURE.owner }, { id })
    expect((await replyOf(first!.id)).status).toBe('running')
    expect((await replyOf(next!.id)).status).toBe('pending')
    const record = vi.spyOn(s.revocations, 'record').mockImplementationOnce(() => { throw new Error('registry unavailable') })
    await expect(channels.deleteConversation(who, { id })).rejects.toThrow('registry unavailable')
    record.mockRestore()
    await s.chat.idle()
    expect(s.heard.size).toBe(0)
    expect(held.aborted()).toBe(false)
    expect((await replyOf(first!.id)).status).toBe('running')
    expect((await sql.query('SELECT kind FROM activity WHERE target = $1 AND kind = $2', [id, 'dm.deleted'])).rowCount).toBe(0)

    // Hold a successful reply read until after deletion, as a slow page refresh can do.
    const pages = new PostgresAgentPages(s.pool, { ...s, log: () => undefined })
    s.chat.onLeave((person, conversation) => pages.forget(person, conversation))
    const stale = await s.replies.replies(who.id, id)
    expect(stale.length).toBeGreaterThan(0)
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const read = vi.spyOn(s.replies, 'replies').mockImplementationOnce(async () => {
      await gate
      return stale
    })
    pages.changed(who.id, id)
    await until(async () => read.mock.calls.length === 1)
    await Promise.all([channels.deleteConversation(who, { id }), channels.deleteConversation(who, { id })])
    release()
    await read.mock.results[0]!.value
    read.mockRestore()
    expect(held.aborted()).toBe(true)
    held.answer(text('already on the way'))
    await s.settle()
    expect(fake.calls).toHaveLength(1)
    expect(await replyOf(first!.id)).toBeUndefined()
    expect(await replyOf(next!.id)).toBeUndefined()
    expect(await agentTexts(id)).toEqual([])
    expect([...s.heard]).toEqual([[who.id, [{ type: 'conversation_removed', id, for: who.id }]]])
    expect(s.revocations.read().filter((r) => r.conversationId === id)).toMatchObject([{ deleted: true, removed: [who.id] }])
    expect((await sql.query("SELECT detail FROM activity WHERE target = $1 AND kind = 'dm.deleted'", [id])).rows).toEqual([{ detail: null }])
    const reopened = await s.agents.openDm(who.id, desk.id)
    expect(reopened.id).not.toBe(id)
    expect((await s.chat.snapshot(who)).messages.filter((m) => m.conversationId === reopened.id)).toEqual([])
  }, 90_000)
})
