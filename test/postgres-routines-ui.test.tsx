// The PostgreSQL routine page, exercising the browser's store actions against a fake server and snapshot.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { toAgent } from '../src/shared/agents'
import { L } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'
import type { Conversation, Role, Routine, RoutineInput } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  matchMedia: () => ({ matches: true }), innerWidth: 1200, innerHeight: 840,
  ResizeObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: () => 1, cancelAnimationFrame: () => {}
})
Object.assign(document, { oninput: null })
vi.mock('open-bot-avatar/dom', () => ({ mountAvatar: () => new Proxy({}, { get: () => () => {} }) }))
let state: State
const call = vi.fn(async (method: Method, params: unknown) => {
  if (method === 'openDm') return 'dm-cedar'
  if (method === 'saveRoutine') return { id: 'saved', ...(params as { routine: RoutineInput }).routine }
  if (method === 'runRoutine' || method === 'watchRoutine' || method === 'removeRoutine') return
  throw new Error(`Unexpected method: ${method}`)
})
vi.mock('../src/renderer/src/rpc', async (original) => ({ ...await original<typeof import('../src/renderer/src/rpc')>(), call }))
vi.mock('../src/renderer/src/store', async (original) => ({
  ...await original<typeof import('../src/renderer/src/store')>(),
  navigate: vi.fn(), openThread: vi.fn(),
  useStore: <T,>(select: (s: State) => T): T => select(state)
}))
const { createRoot } = await import('react-dom/client')
const { setServed } = await import('../src/renderer/src/served')
const { agentNews, setAgentAccess } = await import('../src/renderer/src/postgres-agents')
const { getState, navigate, openThread } = await import('../src/renderer/src/store')
const { RoutinesPage } = await import('../src/renderer/src/components/Routines')

const methods: Method[] = ['listRoutines', 'saveRoutine', 'removeRoutine', 'runRoutine', 'watchRoutine', 'openDm']
const agent = (id: string) => toAgent({ id, name: id, handle: id, instructions: '', wiki: 'none', createdAt: 1, updatedAt: 1 }, false)
const channel: Conversation = { id: 'garden', name: 'garden', kind: 'channel', members: ['cedar'] }
const dm: Conversation = { id: 'mine', kind: 'dm', name: 'cedar', members: ['cedar'], owner: 'raven' }
const shared: Routine = {
  id: 'weekly', name: 'Seeds', prompt: 'Review the garden log.', agentId: 'cedar', scope: 'channel',
  conversationId: channel.id, owner: 'fern', createdAt: 1, enabled: true, schedule: { days: [1, 2, 3, 4, 5], time: '09:00' }
}
const personal: Routine = { ...shared, id: 'care', scope: 'me', owner: 'raven', conversationId: dm.id }
const as = (role: Role) => [{ id: 'raven', name: 'Raven', role, about: '' }]
const word = (key: string) => L(`ui.routines.${key}`)
const button = (key: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === word(key))
const find = (selector: string) => document.querySelector<HTMLButtonElement>(selector)!
const icon = (key: string) => find(`button[title="${word(key)}"]`)
const select = (key: string) => find(`button[role=combobox][aria-label="${word(key)}"]`)
const options = () => [...document.querySelectorAll('[role=option]')].map((b) => b.textContent)
const click = (element: Element): Promise<void> => act(async () => void element.dispatchEvent(new window.Event('click', { bubbles: true })))
const type = (field: HTMLInputElement | HTMLTextAreaElement, value: string): Promise<void> => act(async () => {
  if (field.tagName === 'INPUT' && !field.getAttribute('type')) field.setAttribute('type', 'text')
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
  field.dispatchEvent(new window.Event('input', { bubbles: true }))
})
let root: ReturnType<typeof createRoot>
const render = (patch: Partial<State> = {}): Promise<void> => act(async () => {
  state = { ...state, ...patch }
  root.render(<RoutinesPage />)
})
const fill = async () => {
  await click(button('newRoutine')!)
  await type(document.querySelector('.routine-form input')!, 'Watering')
  await type(document.querySelector('.routine-form textarea')!, 'Summarize the last week.')
}
const save = () => click(button('createRoutine')!)
const off = () => act(async () => agentNews({ type: 'agent_access', access: { service: 'unavailable', manage: false } }))
// It ran on the 9th and turned itself off. By now it is the 10th, at 08:00.
const ranOn = (date: string | undefined, patch: Partial<Routine> = {}): Routine => ({
  ...personal, enabled: false, lastAt: Date.parse('2027-03-09T09:00:00Z'),
  schedule: { days: [5], time: '09:00', once: true, ...(date === undefined ? {} : { date }) }, ...patch
})
const offRow = (): HTMLElement => find('.rt-row.is-off')
const openList = async (routine: Routine): Promise<void> => {
  await render({ conversations: [dm], routines: [routine] })
  await click(button('list')!)
  await click(find('.rt-offbtn'))
}

