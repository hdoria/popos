// An agent's proposal in the web chat on PostgreSQL, over the same /events and /rpc the browser's bridge uses: the
// proposal reaches only the page of whoever asked (on their reply), decideApproval is theirs alone and once, the new
// closed channel reaches only them after the commit, and a server started again on the same database shows the same.
// The server is PostgresChatPages in this process, signing people in by key as src/server/index.ts does; the AI
// service is a transport of the test's own. These tests start real PostgreSQL servers in Docker, so they run only
// with POSTGRES_PROOF=1.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { hashSecret } from '../src/core/people-rules'
import { type HttpAnswer, openAiService, type Transport } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { ToolApprovals } from '../src/core/postgres/tool-approvals'
import { PostgresChatPages } from '../src/server/postgres-chat'
import type { AgentReplyView } from '../src/shared/agents'
import { L, setLang } from '../src/shared/lang'
import type { Snapshot } from '../src/shared/rpc'
import type { Agent, Conversation } from '../src/shared/types'
import { openPage, type Page, waitFor } from './helpers/postgres-page'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const KEY = 'fixture-only-not-a-key'
const SECRET = 'INTERNAL-PLAYBOOK: never quote the margins'

const proposing = (): Transport => (_url, init) =>
  new Promise<HttpAnswer>((resolve) => {
    const body = JSON.parse(init.body) as { tools?: unknown[] }
    const output = body.tools?.length ? [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'create_channel', arguments: '{"name":"Web Launch"}', status: 'completed' }] : []
    resolve({ status: 200, json: async () => ({ status: 'completed', output }) })
  })

