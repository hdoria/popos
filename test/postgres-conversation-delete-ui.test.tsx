// Real sidebar, confirmation, search and store, with simulated RPCs and no desktop controls.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { L } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Artifact, Conversation, Message, MessageHit, Person } from '../src/shared/types'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
})

const room: Conversation = { id: 'room', kind: 'channel', name: 'planning', members: [], createdBy: 'me' }
const closed: Conversation = { ...room, id: 'private', name: 'private', people: [{ id: 'me', since: 0 }, { id: 'other', since: 0 }] }
const dm: Conversation = { id: 'dm', kind: 'dm', name: 'bot', members: ['bot'], owner: 'me' }
const file = (conversationId: string) => ({ id: 'file-' + conversationId, name: 'note.png', conversationId } as Artifact)
const message = (conversationId: string, id: string): Message => ({
  id, conversationId, text: id, author: { kind: 'person', id: 'me' }, at: 1, attachments: [file(conversationId)]
})
let emit: (event: CoreEvent) => void
const rpc = vi.fn<(method: string, params: Record<string, string>) => Promise<unknown>>()
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: (method: string, params: Record<string, string>) => rpc(method, params)
}))
vi.mock('../src/renderer/src/components/Workspaces', () => ({ WorkspaceMenu: () => null, SidebarFoot: () => null }))
vi.mock('../src/renderer/src/components/Update', () => ({ UpdateNote: () => null }))
vi.mock('../src/renderer/src/components/Feedback', () => ({ SurveyLine: () => null }))
const { createRoot } = await import('react-dom/client')
const { Sidebar } = await import('../src/renderer/src/components/Sidebar')
const { Dialogs, useFoundHits } = await import('../src/renderer/src/components/Dialogs')
const store = await import('../src/renderer/src/store')

const methods: Method[] = ['deleteConversation', 'openDm', 'markRead', 'inbox', 'olderMessages', 'threadMessages', 'searchMessages']
const snapshot = (role: Person['role'] = 'member', served = methods) => ({
  you: 'me', people: [{ id: 'me', name: 'Alex', role, about: '' }, { id: 'other', name: 'Sam', role: 'member', about: '' }],
  agents: ['bot', 'retired', 'another'].map(id => ({ id, name: id, handle: id, color: 'sky', role: '', archived: id === 'retired' })),
  conversations: [
    { ...room, createdBy: role === 'member' ? 'me' : 'other' }, closed, { ...closed, id: 'theirs', name: 'theirs', createdBy: 'other' }, { ...closed, id: 'pair', pair: true },
    dm, { ...dm, id: 'old', name: 'retired', members: ['retired'] }, { ...dm, id: 'foreign', name: 'another', members: ['another'], owner: 'other' }
  ],
  since: { room: 10, dm: 10 }, messages: [message('room', 'root'), message('dm', 'other-root')],
  settings: { language: 'en', theme: 'system' }, connectors: [], approvals: [], memories: [], artifacts: [],
  computers: [], browsers: [], routines: [], skills: [],
  postgres: { methods: served, agents: { manage: false, service: 'available' } }
})
let root: Root
beforeEach(() => {
  root = createRoot(document.getElementById('root')!)
  rpc.mockReset().mockImplementation(async method => method === 'inbox' ? { approvals: [], questions: [] } : undefined)
})
afterEach(() => {
  act(() => root.unmount())
  vi.useRealTimers()
})
async function start(data: unknown = snapshot()) {
  rpc.mockResolvedValueOnce(data)
  await store.start()
}
async function show(role: Person['role'], served = methods) {
  await start(snapshot(role, served))
  await act(async () => root.render(<><Sidebar /><Dialogs /></>))
}
async function menu(name: string) {
  const row = [...document.querySelectorAll('.channel-row, .agent-row, .person-item')].find(el => el.querySelector('.nav-item__label')?.textContent === name)!
  await act(async () => { row.dispatchEvent(new window.Event('contextmenu', { bubbles: true })) })
  return document.querySelector<HTMLButtonElement>('.menu .is-danger')
}
const click = (button: HTMLButtonElement | null) => act(async () => button!.click())
const confirm = () => document.querySelector<HTMLButtonElement>('.modal__foot .btn--danger')
const deletes = () => rpc.mock.calls.filter(([method]) => method === 'deleteConversation')
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
const remove = (id: string) => emit({ type: 'conversation_removed', id })

