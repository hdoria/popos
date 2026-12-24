// Real browser routes, sidebar, hub and event reducer on a simulated PostgreSQL connection.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, expect, it, test, vi } from 'vitest'
import { toAgent } from '../src/shared/agents'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Agent, Conversation, Routine } from '../src/shared/types'
import { setServed } from '../src/renderer/src/served'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  location: { hash: '#/routines', pathname: '/', search: '' }, history: { replaceState() {} },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
})
Object.assign(window, { __TUCANO_WEB__: true, tucano: { onNavigate() {}, viewing() {} } })
const methods: Method[] = ['snapshot', 'listRoutines', 'markRead']
const room: Conversation = { id: 'room', kind: 'channel', name: 'news', members: ['desk'], people: [{ id: 'me', since: 1 }] }
const row: Routine = {
  id: 'daily', name: 'Daily', conversationId: room.id, agentId: 'desk', prompt: 'Summarize',
  schedule: { days: [1], time: '09:00' }, enabled: true, createdAt: 1
}
const me = { id: 'me', name: 'Sam', role: 'admin', about: '' } as const
const list = vi.fn<() => Promise<Routine[]>>()
let emit: (event: CoreEvent) => void
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: (method: string) => {
    if (method === 'snapshot') return Promise.resolve({
      postgres: { methods, agents: { service: 'available', manage: true } },
      you: me.id, people: [me], settings: { workspaceName: 'Office', language: 'en', theme: 'system', onboarding: { done: true } },
      agents: [], messages: [], conversations: [room], connectors: [], approvals: [], memories: [],
      artifacts: [], computers: [], browsers: [], routines: [row], skills: []
    })
    if (method === 'listRoutines') return list()
    if (method === 'markRead') return Promise.resolve()
    throw new Error(`Unexpected RPC ${method}`)
  }
}))
const { createRoot } = await import('react-dom/client')
const store = await import('../src/renderer/src/store')
const { Sidebar } = await import('../src/renderer/src/components/Sidebar')
const { Hub } = await import('../src/renderer/src/components/Hubs')
const { PAGES } = await import('../src/renderer/src/components/Dialogs')
const routines = () => store.getState().routines
function delayedList() {
  let resolve!: (rows: Routine[]) => void
  const promise = new Promise<Routine[]>((done) => { resolve = done })
  return { promise, resolve }
}
const address = (hash: string) => {
  location.hash = hash
  window.dispatchEvent(new window.Event('hashchange'))
}

afterEach(() => {
  list.mockReset()
  setServed({ postgres: { methods } })
})

it('restores the route and opens only Routines from Operations or search, even for an admin', async () => {
  await store.start()
  expect(store.getState().view?.kind).toBe('routines')
  const root = createRoot(document.getElementById('root')!)
  try {
    await act(async () => root.render(<><Sidebar /><Hub tab="routines">Schedule</Hub></>))
    const operations = document.querySelector<HTMLButtonElement>('[data-hub="operations"]')!
    // This server keeps no preferences: nothing to take out of the rail, so no menu.
    act(() => { operations.dispatchEvent(new window.Event('contextmenu', { bubbles: true, cancelable: true })) })
    expect(document.querySelector('.menu')).toBeNull()
    expect(document.querySelector('.sidebar__tool--connectors')).toBeNull()
    expect([...document.querySelectorAll<HTMLElement>('[data-tab]')].map((t) => t.dataset.tab)).toEqual(['routines'])
    for (const admin of [true, false]) expect(PAGES(admin).map((p) => p.view.kind)).toEqual(['routines'])
    act(() => address('#/c/room'))
    expect(store.getState().view?.kind).toBe('conversation')
    act(() => operations.click())
    expect(store.getState().view?.kind).toBe('routines')
    for (const hash of ['#/usage', '#/report', '#/connectors']) act(() => address(hash))
    expect(store.getState().view?.kind).toBe('routines')
    setServed({ postgres: { methods: ['snapshot', 'markRead', 'saveRoutine'] } })
    act(() => address('#/c/room'))
    act(() => address('#/routines'))
    expect(store.getState().view?.kind).toBe('conversation')
    expect(document.querySelector('[data-hub="operations"]')).toBeNull()
    expect(PAGES()).toEqual([])
    emit({ type: 'routines_changed' })
    expect(list).not.toHaveBeenCalled()
  } finally {
    await act(async () => root.unmount())
  }
})

