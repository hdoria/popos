import { describe, expect, test } from 'vitest'
import { type JSON as Json, Routine } from '../Models'
import { RoutineForm, type RoutineFields, newRoutine, turned } from '../RoutineForm'

const PHONE = -180 // three hours behind UTC
const NOON = 12 * 3_600_000 // 12:00 UTC, 9:00 on the phone

const routine = (more: Record<string, Json> = {}): Routine =>
  Routine.decode({ id: 'r', name: 'Morning', agentId: 'a', conversationId: 'c', prompt: 'Sum up', enabled: true, schedule: { days: [1, 2], time: '12:00' }, nextAt: NOON, ...more })
const fields = (more: Partial<RoutineFields> = {}): RoutineFields => ({ ...newRoutine, name: ' Morning ', agentId: 'a', prompt: 'Sum up', ...more })
const form = (existing: Routine | null = null): RoutineForm => new RoutineForm(existing, PHONE)
const isChannel = (id: string): boolean => id === 'c'

describe('what a routine sends up', () => {
  test('new, it goes with no id, and its name without the spaces around it', () => {
    expect(form().params(fields(), 'dm-a', form().clock([]))).toEqual({
      routine: { name: 'Morning', agentId: 'a', conversationId: 'dm-a', prompt: 'Sum up', enabled: true, schedule: { days: [1, 2, 3, 4, 5], time: '09:00' } },
    })
    expect(form().params(fields({ once: true, enabled: false }), 'dm-a', form().clock([])).routine).toMatchObject({ enabled: false, schedule: { once: true } })
  })

  test("the time goes on the server's clock, which any routine on it tells, and its days with it", () => {
    const onUtc = [routine({ id: 'off', enabled: false, nextAt: 0 }), routine({ id: 'poll', trigger: { kind: 'poll' }, nextAt: 1 }), routine({ id: 'x' })]
    expect(form().params(fields(), 'c', form().clock(onUtc)).routine.schedule).toEqual({ days: [1, 2, 3, 4, 5], time: '12:00' })
    expect(form().params(fields({ time: 22 * 60, days: new Set([6, 1]) }), 'c', form().clock(onUtc)).routine.schedule).toEqual({ days: [0, 2], time: '01:00' })
  })

  test('changed, it goes with its id', () => {
    const form1 = form(routine())
    const f = form1.opened('z', isChannel, [])
    expect(form1.params({ ...f, prompt: 'New' }, 'c', form1.clock([]))).toEqual({
      routine: { id: 'r', name: 'Morning', agentId: 'a', conversationId: 'c', prompt: 'New', enabled: true, schedule: { days: [1, 2], time: '12:00' } },
    })
  })

  test("saved on a clock that wasn't the one taken for the server's, it goes once more under the id it got", () => {
    const f = fields()
    const answer = { id: 'new', schedule: { days: [1], time: '09:00' }, nextAt: 9 * 3_600_000 } // the server is on UTC
    const moved = form().moved(answer, f, form().clock([]))
    expect(moved).toEqual({ savedId: 'new', offset: 0 })
    expect(form().params(f, 'c', moved!).routine).toMatchObject({ id: 'new', schedule: { time: '12:00' } })
    // The second time it is where it was picked.
    expect(form().moved({ id: 'new', schedule: { time: '12:00' }, nextAt: NOON }, f, moved!)).toBeNull()
  })

  test.each<[string, Json | null, Partial<RoutineFields>]>([
    ["the server is on the phone's clock", { id: 'n', schedule: { time: '09:00' }, nextAt: NOON }, {}],
    ['it is off, with no next run', { id: 'n', schedule: { time: '09:00' }, nextAt: null }, {}],
    ['the answer says nothing', null, {}],
    ['it waits for something new', { id: 'n', schedule: { time: '09:00' }, nextAt: 1 }, { whenKind: 'poll' }],
  ])('it goes once when %s', (_, answer, more) => {
    expect(form().moved(answer, fields(more), form().clock([]))).toBeNull()
  })

  test.each<[string, Record<string, Json>]>([
    ['on a date', { schedule: { days: [], time: '08:00', date: '2027-01-05' } }],
    ['monthly', { schedule: { days: [], time: '08:00', monthDay: 5 } }],
    ['several times a day', { schedule: { days: [1], time: '08:00', times: ['08:00', '18:00'] } }],
    ['of a webhook', { schedule: null, trigger: { kind: 'webhook', token: 'k' } }],
  ])('one %s keeps when it runs as it was', (_, when) => {
    const form1 = form(routine(when))
    const f = { ...form1.opened('z', isChannel, []), days: new Set<number>(), name: 'Other' }
    expect(form1.keepsSchedule).toBe(true)
    expect(form1.canSave(f)).toBe(true)
    const { schedule, trigger } = form1.params(f, 'c', form1.clock([])).routine
    expect({ schedule: schedule ?? null, trigger }).toEqual({ trigger: undefined, ...when })
    expect(form1.moved({ id: 'r', schedule: { time: '08:00' }, nextAt: 1 }, f, form1.clock([]))).toBeNull()
  })

  test('turned on or off, it goes whole, and without what it lacks', () => {
    expect(turned(routine(), false)).toEqual({
      routine: { id: 'r', name: 'Morning', agentId: 'a', conversationId: 'c', prompt: 'Sum up', enabled: false, schedule: { days: [1, 2], time: '12:00' } },
    })
    const hook = turned(routine({ schedule: null, trigger: { kind: 'webhook' } }), true).routine
    expect(hook).toMatchObject({ enabled: true, trigger: { kind: 'webhook' } })
    expect(hook).not.toHaveProperty('schedule')
  })
})