it('requires the method on the server even for an owner', async () => {
  await show('owner', methods.filter(m => m !== 'deleteConversation'))
  for (const name of ['planning', 'private', 'bot', 'retired']) expect(await menu(name)).toBeNull()
})

it('keeps the SQLite DM menu and confirmation and the open channel restriction', async () => {
  await start({ ...snapshot(), postgres: undefined })
  await act(async () => root.render(<><Sidebar /><Dialogs /></>))
  expect(await menu('planning')).toBeNull()
  const item = await menu('bot')
  expect(document.querySelector('.menu')?.textContent).toContain(L('ui.sidebar.dontKeepInTheWiki'))
  await click(item)
  expect(document.querySelector('.modal')?.textContent).toContain(L('ui.sidebar.messagesAndRoutinesOfThis', { agentName: 'bot' }))
  await click(confirm())
  expect(deletes()).toEqual([['deleteConversation', { id: 'dm' }]])
})

it('does not act on an old confirmation if the channel was removed elsewhere', async () => {
  await show('member')
  await click(await menu('private'))
  await act(async () => remove('private'))
  await click(confirm())
  expect(deletes()).toEqual([])
})

it.each(['owner', 'admin'] as const)('lets an %s delete an open channel, never another keeper’s channel or a human pair', async role => {
  await show(role)
  expect(await menu('Sam')).toBeNull()
  expect(await menu('theirs')).toBeNull()
  await click(await menu('planning'))
  expect(confirm()?.textContent).toBe(L('ui.sidebar.deleteName2', { name: room.name }))
  expect(document.querySelector('.modal')?.textContent).toContain(L('ui.sidebar.deleteChannelBody'))
  expect(deletes()).toEqual([])
  await click(confirm())
  expect(deletes()).toEqual([['deleteConversation', { id: 'room' }]])
})

it('lets a member delete only their own agent DMs and the closed channel they keep, with cancellation and refusal', async () => {
  await show('member')
  for (const name of ['planning', 'theirs', 'another']) expect(await menu(name)).toBeNull()
  await click(await menu('bot'))
  await click(document.querySelector('.modal__foot .btn--ghost'))
  expect(deletes()).toEqual([])
  await click(await menu('retired'))
  expect(document.querySelector('.modal')?.textContent).toContain(L('ui.sidebar.deleteDmBody', { agentName: 'retired' }))
  rpc.mockRejectedValueOnce(new Error('Still running'))
  await click(confirm())
  expect(store.getState().toasts.at(-1)?.text).toBe(`${L('ui.store.iCouldntDeleteTheConversation')} Still running`)
  expect(store.getState().conversations.some(c => c.id === 'old')).toBe(true)
  await click(await menu('private'))
  await click(confirm())
  expect(deletes()).toEqual([['deleteConversation', { id: 'old' }], ['deleteConversation', { id: 'private' }]])
})

it('removes previews, history, navigation and scoped dialogs while keeping other conversations intact', async () => {
  await start()
  store.navigate({ kind: 'conversation', id: 'room' })
  store.navigate({ kind: 'conversation', id: 'dm' })
  store.navigate({ kind: 'conversation', id: 'room' })
  store.openDialog({ kind: 'search', conversationId: 'room' })
  store.openThread('root')
  store.openPanel({ kind: 'artifact', id: file('room').id })
  store.widenPanel(true)
  store.openLightbox([{ url: 'photo', title: 'note', artifact: file('room') }], 0)
  const before = store.channelSummaryRevision(store.getState(), 'dm')
  remove('room')
  const s = store.getState()
  expect(s).toMatchObject({ view: { kind: 'conversation', id: 'private' }, panel: null, panelUnder: null, panelWide: false, lightbox: null, dialog: null })
  expect(s.messages.room).toBeUndefined()
  expect(s.history).toEqual({ dm: 10 })
  expect(s.artifacts).toEqual([file('dm')])
  expect(s.recents).not.toContain('room')
  expect([...s.navBack, ...s.navForward]).not.toContainEqual({ kind: 'conversation', id: 'room' })
  expect(store.channelSummaryRevision(s, 'dm')).toBe(before)
  emit({ type: 'message', message: message('room', 'late') })
  emit({ type: 'artifact', artifact: file('room') })
  store.navigate({ kind: 'conversation', id: 'room' })
  expect(store.getState().messages.room).toBeUndefined()
  expect(store.getState().artifacts).toEqual([file('dm')])
  expect(store.getState().view).toEqual(s.view)
  store.openLightbox([{ url: 'photo', title: 'other', artifact: file('dm') }], 0)
  remove('theirs')
  expect(store.getState().lightbox?.items[0]?.artifact?.id).toBe(file('dm').id)
})

