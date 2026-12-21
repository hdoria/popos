// Channel settings through the renderer and its real store, up to the RPC boundary.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import type { CoreEvent } from '../src/shared/rpc'
import type { Conversation, Person } from '../src/shared/types'
import type { Dialog } from '../src/renderer/src/store'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(document, { oninput: null })
Object.assign(window, { innerWidth: 1200, innerHeight: 800, tucano: { onNavigate() {}, viewing() {} } })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: clearTimeout
})
let emit: (event: CoreEvent) => void
const rpc = vi.fn(async (method: string, _params: unknown): Promise<unknown> => method === 'createChannel' ? 'new' : undefined)
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: (method: string, params: unknown) => rpc(method, params)
}))
vi.mock('../src/renderer/src/components/Workspaces', () => ({ WorkspaceMenu: () => null, SidebarFoot: () => null }))
vi.mock('../src/renderer/src/components/Update', () => ({ UpdateNote: () => null }))
vi.mock('../src/renderer/src/components/Feedback', () => ({ SurveyLine: () => null }))
const { createRoot } = await import('react-dom/client')
const store = await import('../src/renderer/src/store')
const saved = vi.spyOn(store, 'saveChannel')
const { Dialogs } = await import('../src/renderer/src/components/Dialogs')
const { Sidebar } = await import('../src/renderer/src/components/Sidebar')
const { ConversationView } = await import('../src/renderer/src/components/Conversation')
const { setServed } = await import('../src/renderer/src/served')
let root: ReturnType<typeof createRoot>

