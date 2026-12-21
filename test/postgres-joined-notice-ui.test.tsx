// The invitation card, access editor and inbox reducer with the server replaced at the RPC boundary.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { L } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Inbox, Person, PersonAccess } from '../src/shared/types'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
})

const me: Person = { id: 'me', role: 'owner', name: 'Alex', about: '' }
const access: PersonAccess = { mode: 'picked', agents: ['desk'], channels: [], sectors: [] }
const guest: Person = { id: 'guest', role: 'member', name: 'Noa', about: 'Design', access }
const other: Person = { id: 'other', role: 'admin', name: 'Sam', about: '' }
const empty: Inbox = { approvals: [], questions: [] }
const inbox: Inbox = { ...empty, joined: [{ personId: guest.id, at: 30 }] }
const methods: Method[] = ['inbox', 'joinedNoticeSeen', 'markRead', 'setPersonAccess', 'openPair']
let emit: (e: CoreEvent) => void
const rpc = vi.fn<(method: string, params: unknown) => Promise<unknown>>()
const read = vi.fn<() => Promise<Inbox>>()
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: (method: string, params: unknown) => method === 'inbox' ? read() : rpc(method, params)
}))
const { createRoot } = await import('react-dom/client')
const { JoinedNotice, InviteDialogs } = await import('../src/renderer/src/components/InviteFlow')
const store = await import('../src/renderer/src/store')

let root: Root
beforeEach(() => {
  root = createRoot(document.getElementById('root')!)
  store.openDialog(null)
  read.mockReset().mockResolvedValue(empty)
  rpc.mockReset().mockImplementation(async method => method === 'openPair' ? 'pair' : undefined)
})
afterEach(async () => {
  await act(async () => root.unmount())
})

async function show(role: Person['role'] = 'owner', served = methods, opening = inbox, leve = false) {
  rpc.mockResolvedValueOnce({
    you: me.id, people: [{ ...me, role }, guest, other], inbox: opening,
    agents: [{ id: 'desk', name: 'Desk', archived: false }],
    conversations: [
      { id: 'room', name: 'planning', kind: 'channel', members: [] },
      { id: 'closed', name: 'secret', kind: 'channel', members: [], people: [] }
    ],
    settings: { language: 'en', theme: 'system', viewMode: leve ? 'leve' : 'completo' },
    messages: [], connectors: [], approvals: [], memories: [], artifacts: [], computers: [], browsers: [], routines: [], skills: [],
    postgres: { methods: served }
  })
  await act(async () => store.start())
  await act(async () => root.render(<><JoinedNotice /><InviteDialogs /></>))
  rpc.mockClear()
}
const card = () => document.querySelector('.joined-card')
const button = (key: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === L(key))
const click = (key: string) => act(async () => button(key)!.click())
const dismiss = () => act(async () => card()!.querySelector<HTMLButtonElement>('.icon-btn')!.click())
const noticeCalls = () => rpc.mock.calls.filter(([m]) => m === 'joinedNoticeSeen' || m === 'openPair')
const news = (e: CoreEvent) => act(async () => emit(e))

it.each(['owner', 'admin'] as const)('opens PostgreSQL grants for the %s and sends the selection they saw', async role => {
  await show(role)
  await click('ui.invite.seeTheirAccess')
  expect(noticeCalls()).toEqual([['joinedNoticeSeen', { personId: guest.id }]])
  expect(card()).toBeNull()
  const checks = [...document.querySelectorAll<HTMLInputElement>('.access-dialog input[type=checkbox]')]
  expect(checks.map(c => c.closest('label')!.textContent).sort()).toEqual(['#planning', 'Desk'])
  const room = checks.find(c => c.closest('label')!.textContent === '#planning')!
  await act(async () => { room.checked = true; room.click() })
  await click('ui.people.save')
  expect(rpc).toHaveBeenCalledWith('setPersonAccess', { id: guest.id, wasAccess: access, access: { ...access, channels: ['room'] } })
})

it('withdraws an open access editor on demotion, even before the next inbox arrives', async () => {
  await show('admin')
  await click('ui.invite.seeTheirAccess')
  expect(document.querySelector('.access-dialog')).not.toBeNull()
  await news({ type: 'people', people: [{ ...me, role: 'member' }, guest] })
  expect(document.querySelector('.access-dialog')).toBeNull()
  expect(store.getState().dialog).toBeNull()
})