it('drops a lost conversation immediately and rejects late reads after removal or another opening', async () => {
  await store.start()
  const slow = delayedList()
  list.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([])
  emit({ type: 'routines_changed' })
  emit({ type: 'conversation_removed', id: room.id })
  expect(routines()).toEqual([])
  expect(list).toHaveBeenCalledTimes(2)
  slow.resolve([row])
  await slow.promise
  expect(routines()).toEqual([])

  const previous = delayedList()
  list.mockReturnValueOnce(previous.promise)
  emit({ type: 'routines_changed' })
  await store.start()
  previous.resolve([])
  await previous.promise
  expect(routines()).toEqual([row])
})

it('skips replayed agents but refreshes routines on first sight, archive, restore and deletion', async () => {
  await store.start()
  const agent = { id: row.agentId, archived: false } as Agent
  list.mockResolvedValue([row])
  emit({ type: 'agent', agent })
  emit({ type: 'agent', agent: { ...agent, instructions: 'Updated' } })
  expect(list).toHaveBeenCalledTimes(1)
  expect(store.getState().agents[0]?.instructions).toBe('Updated')
  await Promise.resolve()
  const archived = { ...agent, archived: true }
  list.mockResolvedValueOnce([])
  emit({ type: 'agent', agent: archived })
  emit({ type: 'agent', agent: archived })
  expect(list).toHaveBeenCalledTimes(2)
  expect(routines()).toEqual([])
  emit({ type: 'agent', agent })
  await Promise.resolve()
  expect(list).toHaveBeenCalledTimes(3)
  expect(routines()).toEqual([row])
  list.mockResolvedValue([])
  emit({ type: 'agent', agent: archived })
  emit({ type: 'agent', agent: { ...archived, deleted: true } })
  expect(list).toHaveBeenCalledTimes(5)
})

it('refreshes after routine, audience, agent and role changes but skips chat activity', async () => {
  await store.start()
  const fresh = { ...row, name: 'Changed' }
  list.mockResolvedValue([fresh])
  emit({ type: 'conversation', conversation: { ...structuredClone(room), unread: 1, lastAt: 2 } })
  expect(list).not.toHaveBeenCalled()
  emit({ type: 'routines_changed' })
  await Promise.resolve()
  expect(routines()).toEqual([fresh])
  for (const event of [
    { type: 'conversation', conversation: { ...room, members: [] } },
    { type: 'conversation', conversation: room },
    { type: 'conversation', conversation: { ...room, people: undefined } },
    { type: 'agent', agent: { id: 'desk', archived: true } as Agent },
    { type: 'agent_removed', id: 'desk' },
    { type: 'people', people: [{ ...me, role: 'member' }] },
    { type: 'agent_access', access: { service: 'available', manage: false } }
  ] satisfies CoreEvent[]) {
    emit(event)
    expect(routines()).toEqual([])
    await Promise.resolve()
    expect(routines()).toEqual([fresh])
  }
  list.mockRejectedValueOnce(new Error('Unavailable'))
  emit({ type: 'routines_changed' })
  await Promise.resolve()
  expect(routines()).toEqual([])
})

const agent = (id: string): Agent => toAgent({ id, name: id, handle: id, instructions: 'Ours', wiki: 'none', createdAt: 1, updatedAt: 1 }, true)

test('takes an agent in test and its conversation away with the permission to manage agents', async () => {
  await store.start()
  list.mockResolvedValue([])
  emit({ type: 'agent', agent: agent('desk') })
  emit({ type: 'agent', agent: { ...agent('trial'), testing: true } })
  for (const id of ['trial', 'desk']) {
    emit({ type: 'conversation', conversation: { id: `dm-${id}`, kind: 'dm', name: id, members: [] } })
  }
  emit({ type: 'agent_access', access: { service: 'available', manage: false } })
  expect(store.getState().agents).toStrictEqual([{ ...agent('desk'), instructions: '' }])
  expect(store.getState().conversations.map((c) => c.id)).toStrictEqual(['room', 'dm-desk'])
})
