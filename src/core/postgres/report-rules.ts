// Calendar boundaries come from the server. Passing each start to PostgreSQL also
// keeps a clock change from putting a reply in the wrong day or week.
import { L } from '../../shared/lang'
import { firstLine } from '../../shared/titles'
import { EXECUTION_MAX_DAYS, type ExecutionPage, type ExecutionQuery, type ExecutionRow, type Problem, type Report, type UsageReport } from '../../shared/types'
import { weekStart } from '../week-start'
import { Refusal } from './refusal'

export const PAGE = 50

const invalid = (): never => { throw new Refusal(L('core.index.thatPeriodIsntAvailable')) }
const stamp = (at: number): boolean => Number.isSafeInteger(at) && at >= 0 && Number.isFinite(new Date(at).getTime())
export const validId = (id: string): boolean => typeof id === 'string' && id.length > 0 && id.length <= 200 && !id.includes('\0')

export function checkExecutionQuery(q: ExecutionQuery): void {
  if (!Number.isInteger(q.days) || q.days < 1 || q.days > EXECUTION_MAX_DAYS) invalid()
  if (q.agentId !== undefined && !validId(q.agentId)) invalid()
  if (q.status !== undefined && !['ok', 'failed', 'stopped'].includes(q.status)) invalid()
  if ((q.beforeAt === undefined) !== (q.beforeId === undefined)) invalid()
  if (q.beforeAt !== undefined && (!stamp(q.beforeAt) || !validId(q.beforeId!))) invalid()
}

export function reportWeeks(at: number) {
  if (!stamp(at)) invalid()
  const since = weekStart(at)
  const shift = (n: number) => {
    const d = new Date(since)
    return d.setDate(d.getDate() + 7 * n)
  }
  const until = shift(1)
  if (!Number.isFinite(until)) invalid()
  return { since, until, starts: Array.from({ length: 6 }, (_, i) => shift(i - 5)) }
}

export type WeekRow = {
  agent_id: string
  week: number
  replies: number
  ok: number
  failed: number
  cut: number
  asked: number
  refused: number
  avg_tokens: number
  avg_ms: number
  problems: Problem[]
}

export function agentReports(ids: string[], starts: number[], rows: WeekRow[]): Report['agents'] {
  const byAgent = new Map<string, Map<number, WeekRow>>()
  for (const row of rows) {
    const weeks = byAgent.get(row.agent_id) ?? new Map<number, WeekRow>()
    weeks.set(row.week, row)
    byAgent.set(row.agent_id, weeks)
  }
  return ids.map((agentId) => {
    const history = byAgent.get(agentId)
    const weeks = starts.map((start, i) => {
      const w = history?.get(i + 1)
      return { start, rate: { replies: w?.replies ?? 0, ok: w?.ok ?? 0 }, avgTokens: w?.avg_tokens ?? 0 }
    })
    const last = history?.get(starts.length)
    return {
      agentId, total: weeks.at(-1)!.rate, weeks,
      failed: last?.failed ?? 0, cut: last?.cut ?? 0, paused: 0,
      approvals: { asked: last?.asked ?? 0, refused: last?.refused ?? 0 },
      avgTokens: last?.avg_tokens ?? 0, avgMs: last?.avg_ms ?? 0,
      problems: last?.problems ?? []
    }
  })
}

export function usageWindow(now: number) {
  const d = new Date(now)
  const year = d.getFullYear()
  const month = d.getMonth()
  const starts = Array.from({ length: d.getDate() }, (_, i) => new Date(year, month, i + 1).getTime())
  const daysInMonth = new Date(year, month + 1, 0).getDate()
  const lastStart = new Date(year, month - 1, 1).getTime()
  const lastUntil = Math.min(starts[0]!, new Date(year, month - 1, d.getDate(), d.getHours(), d.getMinutes()).getTime())
  return { starts, daysInMonth, lastStart, lastUntil }
}

// GROUPING SETS yields one row per day and agent, and one per day and model.
// Day zero is the prior month. A reply may use more than one model.
export type UsageRow = {
  day: number
  agent_id: string | null
  model: string | null
  tokens: string | null
  replies: number
  ms: string
}

// The calls outside the agents' replies, by what they were for. A private chat's summary counts with the others: which
// ones were private is not said.
export interface OtherUsageRow extends Record<string, unknown> {
  what: 'summaries' | 'wiki' | 'documents' | 'agents'
  calls: number
  tokens: string | null
}

export function otherUsage(rows: OtherUsageRow[]): NonNullable<UsageReport['others']> {
  return rows
    .map(({ what, calls, tokens }) => ({ what, calls, ...(tokens === null ? {} : { tokens: Number(tokens) }) }))
    .toSorted((a, b) => (b.tokens ?? 0) - (a.tokens ?? 0) || b.calls - a.calls)
}

export function monthlyUsage({ starts, daysInMonth }: ReturnType<typeof usageWindow>, rows: UsageRow[]): UsageReport {
  const days: UsageReport['days'] = starts.map(() => Object.create(null))
  const agents = new Map<string, { tokens: number; replies: number; ms: number }>()
  const models = new Map<string, number>()
  let lastMonth: number | undefined
  let total = 0
  let replies = 0
  let ms = 0
  for (const row of rows) {
    const tokens = Number(row.tokens)
    if (row.agent_id === null) {
      if (row.day && row.model) models.set(row.model, (models.get(row.model) ?? 0) + tokens)
    } else if (!row.day) {
      if (row.tokens !== null) lastMonth = (lastMonth ?? 0) + tokens
    } else {
      days[row.day - 1]![row.agent_id] = tokens
      const current = agents.get(row.agent_id) ?? { tokens: 0, replies: 0, ms: 0 }
      current.tokens += tokens
      current.replies += row.replies
      current.ms += Number(row.ms)
      agents.set(row.agent_id, current)
      total += tokens
      replies += row.replies
      ms += Number(row.ms)
    }
  }
  return {
    monthStart: starts[0]!, daysInMonth, days, total, replies, lastMonth,
    apiUsd: 0, avgMs: replies ? Math.round(ms / replies) : 0,
    who: [...agents].map(([id, w]) => ({ id, tokens: w.tokens, replies: w.replies, avgMs: Math.round(w.ms / w.replies) })).sort((a, b) => b.tokens - a.tokens),
    models: [...models].map(([model, tokens]) => ({ engine: 'endpoint' as const, model, tokens })).sort((a, b) => b.tokens - a.tokens)
  }
}

export type PageResult = {
  count: number
  failed: number
  p50: string | null
  p95: string | null
  page: ExecutionRow[]
}

export function executionPage({ count, failed, p50, p95, page }: PageResult): ExecutionPage {
  const rows = page.slice(0, PAGE).map((r) => ({ ...r, preview: firstLine(r.preview).slice(0, 120) }))
  const last = rows.at(-1)
  return {
    rows, count,
    ...(last && page.length > PAGE ? { next: { at: last.at, id: last.id } } : {}),
    ...(p50 !== null ? { p50: Number(p50) } : {}),
    ...(p95 !== null ? { p95: Number(p95) } : {}),
    ...(count ? { errorRate: failed / count } : {})
  }
}