describe('routines on PostgreSQL', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2027-03-10T08:00:00Z'))
    state = {
      ...getState(), ready: true, you: 'raven', people: as('member'), agents: [agent('cedar'), agent('maple')],
      conversations: [channel, { ...channel, id: 'old', name: 'old', archived: true },
        { ...channel, id: 'pair', name: 'pair', pair: true }, { ...channel, id: 'hill', name: 'hill', members: ['maple'] }]
    }
    setServed({ postgres: { methods } })
    setAgentAccess({ service: 'available', manage: false })
    root = createRoot(document.getElementById('root')!)
  })
  afterEach(async () => {
    // The page keeps the view picked last.
    await click(button('week') ?? document.body)
    await act(async () => root.unmount())
    setServed({})
    setAgentAccess(undefined)
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  it('offers clock schedules only and opens the selected agent’s own DM on save', async () => {
    await render({ conversations: [...state.conversations, { ...dm, owner: 'fern' }] })
    expect(document.querySelectorAll('.cal__empty button')).toHaveLength(1)
    await fill()
    expect(button('whenSomethingNewShowsUp')).toBeUndefined()
    expect(button('whenAServiceCalls')).toBeUndefined()
    expect(document.querySelector('.routine-form')!.textContent).toContain(L('ui.routines.serverClock', { zone: 'UTC' }))
    expect(document.querySelector('.routine-form')!.textContent).not.toContain(word('ifTheAppIsClosedAtThatTime'))
    expect(button('channels')!.disabled).toBe(true)
    await click(button('time2')!)
    const submit = button('createRoutine')!
    await act(async () => {
      submit.dispatchEvent(new window.Event('click', { bubbles: true }))
      submit.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
    expect(call.mock.calls).toEqual([
      ['openDm', { agentId: 'cedar' }],
      ['saveRoutine', { routine: {
        name: 'Watering', prompt: 'Summarize the last week.', scope: 'me', agentId: 'cedar', conversationId: 'dm-cedar',
        enabled: true, schedule: { days: [1, 2, 3, 4, 5], time: '09:00', times: ['09:00', '10:00'] }
      } }]
    ])
  })

  it.each(['once', 'onADate', 'monthly'])('saves %s with the existing DM', async (mode) => {
    await render({ conversations: [dm] })
    await fill()
    await click(button(mode)!)
    if (mode === 'monthly') await click(button('time2')!)
    else expect(button('time2')).toBeUndefined()
    await save()
    const schedule = mode === 'monthly' ? { monthDay: 10, times: ['09:00', '10:00'] }
      : mode === 'once' ? { once: true } : { date: '2027-03-11', once: true }
    expect(call.mock.calls).toHaveLength(1)
    expect(call.mock.calls[0]).toMatchObject(['saveRoutine', { routine: { conversationId: dm.id, schedule } }])
  })

  it('only offers active channels with the selected agent, and never falls back to a DM after losing one', async () => {
    await render()
    await fill()
    await click(select('whereToPost'))
    expect(options()).toEqual([expect.stringContaining('cedar'), '#garden'])
    await click(document.querySelectorAll('[role=option]')[1]!)
    expect(document.querySelector('.routine-form')!.textContent).toContain(word('personalInChannel'))
    await render({ conversations: [dm] })
    expect(document.body.textContent).toContain(L('ui.board.channelUnavailable'))
    expect(button('createRoutine')!.disabled).toBe(true)
    expect(call).not.toHaveBeenCalled()
    await render({ conversations: [dm, channel] })
    await save()
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { scope: 'me', conversationId: channel.id } }]])
  })

  it('uses the server’s day and time for date validation and the next run, including across midnight', async () => {
    setServed({ postgres: { methods, timeZone: 'Pacific/Honolulu' } })
    const date = '2027-03-09'
    const schedule = { date, time: '23:15', days: [2], once: true }
    await render({ conversations: [dm], routines: [{ ...personal, schedule, nextAt: Date.parse('2027-03-10T09:15:00Z') }] })
    expect(find('.cal__ev').textContent).toContain('23:15')
    await click(button('list')!)
    expect(find('.rt-row__next').textContent).toContain('23:15')
    await click(button('week')!)
    await fill()
    await click(button('onADate')!)
    expect(document.querySelector('input[type=date]')!.getAttribute('min')).toBe(date)
    await type(document.querySelector('input[type=date]')!, date)
    expect(button('createRoutine')!.disabled).toBe(true)
    await type(document.querySelector('input[type=time]')!, '23:15')
    expect(button('createRoutine')!.disabled).toBe(false)
    await save()
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { schedule } }]])
  })

  it.each(['owner', 'admin'] as const)('lets an %s schedule and follow a shared routine only for a pinned agent', async (role) => {
    await render({ people: as(role) })
    await fill()
    await click(button('channels')!)
    await click(select('whereToPost'))
    expect(options()).toEqual(['#garden'])
    await click(find('[role=option]'))
    await click(document.querySelectorAll('.agent-face')[1]!)
    expect(button('createRoutine')!.disabled).toBe(true)
    await click(select('whereToPost'))
    expect(options()).toEqual(['#hill'])
    await click(find('[role=option]'))
    await click(find('.routine-form [role=switch]'))
    await save()
    expect(call.mock.calls).toMatchObject([
      ['saveRoutine', { routine: { scope: 'channel', agentId: 'maple', conversationId: 'hill' } }],
      ['watchRoutine', { id: 'saved', on: true }]
    ])
  })

  it('allows a member to stop following without editing, running, disabling or deleting a shared routine', async () => {
    await render({ routines: [{ ...shared, watchers: ['raven'] }] })
    await click(find('.cal__ev'))
    expect(button('runNow')).toBeUndefined()
    expect(icon('delete')).toBeNull()
    expect(icon('edit')).toBeNull()
    expect(find('.cal-pop__top [role=switch]')).toBeNull()
    await click(find('.cal-pop [role=switch]'))
    await click(button('list')!)
    expect(button('runNow')).toBeUndefined()
    expect(find('.rt-row [role=switch]')).toBeNull()
    expect(call.mock.calls).toEqual([['watchRoutine', { id: shared.id, on: false }]])
    await click(button('week')!)
  })

  it('uses only editable fields and preserves scope on edit, pause, run and removal', async () => {
    await render({ routines: [personal], conversations: [dm] })
    await click(find('.cal__ev'))
    await click(icon('edit'))
    expect(button('channels')).toBeUndefined()
    await click(button('save')!)
    await click(find('.cal__ev'))
    await click(find('.cal-pop__top [role=switch]'))
    await click(button('runNow')!)
    await click(icon('delete'))
    await click(button('delete')!)
    expect(call.mock.calls).toMatchObject([
      ['saveRoutine', { routine: { id: 'care', scope: 'me', enabled: true } }],
      ['saveRoutine', { routine: { id: 'care', enabled: false } }],
      ['runRoutine', { id: 'care' }], ['removeRoutine', { id: 'care' }]
    ])
    for (const [, params] of call.mock.calls.slice(0, 2)) {
      expect((params as { routine: Routine }).routine).not.toHaveProperty('owner')
      expect((params as { routine: Routine }).routine).not.toHaveProperty('createdAt')
    }
  })

  it('reacts to service loss while filling a draft and disables new runs', async () => {
    await render({ routines: [personal], conversations: [dm] })
    await fill()
    await off()
    expect(button('createRoutine')!.disabled).toBe(true)
    expect(document.body.textContent).toContain(L('ui.postgresAgents.serviceOffMention'))
    await click(button('cancel')!)
    expect(button('newRoutine')!.disabled).toBe(true)
    await click(find('.cal__ev'))
    expect(button('runNow')).toBeUndefined()
    expect(call).not.toHaveBeenCalled()
  })

  // It ran the only time with the form open, and the list already shows it off.
  it.each([true, false])('says on saving whether the routine was on as the form opened (%s)', async (enabled) => {
    const once = { ...personal, enabled, schedule: { ...personal.schedule, once: true } }
    await render({ conversations: [dm], routines: [once] })
    await click(find('.cal__ev'))
    await click(icon('edit'))
    await type(document.querySelector('.routine-form input')!, 'Watering')
    await render({ routines: [{ ...once, enabled: false, lastAt: Date.now() }] })
    await click(button('save')!)
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { id: once.id, name: 'Watering', enabled, wasEnabled: enabled } }]])
  })

  // Someone else gave it another time with the form open.
  it('says on saving which times the routine had as the form opened, whichever it is given', async () => {
    const once = { ...personal, schedule: { ...personal.schedule, once: true } }
    await render({ conversations: [dm], routines: [once] })
    await click(find('.cal__ev'))
    await click(icon('edit'))
    await render({ routines: [{ ...once, schedule: { ...once.schedule, time: '08:30' } }] })
    await type(document.querySelector('.routine-form input[type=time]')!, '10:00')
    await click(button('save')!)
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { schedule: { time: '10:00', once: true }, wasEnabled: true, wasSchedule: once.schedule } }]])
  })

  it.each([
    { where: 'the ones that are off, under the week', view: 'week', open: '.cal-foot button', edit: '.cal-off__row .text-btn' },
    { where: 'the list', view: 'list', open: '.rt-offbtn', edit: '.rt-row.is-off .rt-row__acts .text-btn' }
  ])('says it too when opened from $where', async ({ view, open, edit }) => {
    const paused = { ...personal, enabled: false }
    await render({ conversations: [dm], routines: [paused] })
    await click(button(view)!)
    await click(find(open))
    await click(find(edit))
    await click(button('save')!)
    await click(button('week')!)
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { id: paused.id, enabled: false, wasEnabled: false, wasSchedule: paused.schedule } }]])
  })

  // The server leaves it on or off as it is by then.
  it.each([false, true])('saves another name when its date passes with the form open, but no other time that passed too (%s)', async (moved) => {
    const date = { ...personal, schedule: { days: [3], time: '09:00', date: '2027-03-10', once: true } }
    await render({ conversations: [dm], routines: [date] })
    await click(find('.cal__ev'))
    await click(icon('edit'))
    vi.setSystemTime(new Date('2027-03-10T09:05:00Z'))
    await type(document.querySelector('.routine-form input')!, 'Watering')
    if (moved) {
      await type(document.querySelector('.routine-form input[type=time]')!, '08:30')
    }
    expect(button('save')!.disabled).toBe(moved)
    await click(button('save')!)
    expect(call.mock.calls).toMatchObject(moved ? [] : [['saveRoutine', { routine: { id: date.id, name: 'Watering', wasEnabled: true, schedule: { date: '2027-03-10', time: '09:00' } } }]])
  })

  it('turns a routine on or off as whoever clicks asks, with nothing of what was seen before', async () => {
    await render({ conversations: [dm], routines: [personal] })
    await click(find('.cal__ev'))
    await click(find('.cal-pop [role=switch]'))
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { id: personal.id, enabled: false } }]])
    expect(call.mock.calls[0]).not.toHaveProperty('1.routine.wasEnabled')
  })

  it('lets a routine that ran its only time be turned on where it is, once it has a date still to come', async () => {
    const done = ranOn('2027-03-09')
    await openList(done)
    expect(offRow().textContent).toContain(L('ui.routines.ranWhen', { when: '' }).trim())
    expect(offRow().querySelector('[role=switch]')).toBeNull()
    await click(offRow().querySelector('.rt-open')!)
    expect(find('.cal-pop [role=switch]')).toBeNull()

    await click(icon('edit'))
    await type(document.querySelector('.routine-form input[type=date]')!, '2027-03-12')
    expect(find('.routine-form').textContent).toContain(word('ranAndIsOff'))
    await click(button('save')!)
    // Nothing turns it on by itself: the server keeps it off, and the row says so.
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { id: done.id, enabled: false, wasEnabled: false, schedule: { date: '2027-03-12' } } }]])
    const moved = ranOn('2027-03-12')
    await render({ routines: [moved] })
    expect(offRow().textContent).not.toContain(L('ui.routines.ranWhen', { when: '' }).trim())
    expect(offRow().querySelector('[role=switch]')?.getAttribute('aria-checked')).toBe('false')
    await click(offRow().querySelector('.rt-open')!)
    expect(find('.cal-pop [role=switch]').getAttribute('aria-checked')).toBe('false')

    call.mockClear()
    await click(find('.cal-pop [role=switch]'))
    await click(offRow().querySelector('[role=switch]')!)
    const on = ['saveRoutine', { routine: { id: done.id, enabled: true, schedule: moved.schedule } }]
    expect(call.mock.calls).toMatchObject([on, on])
  })

  it('keeps one that ran and has another date in its week, off, and turns it on from there', async () => {
    await render({ conversations: [dm], routines: [ranOn('2027-03-12')] })
    expect(find('.cal__ev.is-off').textContent).toContain('09:00')
    expect(find('.cal-foot')).not.toBeNull()
    await click(find('.cal__ev.is-off'))
    expect(find('.cal-pop__when').textContent).toContain(word('offWouldRun'))
    await click(find('.cal-pop [role=switch]'))
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { enabled: true, schedule: { date: '2027-03-12' } } }]])
    // The card stays open, and stops saying that it is off.
    await render({ routines: [ranOn('2027-03-12', { enabled: true, nextAt: Date.parse('2027-03-12T09:00:00Z') })] })
    expect(find('.cal-pop__when').textContent).toContain(word('willRun2'))
  })

  it.each(['2027-03-09', '2027-03-12', undefined])('shows the run of one that turned itself off as done, not as turned off (its date by now: %s)', async (date) => {
    const at = Date.parse('2027-03-09T09:00:00Z')
    await render({ conversations: [dm], routines: [ranOn(date)], messages: { [dm.id]: [{ id: 'ran', conversationId: dm.id, author: { kind: 'routine', id: personal.id }, text: 'Review the garden log.', at }] } })
    const run = find('.cal__ev.is-past')
    expect(run.textContent).toContain('09:00')
    expect(run.classList.contains('is-off')).toBeFalsy()
  })

  it.each([
    { why: 'repeats', routine: { ...personal, enabled: false, lastAt: 1 } },
    { why: 'never ran', routine: ranOn('2027-03-12', { lastAt: undefined }) }
  ])('doesn’t say in the form that it already ran when it $why', async ({ routine }) => {
    await openList(routine)
    await click(offRow().querySelector('.text-btn')!)
    expect(find('.routine-form').textContent).not.toContain(word('ranAndIsOff'))
    await click(button('cancel')!)
  })

  it.each([{ why: 'its date is over', date: '2027-03-09' }, { why: 'it had no date', date: undefined }])('keeps one that is done out of the week and of the ones that are off: $why', async ({ date }) => {
    await render({ conversations: [dm], routines: [ranOn(date)] })
    expect(find('.cal__ev')).toBeNull()
    expect(find('.cal-foot')).toBeNull()
  })

  // With no date it always has a next matching day, so it says both: that it ran, and that it can run once more.
  it('lets one with no date be turned on again for its next day, and still says that it ran', async () => {
    const done = ranOn(undefined)
    await openList(done)
    expect(offRow().textContent).toContain(L('ui.routines.ranWhen', { when: '' }).trim())
    await click(offRow().querySelector('.rt-open')!)
    expect(find('.cal-pop [role=switch]').getAttribute('aria-checked')).toBe('false')
    await click(offRow().querySelector('[role=switch]')!)
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { id: done.id, enabled: true, schedule: { days: [5], time: '09:00', once: true } } }]])
  })

  it.each(['name', 'request'])('turns nothing on when only its %s changes', async (what) => {
    const done = ranOn('2027-03-09')
    await openList(done)
    await click(offRow().querySelector('.text-btn')!)
    await type(document.querySelector(what === 'name' ? '.routine-form input' : '.routine-form textarea')!, 'Watering')
    await click(button('save')!)
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { enabled: false, wasEnabled: false, schedule: { date: '2027-03-09' } } }]])
    await render({ routines: [{ ...done, [what === 'name' ? 'name' : 'prompt']: 'Watering' }] })
    expect(offRow().querySelector('[role=switch]')).toBeNull()
  })

  it('says in the form why one given another date that already passed can’t be turned on', async () => {
    await openList(ranOn('2027-03-08'))
    await click(offRow().querySelector('.text-btn')!)
    await type(document.querySelector('.routine-form input[type=date]')!, '2027-03-09')
    expect(find('.routine-when [role=alert]').textContent).toBe(word('thatDateHasAlreadyPassed'))
    expect(find('.routine-form').textContent).not.toContain(word('ranAndIsOff'))
    await click(button('save')!)
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { enabled: false } }]])
    await render({ routines: [ranOn('2027-03-09')] })
    expect(offRow().querySelector('[role=switch]')).toBeNull()
  })

  // 09:00 on the 10th is still to come in UTC, and over in Auckland, where it is already 21:00.
  it.each([
    { timeZone: 'UTC', toCome: true },
    { timeZone: 'Pacific/Auckland', toCome: false }
  ])('counts whether its date is still to come by the clock of the server ($timeZone)', async ({ timeZone, toCome }) => {
    setServed({ postgres: { methods, timeZone } })
    await openList(ranOn('2027-03-10'))
    expect(offRow().querySelector('[role=switch]') !== null).toBe(toCome)
  })

  it('refuses to turn it on as any other: with the agent out of reach, or for whoever can’t change it', async () => {
    await openList(ranOn('2027-03-12', { conversationId: 'gone' }))
    expect(offRow().querySelector('[role=switch]')!.hasAttribute('disabled')).toBeTruthy()
    await render({ conversations: [channel], routines: [ranOn('2027-03-12', { scope: 'channel', conversationId: channel.id })] })
    expect(offRow().querySelector('[role=switch]')).toBeNull()
  })

  it('makes and changes routines while agents are paused, and runs none', async () => {
    await render({ people: as('admin'), routines: [shared], settings: { ...state.settings, paused: true } })
    expect(document.body.textContent).toContain(L('ui.postgresAgents.paused'))
    expect(button('newRoutine')!.disabled).toBeFalsy()
    await click(find('.cal__ev'))
    expect(icon('edit')).not.toBeNull()
    expect(button('runNow')).toBeUndefined()
    await render({ settings: { ...state.settings, paused: false } })
    expect(document.body.textContent).not.toContain(L('ui.postgresAgents.paused'))
    expect(button('runNow')).toBeDefined()
  })

  it('never offers actions the server does not serve', async () => {
    setServed({ postgres: { methods: ['listRoutines'] } })
    await render({ people: as('admin'), routines: [shared] })
    expect(button('newRoutine')!.disabled).toBe(true)
    await click(find('.cal__ev'))
    expect(find('.cal-pop [role=switch]')).toBeNull()
    expect(button('runNow')).toBeUndefined()
    expect(icon('edit')).toBeNull()
    expect(icon('delete')).toBeNull()
    expect(icon('duplicate')).toBeNull()
    expect(call).not.toHaveBeenCalled()
  })

  it('never opens a new DM unless the server offers that method', async () => {
    setServed({ postgres: { methods: ['listRoutines', 'saveRoutine'] } })
    await render()
    await fill()
    expect(button('createRoutine')!.disabled).toBe(true)
    await click(select('whereToPost'))
    expect(options()).toEqual(['#garden'])
    await click(find('[role=option]'))
    await save()
    expect(call.mock.calls).toMatchObject([['saveRoutine', { routine: { conversationId: 'garden' } }]])
  })

  it.each(['card', 'edit', 'duplicate'])('withdraws the open %s when the routine leaves the snapshot', async (mode) => {
    await render({ people: as('owner'), routines: [shared] })
    await click(find('.cal__ev'))
    if (mode !== 'card') await click(icon(mode))
    expect(document.querySelector('.cal-pop, .routine-form')).not.toBeNull()
    await render({ routines: [] })
    expect(document.querySelector('.cal-pop, .routine-form')).toBeNull()
    expect(call).not.toHaveBeenCalled()
  })

  it('reflects progress events for the requester and suppresses a second run while one is active', async () => {
    const request = { id: 'ask', conversationId: 'mine', author: { kind: 'routine' as const, id: 'care' }, at: Date.now() - 60_000, text: personal.prompt }
    const reply = { id: 'reply', requestId: 'ask', conversationId: 'mine', agentId: 'cedar', createdAt: Date.now() }
    await render({ conversations: [dm], routines: [personal], messages: { mine: [request] } })
    await click(button('list')!)
    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'mine', replies: [{ ...reply, status: 'running' }] }))
    expect(button('runNow')!.disabled).toBe(true)
    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'mine', replies: [{ ...reply, status: 'failed' }] }))
    expect(find('.rt-need')).not.toBeNull()
    expect(button('runNow')!.disabled).toBe(false)
    await click(button('week')!)
  })

  it('uses only the answer in the routine request’s thread, even when the same agent replies elsewhere first', async () => {
    const at = Date.now() - 30_000
    const ask = { id: 'ask', conversationId: 'garden', author: { kind: 'routine' as const, id: 'weekly' }, at, text: shared.prompt }
    const wrong = { ...ask, id: 'other', author: { kind: 'agent' as const, id: 'cedar' }, at: at + 1, text: 'Other question' }
    const answer = { ...wrong, id: 'correct', threadId: 'ask', at: at + 2, text: 'Garden log' }
    await render({ routines: [shared], messages: { garden: [ask, wrong, answer] } })
    await click(button('list')!)
    expect(find('.rt-row__last').textContent).toBe('Garden log')
    await click(find('.rt-row__open'))
    await click(button('seeTheReply')!)
    expect(navigate).toHaveBeenCalledWith({ kind: 'conversation', id: 'garden', message: 'ask' })
    expect(openThread).toHaveBeenCalledWith('ask', 'correct')
    await click(button('week')!)
  })
})
