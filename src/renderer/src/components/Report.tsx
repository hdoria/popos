// The report (spec §20): how the week went, agent by agent, and straight to
// whatever needs a look. One calendar week at a time, like the routines.
import { L, locale } from '../../../shared/lang'
import { useEffect, useState, type ReactNode } from 'react'
import { agentById, amAdmin, loadReport, navigate, reportAccess, useStore, type AgentReport, type Problem, type Rate, type Report, type ToolStat } from '../store'
import { onPostgres, serves, serverTimeZone } from '../served'
import { Sheet } from './Pages'
import { AdminOnly } from './People'
import { when } from './Routines'
import { ago, AgentAvatar, durationOrDash, Icon, share, shiftWeek, startOfWeek, tokens, weekRange } from './ui'

const ratio = (r: Rate): number | undefined => (r.replies ? r.ok / r.replies : undefined)
const pct = (r: Rate): string => (r.replies ? `${Math.round((r.ok / r.replies) * 100)}%` : '—')
const tone = (r: Rate): string => {
  const x = ratio(r)
  return x === undefined ? '' : x >= 0.9 ? 'is-ok' : x >= 0.75 ? 'is-warn' : 'is-danger'
}
const sum = (rates: Rate[]): Rate => rates.reduce((a, r) => ({ replies: a.replies + r.replies, ok: a.ok + r.ok }), { replies: 0, ok: 0 })
const minutes = (ms: number): string => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`)
const day = (at: number): string => new Date(at).toLocaleDateString(locale(), { timeZone: serverTimeZone(), day: '2-digit', month: '2-digit' })

const PROBLEM = (): Record<Problem['kind'], string> => ({
  failed: L('ui.report.failed'),
  cut: onPostgres() ? L('ui.report.truncated') : L('ui.report.cutOffALoopOrItStalled'),
  paused: L('ui.report.stoppedAtThePerReplyLimit'),
  refused: L('ui.report.youRefusedAnAction')
})

export function ReportPage(): ReactNode {
  const access = useStore((s) => reportAccess(s, 'report'))
  return access === null ? null : <WeeklyReport key={access} />
}

function WeeklyReport(): ReactNode {
  const pg = onPostgres()
  const [week, setWeek] = useState(() => pg ? undefined : startOfWeek(Date.now()))
  const [failed, setFailed] = useState(false)
  const [retry, setRetry] = useState(0)
  const [report, setReport] = useState<Report | null>(null)
  // The server chooses the current week and returns exact calendar boundaries, including DST changes.
  const thisWeek = pg ? week === undefined || (report != null && report.until > Date.now()) : week === startOfWeek(Date.now())
  const today = (): void => setWeek(pg ? undefined : startOfWeek(Date.now()))
  const move = (n: -1 | 1): void => {
    if (!pg) setWeek((w) => shiftWeek(w!, n))
    else if (report && (n < 0 || !thisWeek)) setWeek(n < 0 ? report.since - 1 : report.until)
  }
  // The team's report is the admins' (a member can still land here from the search).
  const admin = useStore(amAdmin)

  useEffect(() => {
    if (!admin) return
    let on = true
    if (pg) setReport(null)
    setFailed(false)
    void loadReport(week).then(
      (r) => on && setReport(r),
      () => on && setFailed(true)
    )
    return () => {
      on = false
    }
  }, [week, admin, pg, retry])

  // ← → change the week, T comes back to this one.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if ((e.target as HTMLElement | null)?.closest('input, textarea, select') || e.metaKey || e.ctrlKey || e.altKey) return
      if (pg && e.defaultPrevented) return
      if (e.key === 'ArrowLeft') move(-1)
      else if (e.key === 'ArrowRight') move(1)
      else if (e.key.toLowerCase() === 't') today()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [pg, report, thisWeek])

  const active = report?.agents.filter((a) => a.total.replies > 0).sort((a, b) => b.total.replies - a.total.replies) ?? []
  const quiet = report?.agents.filter((a) => a.total.replies === 0) ?? []

  if (!admin)
    return (
      <Sheet title={L('ui.report.report')}>
        <AdminOnly>{L('ui.report.onlyAnAdminSeesTheTucanos')}</AdminOnly>
      </Sheet>
    )
  return (
    <Sheet
      title={L('ui.report.report')}
      lede={!pg && (
        <>
          {weekRange(week!)}
          {!thisWeek && (
            <>
              {' · '}
              <button className="text-btn" onClick={today}>
                {L('ui.report.backToThisWeek')}
              </button>
            </>
          )}
        </>
      )}
      actions={
        <div className="cal-nav">
          <button title={L('ui.report.previousWeek')} disabled={pg && !report} onClick={() => move(-1)}>
            <Icon name="back" size={14} />
          </button>
          <button title={L('ui.report.thisWeekT')} disabled={thisWeek} onClick={today}>
            {L('ui.report.today')}
          </button>
          <button title={L('ui.report.nextWeek')} disabled={thisWeek || (pg && !report)} onClick={() => move(1)}>
            <Icon name="back" size={14} />
          </button>
        </div>
      }
    >
      {failed ? (
        <p role="alert" className="read-empty">
          {L('ui.report.loadFailed')}{' '}
          <button className="text-btn" onClick={() => setRetry((n) => n + 1)}>{L('ui.peopleRoles.tryAgain')}</button>
        </p>
      ) : !report ? (
        <p className="read-empty">{L('ui.report.doingTheMath')}</p>
      ) : (
        <>
          {pg && (
            <p className="muted small">
              <strong>{new Intl.DateTimeFormat(locale(), { timeZone: serverTimeZone(), day: 'numeric', month: 'short', year: 'numeric' }).formatRange(report.since, report.until - 1)}</strong>
              {' · '}{L('ui.report.visibleAttempts', { zone: serverTimeZone() ?? 'UTC' })}
            </p>
          )}
          <Headline report={report} thisWeek={thisWeek} />

          {active.length > 0 && (
            <section className="read-group">
              <h2>{L('ui.report.byAgent')}</h2>
              {active.map((a) => (
                <AgentLine key={a.agentId} report={a} />
              ))}
              {!pg && quiet.length > 0 && <Quiet ids={quiet.map((a) => a.agentId)} />}
            </section>
          )}

          <ToolsSection tools={report.tools} />

          {!pg && report.work.length > 0 && (
            <section className="read-group">
              <h2>
                {L('ui.report.byTask')}<span>{L('ui.report.whatEachIssueMentionedThis')}</span>
              </h2>
              {report.work.map((w) => (
                <div key={w.work} className="rep-task">
                  <strong className="mono">{w.work}</strong>
                  <span className="rep-task__who">
                    <Agents ids={w.agents} />
                  </span>
                  <span className="grow" />
                  <span className="muted small">{w.replies === 1 ? L('ui.report.n1Reply') : L('ui.report.repliesReplies', { replies: w.replies })}</span>
                  <span className="rep-task__tokens">{tokens(w.tokens)}</span>
                  <span className="muted small rep-task__when">{ago(w.last)}</span>
                </div>
              ))}
            </section>
          )}
        </>
      )}
    </Sheet>
  )
}

// The week in one sentence, with the six weeks behind it.
function Headline({ report, thisWeek }: { report: Report; thisWeek: boolean }): ReactNode {
  const weeks = Array.from({ length: report.agents[0]?.weeks.length ?? 0 }, (_, i) => ({
    start: report.agents[0]!.weeks[i]!.start,
    rate: sum(report.agents.map((a) => a.weeks[i]!.rate))
  }))
  const pg = onPostgres()
  const now = weeks.at(-1)?.rate ?? { replies: 0, ok: 0 }
  const before = weeks.at(-2)?.rate
  const x = ratio(now)
  const mood = x === undefined ? '' : x >= 0.9 ? L('ui.report.goodWeek') : x >= 0.75 ? L('ui.report.fairWeek') : L('ui.report.roughWeek')
  const diff = before?.replies && x !== undefined ? Math.round((x - before.ok / before.replies) * 100) : undefined
  const top = Math.max(1, ...weeks.map((w) => w.rate.replies))

  return (
    <section className="rep-head">
      <div className="rep-head__text">
        {now.replies === 0 ? (
          <h2>{pg ? L('ui.report.noAttempts') : thisWeek ? L('ui.report.noRepliesFromTheAgentsYet') : L('ui.report.noRepliesFromTheAgentsThis')}</h2>
        ) : (
          <>
            <h2>
              {!pg && `${mood}: `}<span className={tone(now)}>{pct(now)}</span> {pg ? L('ui.report.attemptsEndedWell', { count: now.replies }) : L('ui.report.ofRepliesRepliesEndedWell', { replies: now.replies })}
            </h2>
            <p>
              {diff === undefined
                ? pg ? null : L('ui.report.firstWeekWithReplies')
                : diff === 0
                  ? L('ui.report.sameAsTheWeekBefore')
                  : L('ui.report.absPointsBelowTheWeekBefore', { abs: Math.abs(diff), diff: diff > 0 })}
              {thisWeek && L('ui.report.weekIsStillUnderWay')}
            </p>
          </>
        )}
      </div>
      <div className="rep-strip" title={pg ? L('ui.report.last6Weeks') : L('ui.report.repliesPerWeekTheFilledPart')}>
        {weeks.map((w, i) => (
          <div key={w.start} className={`rep-strip__col ${i === weeks.length - 1 ? 'is-this' : ''}`} title={pg ? undefined : L('ui.report.weekOfDayOkOfRepliesEnded', { day: day(w.start), ok: w.rate.ok, replies: w.rate.replies })}>
            <span className={`rep-strip__bar ${w.rate.replies ? '' : 'is-empty'}`} style={{ height: `${Math.max(4, (w.rate.replies / top) * 100)}%` }}>
              <i style={{ height: w.rate.replies ? `${(w.rate.ok / w.rate.replies) * 100}%` : 0 }} />
            </span>
            <span>{day(w.start)}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

function AgentLine({ report: r }: { report: AgentReport }): ReactNode {
  const agent = useStore((s) => agentById(s, r.agentId))
  const pg = onPostgres()
  const Who = pg ? 'div' : 'button'
  if (!agent && !pg) return null
  const top = Math.max(1, ...r.weeks.map((w) => w.rate.replies))
  const more = r.failed + r.cut + r.paused + r.approvals.refused - r.problems.length
  return (
    <div className="rep-line">
      <div className="rep-line__main">
        <Who className="rep-line__who" onClick={pg ? undefined : () => navigate({ kind: 'agent', id: r.agentId })}>
          {agent && <AgentAvatar agent={agent} size={28} />}
          <span className="rep-line__name">
            <strong>{agent?.name ?? L('ui.executions.deletedAgent')}</strong>
            <span>
              {pg ? L('ui.report.attempts', { count: r.total.replies }) : r.total.replies === 1 ? L('ui.report.n1Reply') : L('ui.report.repliesReplies', { replies: r.total.replies })}
              {(!pg || r.avgTokens > 0) && <> · {L('ui.report.tokensTokensAndMinutesOn', { tokens: tokens(r.avgTokens), minutes: minutes(r.avgMs) })}</>}
              {pg && !r.avgTokens && r.avgMs > 0 && <> · {L('ui.usage.averageTime')} {durationOrDash(r.avgMs)}</>}
            </span>
          </span>
        </Who>
        <span className="rep-spark" title={L('ui.report.last6Weeks')}>
          {r.weeks.map((w) => (
            <span key={w.start} className={`rep-spark__bar ${w.rate.replies ? '' : 'is-empty'}`} style={{ height: `${Math.max(8, (w.rate.replies / top) * 100)}%` }}>
              <i style={{ height: w.rate.replies ? `${(w.rate.ok / w.rate.replies) * 100}%` : 0 }} />
            </span>
          ))}
        </span>
        <span className={`rep-line__rate ${tone(r.total)}`}>{pct(r.total)}</span>
      </div>
      {!pg && r.problems.length === 0 && (
        <p className="rep-line__fine">
          <Icon name="check" size={12} /> {L('ui.report.nothingFailedStalledOrWas')}
        </p>
      )}
      {r.problems.length > 0 && (
        <ul className="rep-problems">
          {r.problems.map((p) => (
            <li key={`${p.kind}-${p.messageId}`}>
              <button onClick={() => navigate({ kind: 'conversation', id: p.conversationId, message: p.messageId })} title={p.detail}>
                <span className={`status-dot ${p.kind === 'failed' ? 'is-danger' : 'is-warn'}`} />
                <span className="rep-problems__what">{p.kind === 'refused' && p.detail ? L('ui.report.youRefusedDetail', { detail: p.detail }) : PROBLEM()[p.kind]}</span>
                <span className="rep-problems__when">{pg ? new Date(p.at).toLocaleString(locale(), { timeZone: serverTimeZone(), day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : when(p.at)}</span>
                <span className="rep-problems__go">{pg ? L('ui.executions.openInConversation') : L('ui.report.seeTheReply')}</span>
              </button>
            </li>
          ))}
          {more > 0 && <li className="rep-problems__more">{L('ui.report.andMoreMore', { more })}</li>}
        </ul>
      )}
      {serves('usage', 'executions') && (
        <button className="text-btn rep-line__runs" onClick={() => navigate({ kind: 'usage', executions: { agentId: r.agentId, days: 7 } })}>
          {pg ? L('ui.report.last7Days') : L('ui.report.seeExecutions')}
        </button>
      )}
    </div>
  )
}

// The week's tools, slowest first: which one drags and which one fails.
export function ToolsSection({ tools }: { tools: ToolStat[] }): ReactNode {
  const slowest = Math.max(1, ...tools.map((t) => t.p95 ?? 0))
  return (
    <section className="read-group">
      <h2>
        {L('ui.report.tools')}
        <span>{L('ui.report.slowestFirst')}</span>
      </h2>
      {tools.length === 0 ? (
        <p className="read-empty">{L('ui.report.toolsShowUpHereAsReplies')}</p>
      ) : (
        <div className="rep-tools">
          <div className="rep-tool rep-tool--head">
            <span>{L('ui.report.tool')}</span>
            <span />
            <span className="num">p95</span>
            <span className="num">{L('ui.report.uses')}</span>
            <span className="num">{onPostgres() ? L('ui.report.invalidCalls') : L('ui.report.errors')}</span>
          </div>
          {tools.map((t) => {
            const failed = Math.round(t.errorRate * t.uses)
            return (
              <div key={t.tool} className="rep-tool">
                <span className="mono truncate" title={t.tool}>
                  {t.tool}
                </span>
                <span className="rep-tool__bar">{t.p95 !== undefined && <i style={{ width: `${(t.p95 / slowest) * 100}%` }} />}</span>
                <span className="num rep-tool__p95">{durationOrDash(t.p95)}</span>
                <span className="num muted">{t.uses.toLocaleString(locale())}</span>
                <span className={`num ${failed ? 'is-danger' : 'muted'}`} title={failed ? L('ui.report.failedOfUses', { failed, uses: t.uses }) : undefined}>
                  {share(t.errorRate)}
                </span>
              </div>
            )
          })}
        </div>
      )}
    </section>
  )
}

function Quiet({ ids }: { ids: string[] }): ReactNode {
  const names = useStore((s) => ids.map((id) => agentById(s, id)?.name).filter(Boolean))
  if (names.length === 0) return null
  return <p className="rep-quiet">{L('ui.report.noRepliesThisWeek')}: {names.join(', ').replace(/, ([^,]+)$/, L('ui.report.and1'))}.</p>
}

function Agents({ ids }: { ids: string[] }): ReactNode {
  const agents = useStore((s) => ids.map((id) => agentById(s, id)).filter((a) => !!a))
  return (
    <>
      {agents.map((a) => (
        <AgentAvatar key={a.id} agent={a} size={16} />
      ))}
    </>
  )
}
