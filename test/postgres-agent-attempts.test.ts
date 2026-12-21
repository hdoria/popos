// The queue, permissions, chat and board use a disposable PostgreSQL installation. Only the
// Responses transport is fake, so these checks see the actual prompts, files and tools sent.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { readAttachments } from '../src/core/postgres/attachments'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { type HttpAnswer, openAiService } from '../src/core/postgres/openai-responses'
import { openingFor } from '../src/core/postgres/opening'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresAgentPages } from '../src/server/postgres-agents'
import { type AgentLimits, AgentRefusal, FAILURE_NOTES } from '../src/shared/agents'
import type { Person } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const member: Person = { id: FIXTURE.member, name: 'Member', role: 'member', about: '' }
const owner: Person = { id: FIXTURE.owner, name: 'Owner', role: 'owner', about: '' }
const failed: HttpAnswer = { status: 503, json: async () => ({}) }
const answer = (text: string, status = 'completed'): HttpAnswer => ({
  status: 200,
  json: async () => ({ status, output: [{ type: 'message', content: [{ type: 'output_text', text }] }] })
})

interface Body {
  input: { role: string; content: unknown }[]
  tools?: { name: string }[]
}

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('trying another agent reply on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool
  const servers: { pool: Pool; replies: { stop(): Promise<void> } }[] = []

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-agent-attempts-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    alpha = loadProof(root)[0]!
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterEach(async () => {
    for (const s of servers.splice(0)) {
      await s.replies.stop()
      await s.pool.end()
    }
  })

  afterAll(async () => {
    await sql?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  async function server(answers: HttpAnswer[], limits: Partial<AgentLimits> = {}) {
    const pool = await startInstallation(alpha)
    const calls: Body[] = []
    const told: [string, string][] = []
    const service = openAiService({ TUCANO_OPENAI_API_KEY: 'sk-test-not-a-real-key-0000' }, async (_, init) => {
      calls.push(JSON.parse(init.body))
      return answers.shift() ?? failed
    })!
    const wired = agentChat(pool, {
      revocations: revocationsOf(alpha), service, limits,
      changed: (person, conversation) => void told.push([person, conversation])
    })
    servers.push({ pool, replies: wired.replies })
    await wired.replies.start()
    const pages = new PostgresAgentPages(pool, { ...wired, log: () => undefined })
    const methods = new Map(pages.methods())
    const rpc = (method: 'retryAgentReply' | 'continueAgentReply', params: unknown, person = member) =>
      methods.get(method)!({ person, params, now: Date.now() })
    const settle = async () => {
      await wired.replies.idle()
      await wired.chat.idle()
    }
    const dm = async (handle: string) => {
      const agent = await wired.agents.create(owner.id, { name: handle, handle })
      return (await wired.agents.openDm(member.id, agent.id)).id
    }
    return { ...wired, pool, calls, told, rpc, settle, dm }
  }

  const attempts = async (request: string) => (await sql.query(
    'SELECT * FROM agent_replies WHERE request_id = $1 ORDER BY parent_reply_id NULLS FIRST', [request]
  )).rows
  const messages = async (conversation: string) => (await sql.query(
    'SELECT author_kind, text FROM messages WHERE conversation_id = $1 ORDER BY seq', [conversation]
  )).rows

  it('retries a failure once across tabs and restarts, with the note but without the original sharing consent', async () => {
    const s = await server([failed])
    const dm = await s.dm('proofreader')
    await new PostgresDocuments(s.pool).tree(member.id) // Creates the personal folder.
    const data = Buffer.from('%PDF-1.4 fictional sample').toString('base64')
    const text = 'Check the wording'
    const asked = await s.chat.sendMessage(member, {
      conversationId: dm, text, attachments: readAttachments([], [{ name: 'draft.pdf', data }]),
      shareFiles: true, sharePersonalDocs: true
    })
    await s.settle()
    expect(JSON.stringify(s.calls[0])).toContain(data)
    expect(s.calls[0]!.tools).toContainEqual(expect.objectContaining({ name: 'docs_read' }))
    const [original] = await attempts(asked!.id)
    expect(original).toMatchObject({ status: 'failed', reason: 'unavailable', shares_files: true, shares_personal_docs: true })
    await expect(s.rpc('continueAgentReply', { id: original.id })).rejects.toBeInstanceOf(AgentRefusal)
    await expect(s.rpc('retryAgentReply', { id: original.id, note: 42 })).rejects.toBeInstanceOf(Refusal)
    await expect(s.replies.retry(member.id, original.id, 'x'.repeat(1001), Date.now())).rejects.toBeInstanceOf(AgentRefusal)
    await s.replies.stop()

    const tabs = await server([], { running: 0, pendingPerPerson: 1 })
    const params = { id: original.id, note: 'Focus on the first paragraph' }
    await Promise.all([tabs.rpc('retryAgentReply', params), tabs.rpc('retryAgentReply', params)])
    await expect(tabs.rpc('retryAgentReply', { ...params, note: 'A different request' })).rejects.toBeInstanceOf(AgentRefusal)
    expect(tabs.told).toEqual([[member.id, dm]])
    const queued = await attempts(asked!.id)
    expect(queued).toHaveLength(2)
    expect(queued[0]).toEqual(original)
    expect(queued[1]).toMatchObject({
      parent_reply_id: original.id, retry_note: params.note, status: 'pending', agent_id: original.agent_id,
      requested_by: member.id, conversation_id: dm, shares_files: false, shares_personal_docs: false
    })
    expect(await tabs.replies.replies(member.id, dm)).toMatchObject([{ id: queued[1].id, status: 'pending' }])
    const opening = await openingFor(tabs.pool, member)
    expect(opening.pendingDms).toContain(dm)
    expect(opening.boardReplies.filter(r => r.requestId === asked!.id)).toMatchObject([{ status: 'pending', answerId: null }])
    await tabs.replies.stop()

    const next = await server([answer('Revised')])
    await next.settle()
    await next.rpc('retryAgentReply', params)
    await next.settle()
    expect(next.calls).toHaveLength(1)
    const sent = JSON.stringify(next.calls[0]!.input)
    expect(sent).toContain(text)
    expect(sent).toContain(params.note)
    expect(sent).not.toContain(data)
    expect(next.calls[0]!.tools?.map(t => t.name) ?? []).not.toContain('docs_read')
    expect(await messages(dm)).toEqual([
      { author_kind: 'person', text },
      { author_kind: 'agent', text: FAILURE_NOTES.unavailable },
      { author_kind: 'agent', text: 'Revised' }
    ])
    const progress = (await openingFor(next.pool, member)).boardReplies.filter(r => r.requestId === asked!.id)
    expect(progress).toMatchObject([{ status: 'done', answerId: (await attempts(asked!.id))[1].answer_id }])
  }, 60_000)

  it('continues both service and local cuts in the original thread, never a complete answer', async () => {
    const s = await server([answer('First part', 'incomplete'), answer('Second part is too long'), answer('Last part')], { answer: 12 })
    await s.agents.create(owner.id, { name: 'Writer', handle: 'writer' })
    const conversationId = FIXTURE.general
    const asked = await s.chat.sendMessage(member, { conversationId, text: '@writer write a story' })
    await s.settle()
    const [first] = await attempts(asked!.id)
    expect(first).toMatchObject({ status: 'done', truncated: true, thread_id: asked!.id })
    await expect(s.replies.retry(member.id, first.id, undefined, Date.now())).rejects.toBeInstanceOf(AgentRefusal)
    await expect(s.rpc('continueAgentReply', { id: 42 })).rejects.toBeInstanceOf(Refusal)
    await s.chat.sendMessage(owner, { conversationId, threadId: asked!.id, text: 'Unrelated later comment' })
    await Promise.all([s.rpc('continueAgentReply', { id: first.id }), s.replies.continue(member.id, first.id, Date.now())])
    await s.settle()
    expect(s.calls).toHaveLength(2)
    expect(s.calls[1]!.input).toContainEqual({ role: 'assistant', content: 'First part' })
    expect(JSON.stringify(s.calls[1])).not.toContain('Unrelated later comment')
    const [second] = await s.replies.replies(member.id, conversationId)
    expect(second).toMatchObject({ requestId: asked!.id, status: 'done', truncated: true, threadId: asked!.id })
    await s.rpc('continueAgentReply', { id: second!.id })
    await s.settle()
    expect(s.calls).toHaveLength(3)
    expect(JSON.stringify(s.calls[2])).toContain('Second part')
    expect(JSON.stringify(s.calls[2])).not.toContain('too long')
    const latest = await s.replies.replies(member.id, conversationId)
    expect(latest).toMatchObject([{ requestId: asked!.id, status: 'done', threadId: asked!.id }])
    await expect(s.rpc('continueAgentReply', { id: latest[0]!.id })).rejects.toBeInstanceOf(AgentRefusal)
    const rows = await attempts(asked!.id)
    expect(rows).toHaveLength(3)
    expect(rows.find(r => r.id === second!.id)).toMatchObject({ parent_reply_id: first.id, truncated: true })
    expect(rows.find(r => r.id === latest[0]!.id)).toMatchObject({ parent_reply_id: second!.id, truncated: false })
    expect((await sql.query("SELECT text FROM messages WHERE thread_id = $1 AND author_kind = 'agent' ORDER BY seq", [asked!.id])).rows)
      .toEqual([{ text: 'First part' }, { text: 'Second part…' }, { text: 'Last part' }])
  }, 60_000)

  it('retries a failed continuation from its last published fragment, without any fresh tools', async () => {
    const s = await server([answer('Start of the story', 'incomplete'), failed, answer('The end')])
    const conversationId = await s.dm('storyteller')
    await s.chat.sendMessage(member, { conversationId, text: 'Tell a story' })
    await s.settle()
    const [start] = await s.replies.replies(member.id, conversationId)
    await s.rpc('continueAgentReply', { id: start!.id })
    await s.settle()
    const [failure] = await s.replies.replies(member.id, conversationId)
    expect(failure!.status).toBe('failed')
    await s.rpc('retryAgentReply', { id: failure!.id, note: 'Use shorter sentences' })
    await s.settle()
    const next = s.calls[2]!
    expect(next.input).toContainEqual({ role: 'assistant', content: 'Start of the story' })
    expect(JSON.stringify(next.input)).toContain('Use shorter sentences')
    expect(next.tools ?? []).toEqual([])
    expect(await s.replies.replies(member.id, conversationId)).toMatchObject([{ status: 'done' }])
  }, 60_000)

  it('lets cancelled replies compete for one slot without duplicating a send or consuming a second slot on replay', async () => {
    const queue = await server([], { running: 0, pendingPerPerson: 1 })
    const dm = await queue.dm('queue')
    const cancelled = async (text: string) => {
      const asked = await queue.chat.sendMessage(member, { conversationId: dm, text })
      const [reply] = await attempts(asked!.id)
      await expect(queue.replies.retry(member.id, reply.id, undefined, Date.now())).rejects.toBeInstanceOf(AgentRefusal)
      await queue.replies.cancel(member.id, reply.id)
      return reply
    }
    const roots = [await cancelled('First'), await cancelled('Second')]
    const retry = (id: string) => queue.rpc('retryAgentReply', { id })
    const results = await Promise.allSettled(roots.map(r => retry(r.id)))
    expect(results.filter(r => r.status === 'rejected')).toMatchObject([{ reason: { code: 'busy' } }])
    const winner = roots[results.findIndex(r => r.status === 'fulfilled')]
    await retry(winner.id)
    await expect(queue.chat.sendMessage(member, { conversationId: dm, text: 'Third' })).rejects.toMatchObject({ code: 'busy' })
    expect(await attempts(winner.request_id)).toMatchObject([{ status: 'cancelled' }, { status: 'pending', parent_reply_id: winner.id }])
    await queue.replies.stop()
    const runner = await server([answer('Now answered')])
    await runner.settle()
    expect(runner.calls).toHaveLength(1)
    expect(await messages(dm)).toEqual([
      { author_kind: 'person', text: 'First' }, { author_kind: 'person', text: 'Second' }, { author_kind: 'agent', text: 'Now answered' }
    ])
  }, 60_000)

  it('hides both operations from other readers and rechecks access at enqueue and dispatch', async () => {
    const s = await server([failed, answer('Partial', 'incomplete')])
    await s.agents.create(owner.id, { name: 'Clerk', handle: 'clerk' })
    const id = FIXTURE.closed
    await s.chat.setChannelPeople(owner, { id, people: [owner.id, member.id] })
    const ask = async (text: string) => {
      const message = await s.chat.sendMessage(member, { conversationId: id, text: `@clerk ${text}` })
      await s.settle()
      return (await attempts(message!.id))[0]
    }
    const retry = await ask('First')
    const more = await ask('Second')
    const operations = [['retryAgentReply', retry], ['continueAgentReply', more]] as const
    for (const [method, row] of operations) {
      await expect(s.rpc(method, { id: 'missing' }, owner)).rejects.toMatchObject({ code: 'not-found' })
      await expect(s.rpc(method, { id: row.id }, owner)).rejects.toMatchObject({ code: 'not-found' })
    }
    await s.replies.stop()
    const queue = await server([], { running: 0 })
    await queue.rpc('retryAgentReply', { id: retry.id })
    await queue.chat.setChannelPeople(owner, { id, people: [owner.id] })
    for (const [method, row] of operations) {
      await expect(queue.rpc(method, { id: row.id })).rejects.toMatchObject({ code: 'not-found' })
    }
    expect(await attempts(more.request_id)).toHaveLength(1)
    await queue.replies.stop()
    const runner = await server([])
    await runner.settle()
    expect(runner.calls).toHaveLength(0)
    expect(await attempts(retry.request_id)).toMatchObject([{ status: 'failed' }, { status: 'refused', reason: 'revoked' }])
  }, 60_000)

  it('neither announces nor sends an attempt whose commit fails', async () => {
    const s = await server([failed, answer('Committed')])
    const dm = await s.dm('commit')
    const asked = await s.chat.sendMessage(member, { conversationId: dm, text: 'Check commit' })
    await s.settle()
    const [original] = await attempts(asked!.id)
    s.told.length = 0
    await sql.query(`
      CREATE FUNCTION fail_attempt() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'attempt commit failed'; END $$;
      CREATE CONSTRAINT TRIGGER fail_attempt AFTER INSERT ON agent_replies DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fail_attempt();
    `)
    try {
      await expect(s.rpc('retryAgentReply', { id: original.id })).rejects.toThrow('attempt commit failed')
      await s.settle()
      expect(s.told).toEqual([])
      expect(s.calls).toHaveLength(1)
      expect(await attempts(asked!.id)).toEqual([original])
    } finally {
      await sql.query('DROP TRIGGER fail_attempt ON agent_replies; DROP FUNCTION fail_attempt()')
    }
    await s.rpc('retryAgentReply', { id: original.id })
    await s.settle()
    expect(s.calls).toHaveLength(2)
    expect(await attempts(asked!.id)).toMatchObject([{ status: 'failed' }, { status: 'done' }])
  }, 60_000)
})