const ana: Person = { id: 'ana', name: 'Ana', role: 'member', about: '' }
const bia: Person = { id: 'bia', name: 'Bia', role: 'owner', about: '' }
const channel: Conversation = { id: 'ch', kind: 'channel', name: 'vendas', members: [], createdBy: 'ana', topic: 'Metas do trimestre' }
const labeled = { ...channel, label: 'Comissão de vendas' }
const pair = { id: 'par', kind: 'channel', name: 'pair:ana:bia', members: [], pair: true, people: [{ id: 'ana', since: 0 }, { id: 'bia', since: 0 }] }
beforeAll(async () => {
  rpc.mockResolvedValueOnce({
    you: 'ana', people: [ana], agents: [], messages: [], conversations: [channel, pair],
    settings: { language: 'pt', theme: 'system' }, connectors: [], approvals: [], memories: [],
    artifacts: [], computers: [], browsers: [], routines: [], skills: [], postgres: { methods: ['snapshot'] }
  })
  await store.start()
})
beforeEach(() => {
  setServed({ postgres: { methods: ['snapshot', 'createChannel', 'renameChannel', 'setTopic', 'setThreads', 'openPair'] } })
  store.openDialog(null)
  emit({ type: 'people', people: [ana] })
  emit({ type: 'conversation', conversation: channel })
  saved.mockClear()
  rpc.mockClear()
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})
const show = async (dialog: Dialog): Promise<string> => {
  store.openDialog(dialog)
  await act(async () => root.render(<Dialogs />))
  return document.getElementById('root')!.innerHTML
}
const open = (id: string): Promise<string> => show({ kind: 'settings', id })
const click = async (el: Element): Promise<void> => act(async () => void el.dispatchEvent(new window.Event('click', { bubbles: true })))
const button = (text: string): Element => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!
const radios = (html: string): number => html.match(/role="radio"/g)?.length ?? 0
const type = (input: HTMLInputElement, value: string) => act(async () => {
  if (!input.type) input.type = 'text'
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, value)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const labelField = () => document.querySelector<HTMLInputElement>('input[aria-label="Rótulo (opcional)"]')!
const nameField = () => document.querySelector<HTMLInputElement>('.modal input')!
const writes = () => rpc.mock.calls.filter(([method]) => ['createChannel', 'renameChannel', 'setTopic', 'setThreads'].includes(method))

it('shows the name, topic and where agents answer on PostgreSQL to whoever edits it alone', async () => {
  const html = await open('ch')
  expect(html).toContain('Configurações de #vendas')
  expect(html).toContain('value="vendas"')
  expect(html).not.toMatch(/readonly/i)
  expect(html).toContain('Tema')
  expect(html).toContain('Metas do trimestre')
  expect(html).toContain('Onde os agentes respondem')
  expect(radios(html)).toBe(2)
})

it('says where agents answer, with no choice, once there is a team', async () => {
  emit({ type: 'people', people: [ana, bia] })
  const html = await open('ch')
  expect(html).toContain('Onde os agentes respondem')
  expect(radios(html)).toBe(0)
})

it('tells whoever may not edit it who does, with the name read-only and nothing about threads', async () => {
  emit({ type: 'conversation', conversation: { ...labeled, createdBy: 'bia' } })
  const html = await open('ch')
  expect(html).toMatch(/readonly/i)
  expect(labelField().value).toBe(labeled.label)
  expect(labelField().hasAttribute('readOnly')).toBe(true)
  expect(html).toContain('quem muda é quem criou o canal ou um admin')
  expect(html).not.toContain('Onde os agentes respondem')
})

it('opens no settings for a conversation between two people', async () => {
  expect(await open('par')).toBe('')
})

it('keeps an agent DM free of channel labels', async () => {
  emit({ type: 'conversation', conversation: { id: 'dm', kind: 'dm', name: 'desk', members: ['desk'], owner: 'ana' } })
  expect(await open('dm')).toContain('Onde os agentes respondem')
  expect(labelField()).toBeNull()
})

it('hands the whole edit to saveChannel, threads with name and topic', async () => {
  await open('ch')
  await click(button('Em threads'))
  await click(button('Salvar'))
  expect(saved).toHaveBeenCalledWith(channel, { name: 'vendas', topic: 'Metas do trimestre', threads: true })
})

it('sends nothing about threads where the server keeps no such choice', async () => {
  setServed({ postgres: { methods: ['snapshot', 'createChannel', 'renameChannel', 'setTopic', 'openPair'] } })
  const html = await open('ch')
  expect(html).not.toContain('Onde os agentes respondem')
  await click(button('Salvar'))
  expect(saved).toHaveBeenCalledWith(channel, { name: 'vendas', topic: 'Metas do trimestre' })
})

it('offers where agents answer as a channel is made, alone', async () => {
  const html = await show({ kind: 'new-channel' })
  expect(html).toContain('Quem lê')
  expect(radios(html)).toBe(2)
})

it('says where agents answer as a channel is made with a team, and makes it without threads', async () => {
  emit({ type: 'people', people: [ana, bia] })
  const html = await show({ kind: 'new-channel' })
  expect(html).toContain('Onde os agentes respondem')
  expect(radios(html)).toBe(0)
})

it('keeps the topic and the threads choice where they are served', async () => {
  setServed({})
  const html = await open('ch')
  expect(labelField()).toBeNull()
  expect(html).toContain('Tema')
  expect(html).toContain('Metas do trimestre')
  expect(html).toContain('Onde os agentes respondem')
})

it.each(['  Comissão de vendas  ', '  '])('creates a channel with an optional label %j', async label => {
  await show({ kind: 'new-channel' })
  expect(labelField().getAttribute('maxLength')).toBe('200')
  await type(nameField(), 'vendas')
  await type(labelField(), label)
  await click(button('Criar canal'))
  expect(writes()).toEqual([['createChannel', { name: 'vendas', ...(label.trim() ? { label: labeled.label } : {}) }]])
})

it.each([
  { field: 'name', value: 'sul', expected: ['renameChannel', { id: 'ch', name: 'sul' }] },
  { field: 'label', value: '', expected: ['renameChannel', { id: 'ch', name: 'vendas', label: '' }] },
  { field: 'topic', value: 'Novas metas', expected: ['setTopic', { id: 'ch', topic: 'Novas metas' }] }
])('edits just the $field without overwriting other fields', async ({ field, value, expected }) => {
  emit({ type: 'conversation', conversation: labeled })
  await open('ch')
  expect(labelField().value).toBe(labeled.label)
  const topic = [...document.querySelectorAll('input')].find(input => input.getAttribute('maxLength') === '500')!
  await type(field === 'label' ? labelField() : field === 'name' ? nameField() : topic, value)
  await click(button('Salvar'))
  expect(writes()).toEqual([expected])
})

it('edits the label and #name together in one rename', async () => {
  await open('ch')
  await type(nameField(), 'sul')
  await type(labelField(), '  Região Sul  ')
  await click(button('Salvar'))
  expect(writes()).toEqual([['renameChannel', { id: 'ch', name: 'sul', label: 'Região Sul' }]])
})

it('keeps a label received from another tab when saving an untouched form', async () => {
  await open('ch')
  await act(async () => emit({ type: 'conversation', conversation: labeled }))
  expect(labelField().value).toBe(labeled.label)
  await click(button('Salvar'))
  expect(writes()).toEqual([])
})

it('finds a channel by its label and by its #name', async () => {
  emit({ type: 'conversation', conversation: labeled })
  await show({ kind: 'search' })
  const input = document.querySelector<HTMLInputElement>('.search input')!
  for (const query of ['#vendas', 'Comissão']) {
    await type(input, query)
    expect(document.querySelector('.search__hit')?.textContent).toContain('#vendas · Comissão de vendas')
  }
})

it('shows both names for duplicate labels and updates to the plain #name when a label disappears', async () => {
  emit({ type: 'conversation', conversation: labeled })
  emit({ type: 'conversation', conversation: { ...labeled, id: 'other', name: 'sul' } })
  await act(async () => root.render(<><Sidebar /><ConversationView id="ch" /></>))
  const rows = [...document.querySelectorAll('.nav-item')].filter(row => row.querySelector('.nav-item__label')?.textContent === labeled.label)
  expect(rows.map(row => row.querySelector('small')?.textContent).sort()).toEqual(['#sul', '#vendas'])
  expect(document.querySelector('.topbar__name h1')?.textContent).toBe(labeled.label)
  expect(document.querySelector('.topbar__name small')?.textContent).toBe('#vendas')
  await act(async () => emit({ type: 'conversation', conversation: channel }))
  expect(document.querySelector('.topbar__name h1')?.textContent).toBe('vendas')
  expect(document.querySelector('.topbar__name small')).toBeNull()
})
