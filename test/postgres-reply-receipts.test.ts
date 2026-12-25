// Real queue, permissions and PostgreSQL. The Responses transport is local to each test.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { type HttpAnswer, openAiService, type Transport } from '../src/core/postgres/openai-responses'
import { recordReplyReceipt } from '../src/core/postgres/reply-receipts'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const actor = { id: FIXTURE.member }
const model = 'fixture-mini'
const answer = { type: 'message', content: [{ type: 'output_text', text: 'Private answer' }] }
const call = (name: string) => ({ type: 'function_call', name, arguments: '{"page":"Private topic"}', call_id: 'call_1' })
const asks = (name: string, args: Record<string, unknown>, n: number) => ({ ...call(name), arguments: JSON.stringify(args), call_id: `call_${n}` })
const read = [{ type: 'reasoning', encrypted_content: 'private-reasoning' }, call('wiki_read')]
const result = (output: unknown[], total_tokens?: number): HttpAnswer => ({
  status: 200, json: async () => ({ status: 'completed', output, usage: { total_tokens }, model: 'provider-echo' })
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('reply receipts on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let pool: Pool
  let server: ReturnType<typeof agentChat>

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-reply-receipts-'))
    await prepareProof(root)
    alpha = loadProof(root)[0]!
    pool = await startInstallation(alpha)
  }, 300_000)

  afterEach(async () => { await server?.replies.stop() })
  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  async function setup(handle: string, transport: Transport, receiptFailed?: (error: unknown) => void) {
    const events: unknown[] = []
    const service = openAiService({ TUCANO_OPENAI_API_KEY: 'fake', TUCANO_OPENAI_MODEL: model }, transport)!
    server = agentChat(pool, { receiptFailed, revocations: revocationsOf(alpha), service, deliver: batch => { events.push(...batch) } })
    await server.replies.start()
    const agent = await server.agents.create(FIXTURE.owner, { name: handle, handle, wiki: 'read' })
    const dm = await server.agents.openDm(actor.id, agent.id)
    const send = async () => {
      const message = await server.chat.sendMessage(actor, { conversationId: dm.id, text: 'Private prompt' })
      return (await pool.query<{ id: string }>('SELECT id FROM agent_replies WHERE request_id = $1', [message!.id])).rows[0]!.id
    }
    const replies = () => server.replies.replies(actor.id, dm.id)
    return { events, send, replies, agent }
  }

  const receipts = async (id: string) => (await pool.query('SELECT * FROM reply_receipts WHERE reply_id = $1 ORDER BY round', [id])).rows

  it('records only round metadata, keeps the first write and follows the parent through a purge', async () => {
    const responses = [result(read, 31), result([answer])]
    const { send, replies, events } = await setup('receipt-reader', async () => responses.shift()!)
    const id = await send()
    await server.replies.idle()
    await server.chat.idle()
    expect(await replies()).toMatchObject([{ id, status: 'done' }])
    expect(JSON.stringify([events, await replies()])).not.toMatch(/wiki_read|fixture-mini|Private topic|private-reasoning/)
    const rows = await receipts(id)
    expect(rows).toEqual([
      { reply_id: id, round: 1, provider: 'openai', account: null, model, tokens: 31, ms: expect.stringMatching(/^\d+$/), tool: 'wiki_read', calls: null, status: 'ok' },
      { reply_id: id, round: 2, provider: 'openai', account: null, model, tokens: null, ms: expect.stringMatching(/^\d+$/), tool: null, calls: null, status: 'ok' }
    ])
    const duplicate = { replyId: id, round: 1, provider: 'openai' as const, model, ms: 42, tokens: 100, status: 'failed' as const }
    await recordReplyReceipt(pool, duplicate)
    expect(await receipts(id)).toEqual(rows)
    await pool.query('DELETE FROM agent_replies WHERE id = $1', [id])
    await recordReplyReceipt(pool, duplicate)
    expect(await receipts(id)).toEqual([])
  }, 60_000)

  it('counts a request with rejected tool arguments as a failed step, and gives it one more chance', async () => {
    const wrong = (call_id: string) => result([{ ...call('wiki_read'), arguments: '{"page":false}', call_id }], 17)
    const responses = [wrong('call_1'), wrong('call_2'), wrong('call_3'), result(read, 5), result([answer], 3)]
    const { send, replies } = await setup('receipt-wrong-args', async () => responses.shift()!)
    const failed = { tool: 'wiki_read', status: 'failed', tokens: 17 }
    const id = await send()
    await server.replies.idle()
    await expect(replies()).resolves.toMatchObject([{ status: 'failed', reason: 'incomplete' }])
    await expect(receipts(id)).resolves.toMatchObject([{ round: 1, ...failed }, { round: 2, ...failed }])
    const next = await send()
    await server.replies.idle()
    await expect(replies()).resolves.toContainEqual(expect.objectContaining({ id: next, status: 'done' }))
    await expect(receipts(next)).resolves.toMatchObject([
      { round: 1, ...failed }, { round: 2, tool: 'wiki_read', status: 'ok', tokens: 5 }, { round: 3, tool: null, tokens: 3 }
    ])
  }, 60_000)

  it('keeps each of several tools asked for at once, by name alone, and what the round used once', async () => {
    const calls = [
      asks('wiki_read', { page: 'Private topic' }, 1), asks('wiki_read', { page: 'Private place' }, 2), asks('wiki_read', { page: false }, 3),
      // The same as the first, and one never offered.
      asks('wiki_read', { page: 'Private topic' }, 4), asks('wiki_index', {}, 5), asks('private_argument', {}, 6)
    ]
    const responses = [result(calls, 31), result([answer], 4)]
    const { send, replies } = await setup('receipt-several', async () => responses.shift()!)
    const id = await send()
    await server.replies.idle()
    await expect(replies()).resolves.toMatchObject([{ status: 'done' }])
    const rows = await receipts(id)
    const [ok, failed] = ['ok', 'failed'].map(status => ({ tool: 'wiki_read', status }))
    expect(rows).toMatchObject([
      { round: 1, tool: null, tokens: 31, status: 'ok', calls: [ok, ok, failed, { tool: 'wiki_index', status: 'ok' }] },
      { round: 2, tool: null, tokens: 4, status: 'ok', calls: null }
    ])
    expect(JSON.stringify(rows)).not.toContain('rivate')
  }, 60_000)

  it('keeps valid arguments separate from missing continuation data', async () => {
    const { send, replies } = await setup('receipt-no-id', async () =>
      result([{ ...call('wiki_read'), call_id: '' }], 13))
    const id = await send()
    await server.replies.idle()
    expect(await replies()).toMatchObject([{ status: 'failed', reason: 'incomplete' }])
    expect(await receipts(id)).toMatchObject([{ round: 1, tool: 'wiki_read', status: 'ok', tokens: 13 }])
  })

  it('publishes an answer even if the usage insert fails', async () => {
    const failure = vi.fn()
    const { send, replies } = await setup('receipt-write', async () => result([answer], 31), failure)
    const reviewer = new pg.Pool(connection(alpha, 'admin'))
    try {
      await reviewer.query("ALTER TABLE reply_receipts ADD CONSTRAINT refuse_receipt CHECK (false) NOT VALID")
      const id = await send()
      await server.replies.idle()
      expect(failure).toHaveBeenCalledTimes(1)
      expect(failure).toHaveBeenCalledWith(expect.objectContaining({ code: '23514' }))
      expect(await receipts(id)).toEqual([])
      expect(await replies()).toMatchObject([{ id, status: 'done' }])
    } finally {
      await reviewer.query("ALTER TABLE reply_receipts DROP CONSTRAINT IF EXISTS refuse_receipt").finally(() => reviewer.end())
    }
  })

  it('keeps failed usage, starts retries at one and rejects unrecognized and unoffered tool names', async () => {
    const responses = [
      result([], 7), result([answer], 0), result([call('private_argument'), answer], -1), result([call('docs_read')])
    ]
    const { send, replies } = await setup('receipt-retry', async () => responses.shift()!)
    const id = await send()
    await server.replies.idle()
    expect(await receipts(id)).toMatchObject([{ round: 1, status: 'failed', tokens: 7, tool: null }])
    await server.replies.retry(actor.id, id)
    await server.replies.idle()
    const [retried] = await replies()
    expect(retried!.id).not.toBe(id)
    expect(await receipts(retried!.id)).toMatchObject([{ round: 1, status: 'ok', tokens: 0 }])
    for (let i = 0; i < 2; i++) {
      const next = await send()
      await server.replies.idle()
      expect(await receipts(next)).toMatchObject([{ round: 1, tool: null, tokens: null }])
    }
  }, 60_000)

  it.each(['cancel', 'restart'])('retains only returned rounds after a local %s', async action => {
    let calls = 0
    const { send, replies } = await setup('receipt-' + action, async () => ++calls === 1 ? result(read, 9) : new Promise<HttpAnswer>(() => {}))
    const id = await send()
    await vi.waitFor(() => {
      expect(calls).toBe(2)
      expect(pool.idleCount).toBe(pool.totalCount)
    }, { timeout: 10_000 })
    if (action === 'cancel') await server.replies.cancel(actor.id, id)
    await server.replies.stop()
    await server.replies.start()
    await server.replies.idle()
    expect(calls).toBe(2)
    expect(await replies()).toMatchObject([action === 'cancel' ? { status: 'cancelled' } : { status: 'failed', reason: 'interrupted' }])
    expect(await receipts(id)).toMatchObject([{ round: 1, tokens: 9, tool: 'wiki_read' }])
  }, 60_000)

  it('counts a returned round after another worker cancels without publishing its answer', async () => {
    let finish!: (value: HttpAnswer) => void
    const { send, replies } = await setup('receipt-late', () => new Promise(resolve => { finish = resolve }))
    const id = await send()
    await vi.waitFor(() => expect(finish).toBeDefined(), { timeout: 10_000 })
    const remote = agentChat(pool, { revocations: revocationsOf(alpha) })
    await remote.replies.cancel(actor.id, id)
    finish(result([answer], 15))
    await server.replies.idle()
    expect(await receipts(id)).toMatchObject([{ round: 1, tokens: 15, status: 'ok' }])
    expect(await replies()).toMatchObject([{ status: 'cancelled' }])
    expect((await replies())[0]!.answerId).toBeUndefined()
  }, 60_000)

  it('keeps a returned round without authorizing the next one after wiki access is withdrawn', async () => {
    let calls = 0
    const { send, replies, agent } = await setup('receipt-revoked', async () => {
      calls++
      await server.agents.update(FIXTURE.owner, agent.id, { wiki: 'none' })
      return result(read, 11)
    })
    const id = await send()
    await server.replies.idle()
    expect(calls).toBe(1)
    expect(await replies()).toMatchObject([{ status: 'refused', reason: 'revoked' }])
    expect(await receipts(id)).toMatchObject([{ tokens: 11, tool: 'wiki_read', status: 'ok' }])
  }, 60_000)
})