it('lands on the inbox when no other active conversation remains', async () => {
  await start({ ...snapshot(), conversations: [room, { ...closed, archived: true }], messages: [], since: {} })
  store.navigate({ kind: 'conversation', id: 'room' })
  remove('room')
  expect(store.getState().view).toEqual({ kind: 'approvals' })
})

it('ignores older rows and threads across a removal and re-entry, while applying another channel’s reads', async () => {
  await start()
  const wait = deferred<void>()
  rpc.mockImplementation(async (method, params) => {
    if (method === 'inbox') return { approvals: [], questions: [] }
    if (method === 'olderMessages' || method === 'threadMessages') {
      await wait.promise
      return method === 'olderMessages'
        ? { messages: [message(params.conversationId!, 'older')], since: 2 }
        : [message(params.rootId!, 'thread')]
    }
  })
  const jobs = ['room', 'dm'].flatMap(id => [store.loadOlder(id), store.loadThread(id)])
  remove('room')
  emit({ type: 'conversation', conversation: room })
  wait.resolve()
  await Promise.all(jobs)
  const s = store.getState()
  expect(s.messages.room).toBeUndefined()
  expect(s.history).toEqual({ dm: 2 })
  expect(s.messages.dm?.map(m => m.id)).toEqual(expect.arrayContaining(['older', 'thread']))
  expect(s.artifacts).toEqual([file('dm')])
})

it('keeps the new session’s in-flight page, even as the previous session finishes a page and thread with the same ids', async () => {
  await start()
  const page = deferred<unknown>()
  const thread = deferred<unknown>()
  rpc.mockReturnValueOnce(page.promise).mockReturnValueOnce(thread.promise)
  const previous = [store.loadOlder('room'), store.loadOlder('room', 'target'), store.loadThread('root')]
  await start()
  const current = deferred<unknown>()
  rpc.mockReturnValueOnce(current.promise)
  const next = store.loadOlder('room')
  page.resolve({ messages: [message('room', 'stale')], since: 5 })
  thread.resolve([message('room', 'stale-thread')])
  await Promise.all(previous)
  expect(store.loadOlder('room')).toBe(next)
  expect(store.getState().history.room).toBe(10)
  current.resolve({ messages: [message('room', 'current')], since: 1 })
  await next
  expect(store.getState().messages.room?.map(m => m.id)).toEqual(['root', 'current'])
  expect(rpc.mock.calls.filter(([method]) => method === 'olderMessages')).toHaveLength(2)
})

it('withdraws scoped and global search hits when the conversation leaves, including delayed answers', async () => {
  vi.useFakeTimers()
  await start()
  const hit: MessageHit = { messageId: 'root', conversationId: 'room', author: 'Alex', where: '#planning', snippet: 'old text', at: 1 }
  const delayed = deferred<MessageHit[]>()
  rpc.mockResolvedValueOnce([hit]).mockReturnValueOnce(delayed.promise)
  function Results({ scope }: { scope?: string }) {
    return <div>{useFoundHits('old', scope).hits.map(h => h.label)}</div>
  }
  await act(async () => root.render(<><Results scope="room" /><Results /></>))
  await act(async () => { await vi.advanceTimersByTimeAsync(300) })
  expect(document.body.textContent).toContain('old text')
  await act(async () => remove('room'))
  expect(document.body.textContent).not.toContain('old text')
  await act(async () => delayed.resolve([hit]))
  expect(document.body.textContent).not.toContain('old text')
})
