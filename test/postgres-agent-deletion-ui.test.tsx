// The archived row, its window, DM and event reducer share the server's snapshot and updates.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { toAgent } from '../src/shared/agents'
import { L } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Conversation, Message, Person } from '../src/shared/types'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(document, { oninput: null })
Object.defineProperties(window.HTMLElement.prototype, {
  offsetWidth: { configurable: true, get: () => 240 },
  offsetHeight: { configurable: true, get: () => 180 }
})
Object.assign(window, { innerWidth: 1200, innerHeight: 800, tucano: { onNavigate() {}, viewing() {} } })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: clearTimeout
})

const agent = toAgent({ id: 'desk', name: 'Desk', handle: 'desk', instructions: '', wiki: 'none', archived: true, createdAt: 1, updatedAt: 2 }, true)
const other = { ...agent, id: 'other', name: 'Notes', handle: 'notes', archived: false }
const deleted = { ...agent, deleted: true as const, handle: '' }
const dm: Conversation = { id: 'dm', name: agent.id, kind: 'dm', members: [agent.id], owner: 'me' }
const room: Conversation = { id: 'room', name: 'planning', kind: 'channel', members: [agent.id, other.id] }
const reply: Message = { id: 'reply', conversationId: dm.id, author: { kind: 'agent', id: agent.id }, at: 5, text: 'The old answer' }
const methods: Method[] = ['createAgent', 'updateAgent', 'archiveAgent', 'deleteAgent', 'openDm', 'markRead']
let emit: (event: CoreEvent) => void
const rpc = vi.fn<(method: string, params: unknown) => Promise<unknown>>()
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: (method: string, params: unknown) => rpc(method, params)
}))
vi.mock('../src/renderer/src/components/Workspaces', () => ({ WorkspaceMenu: () => null, SidebarFoot: () => null }))
vi.mock('../src/renderer/src/components/Update', () => ({ UpdateNote: () => null }))
vi.mock('../src/renderer/src/components/Feedback', () => ({ SurveyLine: () => null }))
const { createRoot } = await import('react-dom/client')
const { AgentCardLayer } = await import('../src/renderer/src/components/AgentCard')
const { Sidebar } = await import('../src/renderer/src/components/Sidebar')
const { ConversationView } = await import('../src/renderer/src/components/Conversation')
const { Dialogs, confirmDialog } = await import('../src/renderer/src/components/Dialogs')
const store = await import('../src/renderer/src/store')

let root: Root
beforeEach(() => {
  root = createRoot(document.getElementById('root')!)
  rpc.mockReset().mockResolvedValue(undefined)
  store.openDialog(null)
})
afterEach(async () => {
  await act(async () => root.unmount())
})

async function show(role: Person['role'], served = methods) {
  rpc.mockResolvedValueOnce({
    you: 'me', people: [{ id: 'me', name: 'Alex', role, about: '' }],
    agents: [agent, other], messages: [reply], conversations: [dm, room],
    settings: { language: 'en', theme: 'system' }, connectors: [], approvals: [], memories: [],
    artifacts: [], computers: [], browsers: [], routines: [], skills: [],
    postgres: { methods: served, agents: { manage: true, service: 'available' } }
  })
  await store.start()
  await act(async () => root.render(<><Sidebar /><ConversationView id={dm.id} /><AgentCardLayer /><Dialogs /></>))
}
const button = (key: string) => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === L(key))
const click = (el: HTMLElement) => act(async () => el.click())
const editArchived = () => click(document.querySelector<HTMLButtonElement>('.agent-row.is-archived .agent-row__gear')!)
const askArchive = async (): Promise<void> => { await act(async () => { store.openDialog({ kind: 'agent-archive', agentId: other.id }) }) }
const confirm = () => document.querySelector<HTMLButtonElement>('.modal__foot .btn--danger')!
const writes = () => rpc.mock.calls.filter(([method]) => method === 'deleteAgent' || method === 'archiveAgent')
const retire = () => emit({ type: 'agent', agent: deleted })
const type = (value: string) => act(async () => {
  const input = document.querySelector<HTMLInputElement>('.modal input')!
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
})

it.each(['owner', 'admin'] as const)('requires the archived name from an %s and keeps a refusal visible for retry', async role => {
  await show(role)
  await editArchived()
  await click(button('ui.dialogs.deleteForGood')!)
  expect(document.querySelector('.modal__head')?.textContent).toContain(L('ui.postgresAgents.deleteTitle', { name: agent.name }))
  expect(document.querySelector('.modal')?.textContent).toContain(L('ui.postgresAgents.deleteBody'))
  expect(confirm().textContent).toBe(L('ui.postgresAgents.deleteConfirm'))
  expect(confirm().disabled).toBe(true)
  await type(other.name)
  expect(confirm().disabled).toBe(true)
  await type(agent.name)
  expect(confirm().disabled).toBe(false)
  expect(writes()).toEqual([])
  rpc.mockRejectedValueOnce(new Error('Please try again'))
  await click(confirm())
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('Please try again')
  expect(store.agentById(store.getState(), agent.id)?.deleted).toBeFalsy()
  await act(async () => { confirm().click(); confirm().click() })
  expect(writes()).toEqual([['deleteAgent', { id: agent.id }], ['deleteAgent', { id: agent.id }]])
  expect(store.getState().dialog).toBeNull()
})