describe('a routine that starts when something new shows up', () => {
  const old = { kind: 'poll', connectorId: 'gh', tool: 'issues', args: { state: 'open' }, everyMinutes: 15, seen: ['1'] }
  const watching = form(routine({ trigger: old }))
  const f = watching.opened('z', isChannel, [])

  test('opens as it was, and keeps what it already saw of the same thing only', () => {
    expect(f).toMatchObject({ whenKind: 'poll', connectorId: 'gh', tool: 'issues', args: '{"state":"open"}', every: 15 })
    expect(watching.params({ ...f, every: 60 }, 'c', watching.clock([])).routine.trigger).toEqual({ ...old, everyMinutes: 60 })
    expect(watching.params({ ...f, tool: 'pulls' }, 'c', watching.clock([])).routine.trigger).toEqual({ kind: 'poll', connectorId: 'gh', tool: 'pulls', args: { state: 'open' }, everyMinutes: 15 })
    expect(watching.params({ ...f, whenKind: 'time' }, 'c', watching.clock([])).routine).not.toHaveProperty('trigger')
  })

  test('takes an object for a filter, and none for an empty one', () => {
    expect([' ', '{"a":1}', '[1]', '{"a"'].map((typed) => RoutineForm.args(typed))).toEqual([{}, { a: 1 }, null, null])
    expect(watching.canSave(f)).toBe(true)
    for (const missing of [{ args: '[1]' }, { tool: '' }, { connectorId: '' }]) expect(watching.canSave({ ...f, ...missing })).toBe(false)
  })
})

describe('the form of a routine', () => {
  test('opens empty on the first agent, and on weekdays at nine', () => {
    expect(form().opened('a', isChannel, [routine()])).toEqual({ ...newRoutine, agentId: 'a' })
    expect(form().opened(undefined, isChannel, []).agentId).toBe('')
  })

  test("opens on the phone's clock, where it posts", () => {
    const f = form(routine({ schedule: { days: [0, 3], time: '01:30', once: true }, nextAt: 90 * 60_000 })).opened('z', isChannel, [])
    expect(f).toMatchObject({ name: 'Morning', agentId: 'a', place: 'c', prompt: 'Sum up', enabled: true, once: true, time: 22 * 60 + 30, whenKind: 'time' })
    expect([...f.days].sort()).toEqual([2, 6])
    expect(form(routine({ conversationId: 'dm-a' })).opened('z', isChannel, []).place).toBe('dm')
  })

  test('is saved with a name, an agent, something to ask and a day', () => {
    expect(form().canSave(fields())).toBe(true)
    for (const missing of [{ name: ' ' }, { agentId: '' }, { prompt: '\n' }, { days: new Set<number>() }]) expect(form().canSave(fields(missing))).toBe(false)
  })

  test("posts in the channel picked, and stays in its own direct conversation, which may be someone else's", () => {
    const [mine, theirs] = [form(), form(routine({ conversationId: 'dm-other' }))]
    expect(mine.conversation(fields({ place: 'c' }), isChannel)).toBe('c')
    expect(mine.conversation(fields(), isChannel)).toBeNull()
    expect(theirs.conversation(fields(), isChannel)).toBe('dm-other')
    expect(theirs.conversation(fields({ agentId: 'b' }), isChannel)).toBeNull()
    expect(form(routine()).conversation(fields(), isChannel)).toBeNull() // it posted in a channel
  })
})
