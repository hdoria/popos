// The same readable attempts feed every aggregate, cursor and detail lookup.
// Each call takes a fresh snapshot, including the reader's current base role.
import { and, eq, isNull, sql, type SQL } from 'drizzle-orm'
import type { Pool } from 'pg'
import { L } from '../../shared/lang'
import type { Params, Result } from '../../shared/rpc'
import { noNewsPhrase } from '../../shared/routine-news'
import { OK_STATUSES } from '../../shared/types'
import { adminError, isAdmin } from '../policy-people'
import { monthlyLimit } from './ai-limit'
import { drizzleOn, type Tx } from './drizzle'
import { historyLimit } from './opening'
import { Refusal } from './refusal'
import {
  agentReports, checkExecutionQuery, executionPage, monthlyUsage, otherUsage, PAGE,
  reportWeeks, usageWindow, validId
} from './report-rules'
import { quietRun } from './routine-quiet'
import type { OtherUsageRow, PageResult, UsageRow, WeekRow } from './report-rules'
import { agentQuestions, agentReplies, agents, aiAccounts, aiUsage, conversationPeople, conversations, messages, people, replyReceipts, toolApprovals } from './schema'
import { transaction } from './transaction'

const DAY = 86_400_000
const toolNames = replyReceipts.tool.enumValues!
const unavailable = (): never => { throw new Refusal(L('core.index.thatReplyIsntAvailable')) }

type Reader = { id: string; owner: boolean; floor: number }

// An agent nobody mentioned that read a message and had nothing to add, or a
// choice of agent that ended without one. No row of its own, not even for
// whoever wrote: `usage` counts it with what nobody sees.
const silent = sql`r.picked IS NOT NULL AND (r.picked = 'choosing' OR (r.status = 'done' AND r.answer_id IS NULL))`

// A routine's run that found nothing new and said nothing (routine-quiet.ts). Whoever reads the request sees there that
// it ran, so it is theirs to follow as any other run.
const quiet = sql`(ask.author_kind = 'routine' AND ${sql.raw(quietRun('r'))})`

// Owners and administrators see every agent in history, including archived
// authors (visibleAgents). Neither role opens a closed channel or anyone
// else's DM. Agents cannot participate in conversations between two people.
// Test both ends of the exchange, including ties at the membership boundary.
// Without an answer, only the requester can follow the attempt.
// A proposal or a question takes the place of an answer. A note to keep comes
// with one: the attempt did its work, whatever is decided about the note.
function visible({ id, owner, floor }: Reader, select: SQL, now: number) {
  return sql`
    SELECT r.id AS reply_id, coalesce(r.answer_id, r.id) AS id, r.answer_id, r.request_id,
           r.agent_id, r.conversation_id, r.finished_at AS at, ask.author_kind = 'routine' AS routine,
           greatest(0, r.finished_at - coalesce(r.started_at, r.created_at)) AS elapsed,
           p.status AS approval, coalesce(p.tool <> 'remember', false) OR q.id IS NOT NULL OR ${quiet} AS no_work,
           ${quiet} AS quiet,
           CASE WHEN r.status IN ('refused', 'cancelled') THEN 'stopped'
                WHEN r.reason = 'interrupted' THEN 'interrupted'
                WHEN r.status = 'failed' THEN 'failed'
                WHEN r.truncated THEN 'limit_reached'
                WHEN p.status = 'pending' AND p.expires_at > ${now} THEN 'waiting_approval'
                WHEN q.status = 'open' AND q.expires_at > ${now} THEN 'waiting_input'
                ELSE 'done' END AS status
    FROM ${agentReplies} r
    JOIN ${conversations} c ON c.id = r.conversation_id
    JOIN ${messages} ask ON ask.id = r.request_id AND ask.conversation_id = c.id
    LEFT JOIN ${messages} answer ON answer.id = r.answer_id AND answer.conversation_id = c.id
      AND answer.author_kind = 'agent' AND answer.author_id = r.agent_id
    LEFT JOIN ${conversationPeople} m ON m.conversation_id = c.id AND m.person_id = ${id}
    LEFT JOIN ${toolApprovals} p ON p.reply_id = r.id AND p.requested_by = ${id}
      AND p.conversation_id = c.id AND p.agent_id = r.agent_id
    LEFT JOIN ${agentQuestions} q ON q.reply_id = r.id AND q.requested_by = ${id}
      AND q.conversation_id = c.id AND q.agent_id = r.agent_id
    WHERE r.status IN ('done', 'failed', 'refused', 'cancelled') AND r.finished_at IS NOT NULL
      AND (${select}) AND NOT c.pair AND NOT (${silent})
      AND (answer.id IS NOT NULL OR (r.answer_id IS NULL AND (r.requested_by = ${id} OR ${quiet})))
      AND (
        (c.kind = 'dm' AND c.name = r.agent_id AND r.requested_by = ${id}
          AND (c.owner = ${id} OR (c.owner IS NULL AND ${owner})))
        OR (c.kind = 'channel' AND least(ask.at, answer.at) >= ${floor}
          AND (NOT c.closed OR m.kept_access OR
            (least(ask.at, answer.at) >= m.joined_at AND CASE WHEN m.joined_after_seq IS NULL
              THEN least(ask.at, answer.at) > m.joined_at
              ELSE least(ask.seq, answer.seq) > m.joined_after_seq END)))
      )`
}