it('keeps a refused greeting available and dismisses only after openPair succeeds', async () => {
  await show('member')
  expect(button('ui.invite.seeTheirAccess')).toBeUndefined()
  expect(card()?.textContent).not.toContain(L('ui.invite.seesEverything'))
  rpc.mockRejectedValueOnce(new Error('Cannot create a conversation'))
  await click('ui.invite.sayHi')
  expect(noticeCalls()).toEqual([['openPair', { personId: guest.id }]])
  expect(store.getState().toasts.at(-1)?.text).toBe('Cannot create a conversation')
  await click('ui.invite.sayHi')
  expect(store.getState().view).toMatchObject({ kind: 'conversation', id: 'pair' })
  expect(noticeCalls().at(-1)).toEqual(['joinedNoticeSeen', { personId: guest.id }])
  expect(card()).toBeNull()
})

it('refetches on a failed dismissal and permits retry if that read fails too', async () => {
  await show()
  rpc.mockRejectedValueOnce(new Error('Dismissal refused'))
  read.mockRejectedValueOnce(new Error('Unavailable'))
  await dismiss()
  expect(store.getState().toasts.at(-1)?.text).toBe('Dismissal refused')
  expect(read).toHaveBeenCalledTimes(1)
  expect(card()?.textContent).toContain(guest.name)
  await dismiss()
  expect(noticeCalls()).toHaveLength(2)
  expect(card()).toBeNull()
})

it('rereads on inbox hints and revokes on people before accepting only the latest read', async () => {
  await show()
  let finish!: (value: Inbox) => void
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await news({ type: 'people', people: [me, guest, other] })
  expect(card()).toBeNull()
  read.mockResolvedValueOnce({ ...empty, joined: [{ personId: 'gone', at: 50 }, { personId: guest.id, at: 30 }, { personId: other.id, at: 40, restored: true }] })
  await news({ type: 'inbox' })
  await act(async () => finish(empty))
  expect(read).toHaveBeenCalledTimes(2)
  expect(card()?.textContent).toContain(L('ui.invite.nameIsBack', { name: other.name }))
  expect(button('ui.invite.seeTheirAccess')).toBeUndefined()
  await dismiss()
  expect(card()?.textContent).toContain(L('ui.invite.nameJoinedTheTeam', { name: guest.name }))
  await news({ type: 'inbox' })
  expect(card()).toBeNull()
})

