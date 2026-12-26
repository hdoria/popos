import { type JSON, at, obj, str } from './Models'

/** When a proposed routine runs, on the server's clock: which days, and every time of them. */
export interface RoutineTimes {
  readonly on:
    | { readonly kind: 'everyDay' | 'weekdays' | 'weekends' }
    /** 0 = Sunday. */
    | { readonly kind: 'days'; readonly days: readonly number[] }
    | { readonly kind: 'monthDay'; readonly day: number }
    | { readonly kind: 'date'; readonly date: string }
  /** "HH:MM". */
  readonly at: readonly string[]
}

const isTime = (v: JSON | undefined): v is string => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v)
const isWhole = (v: JSON | undefined, from: number, to: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= from && v <= to

/** "2026-12-31", a day that exists. */
export function isDate(v: string): boolean {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(v) ? new Date(v + 'T00:00:00Z') : null
  return day !== null && !Number.isNaN(day.getTime()) && day.toISOString().startsWith(v)
}

const KNOWN = new Set(['days', 'time', 'times', 'once', 'date', 'monthDay'])

/** A routine's schedule as the server sends it (src/shared/types.ts Schedule). Null when it says anything this phone wouldn't show. */
export function timesOf(json: JSON | undefined): RoutineTimes | null {
  const o = obj(json)
  if (o === undefined || Object.keys(o).some((key) => !KNOWN.has(key))) return null
  const [time, several, once, date, monthDay, week] = ['time', 'times', 'once', 'date', 'monthDay', 'days'].map((key) => at(o, key) ?? undefined)
  if (!isTime(time) || !Array.isArray(week)) return null
  if (several !== undefined && !(Array.isArray(several) && several.length > 1 && several.every(isTime))) return null
  const times = several === undefined ? [time] : (several as string[])
  if (date !== undefined || once !== undefined) {
    const day = str(date)
    return day !== undefined && isDate(day) && once === true && monthDay === undefined && several === undefined ? { on: { kind: 'date', date: day }, at: times } : null
  }
  if (monthDay !== undefined) return isWhole(monthDay, 1, 31) ? { on: { kind: 'monthDay', day: monthDay }, at: times } : null
  const days = [...new Set(week)].filter((d): d is number => isWhole(d, 0, 6)).sort((a, b) => a - b)
  if (days.length === 0 || days.length !== new Set(week).size) return null
  const kind = { '0,1,2,3,4,5,6': 'everyDay', '1,2,3,4,5': 'weekdays', '0,6': 'weekends' }[days.join()] as 'everyDay' | 'weekdays' | 'weekends' | undefined
  return { on: kind === undefined ? { kind: 'days', days } : { kind }, at: times }
}