// Every tool each round asked for: its one, or each of several at once (0089).
// Those came in the one call to the service that `ms` is of.
const asked = sql`
  SELECT x.reply_id, x.round, x.ms, t.n::int AS n, t.tool, t.status
    FROM ${replyReceipts} x CROSS JOIN LATERAL (
      SELECT 1 AS n, x.tool, x.status WHERE x.calls IS NULL
      UNION ALL
      SELECT c.n, c.call ->> 'tool', c.call ->> 'status' FROM jsonb_array_elements(x.calls) WITH ORDINALITY AS c (call, n)
    ) t
   WHERE t.tool = ANY(${sql.param(toolNames)}::text[])`

// One attempt can have several rounds. A partial token total is not a known
// total. Count tool calls independently from model-only rounds, and what a
// round used once, however many tools it asked for.
const totals = sql`
  SELECT x.reply_id, sum(x.ms)::bigint AS ms,
         CASE WHEN count(x.tokens) = count(*) THEN sum(x.tokens) END AS tokens,
         (array_agg(x.model ORDER BY x.round DESC))[1] AS model,
         (array_agg(x.account ORDER BY x.round DESC))[1] AS account,
         (SELECT count(*) FROM (${asked}) t WHERE t.reply_id = x.reply_id) AS tools
    FROM ${replyReceipts} x JOIN readable v ON v.reply_id = x.reply_id
   GROUP BY x.reply_id`

export class PostgresReports {
  constructor(private readonly pool: Pool) {}