it('recovers a new arrival on an idle page after failed reads without restoring a revoked inbox', async () => {
  vi.useFakeTimers()
  try {
    await show()
    read.mockRejectedValueOnce(new Error('Offline')).mockRejectedValueOnce(new Error('Still offline'))
      .mockResolvedValueOnce({ ...empty, joined: [{ personId: other.id, at: 65 }] })
    await news({ type: 'people', people: [me, other] })
    expect(card()).toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    expect(read).toHaveBeenCalledTimes(2)
    expect(store.getState().inbox).toEqual(empty)
    expect(card()).toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(4000))
    expect(card()?.textContent).toContain(other.name)
    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    expect(read).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

it.each([0, 86_400_000, -86_400_000])('keeps a later question after a failed refresh and a clock change of %i ms', async jump => {
  vi.useFakeTimers()
  try {
    const deadlineAt = 30 + 14 * 86_400_000 + 1 + 4000
    const questions: Inbox['questions'] = [{
      id: 'ask', agentId: 'desk', text: 'Still needed?', askedTo: me.id, requestedBy: me.id,
      createdAt: 30, deadlineAt, state: 'open'
    }]
    await show('owner', methods, { ...inbox, questions, refreshInMs: 1000 })
    await dismiss()
    expect(card()).toBeNull()
    vi.setSystemTime(Date.now() + jump)
    read.mockRejectedValueOnce(new Error('Offline')).mockReturnValueOnce(new Promise(() => {}))
    await act(async () => vi.advanceTimersByTimeAsync(1050))
    expect(store.getState().inbox.questions).toEqual(questions)
    await act(async () => vi.advanceTimersByTimeAsync(2500))
    expect(store.getState().inbox.questions).toEqual(questions)
    await act(async () => vi.advanceTimersByTimeAsync(1600))
    expect(store.getState().inbox.questions).toEqual([])
  } finally {
    vi.useRealTimers()
  }
})

it('removes only the arrivals whose deadlines passed while a refresh is slow', async () => {
  vi.useFakeTimers()
  try {
    const recent = { personId: other.id, at: 9030 }
    await show('owner', methods, { ...inbox, joined: [recent, ...inbox.joined!], refreshInMs: 1000 })
    read.mockReturnValueOnce(new Promise(() => {}))
    await act(async () => vi.advanceTimersByTimeAsync(1050))
    expect(store.getState().inbox.joined).toEqual([recent])
    await act(async () => vi.advanceTimersByTimeAsync(9050))
    expect(card()).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it('expires old notices even when a read hangs and ignores its late response', async () => {
  vi.useFakeTimers()
  try {
    await show('owner', methods, { ...inbox, refreshInMs: 1000 })
    let finish!: (value: Inbox) => void
    read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    await news({ type: 'inbox' })
    expect(card()).not.toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(1050))
    expect(read).toHaveBeenCalledTimes(2)
    expect(card()).toBeNull()
    await act(async () => finish(inbox))
    expect(card()).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})

it.each([true, false])('stops reading on sign-out (before rejection: %s)', async duringRead => {
  vi.useFakeTimers()
  let signedOut = false
  window.tucano.isSignedOut = () => signedOut
  try {
    const later = { personId: other.id, at: 30_030 }
    await show('owner', methods, { ...inbox, joined: [later, ...inbox.joined!], refreshInMs: 5000 })
    read.mockImplementationOnce(async () => {
      signedOut = duringRead
      throw new Error('Unavailable')
    })
    await news({ type: 'inbox' })
    signedOut = true
    await act(async () => vi.advanceTimersByTimeAsync(5050))
    // A rejection before sign-out already cleared both notices.
    expect(store.getState().inbox.joined).toEqual(duringRead ? [later] : undefined)
    expect(vi.getTimerCount()).toBe(0)
    await act(async () => vi.advanceTimersByTimeAsync(120_000))
    expect(read).toHaveBeenCalledTimes(1)
  } finally {
    delete window.tucano.isSignedOut
    vi.useRealTimers()
  }
})

it('keeps an undismissed arrival through a second failed read until the expiry check', async () => {
  vi.useFakeTimers()
  try {
    await show('owner', methods, { ...inbox, refreshInMs: 3000 })
    rpc.mockRejectedValueOnce(new Error('Dismissal refused'))
    read.mockRejectedValueOnce(new Error('Offline')).mockRejectedValueOnce(new Error('Offline'))
    await dismiss()
    await act(async () => vi.advanceTimersByTimeAsync(2000))
    expect(card()).not.toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(1050))
    expect(card()).toBeNull()
    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    expect(read).toHaveBeenCalledTimes(3)
  } finally {
    vi.useRealTimers()
  }
})

it('cancels the retry when a newer inbox arrives or the page reopens', async () => {
  vi.useFakeTimers()
  try {
    await show()
    for (const reopen of [false, true]) {
      read.mockRejectedValueOnce(new Error('Offline'))
      await news({ type: 'inbox' })
      if (reopen) await show()
      else await news({ type: 'inbox', inbox })
      await act(async () => vi.advanceTimersByTimeAsync(60_000))
      expect(card()?.textContent).toContain(guest.name)
    }
    expect(read).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it('keeps a later arrival by the same person when an earlier dismissal finally completes', async () => {
  await show()
  let finish!: () => void
  rpc.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  await dismiss()
  await news({ type: 'inbox', inbox: { ...empty, joined: [{ personId: guest.id, at: 60, restored: true }] } })
  await act(async () => finish())
  expect(card()?.textContent).toContain(L('ui.invite.nameIsBack', { name: guest.name }))
  expect(read).not.toHaveBeenCalled()
})

it('offers only dismissal on a server without openPair or member access', async () => {
  await show('owner', ['joinedNoticeSeen', 'inbox'])
  expect(card()).not.toBeNull()
  expect(document.querySelector('.joined-card__actions')).toBeNull()
  await dismiss()
  expect(rpc.mock.calls).toEqual([['joinedNoticeSeen', { personId: guest.id }]])
})

it.each(['joinedNoticeSeen', 'inbox', 'leve'])('keeps the Completo card out when unavailable or in Leve (%s)', async missing => {
  await show('owner', methods.filter(m => m !== missing), inbox, missing === 'leve')
  expect(card()).toBeNull()
  expect(rpc).not.toHaveBeenCalled()
})