it.each(['owner', 'member'] as const)('keeps restore available but requires both admin rights and a served delete method (%s)', async role => {
  await show(role, role === 'owner' ? methods.filter(m => m !== 'deleteAgent') : methods)
  await editArchived()
  expect(button('ui.dialogs.deleteForGood')).toBeUndefined()
  await click(button('ui.dialogs.reactivate')!)
  expect(writes()).toEqual([['archiveAgent', { id: agent.id, archived: false }]])
})

it('never offers deletion on an active agent and allows cancelling a typed confirmation', async () => {
  await show('admin')
  await click(document.querySelector<HTMLButtonElement>('.agent-row:not(.is-archived) .agent-row__gear')!)
  expect(store.getState().view).toStrictEqual({ kind: 'agent', id: other.id })
  expect(store.getState().dialog).toBeNull()
  await askArchive()
  expect(document.querySelector('.modal')?.textContent).toContain(L('ui.pages.archiveName2', { name: other.name }))
  expect(button('ui.dialogs.deleteForGood')).toBeUndefined()
  await click(button('ui.dialogs.cancel')!)
  await editArchived()
  await click(button('ui.dialogs.deleteForGood')!)
  await type(agent.name)
  await click(button('ui.dialogs.cancel')!)
  expect(writes()).toEqual([])
  expect(store.getState().dialog).toBeNull()
})

it('closes a pending confirmation on deletion elsewhere, keeping the author and DM but dropping only the channel pin', async () => {
  await show('owner')
  await editArchived()
  await click(button('ui.dialogs.deleteForGood')!)
  await act(async () => retire())
  await act(async () => emit({ type: 'agent', agent: { ...agent, archived: false } }))
  expect(store.getState().dialog).toBeNull()
  expect(store.getState().conversations).toEqual([dm, { ...room, members: [other.id] }])
  expect(document.querySelector('.agent-row.is-deleted .nav-item__label')?.textContent).toBe(agent.name)
  expect(document.querySelector('.agent-row.is-deleted .agent-row__gear')).toBeNull()
  expect(document.querySelector('.topbar__name h1')?.textContent).toBe(agent.name)
  expect(document.querySelector('button.topbar__name, .topbar__actions .icon-btn')).toBeNull()
  expect(document.querySelector('.msg__author.is-deleted')?.textContent).toBe(agent.name)
  expect(document.querySelector('.msg')?.textContent).toContain(reply.text)
  expect(document.querySelector('.composer-off')?.textContent).toBe(L('ui.conversation.nameWasDeletedTheConversation', { name: agent.name }))
  await act(async () => { document.querySelector('.agent-row.is-deleted')!.dispatchEvent(Object.assign(new window.Event('contextmenu', { bubbles: true }), { clientX: 70, clientY: 180 })) })
  expect(document.querySelector('.menu')?.textContent).toContain(L('ui.sidebar.markAsRead'))
  expect(button('ui.sidebar.reactivate')).toBeUndefined()
  expect(writes()).toEqual([])
})

it('withdraws an open profile card as soon as the agent is deleted', async () => {
  await show('admin')
  await click(document.querySelector<HTMLButtonElement>('button.topbar__name')!)
  expect(button('ui.agentCard.viewFullProfile')).toBeDefined()
  await act(async () => retire())
  expect(document.querySelector('.agent-card')).toBeNull()
})

it('withdraws the confirmation when an admin becomes a member who can still manage agents', async () => {
  await show('admin')
  await editArchived()
  await click(button('ui.dialogs.deleteForGood')!)
  await type(agent.name)
  await act(async () => emit({ type: 'people', people: [{ id: 'me', name: 'Alex', role: 'member', about: '' }] }))
  expect(store.getState().dialog).toBeNull()
  expect(writes()).toEqual([])
})

it('leaves the next window open if the delete response arrives after the event', async () => {
  await show('owner')
  await editArchived()
  await click(button('ui.dialogs.deleteForGood')!)
  await type(agent.name)
  let finish!: () => void
  rpc.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  await click(confirm())
  await act(async () => retire())
  await askArchive()
  await act(async () => finish())
  expect(store.getState().dialog).toEqual({ kind: 'agent-archive', agentId: other.id })
  expect(writes()).toEqual([['deleteAgent', { id: agent.id }]])
})

it('uses up the Enter that confirms, so it never reaches the button that gets the focus back', async () => {
  await show('owner')
  let answer: boolean | undefined
  await act(async () => void confirmDialog({ title: 'Delete', confirm: 'Delete', danger: true, typeToConfirm: agent.name }).then(ok => { answer = ok }))
  const enter = async (): Promise<boolean> => {
    const e = Object.assign(new window.Event('keydown', { bubbles: true, cancelable: true }), { key: 'Enter' })
    await act(async () => void document.querySelector('.modal input')!.dispatchEvent(e))
    return e.defaultPrevented
  }
  expect([await enter(), answer]).toEqual([false, undefined])
  // linkedom gives an input without a `type` none, and React hears no typing in it.
  document.querySelector('.modal input')!.setAttribute('type', 'text')
  await type(agent.name)
  expect([await enter(), answer]).toEqual([true, true])
  expect(document.querySelector('.modal')).toBeNull()
})
