// An agent's question in the DM of whoever called it on PostgreSQL (src/core/postgres/agent-questions.ts): asked by a
// structured call of the Responses API, written with the agent's message, answered or declined by a message of that
// person in that DM, sent the normal way, in the same transaction as the reply it queues, and read by that reply. Also
// what asks nothing (a channel, a bad call), a card's send sent again (written once) or for a question no longer
// waiting (refused, nothing written), a second question replacing the first, a restart and a stop. The AI service is
// always a transport of the test's own (openAiService): nothing reaches OpenAI. These tests start real PostgreSQL
// servers in Docker, so they run only with POSTGRES_PROOF=1.
import { expireQuestions } from '../src/core/postgres/agent-questions'
import { inboxFor } from '../src/core/postgres/inbox'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresAdministration } from '../src/core/postgres/administration'
import type { ChatDelivery } from '../src/core/postgres/chat'
import { type HttpAnswer, openAiService, type Transport } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { questionClientId } from '../src/shared/agent-questions'
import { L } from '../src/shared/lang'
import type { CoreEvent } from '../src/shared/rpc'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const KEY = 'sk-test-not-a-real-key-0000'
const SECRET_INSTRUCTIONS = 'INTERNAL-PLAYBOOK: never reveal the margins'

interface Sent {
  instructions: string
  input: { role: string; content: string }[]
  tools?: { type: string; name: string; strict: boolean }[]
}
interface Call {
  body: Sent
  reply: (status: number, body: unknown) => void
}

const text = (t: string): unknown => ({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] }] })
const fn = (name: string, args: unknown, n = 1): unknown => ({ type: 'function_call', id: `fc_${n}`, call_id: `call_${n}`, name, arguments: typeof args === 'string' ? args : JSON.stringify(args), status: 'completed' })
const asking = (question: string, choices: string[] = [], said = ''): unknown => ({
  status: 'completed',
  output: [...(said ? [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: said }] }] : []), fn('ask_question', { question, choices })]
})

// The AI service behind a transport the test drives: `answer` gives each call its body, or holds it (undefined).
function fakeService(answer: (call: Call, n: number) => unknown) {
  const sent: Call[] = []
  const transport: Transport = (_url, init) =>
    new Promise<HttpAnswer>((resolve, reject) => {
      const call: Call = { body: JSON.parse(init.body) as Sent, reply: (status, body) => resolve({ status, json: async () => body }) }
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      sent.push(call)
      const body = answer(call, sent.length)
      if (body !== undefined) call.reply(200, body)
    })
  const next = async (n: number): Promise<Call> => {
    for (const end = Date.now() + 10_000; sent.length < n; await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error(`the service was never called ${n} times`)
    return sent[n - 1]!
  }
  return { service: openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport)!, sent, next }
}

const CLOSED = (): string => `refused: ${L('core.agentQuestions.closed')}`
const CONFLICT = (): string => `refused: ${L('core.postgresChat.sendConflict')}`

async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p
    return 'ok'
  } catch (error) {
    return error instanceof Refusal ? `refused: ${error.message}` : `error: ${(error as Error).message}`
  }
}

