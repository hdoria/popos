import { afterEach, describe, expect, it, vi } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import { cleanRoutine, lastDue, scheduleNext } from '../src/core/postgres/routine-rules'
import { AGENT_LIMITS } from '../src/shared/agents'
import { inLang } from '../src/shared/lang'
import { MAX_TIMES, type RoutineInput, type Schedule } from '../src/shared/types'

const noon = new Date(2026, 10, 9, 12).getTime() // Monday
const input: RoutineInput = { name: 'Report', agentId: 'a1', conversationId: 'dm1', prompt: 'Summarize.', enabled: true, schedule: { days: [1], time: '12:00' } }
const clean = (schedule: Schedule): Schedule => cleanRoutine({ ...input, schedule }, noon).schedule

afterEach(() => vi.unstubAllEnvs())

describe('a clock routine on PostgreSQL', () => {
  it('keeps only editable fields, trims the text and sorts the distinct days and times', () => {
    const page = {
      ...input, id: 'r1', scope: 'channel' as const, name: '  Report  ', prompt: ' Summarize.\n',
      owner: 'other', createdBy: 'a2', watchers: ['other'], nextAt: 0, lastAt: 1,
      schedule: { days: [5, 1, 5], time: '17:00', times: ['17:00', ' 09:00 ', '09:00'] }
    }
    const saved = cleanRoutine(page, noon)
    expect(saved).toEqual({ ...input, id: 'r1', scope: 'channel', schedule: { days: [1, 5], time: '09:00', times: ['09:00', '17:00'] } })
    expect(scheduleNext(saved.schedule, noon)).toBe(new Date(2026, 10, 9, 17).getTime())
  })

  it('accepts the name and prompt limits, and refuses longer text without truncating', () => {
    const full = { ...input, name: 'n'.repeat(80), prompt: 'p'.repeat(AGENT_LIMITS.input) }
    expect(cleanRoutine(full, noon)).toEqual(full)
    expect(() => cleanRoutine({ ...full, name: full.name + '!' }, noon)).toThrow(Refusal)
    expect(() => cleanRoutine({ ...full, prompt: full.prompt + '!' }, noon)).toThrow(Refusal)
  })

  it('rejects untrusted input as a refusal, including a trigger and invalid values inside arrays', () => {
    const fields = [
      { name: '' }, { name: 1 }, { prompt: '\n ' }, { prompt: {} }, { prompt: 'x\0y' }, { id: '' }, { id: 'i'.repeat(201) },
      { agentId: null }, { conversationId: [] }, { scope: 'team' }, { enabled: 'true' }, { trigger: null },
      { trigger: { kind: 'webhook' } }, { trigger: { kind: 'poll' } }, { schedule: null }, { schedule: [] },
      ...[null, 'true', 1, {}].map((wasEnabled) => ({ wasEnabled })),
      ...[null, '12:00', [], { days: '1', time: '12:00' }, { days: [1], time: 12 }].map((wasSchedule) => ({ wasEnabled: true, wasSchedule }))
    ]
    const schedules = [
      { days: [] }, { days: null }, { days: '1' }, { days: [1, 7] }, { days: [1, -1] }, { days: [1.5] }, { days: [1, { toString: null }] },
      { time: '9:00' }, { time: '24:00' }, { time: null, times: ['12:00'] }, { times: [] }, { times: null },
      { times: '09:00' }, { times: ['09:00', {}] }, { times: ['09:00', '09:60'], once: true },
      { once: 1 }, { date: ['2026-11-10'] }, { date: '2027-02-29' }, { monthDay: 0 }, { monthDay: 1.5 },
      { monthDay: 32 }, { monthDay: 1, date: '2026-12-01' }, { monthDay: 1, once: true }
    ]
    const bad = [null, {}, ...fields.map((f) => ({ ...input, ...f })), ...schedules.map((s) => ({ ...input, schedule: { ...input.schedule, ...s } }))]
    for (const value of bad) expect(() => cleanRoutine(value as RoutineInput, noon), JSON.stringify(value)).toThrow(Refusal)
  })

  it('takes what the page showed as it opened, also of an old one that is off and has no day', () => {
    const shown = { ...input, id: 'r1', wasEnabled: true, wasSchedule: { days: [5, 1, 5], time: '09:00', times: ['09:00'] } }
    expect(cleanRoutine(shown, noon).wasSchedule).toStrictEqual({ days: [1, 5], time: '09:00' })
    expect(cleanRoutine({ ...shown, wasEnabled: false, wasSchedule: { days: [], time: '' } }, noon).schedule).toStrictEqual(input.schedule)
  })

  it('accepts the daily maximum, including midnight, and rejects one more', () => {
    const times = Array.from({ length: MAX_TIMES }, (_, i) => `00:${String(i).padStart(2, '0')}`)
    const schedule = { days: [1], time: times[0]!, times }
    expect(clean(schedule)).toEqual(schedule)
    expect(() => clean({ ...schedule, times: [...times, '23:59'] })).toThrow(Refusal)
  })

  it('allows a past date only when disabled, including a time reached this minute', () => {
    const schedule = { days: [], date: '2026-11-09', time: '12:00' }
    inLang('en', () => expect(() => clean(schedule)).toThrow(/already passed/))
    expect(() => clean({ ...schedule, date: '2026-11-08' })).toThrow(Refusal)
    const off = cleanRoutine({ ...input, enabled: false, schedule }, noon)
    expect(off.schedule).toEqual({ ...schedule, once: true, days: [1] })
    expect(scheduleNext(off.schedule, noon)).toBeUndefined()
    expect(scheduleNext(clean({ ...schedule, time: '12:01' }), noon)).toBe(noon + 60_000)
  })

  it('runs once at the first supplied time and keeps that original due time after an outage', () => {
    const once = clean({ days: [1, 2], time: '12:00', times: ['12:00', '17:00'], once: true })
    expect(once).toEqual({ days: [1, 2], time: '12:00', once: true })
    expect(scheduleNext(once, noon)).toBe(new Date(2026, 10, 10, 12).getTime())
    expect(lastDue(once, noon, new Date(2030, 0, 1).getTime())).toBe(noon)
  })

  it('finds the latest weekly slot up to and including now, even after years away', () => {
    const schedule = clean({ days: [1], time: '12:00', times: ['12:00', '17:00'] })
    const due = new Date(2000, 0, 3, 12).getTime()
    expect(lastDue(schedule, due, noon - 1)).toBe(new Date(2026, 10, 2, 17).getTime())
    expect(lastDue(schedule, due, noon)).toBe(noon)
    expect(lastDue(schedule, noon, noon)).toBe(noon)
    expect(lastDue(schedule, noon, new Date(2026, 10, 15).getTime())).toBe(new Date(2026, 10, 9, 17).getTime())
  })

  it('keeps every time on the last day of a short month, including leap years', () => {
    const monthly = clean({ days: [], time: '09:00', times: ['09:00', '12:00'], monthDay: 31 })
    const due = new Date(2026, 0, 31, 9).getTime()
    const leap = new Date(2028, 1, 29, 12).getTime()
    expect(scheduleNext(monthly, new Date(2027, 1, 1).getTime())).toBe(new Date(2027, 1, 28, 9).getTime())
    expect(lastDue(monthly, due, leap - 1)).toBe(new Date(2028, 1, 29, 9).getTime())
    expect(lastDue(monthly, due, new Date(2028, 2, 31, 8).getTime())).toBe(leap)
    expect(scheduleNext(monthly, leap)).toBe(new Date(2028, 2, 31, 9).getTime())
  })

  it('uses the local weekday and noon across both DST changes', () => {
    vi.stubEnv('TZ', 'America/New_York')
    const sunday = { days: [0], time: '12:00' }
    const spring = Date.UTC(2026, 2, 8, 16)
    const fall = Date.UTC(2026, 10, 1, 17)
    const date = cleanRoutine({ ...input, schedule: { days: [], time: '12:00', date: '2026-03-08' } }, Date.UTC(2026, 2, 7))
    expect(date.schedule).toEqual({ ...sunday, once: true, date: '2026-03-08' })
    expect(scheduleNext(date.schedule, spring - 1)).toBe(spring)
    expect(scheduleNext(sunday, Date.UTC(2026, 9, 25, 16))).toBe(fall)
    expect(lastDue(sunday, spring, fall - 1)).toBe(Date.UTC(2026, 9, 25, 16))
    expect(lastDue(sunday, spring, fall)).toBe(fall)
  })
})