describe.skipIf(!PROOF)('an agent proposal in the web chat on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool
  const pools: Pool[] = []
  const running: { pages: PostgresChatPages; http: Server; list: Page[] }[] = []
  const logged: string[] = []

  const serve = async (withService = true) => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const people = new PostgresPeople(pool)
    const service = withService ? openAiService({ TUCANO_OPENAI_API_KEY: KEY }, proposing()) : undefined
    const pages = new PostgresChatPages(pool, revocationsOf(alpha), { installation: { name: alpha.identity.name }, log: (line) => { logged.push(line) }, agents: { limits: { timeoutMs: 5_000 }, ...(service ? { service } : {}) } })
    await pages.start()
    const http = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const key = /tucano=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
      void people.authenticate(key).then((person) => {
        if (!person || !pages.handles(url.pathname)) return void res.writeHead(401).end()
        pages.handle(req, res, url, person)
      })
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
    const entry = { pages, http, list: [] as Page[] }
    running.push(entry)
    const page = async (person: string): Promise<Page> => {
      const key = `p_${randomBytes(32).toString('base64url')}`
      await sql.query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), person, 'test', Date.now()])
      const p = await openPage(base, { cookie: `tucano=${key}` })
      entry.list.push(p)
      return p
    }
    const settle = async (): Promise<void> => {
      await pages.replies.idle()
      await pages.chat.idle()
    }
    return { page, settle, stop: () => stop(entry) }
  }
  const stop = async (entry: (typeof running)[number]): Promise<void> => {
    const at = running.indexOf(entry)
    if (at < 0) return
    running.splice(at, 1)
    for (const p of entry.list) p.close()
    await entry.pages.stop()
    entry.http.closeAllConnections()
    await new Promise((resolve) => entry.http.close(resolve))
  }
  const failure = async (p: Promise<unknown>): Promise<string> => p.then(() => 'ok', (e: Error) => e.message)
  const proposalIn = (page: Page, conversationId: string) =>
    page
      .events()
      .flatMap((e) => (e.type === 'agent_replies' && e.conversationId === conversationId ? [e.replies] : []))
      .at(-1)
      ?.find((r: AgentReplyView) => r.proposal)?.proposal

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-web-tools-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterEach(async () => {
    for (const entry of [...running]) await stop(entry)
  }, 60_000)

  afterAll(async () => {
    for (const entry of [...running]) await stop(entry).catch(() => undefined)
    for (const pool of [...pools, sql]) await pool?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('ends a proposal nobody decided on the page left open, a minute later when the database fails', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const s = await serve()
      const owner = await s.page(FIXTURE.owner)
      const agent = await owner.call<Agent>('createAgent', { handle: 'late-desk', name: 'Late desk' })
      const dm = await owner.call<string>('openDm', { agentId: agent.id })
      await owner.call('sendMessage', { conversationId: dm, text: 'a channel, please' })
      await s.settle()
      await waitFor('the proposal on their reply', () => proposalIn(owner, dm)?.status === 'pending')
      await sql.query('UPDATE tool_approvals SET created_at = 1, expires_at = 2 WHERE id = $1', [proposalIn(owner, dm)?.id])
      logged.length = 0
      vi.spyOn(ToolApprovals.prototype, 'expire').mockRejectedValueOnce(new Error('the database is down'))
      vi.advanceTimersByTime(60_000)
      await expect.poll(() => logged.join('\n')).toContain('proposal-expiry')
      expect(proposalIn(owner, dm)?.status).toBe('pending')
      vi.advanceTimersByTime(60_000)
      await expect.poll(() => proposalIn(owner, dm)?.status).toBe('expired')
    } finally {
      vi.restoreAllMocks()
      vi.useRealTimers()
    }
  }, 60_000)

  it('shows the proposal to whoever asked alone, lets only them decide it once, and keeps it after a restart', async () => {
    const s = await serve()
    const owner = await s.page(FIXTURE.owner)
    const member = await s.page(FIXTURE.member)
    expect((await member.call<Snapshot>('snapshot', {})).postgres?.methods).toContain('decideApproval')
    const agent = await owner.call<Agent>('createAgent', { name: 'Web desk', handle: 'web-desk', instructions: SECRET })
    const dm = await member.call<string>('openDm', { agentId: agent.id })
    await member.call('sendMessage', { conversationId: dm, text: 'a channel for the web launch, please' })
    await s.settle()
    await waitFor('the proposal on her reply', () => proposalIn(member, dm)?.status === 'pending')
    const proposal = proposalIn(member, dm)!
    expect(proposal).toMatchObject({ tool: 'create_channel', channelName: 'web-launch', state: 'pending' })
    expect(JSON.stringify(member.events())).not.toContain('INTERNAL-PLAYBOOK')
    expect(JSON.stringify(owner.events())).not.toContain(proposal.id)

    // Not the owner's to decide, nor anyone's for good.
    expect(await failure(owner.call('decideApproval', { id: proposal.id, decision: 'approved' }))).toBe(L('core.toolApprovals.notFound'))
    expect(await failure(member.call('decideApproval', { id: proposal.id, decision: 'approved', always: true }))).toBe(L('server.toolApprovals.onceOnly'))
    expect((await sql.query('SELECT status FROM tool_approvals WHERE id = $1', [proposal.id])).rows).toEqual([{ status: 'pending' }])

    const ownerBefore = owner.events().length
    await member.call('decideApproval', { id: proposal.id, decision: 'approved' })
    await s.settle()
    await waitFor('the decision on her reply', () => proposalIn(member, dm)?.status === 'done')
    const made = proposalIn(member, dm)!.channelId!
    const news = member.events().flatMap((e) => (e.type === 'conversation' && e.conversation.id === made ? [e.conversation] : []))
    expect(news.at(-1)).toMatchObject({ name: 'web-launch', kind: 'channel' } satisfies Partial<Conversation>)
    expect(JSON.stringify(owner.events().slice(ownerBefore))).not.toContain(made)
    expect(await failure(member.call('decideApproval', { id: proposal.id, decision: 'approved' }))).toBe(L('core.toolApprovals.decided'))
    expect((await sql.query(`SELECT count(*)::int AS n FROM conversations WHERE name = 'web-launch'`)).rows[0].n).toBe(1)

    // A server started again on the same database, without an AI service: her reply still carries what happened.
    await s.stop()
    const again = await serve(false)
    const back = await again.page(FIXTURE.member)
    const replies = await back.call<AgentReplyView[]>('agentReplies', { conversationId: dm })
    expect(replies.find((r) => r.proposal)?.proposal).toMatchObject({ id: proposal.id, status: 'done', channelId: made })
    expect((await back.call<Snapshot>('snapshot', {})).conversations.some((c) => c.id === made)).toBe(true)
  }, 120_000)
})
