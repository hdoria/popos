import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool, QueryConfig } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresReports } from '../src/core/postgres/operations-reports'
import { Refusal } from '../src/core/postgres/refusal'
import { checkExecutionQuery, executionPage, monthlyUsage, reportWeeks, usageWindow } from '../src/core/postgres/report-rules'
import type { ExecutionQuery, ExecutionRow } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const { owner, member, general, closed } = FIXTURE
const now = new Date(2026, 11, 17, 12, 30).getTime()
const step = (tool: string, id: string, status = 'done') => ({ id, label: tool, tool, status })

describe('report rules', () => {
  it('uses six calendar weeks ending with the selected Monday to Sunday, including a year boundary', () => {
    const week = reportWeeks(new Date(2027, 0, 3, 23, 59).getTime())
    expect(week.since).toBe(new Date(2026, 11, 28).getTime())
    expect(week.until).toBe(new Date(2027, 0, 4).getTime())
    expect(week.starts).toEqual(Array.from({ length: 6 }, (_, n) => new Date(2026, 10, 23 + 7 * n).getTime()))
    expect(() => reportWeeks(Number.MAX_SAFE_INTEGER)).toThrow(Refusal)
  })

  it('caps comparison at the last day of a shorter month and distinguishes missing usage from zero', () => {
    const period = usageWindow(new Date(2028, 2, 31, 9).getTime())
    expect(period.lastUntil).toBe(new Date(2028, 2, 1).getTime())
    expect(monthlyUsage(period, []).lastMonth).toBeUndefined()
    expect(monthlyUsage(period, [{ day: 0, agent_id: 'a', model: null, tokens: null, replies: 1, ms: '10' }]).lastMonth).toBeUndefined()
    const usage = monthlyUsage(period, [
      { day: 0, agent_id: 'a', model: null, tokens: '0', replies: 1, ms: '10' },
      { day: 2, agent_id: 'a', model: null, tokens: '50', replies: 1, ms: '100' },
      { day: 2, agent_id: null, model: 'small', tokens: '50', replies: 1, ms: '100' }
    ])
    expect(usage).toMatchObject({ daysInMonth: 31, total: 50, replies: 1, lastMonth: 0, avgMs: 100 })
    expect(usage.days).toHaveLength(31)
    expect(usage.days[1]).toEqual({ a: 50 })
  })

  it('validates filters and cursors, and uses the last displayed id even if there is no answer', () => {
    for (const q of [{ days: 0 }, { days: 36 }, { days: 1.5 }, { beforeAt: 0 }, { beforeId: 'x' }, { beforeAt: 1.5, beforeId: 'x' }, { status: 'bad' }, { agentId: 'x\0y' }]) {
      expect(() => checkExecutionQuery({ days: 7, ...q } as ExecutionQuery)).toThrow(Refusal)
    }
    checkExecutionQuery({ days: 35, beforeAt: 0, beforeId: 'attempt' })
    const page = Array.from({ length: 51 }, (_, i): ExecutionRow => ({
      at: now, id: String(99 - i), conversationId: 'c', agentId: 'a', status: 'stopped', tools: 0,
      preview: i ? '' : '# [Result](about:blank)\nother words'
    }))
    const result = executionPage({ page, count: 60, failed: 12, p50: '10', p95: '40' })
    expect(result).toMatchObject({ count: 60, errorRate: 0.2, p50: 10, p95: 40, next: { at: now, id: '50' } })
    expect(result.rows).toHaveLength(50)
    expect(result.rows[0]!.preview).toBe('Result')
    expect(executionPage({ page: [], count: 0, failed: 0, p50: null, p95: null })).toEqual({ count: 0, rows: [] })
  })

  it('authorizes each call on a fresh read-only snapshot before reading history', async () => {
    const sent: string[] = []
    const query = async (q: QueryConfig | string, params?: string[]) => {
      if (typeof q === 'string') return sent.push(q)
      sent.push('role')
      expect(params).toEqual([member])
      return { rows: [['member']] }
    }
    const pool = { connect: async () => ({ query, release: () => undefined }) } as unknown as Pool
    const reports = new PostgresReports(pool)
    for (const call of [
      () => reports.usage(member), () => reports.report(member),
      () => reports.executions(member, { days: 7 }), () => reports.executionSteps(member, { messageId: 'x' })
    ]) {
      await expect(call()).rejects.toBeInstanceOf(Refusal)
      expect(sent.splice(0)).toEqual(['BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 'role', 'ROLLBACK'])
    }
  })
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('operation reports on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let other: Pool
  let reports: PostgresReports
  const admin = 'report-reader'
  const agent = 'report-agent'

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-reports-'))
    await prepareProof(root)
    const [alpha, beta] = loadProof(root)
    pool = await startInstallation(alpha!)
    other = await startInstallation(beta!)
    reports = new PostgresReports(pool)
    await pool.query("INSERT INTO people (id, name, role, created_at) VALUES ($1, 'Reader', 'admin', 1)", [admin])
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at)
      VALUES ($1, 'Reports', 'reports', 1, 1), ('quiet', 'Quiet', 'quiet', 2, 2)`, [agent])
  }, 300_000)

  afterAll(async () => {
    await Promise.all([pool?.end(), other?.end()])
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  async function attempt(id: string, at: number, options: {
    by?: string; place?: string; status?: 'done' | 'cancelled' | 'failed' | 'running'; cut?: boolean
    requestedAt?: number; tokens?: number | null; tool?: string; noReceipt?: boolean
  } = {}) {
    const { by = owner, place = general, status = 'done', requestedAt = at, tokens = 5 } = options
    const request = 'ask-' + id
    const answer = status === 'cancelled' || status === 'running' ? null : 'answer-' + id
    await pool.query("INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ($1, $2, 'person', $3, 'private prompt', $4)", [request, place, by, requestedAt])
    if (answer) await pool.query("INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ($1, $2, 'agent', $3, $4, $5)", [answer, place, agent, '## ' + id + '\nsecond line', at])
    await pool.query(`INSERT INTO agent_replies (id, request_id, answer_id, conversation_id, agent_id, requested_by, status, reason, truncated, created_at, started_at, finished_at)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [id, request, answer, place, agent, by, status, status === 'failed' ? 'timeout' : null, !!options.cut, requestedAt, at - 30, status === 'running' ? null : at])
    if (!options.noReceipt) await pool.query(`INSERT INTO reply_receipts (reply_id, round, model, tokens, ms, tool, status)
      VALUES ($1, 1, 'small', $2, 10, $3, $4)`, [id, tokens, options.tool ?? null, status === 'failed' ? 'failed' : 'ok'])
  }

  it('checks both messages, the invitation floor, joined sequence and private scope before every number and lookup', async () => {
    const at = now - 100
    await pool.query("INSERT INTO invites (hash, role, created_by, created_at, expires_at) VALUES ('floor', 'member', $1, $2, $3)", [owner, at, now])
    await pool.query(`INSERT INTO conversations (id, name, kind, owner, pair, closed, created_at) VALUES
      ('mine', $1, 'dm', $2, false, false, 1), ('theirs', $1, 'dm', $3, false, false, 1),
      ('pair', 'Pair', 'channel', NULL, true, true, 1)`, [agent, admin, member])
    await pool.query("INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ('pair', $1, 1)", [admin])
    await attempt('early', at, { requestedAt: at - 1, tokens: 1000 })
    await attempt('private', at, { by: member, place: 'theirs', tokens: 1000 })
    await attempt('pair', at, { place: 'pair', tokens: 1000 })
    await attempt('before', at, { place: closed, tokens: 1000 })
    await pool.query(`INSERT INTO conversation_people (conversation_id, person_id, joined_at, joined_after_seq)
      SELECT $1, $2, $3, max(seq) FROM messages WHERE conversation_id = $1`, [closed, admin, at])
    await attempt('after', at, { place: closed, tool: 'wiki_read' })
    await attempt('unpublished', at, { status: 'cancelled', tokens: 1000 })
    await attempt('ongoing', at, { status: 'running', tokens: 1000 })
    await attempt('own', at - 1, { by: admin, place: 'mine' })
    await attempt('public', at, { by: member })
    const read = () => reports.executions(admin, { days: 7 }, now)
    const steps = (messageId: string) => reports.executionSteps(admin, { messageId })
    expect((await read()).rows.map(r => r.preview)).toEqual(['public', 'after', 'own'])
    expect(await reports.usage(admin, now)).toMatchObject({ total: 15, replies: 3 })
    expect((await reports.report(admin, {}, now)).agents[0]!.total).toEqual({ replies: 3, ok: 3 })
    expect(await steps('answer-after')).toEqual([{ id: '1', label: 'wiki_read', tool: 'wiki_read', status: 'done', ms: 10 }])
    expect(await steps('answer-own')).toEqual([])
    for (const id of ['answer-private', 'answer-pair', 'answer-before', 'answer-early', 'unpublished', 'missing']) {
      await expect(steps(id)).rejects.toBeInstanceOf(Refusal)
    }
    const ownerRows = (await reports.executions(owner, { days: 7 }, now)).rows.map(r => r.id)
    expect(ownerRows).toContain('answer-early')
    expect(ownerRows).not.toContain('answer-own')
    expect(ownerRows).not.toContain('answer-private')
    await pool.query('DELETE FROM conversation_people WHERE conversation_id = $1 AND person_id = $2', [closed, admin])
    await expect(steps('answer-after')).rejects.toBeInstanceOf(Refusal)
    expect(await reports.usage(admin, now)).toMatchObject({ total: 10, replies: 2 })
    expect(await read()).toMatchObject({ count: 2 })
    const report = await reports.report(admin, {}, now)
    expect(report.tools).toEqual([])
    expect(report.agents[0]!.total.replies).toBe(2)
    // A new membership without a sequence cannot disambiguate ties. A
    // continuing membership at the closing of a channel keeps its history.
    await pool.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, $3)', [closed, admin, at])
    await expect(steps('answer-after')).rejects.toBeInstanceOf(Refusal)
    await pool.query('UPDATE conversation_people SET kept_access = true WHERE conversation_id = $1 AND person_id = $2', [closed, admin])
    expect(await read()).toMatchObject({ count: 4 })
    expect((await new PostgresReports(other).executions(owner, { days: 7 }, now)).count).toBe(0)
  })

  it('uses the last attempt id for tied pages and filters before percentiles, independently of the cursor', async () => {
    const at = new Date(2027, 2, 10, 12).getTime()
    await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
      SELECT 'bulk-' || n, $1, 'person', $2, 'private', $3 FROM generate_series(10,61) AS n`, [general, owner, at])
    await pool.query(`INSERT INTO agent_replies (id, request_id, conversation_id, agent_id, requested_by, status, created_at, finished_at)
      SELECT 'cancel-' || n, 'bulk-' || n, $1, $2, $3, 'cancelled', $4::bigint - n, $4 FROM generate_series(10,61) AS n`, [general, agent, owner, at])
    await attempt('bad', at, { status: 'failed', noReceipt: true })
    await attempt('good', at)
    const query = { days: 1, agentId: agent, status: 'stopped' } as const
    const first = await reports.executions(owner, query, at)
    expect(first).toMatchObject({ count: 52, p50: 35, p95: 59, errorRate: 0, next: { at, id: 'cancel-12' } })
    expect(first.rows).toHaveLength(50)
    expect(first.rows.every(r => r.preview === '' && r.tokens === undefined)).toBe(true)
    await attempt('new', at + 1, { status: 'cancelled', noReceipt: true })
    const next = await reports.executions(owner, { ...query, beforeAt: first.next!.at, beforeId: first.next!.id }, at + 1)
    expect(next.count).toBe(53)
    expect(next.rows.map(r => r.id)).toEqual(['cancel-11', 'cancel-10'])
    expect(next.next).toBeUndefined()
    expect(await reports.executions(owner, { days: 1, status: 'failed' }, at)).toMatchObject({ count: 1, p95: 30, errorRate: 1 })
    expect(await reports.executions(owner, { days: 1, status: 'ok' }, at)).toMatchObject({ count: 1, p95: 10 })
    expect(await reports.executions(owner, { ...query, agentId: 'quiet' }, at)).toEqual({ count: 0, rows: [] })
    expect(await reports.executionSteps(owner, { messageId: 'cancel-12' })).toEqual([])
  })

  it('aggregates rounds once per attempt, including partial metering and only the reader’s own approval decisions', async () => {
    const at = new Date(2027, 5, 17, 12, 30).getTime()
    await attempt('past', new Date(2027, 4, 17, 12, 29).getTime(), { tokens: 40 })
    await attempt('late', new Date(2027, 4, 17, 12, 30).getTime(), { tokens: 900 })
    await attempt('multi', at, { tool: 'wiki_read', tokens: 25 })
    await pool.query("INSERT INTO reply_receipts (reply_id, round, model, tokens, ms, status) VALUES ('multi', 2, 'large', 15, 90, 'ok')")
    await attempt('fail', at - 1, { status: 'failed', tool: 'wiki_read', tokens: null })
    await attempt('cut', at - 2, { cut: true, tokens: 0 })
    await attempt('approval', at - 3, { tool: 'create_channel', tokens: 20 })
    await pool.query(`INSERT INTO tool_approvals (id, reply_id, agent_id, conversation_id, requested_by, tool, args, status, created_at, expires_at, decided_at)
      VALUES ('proposal','approval',$1,$2,$3,'create_channel','{"name":"private-channel"}','refused',$4,$5,$5)`, [agent, general, owner, at - 3, at])
    const usage = await reports.usage(owner, at)
    expect(usage).toMatchObject({ total: 60, replies: 4, avgMs: 33, apiUsd: 0, lastMonth: 40 })
    expect(usage.days[16]).toEqual({ [agent]: 60 })
    expect(usage.who).toEqual([{ id: agent, tokens: 60, replies: 4, avgMs: 33 }])
    expect(usage.models).toEqual([{ engine: 'endpoint', model: 'small', tokens: 45 }, { engine: 'endpoint', model: 'large', tokens: 15 }])
    const report = await reports.report(owner, {}, at)
    expect(report.agents[0]).toMatchObject({ total: { replies: 4, ok: 2 }, failed: 1, cut: 1, avgTokens: 20, avgMs: 33, approvals: { asked: 1, refused: 1 } })
    expect(report.agents[0]!.weeks.map(w => w.rate.replies)).toEqual([0, 2, 0, 0, 0, 4])
    expect(report.agents[0]!.problems.map(p => p.kind)).toEqual(['failed', 'cut', 'refused'])
    expect(report.agents[1]!.total.replies).toBe(0)
    expect(report.tools).toContainEqual({ tool: 'wiki_read', uses: 2, errorRate: 0.5, p95: 10 })
    expect((await reports.report(admin, {}, at)).agents[0]!.approvals).toEqual({ asked: 0, refused: 0 })
    const page = await reports.executions(owner, { days: 1 }, at)
    expect(page.rows[0]).toMatchObject({ id: 'answer-multi', model: 'large', tokens: 40, tools: 1, ms: 100 })
    expect(page.rows[1]!.tokens).toBeUndefined()
    expect(page.rows[2]).toMatchObject({ status: 'limit_reached', tokens: 0 })
    expect(JSON.stringify([page, report, usage])).not.toMatch(/private-channel|private prompt|second line/)
    await pool.query("UPDATE tool_approvals SET status = 'pending', decided_at = NULL WHERE id = 'proposal'")
    const statusAt = async (time: number) => (await reports.executions(owner, { days: 1, status: 'ok' }, time)).rows.find(r => r.id === 'answer-approval')
    expect(await statusAt(at - 1)).toMatchObject({ noWork: true, status: 'waiting_approval' })
    expect(await statusAt(at)).toMatchObject({ noWork: true, status: 'done' })
    // A note to keep comes with an answer: refusing it takes nothing from the work done.
    await pool.query(`UPDATE tool_approvals SET tool = 'remember', args = '{"text":"Pay on the 5th"}', status = 'refused', decided_at = expires_at WHERE id = 'proposal'`)
    const declined = await statusAt(at)
    expect(declined).toMatchObject({ status: 'done' })
    expect(declined?.noWork).toBeUndefined()
    const noted = await reports.report(owner, {}, at)
    expect(noted.agents[0]).toMatchObject({ total: { replies: 4, ok: 2 }, approvals: { asked: 1, refused: 1 } })
    expect(noted.agents[0]?.problems.map((p) => p.kind)).toStrictEqual(['failed', 'cut'])
    await pool.query("UPDATE reply_receipts SET tokens = NULL WHERE reply_id = 'multi' AND round = 2")
    expect((await reports.executions(owner, { days: 1 }, at)).rows[0]!.tokens).toBeUndefined()
    expect((await reports.usage(owner, at)).total).toBe(45)
  })

  it('counts each tool a round asked for at once, and what the round used once', async () => {
    const at = new Date(2027, 9, 17, 12, 30).getTime()
    await attempt('one', at - 1, { tool: 'wiki_read', tokens: 7 })
    await attempt('several', at, { tokens: 30 })
    await pool.query("INSERT INTO reply_receipts (reply_id, round, model, tokens, ms, status) VALUES ('several', 2, 'small', 15, 90, 'ok')")
    // Tokens, time and attempts, whatever the tools.
    const spent = async () => {
      const [usage, report, page] = await Promise.all([reports.usage(owner, at), reports.report(owner, {}, at), reports.executions(owner, { days: 1 }, at)])
      return { usage, agents: report.agents, page: { ...page, rows: page.rows.map(r => ({ ...r, tools: 0 })) } }
    }
    const used = async () => {
      const { rows } = await reports.executions(owner, { days: 1 }, at)
      return rows.map(r => r.tools)
    }
    const before = await spent()
    expect(before.usage).toMatchObject({ total: 52, replies: 2 })
    await expect(used()).resolves.toStrictEqual([0, 1])
    const calls = [...Array.from({ length: 5 }, (_, i) => ({ tool: 'wiki_read', status: i === 3 ? 'failed' : 'ok' })), { tool: 'docs_read', status: 'ok' }]
    await pool.query("UPDATE reply_receipts SET calls = $1 WHERE reply_id = 'several' AND round = 1", [JSON.stringify(calls)])
    await expect(spent()).resolves.toStrictEqual(before)
    await expect(used()).resolves.toStrictEqual([6, 1])
    const { tools } = await reports.report(owner, {}, at)
    expect(tools).toStrictEqual([{ tool: 'docs_read', uses: 1, errorRate: 0, p95: 10 }, { tool: 'wiki_read', uses: 6, errorRate: 1 / 6, p95: 10 }])
    await expect(reports.executionSteps(owner, { messageId: 'answer-several' })).resolves.toStrictEqual([
      { ...step('wiki_read', '1'), ms: 10 }, step('wiki_read', '1.2'), step('wiki_read', '1.3'), step('wiki_read', '1.4', 'error'), step('wiki_read', '1.5'), step('docs_read', '1.6')
    ])
    await expect(pool.query("UPDATE reply_receipts SET tool = 'wiki_read' WHERE reply_id = 'several' AND round = 1")).rejects.toMatchObject({ code: '23514' })
  })

  it('names the account the last round went through as it is called now, and reads on once it is gone', async () => {
    const at = new Date(2027, 7, 17, 12, 30).getTime()
    await pool.query("INSERT INTO ai_accounts (id, provider, name, owner, created_at) VALUES ('held', 'anthropic', 'Claude Sam', $1, 1)", [owner])
    await attempt('keyed', at)
    await attempt('planned', at - 1)
    await pool.query("UPDATE reply_receipts SET account = 'gone' WHERE reply_id = 'planned'")
    await pool.query("INSERT INTO reply_receipts (reply_id, round, model, ms, status, account) VALUES ('planned', 2, 'large', 5, 'ok', 'held')")
    const accounts = async () => {
      const { count, rows } = await reports.executions(admin, { days: 1 }, at)
      return { count, accounts: rows.map(r => r.account) }
    }
    await expect(accounts()).resolves.toStrictEqual({ count: 2, accounts: [undefined, { name: 'Claude Sam' }] })
    await pool.query("UPDATE ai_accounts SET name = 'Claude Team' WHERE id = 'held'")
    await expect(accounts()).resolves.toStrictEqual({ count: 2, accounts: [undefined, { name: 'Claude Team' }] })
    await pool.query("DELETE FROM ai_accounts WHERE id = 'held'")
    await expect(accounts()).resolves.toStrictEqual({ count: 2, accounts: [undefined, {}] })
    // What the account answered with still counts.
    await expect(reports.usage(owner, at)).resolves.toMatchObject({ replies: 2 })
  })

  it('refuses the next call when a signed-in administrator is demoted or removed', async () => {
    const id = 'temporary-admin'
    await pool.query("INSERT INTO people (id, name, role, created_at) VALUES ($1, 'Temporary', 'admin', 1)", [id])
    await reports.usage(id, now)
    await pool.query("UPDATE people SET role = 'member' WHERE id = $1", [id])
    await expect(reports.usage(id, now)).rejects.toBeInstanceOf(Refusal)
    await pool.query("UPDATE people SET role = 'admin', removed_at = $2 WHERE id = $1", [id, now])
    await expect(reports.executions(id, { days: 1 }, now)).rejects.toBeInstanceOf(Refusal)
    await expect(reports.executionSteps(id, { messageId: 'answer-public' })).rejects.toBeInstanceOf(Refusal)
    await expect(reports.report(id, {}, now)).rejects.toBeInstanceOf(Refusal)
  })
})
