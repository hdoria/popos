// Clock routines use the server's local calendar. The caller checks who may change the routine and where it may post.
import { AGENT_LIMITS } from '../../shared/agents'
import { L } from '../../shared/lang'
import { cleanTimes, dateAt, describeSchedule, MAX_TIMES, nextRun, validDate, validTime, type RoutineInput, type Schedule } from '../../shared/types'
import { Refusal } from './refusal'

export { nextRun as scheduleNext }

const invalid = (): never => {
  throw new Refusal(L('core.postgresTasks.invalid'))
}
const validId = (id: unknown): boolean => typeof id === 'string' && id.length <= 200 && !!id.trim() && !id.includes('\0')

function text(value: unknown, max: number, empty: string): string {
  if (typeof value !== 'string' || value.includes('\0')) return invalid()
  const trimmed = value.trim()
  if (!trimmed) throw new Refusal(L(empty))
  if (trimmed.length > max) throw new Refusal(L('core.feedback.textTooLongUpToMaxfeedback2', { maxFeedback: max.toLocaleString('pt-BR'), maxFeedback2: max.toLocaleString('en-US') }))
  return trimmed
}

function cleanSchedule(s: Schedule): Schedule {
  if (!s || !Array.isArray(s.days) || (s.once !== undefined && typeof s.once !== 'boolean')) return invalid()
  const { date, monthDay, once } = s
  const days = [...new Set(s.days)]
  if (days.some((day) => !Number.isInteger(day) || day < 0 || day > 6)) return invalid()
  if (date !== undefined && (typeof date !== 'string' || !validDate(date))) throw new Refusal(L('core.routines.invalidDateUseYyyyMmDd'))
  if (monthDay !== undefined && (!Number.isInteger(monthDay) || monthDay < 1 || monthDay > 31)) throw new Refusal(L('core.routines.dayOfTheMonthGoesFrom1To'))
  if (monthDay !== undefined && (date !== undefined || once)) return invalid()
  if (!days.length && date === undefined && monthDay === undefined) throw new Refusal(L('core.routines.pickAtLeastOneDay'))

  const given = s.times === undefined ? [s.time] : s.times
  if (!Array.isArray(given) || !given.length) throw new Refusal(L('core.routines.invalidTime'))
  if (given.length > MAX_TIMES) throw new Refusal(L('core.routines.routineRunsAtUpToMaxtimes', { maxTimes: MAX_TIMES }))
  for (const t of [s.time, ...given]) {
    if (typeof t !== 'string' || !validTime(t.trim())) throw new Refusal(L('core.routines.invalidTime'))
  }
  const times = cleanTimes(date !== undefined || once ? given.slice(0, 1) : given)
  const time = times[0]!
  if (date !== undefined) return { days: [new Date(dateAt(date, '12:00')).getDay()], time, once: true, date }
  const many = times.length > 1 ? { times } : {}
  if (monthDay !== undefined) return { days: [0, 1, 2, 3, 4, 5, 6], time, ...many, monthDay }
  return { days: days.sort(), time, ...many, ...(once ? { once: true } : {}) }
}

// What a routine that is on says when its date has no time left.
export function datePassed(schedule: Schedule): Refusal {
  const when = describeSchedule(schedule)
  return new Refusal(L('core.routines.thatDateHasAlreadyPassed', { describeSchedule: when.replace(/^Uma vez, /, ''), describeSchedule2: when.replace(/^Once, /, '') }))
}

// What the page showed as the person opened the routine. Its times count only when it showed it on: one from before full
// schedules, always off, may have no day.
function cleanShown({ wasEnabled, wasSchedule }: RoutineInput): Pick<RoutineInput, 'wasEnabled' | 'wasSchedule'> {
  if (wasEnabled !== undefined && typeof wasEnabled !== 'boolean') {
    return invalid()
  }
  const times = wasSchedule === undefined || wasEnabled === false ? {} : { wasSchedule: cleanSchedule(wasSchedule) }
  return { ...(wasEnabled === undefined ? {} : { wasEnabled }), ...times }
}

// A page may send the whole saved routine when turning it off. Keep only fields a person can set.
export function cleanRoutine(input: RoutineInput, now: number): RoutineInput {
  if (!input || typeof input.enabled !== 'boolean') return invalid()
  const { id, agentId, conversationId, enabled, scope } = input
  if ((id !== undefined && !validId(id)) || !validId(agentId) || !validId(conversationId)) return invalid()
  if (scope !== undefined && scope !== 'me' && scope !== 'channel') return invalid()
  if (input.trigger !== undefined) throw new Refusal(L('core.postgresTasks.unsupported'))
  const name = text(input.name, 80, 'core.routines.giveTheRoutineAName')
  const prompt = text(input.prompt, AGENT_LIMITS.input, 'core.routines.writeWhatTheAgentShouldDo')
  const schedule = cleanSchedule(input.schedule)
  // A date that ran can still be edited with the routine off. One already saved is checked against its row (nextTime).
  if (enabled && id === undefined && schedule.date && nextRun(schedule, now) === undefined) {
    throw datePassed(schedule)
  }
  return { ...(id ? { id } : {}), name, agentId, conversationId, prompt, schedule, enabled, ...(scope ? { scope } : {}), ...cleanShown(input) }
}

// Called for a routine already due. One week or the previous calendar month covers every repeating schedule,
// however long the server was down. Local dates keep the same hour across changes of daylight saving time.
export function lastDue(schedule: Schedule, due: number, now: number): number {
  if (schedule.once || schedule.date || due >= now) return due
  const d = new Date(now)
  const start = schedule.monthDay === undefined
    ? new Date(d.getFullYear(), d.getMonth(), d.getDate() - 7)
    : new Date(d.getFullYear(), d.getMonth() - 1, 1)
  let latest = due
  const after = Math.max(due, start.getTime() - 1)
  for (let at = nextRun(schedule, after); at !== undefined && at <= now; at = nextRun(schedule, at)) latest = at
  return latest
}