  private read<T>(id: string, load: (db: Tx, reader: Reader) => Promise<T>): Promise<T> {
    return transaction(this.pool, async (c) => {
      const db = drizzleOn(c)
      const [person] = await db.select({ role: people.role }).from(people).where(and(eq(people.id, id), people.active))
      if (!person || !isAdmin(person)) throw new Refusal(adminError())
      const owner = person.role === 'owner'
      return load(db, { id, owner, floor: owner ? 0 : await historyLimit(c) })
    }, 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
  }

  report(personId: string, { week }: Params<'report'> = {}, now = Date.now()): Promise<Result<'report'>> {
    return this.read(personId, async (db, reader) => {
      const { since, until, starts } = reportWeeks(week ?? now)
      const team = await db.select({ id: agents.id }).from(agents).where(isNull(agents.archivedAt)).orderBy(agents.createdAt, agents.id)
      const period = (start: number) => visible(reader, sql`r.finished_at >= ${start} AND r.finished_at < ${Math.min(until, now + 1)}`, now)
      const weeks = await db.execute<WeekRow>(sql`
        WITH readable AS (${period(starts[0]!)}), receipts AS (${totals}),
        classified AS (
          SELECT v.*, t.tokens, t.ms, width_bucket(v.at, ${sql.param(starts)}::bigint[]) AS week,
                 CASE WHEN v.status = 'failed' THEN 'failed' WHEN v.status = 'limit_reached' THEN 'cut'
                      WHEN v.approval = 'refused' AND v.no_work THEN 'refused' END AS problem
          FROM readable v LEFT JOIN receipts t USING (reply_id)
        ), ranked AS (
          SELECT *, row_number() OVER (PARTITION BY agent_id, week, problem IS NOT NULL ORDER BY at DESC, id DESC) AS n
          FROM classified
        )
        SELECT agent_id, week, count(*)::int AS replies,
               count(*) FILTER (WHERE status = ANY(${sql.param([...OK_STATUSES])}::text[]))::int AS ok,
               count(*) FILTER (WHERE status = 'failed')::int AS failed,
               count(*) FILTER (WHERE status = 'limit_reached')::int AS cut,
               count(approval)::int AS asked, count(*) FILTER (WHERE approval = 'refused')::int AS refused,
               coalesce(round(avg(tokens)), 0)::float8 AS avg_tokens, coalesce(round(avg(ms)), 0)::float8 AS avg_ms,
               coalesce(jsonb_agg(jsonb_build_object('kind', problem, 'at', at, 'conversationId', conversation_id,
                 'messageId', coalesce(answer_id, request_id)) ORDER BY n)
                 FILTER (WHERE week = ${starts.length} AND problem IS NOT NULL AND n <= 6), '[]') AS problems
        FROM ranked GROUP BY agent_id, week`)
      const tools = await db.execute<{ tool: string; uses: number; p95: number; errorRate: number }>(sql`
        WITH readable AS (${period(since)})
        SELECT x.tool, count(*)::int AS uses,
               (percentile_disc(0.95) WITHIN GROUP (ORDER BY x.ms))::float8 AS p95,
               count(*) FILTER (WHERE x.status = 'failed')::float8 / count(*) AS "errorRate"
          FROM readable JOIN (${asked}) x USING (reply_id)
         GROUP BY x.tool ORDER BY p95 DESC, x.tool`)
      return { since, until, agents: agentReports(team.map(a => a.id), starts, weeks.rows), tools: tools.rows, skills: [], work: [] }
    })
  }

  usage(personId: string, now = Date.now()): Promise<Result<'usage'>> {
    return this.read(personId, async (db, reader) => {
      const period = usageWindow(now)
      const { starts, lastStart, lastUntil } = period
      const result = await db.execute<UsageRow>(sql`
        WITH readable AS (${visible(reader, sql`r.finished_at BETWEEN ${lastStart} AND ${now}`, now)}),
        rounds AS (
          SELECT width_bucket(v.at, ${sql.param(starts)}::bigint[]) AS day, v.agent_id, x.model, x.reply_id, x.ms,
                 CASE WHEN v.at < ${lastUntil} OR v.at >= ${starts[0]} THEN x.tokens END AS tokens
          FROM readable v JOIN ${replyReceipts} x USING (reply_id)
        )
        SELECT day, agent_id, model, sum(tokens) AS tokens, sum(ms) AS ms, count(DISTINCT reply_id)::int AS replies
          FROM rounds GROUP BY GROUPING SETS ((day, agent_id), (day, model))
         ORDER BY day, agent_id, model`)
      // Nobody's words and nobody's name: the installation's total by purpose, for whoever may read this page.
      const others = await db.execute<OtherUsageRow>(sql`
        WITH calls AS (
          SELECT CASE WHEN purpose = 'wiki' THEN 'wiki' WHEN purpose LIKE 'document-%' THEN 'documents' WHEN purpose = 'agent-draft' THEN 'agents' WHEN purpose = 'agent-choice' THEN 'choices' WHEN purpose = 'call-reply' THEN 'calls' ELSE 'summaries' END AS what, tokens
            FROM ${aiUsage} WHERE at BETWEEN ${starts[0]} AND ${now}
          UNION ALL
          SELECT 'leads', x.tokens FROM ${agentReplies} r JOIN ${replyReceipts} x ON x.reply_id = r.id
           WHERE ${silent} AND r.finished_at BETWEEN ${starts[0]} AND ${now}
        )
        SELECT what, count(*)::int AS calls, sum(tokens) AS tokens FROM calls GROUP BY 1`)
      return { ...monthlyUsage(period, result.rows), others: otherUsage(others.rows), limit: await monthlyLimit(db, now) }
    })
  }

  executions(personId: string, query: Params<'executions'>, now = Date.now()): Promise<Result<'executions'>> {
    return this.read(personId, async (db, reader) => {
      checkExecutionQuery(query)
      const { days, status, agentId, beforeAt, beforeId } = query
      const range = sql`r.finished_at BETWEEN ${now - days * DAY} AND ${now}`
      if (agentId) range.append(sql` AND r.agent_id = ${agentId}`)
      const filter = status === 'ok' ? sql`status = ANY(${sql.param([...OK_STATUSES])}::text[])`
        : status === 'stopped' ? sql`status IN ('stopped', 'interrupted', 'limit_reached', 'paused')`
        : status === 'failed' ? sql`status = 'failed'` : sql`true`
      const cursor = beforeAt === undefined ? sql`true` : sql`(at, id) < (${beforeAt}, ${beforeId})`
      // Keep statistics independent of the cursor. Only the page reads preview text.
      const { rows } = await db.execute<PageResult>(sql`
        WITH readable AS (${visible(reader, range, now)}), receipts AS (${totals}),
        selected AS (
          SELECT v.*, coalesce(t.ms, v.elapsed) AS ms, t.tokens, t.model, t.account, coalesce(t.tools, 0) AS tools
          FROM readable v LEFT JOIN receipts t USING (reply_id) WHERE ${filter}
        ), shown AS (
          SELECT * FROM selected WHERE ${cursor} ORDER BY at DESC, id DESC LIMIT ${PAGE + 1}
        )
        SELECT count(*)::int AS count, count(*) FILTER (WHERE status = 'failed')::int AS failed,
               percentile_disc(0.50) WITHIN GROUP (ORDER BY ms) AS p50,
               percentile_disc(0.95) WITHIN GROUP (ORDER BY ms) AS p95,
               (SELECT coalesce(jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
                 'id', s.id, 'conversationId', s.conversation_id, 'agentId', s.agent_id, 'at', s.at,
                 'status', s.status, 'model', s.model, 'ms', s.ms, 'tokens', s.tokens, 'tools', s.tools,
                 'account', CASE WHEN s.account IS NOT NULL THEN jsonb_build_object('name', k.name) END,
                 'routine', nullif(s.routine, false), 'noWork', nullif(s.no_work, false),
                 'ask', CASE WHEN s.quiet THEN s.request_id END,
                 'preview', coalesce(left(a.text, 400), CASE WHEN s.quiet THEN ${noNewsPhrase()} END, '')
               )) ORDER BY s.at DESC, s.id DESC), '[]')
                 FROM shown s LEFT JOIN ${messages} a ON a.id = s.answer_id
                              LEFT JOIN ${aiAccounts} k ON k.id = s.account) AS page
          FROM selected`)
      return executionPage(rows[0]!)
    })
  }

  executionSteps(personId: string, { messageId }: Params<'executionSteps'>): Promise<Result<'executionSteps'>> {
    return this.read(personId, async (db, reader) => {
      if (!validId(messageId)) return unavailable()
      const match = sql`r.answer_id = ${messageId} OR (r.answer_id IS NULL AND r.id = ${messageId})`
      const { rows } = await db.execute<{ round: number | null; n: number; tool: string | null; ms: string; status: string }>(sql`
        WITH readable AS (${visible(reader, match, Date.now())})
        SELECT x.round, x.n, x.tool, x.ms, x.status FROM readable
          LEFT JOIN (${asked}) x ON x.reply_id = readable.reply_id
         ORDER BY x.round, x.n`)
      if (!rows.length) return unavailable()
      // What was asked for at once took one call: the first says how long, and the others don't say it again.
      return rows.flatMap((r, i) => r.tool ? [{
        id: r.n > 1 ? `${r.round}.${r.n}` : String(r.round), label: r.tool, tool: r.tool,
        ...(rows[i - 1]?.round === r.round ? {} : { ms: Number(r.ms) }), status: r.status === 'ok' ? 'done' : 'error'
      }] : [])
    })
  }
}