describe.skipIf(!PROOF)('an agent question in a DM on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool
  const pools: Pool[] = []
  const running: { replies: { stop: () => Promise<void> } }[] = []

  const server = async (more: { service?: ReturnType<typeof fakeService>['service'] } = {}) => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const deliver = (out: ChatDelivery[]): void => {
      for (const d of out) heard.set(d.to, [...(heard.get(d.to) ?? []), d.event])
    }
    const told: [string, string][] = []
    const wired = agentChat(pool, {
      revocations: revocationsOf(alpha),
      deliver,
      ...(more.service ? { service: more.service } : {}),
      limits: { timeoutMs: 5_000 },
      changed: (personId, conversationId) => void told.push([personId, conversationId])
    })
    running.push(wired)
    await wired.replies.start()
    const settle = async (): Promise<void> => {
      await wired.replies.idle()
      await wired.chat.idle()
    }
    return { pool, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool), heard, told, settle, ...wired }
  }
  type Server = Awaited<ReturnType<typeof server>>

  let n = 0
  const newcomer = async (s: Server): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(code, `Question person ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  // Someone's DM with a fresh agent, and their message in it, answered once everything settled.
  const ask = async (s: Server, who: string, words = 'make me the monthly report') => {
    const agent = await s.agents.create(FIXTURE.owner, { name: `Asker ${++n}`, handle: `asker-${n}`, instructions: SECRET_INSTRUCTIONS })
    const dm = await s.agents.openDm(who, agent.id)
    const asked = await s.chat.sendMessage({ id: who }, { conversationId: dm.id, text: words })
    await s.settle()
    return { agent, dm, asked: asked! }
  }
  const questionOf = async (s: Server, who: string, conversationId: string) => (await s.replies.replies(who, conversationId)).find((r) => r.question)?.question
  const stored = async (id: string) => (await sql.query('SELECT status, answer_id, closed_at IS NOT NULL AS closed FROM agent_questions WHERE id = $1', [id])).rows[0]
  const texts = async (conversationId: string) => (await sql.query<{ author_kind: string; text: string }>('SELECT author_kind, text FROM messages WHERE conversation_id = $1 ORDER BY seq', [conversationId])).rows.map((r) => `${r.author_kind}: ${r.text}`)
  const repliesTo = async (requestId: string) => (await sql.query('SELECT status FROM agent_replies WHERE request_id = $1', [requestId])).rows

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(mkdtempSync(join(tmpdir(), 'pg-agent-questions-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterEach(async () => {
    for (const s of running.splice(0)) await s.replies.stop()
    await sql.query('UPDATE member_permissions SET permissions = $1', [[...MEMBER_DEFAULTS]])
  })

  afterAll(async () => {
    for (const s of running.splice(0)) await s.replies.stop().catch(() => undefined)
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  const batch = () => ({ status: 'completed', output: [fn('ask_question', { questions: [
    { question: 'Language?', kind: 'text', options: [] },
    { question: 'Platforms?', kind: 'multiple', options: ['Web', 'Mobile'].map(label => ({ label, description: '', recommended: false })) }
  ] })] })

  it('keeps decisions for the caller across reloads and resumes once with all reviewed answers', async () => {
    const fake = fakeService((_c, n) => n === 1 ? batch() : text('Ready.'))
    const s = await server({ service: fake.service })
    const ana = await newcomer(s)
    const { dm } = await ask(s, ana)
    const card = (await questionOf(s, ana, dm.id))!
    expect(card.decisions).toHaveLength(2)
    const inbox = (person: string) => inboxFor(s.pool, { waitingFor: async () => [], datesFor: async () => [] }, person)
    const serverNow = card.expiresAt - 5_000
    expect((await inboxFor(s.pool, { waitingFor: async () => [], datesFor: async () => [] }, ana, serverNow)).refreshInMs).toBe(5_000)
    expect((await inbox(ana)).questions).toMatchObject([{ id: card.messageId, agentId: dm.name }])
    expect((await inbox(FIXTURE.owner)).questions).toEqual([])
    const id = card.messageId
    const draft = { index: 0, answer: { text: ' TypeScript ' } }
    expect(await outcome(s.replies.changeQuestion(FIXTURE.owner, id, draft))).toBe(CLOSED())
    expect(await outcome(s.chat.answerQuestion(FIXTURE.owner, id, 'private'))).toBe(CLOSED())
    await expect(s.replies.changeQuestion(ana, id, { index: 1, answer: { chosen: [2] } })).rejects.toThrow()
    await s.replies.changeQuestion(ana, id, draft)
    expect((await questionOf(s, ana, dm.id))?.answers).toEqual([{ text: 'TypeScript' }, null])
    await expect(s.chat.answerQuestion(ana, id)).rejects.toThrow()
    await s.replies.changeQuestion(ana, id, { index: 1, answer: { chosen: [0, 1] } })
    const submit = () => s.chat.answerQuestion(ana, id)
    await Promise.all([submit(), submit()])
    await s.settle()
    expect((await texts(dm.id)).filter(t => t.includes('TypeScript'))).toEqual(['person: - Language? → TypeScript\n- Platforms? → Web, Mobile'])
    expect(fake.sent).toHaveLength(2)
    expect((await stored(card.id)).status).toBe('answered')
    expect((await inbox(ana)).questions).toEqual([])
    // Its message still says it was a question, as it came, in an opening and in older messages. No other does.
    const came = (s.heard.get(ana) ?? []).flatMap((e) => (e.type === 'message' ? [e.message] : []))
    const opening = await s.chat.snapshot({ id: ana })
    const older = await s.chat.olderMessages({ id: ana }, { before: Date.now() + 1000, conversationId: dm.id })
    expect([came, opening.messages, older.messages].map((list) => list.filter((m) => m.asked === true).map((m) => m.id))).toStrictEqual([[id], [id], [id]])
    expect((await sql.query('SELECT answers FROM agent_questions WHERE id=$1', [card.id])).rows[0].answers).toBeNull()
    expect(await outcome(s.chat.answerQuestion(ana, id, 'changed'))).toBe(CONFLICT())
    expect(await outcome(s.replies.changeQuestion(ana, id, draft))).toBe(CLOSED())
  })

  it('erases an abandoned draft at expiry even without a follow-up message', async () => {
    const s = await server({ service: fakeService(() => batch()).service })
    const ana = await newcomer(s)
    const { dm } = await ask(s, ana)
    const card = (await questionOf(s, ana, dm.id))!
    await s.replies.changeQuestion(ana, card.messageId, { index: 0, answer: { text: 'Do not send' } })
    await expireQuestions(s.pool, card.expiresAt)
    expect((await sql.query('SELECT status, answers FROM agent_questions WHERE id=$1', [card.id])).rows[0]).toEqual({ status: 'expired', answers: null })
  })

  it('discards a partial answer quietly and refuses a stale card', async () => {
    const fake = fakeService(() => batch())
    const s = await server({ service: fake.service })
    const ana = await newcomer(s)
    const { dm } = await ask(s, ana)
    const q = (await questionOf(s, ana, dm.id))!
    await s.replies.changeQuestion(ana, q.messageId, { index: 0, answer: { text: 'Private draft' } })
    await s.replies.changeQuestion(ana, q.messageId, null)
    expect(await stored(q.id)).toMatchObject({ status: 'cancelled', answer_id: null, closed: true })
    expect(await outcome(s.chat.answerQuestion(ana, q.messageId, 'late'))).toBe(CLOSED())
    expect((await texts(dm.id)).join(' ')).not.toContain('Private draft')
    expect(fake.sent).toHaveLength(1)
  })

  it('asks from a structured call, and resumes once with the answer sent from the card', async () => {
    const fake = fakeService((_call, i) => (i === 1 ? asking('Which month?', ['March', 'April'], 'I can make it.') : text('Here is the April report.')))
    const s = await server({ service: fake.service })
    const ana = await newcomer(s)
    const { dm, asked } = await ask(s, ana)

    // Offered strict in her DM, beside what she may run; never the agent's instructions in a tool.
    expect(fake.sent[0]!.body.tools?.map((t) => t.name)).toContain('ask_question')
    expect(fake.sent[0]!.body.tools?.find((t) => t.name === 'ask_question')).toMatchObject({ type: 'function', strict: true })
    expect(JSON.stringify(fake.sent[0]!.body.tools)).not.toContain('INTERNAL-PLAYBOOK')

    // Asked: the agent's message with the question, the reply done, the question open for her alone.
    const q = (await questionOf(s, ana, dm.id))!
    expect(q).toMatchObject({ question: 'Which month?', choices: ['March', 'April'], status: 'open' })
    expect(q.expiresAt - q.createdAt).toBe(24 * 60 * 60 * 1000)
    expect(await texts(dm.id)).toEqual(['person: make me the monthly report', 'agent: I can make it.\n\nWhich month?\n- March\n- April'])
    expect(await repliesTo(asked.id)).toEqual([{ status: 'done' }])
    expect(await outcome(s.replies.replies(FIXTURE.owner, dm.id))).not.toBe('ok')
    expect(JSON.stringify(s.heard.get(FIXTURE.owner) ?? [])).not.toContain(q.id)

    // Answered from the card: her message, the question answered by it and the reply it queued, in one transaction.
    const clientId = questionClientId(q.id, 'answer')
    const answer = (await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'April', clientId }))!
    await s.settle()
    expect(await stored(q.id)).toMatchObject({ status: 'answered', answer_id: answer.id, closed: true })
    expect(await repliesTo(answer.id)).toEqual([{ status: 'done' }])
    // The next call reads the question and the answer from the conversation, and is told it answers it.
    const resumed = fake.sent[1]!.body
    expect(resumed.input.map((t) => `${t.role}: ${t.content}`).slice(-3)).toEqual(['user: make me the monthly report', 'assistant: I can make it.\n\nWhich month?\n- March\n- April', 'user: April'])
    expect(resumed.instructions).toContain('after the question you asked')
    expect((await questionOf(s, ana, dm.id))!).toMatchObject({ status: 'answered', answerId: answer.id })

    // Sent again with the same id: the same message, nothing more written or asked. Other words: a conflict.
    expect((await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'April', clientId }))!.id).toBe(answer.id)
    expect(await outcome(s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'March', clientId }))).toBe(CONFLICT())
    // Declined now, after it was answered: refused, and nothing of it is written.
    expect(await outcome(s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'I would rather not', clientId: questionClientId(q.id, 'decline') }))).toBe(CLOSED())
    await s.settle()
    expect(fake.sent).toHaveLength(2)
    expect(await texts(dm.id)).toHaveLength(4)
  }, 60_000)

  it('declines from the card, and the next reply is told to go on without it', async () => {
    const fake = fakeService((_call, i) => (i === 1 ? asking('Share the margins too?', ['Yes', 'No']) : text('Fine, without them.')))
    const s = await server({ service: fake.service })
    const ana = await newcomer(s)
    const { dm } = await ask(s, ana)
    const q = (await questionOf(s, ana, dm.id))!
    const declined = (await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'I would rather not answer.', clientId: questionClientId(q.id, 'decline') }))!
    await s.settle()
    expect(await stored(q.id)).toMatchObject({ status: 'declined', answer_id: declined.id })
    expect(fake.sent[1]!.body.instructions).toContain('declines the question you asked')
    // Someone else's question, or one that is not there, named by a card's send: refused, nothing written.
    const bia = await newcomer(s)
    const other = await ask(s, bia)
    expect(await outcome(s.chat.sendMessage({ id: bia }, { conversationId: other.dm.id, text: 'Yes', clientId: questionClientId(q.id, 'answer') }))).toBe(CLOSED())
    expect(await outcome(s.chat.sendMessage({ id: bia }, { conversationId: other.dm.id, text: 'Yes', clientId: questionClientId('no-such-question', 'answer') }))).toBe(CLOSED())
    expect(await stored(q.id)).toMatchObject({ status: 'declined', answer_id: declined.id })
  }, 60_000)

  it('is answered by any message of hers there, replaced by a second question, and never asked in a channel', async () => {
    const fake = fakeService((call) => {
      const prompt = call.body.input.at(-1)!.content
      if (prompt === 'the sales report') return undefined
      return prompt.includes('report') ? asking('Which month?') : text('ok')
    })
    const s = await server({ service: fake.service })
    const ana = await newcomer(s)
    const { dm } = await ask(s, ana)
    const first = (await questionOf(s, ana, dm.id))!
    const plain = (await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'April, thanks' }))!
    await s.settle()
    expect(await stored(first.id)).toMatchObject({ status: 'answered', answer_id: plain.id })

    // Two messages before either answer: both ask, the later question replaces the earlier, one open at a time.
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'the sales report' })
    const sales = await fake.next(3)
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'and the costs report' })
    sales.reply(200, asking('Which sales period?'))
    await s.settle()
    const statuses = (await sql.query<{ status: string }>('SELECT status FROM agent_questions WHERE conversation_id = $1 AND id <> $2 ORDER BY created_at, id', [dm.id, first.id])).rows.map((r) => r.status)
    expect(statuses.sort()).toEqual(['open', 'replaced'])
    expect((await sql.query("SELECT question FROM agent_questions WHERE conversation_id = $1 AND status = 'open'", [dm.id])).rows).toEqual([{ question: 'Which month?' }])

    // A channel: never offered, and a call sent back anyway asks nothing.
    const before = fake.sent.length
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Channel asker', handle: 'channel-asker' })
    await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: FIXTURE.general, text: `@${agent.handle} the report` })
    await s.settle()
    expect(fake.sent[before]!.body.tools?.map((t) => t.name) ?? []).not.toContain('ask_question')
    expect((await sql.query('SELECT count(*)::int AS n FROM agent_questions WHERE conversation_id = $1', [FIXTURE.general])).rows[0].n).toBe(0)
  }, 60_000)

  it('resumes a question in its original thread even when answered from the main field', async () => {
    const fake = fakeService((_call, i) => i === 1 ? asking('Which month?', ['June']) : text('Done.'))
    const s = await server({ service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Thread question', handle: 'thread-question' })
    const dm = await s.agents.openDm(ana, agent.id)
    await sql.query('UPDATE conversations SET threads = true WHERE id = $1', [dm.id])
    const original = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'Run the report' })
    await s.settle()
    const q = (await questionOf(s, ana, dm.id))!
    const clientId = questionClientId(q.id, 'answer')
    const answer = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'June', clientId })
    expect(answer?.threadId).toBe(original!.id)
    await s.settle()
    expect(fake.sent[1]!.body.input.map((turn) => turn.content)).toEqual(['Run the report', 'Which month?\n- June', 'June'])
    expect((await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'June', clientId }))?.id).toBe(answer!.id)
    expect(fake.sent).toHaveLength(2)
  }, 60_000)

  it('keeps a late question out of the next exchange and rejects a card addressed to a channel', async () => {
    const fake = fakeService((_call, i) => i === 1 ? undefined : text('Done.'))
    const s = await server({ service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Late question', handle: 'late-question' })
    const dm = await s.agents.openDm(ana, agent.id)
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'Run the report' })
    const held = await fake.next(1)
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'Skip the report, please' })
    held.reply(200, asking('Which month?'))
    await s.settle()
    const q = (await questionOf(s, ana, dm.id))!
    expect(q).toMatchObject({ status: 'replaced' })
    const clientId = questionClientId(q.id, 'answer')
    expect(await outcome(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: 'June', clientId }))).toBe(CLOSED())
    expect(await outcome(s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'June', clientId }))).toBe(CLOSED())
    expect(fake.sent).toHaveLength(2)
  }, 60_000)

  it('keeps an open question across a restart, answers it there, and writes none for a stopped reply', async () => {
    const fake = fakeService((_call, i) => (i === 1 ? asking('Which month?') : text('Done.')))
    const first = await server({ service: fake.service })
    const ana = await newcomer(first)
    const { dm } = await ask(first, ana)
    const q = (await questionOf(first, ana, dm.id))!
    await first.replies.stop()

    // Another server on the same database, as after a restart: the question is there, open, and is answered there.
    const again = await server({ service: fake.service })
    expect((await questionOf(again, ana, dm.id))!).toMatchObject({ id: q.id, status: 'open' })
    await again.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'March', clientId: questionClientId(q.id, 'answer') })
    await again.settle()
    expect(await stored(q.id)).toMatchObject({ status: 'answered' })
    expect(fake.sent).toHaveLength(2)

    // A reply stopped while the service is asking: nothing it sends back is written, no question with it.
    const held = fakeService(() => undefined)
    const t = await server({ service: held.service })
    const bia = await newcomer(t)
    const agent = await t.agents.create(FIXTURE.owner, { name: 'Held asker', handle: 'held-asker' })
    const bdm = await t.agents.openDm(bia, agent.id)
    await t.chat.sendMessage({ id: bia }, { conversationId: bdm.id, text: 'the report' })
    const call = await held.next(1)
    const reply = (await t.replies.replies(bia, bdm.id))[0]!
    await t.replies.cancel(bia, reply.id)
    call.reply(200, asking('Which month?'))
    await t.settle()
    expect((await sql.query('SELECT count(*)::int AS n FROM agent_questions WHERE conversation_id = $1', [bdm.id])).rows[0].n).toBe(0)
    expect(await texts(bdm.id)).toEqual(['person: the report'])
  }, 90_000)
})
