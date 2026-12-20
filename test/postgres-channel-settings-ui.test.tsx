// Channel names, topics and where agents answer use the existing editor on both clients. Pairs have no channel
// settings. Where agents answer follows threadsChoice (src/renderer/src/store.ts, held by
// test/channel-settings-store.test.ts): mocked here from the same two facts it reads, who edits and how many people.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

let state: Record<string, unknown>
let editor = true
let team = false
const saved = vi.fn((..._: unknown[]) => Promise.resolve())
const created = vi.fn((..._: unknown[]) => Promise.resolve())
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: unknown) => unknown) => select(state),
  agentById: () => undefined,
  canEditChannel: () => editor,
  threadsChoice: (_s: unknown, c?: { kind: string; pair?: boolean }) => (c && (c.kind !== 'channel' || c.pair || !editor) ? 'none' : team ? 'hint' : 'pick'),
  saveChannel: (...a: unknown[]) => saved(...a),
  createChannel: (...a: unknown[]) => created(...a),
  openDialog: vi.fn(),
  getState: () => state
}))
vi.mock('../src/renderer/src/components/Modal', () => ({ Modal: ({ title, children }: { title: string; children: ReactNode }) => <div data-title={title}>{children}</div> }))
vi.mock('../src/renderer/src/components/ui', () => ({ AgentAvatar: () => null, Icon: () => null }))
vi.mock('../src/renderer/src/components/WorkspaceManager', () => ({ WorkspaceManager: () => null }))
vi.mock('../src/renderer/src/components/LoginTerminal', () => ({ LoginHost: () => null }))
vi.mock('../src/renderer/src/components/Feedback', () => ({ FeedbackDialog: () => null }))
const { createRoot } = await import('react-dom/client')
const { Dialogs } = await import('../src/renderer/src/components/Dialogs')
const { setServed } = await import('../src/renderer/src/served')
let root: ReturnType<typeof createRoot>

const channel = { id: 'ch', kind: 'channel', name: 'vendas', members: [], createdBy: 'ana', topic: 'Metas do trimestre' }
const pair = { id: 'par', kind: 'channel', name: 'pair:ana:bia', members: [], pair: true, people: [{ id: 'ana', since: 0 }, { id: 'bia', since: 0 }] }
beforeEach(() => {
  editor = true
  team = false
  saved.mockClear()
  created.mockClear()
  state = { conversations: [channel, pair], dialog: null, people: [], you: 'ana' }
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})
const show = async (dialog: unknown): Promise<string> => {
  state.dialog = dialog
  await act(async () => root.render(<Dialogs />))
  return document.getElementById('root')!.innerHTML
}
const open = (id: string): Promise<string> => show({ kind: 'settings', id })
const click = async (el: Element): Promise<void> => act(async () => void el.dispatchEvent(new window.Event('click', { bubbles: true })))
const button = (text: string): Element => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text))!
const radios = (html: string): number => html.match(/role="radio"/g)?.length ?? 0
const onPostgres = (): void => setServed({ postgres: { methods: ['snapshot', 'createChannel', 'renameChannel', 'setTopic', 'setThreads', 'openPair'] } })

it('shows the name, topic and where agents answer on PostgreSQL to whoever edits it alone', async () => {
  onPostgres()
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
  onPostgres()
  team = true
  const html = await open('ch')
  expect(html).toContain('Onde os agentes respondem')
  expect(radios(html)).toBe(0)
})

it('tells whoever may not edit it who does, with the name read-only and nothing about threads', async () => {
  onPostgres()
  editor = false
  const html = await open('ch')
  expect(html).toMatch(/readonly/i)
  expect(html).toContain('quem muda é quem criou o canal ou um admin')
  expect(html).not.toContain('Onde os agentes respondem')
})

it('opens no settings for a conversation between two people', async () => {
  onPostgres()
  expect(await open('par')).toBe('')
})

it('hands the whole edit to saveChannel, threads with name and topic', async () => {
  onPostgres()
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
  onPostgres()
  const html = await show({ kind: 'new-channel' })
  expect(html).toContain('Quem lê')
  expect(radios(html)).toBe(2)
})

it('says where agents answer as a channel is made with a team, and makes it without threads', async () => {
  onPostgres()
  team = true
  const html = await show({ kind: 'new-channel' })
  expect(html).toContain('Onde os agentes respondem')
  expect(radios(html)).toBe(0)
})

it('keeps the topic and the threads choice where they are served', async () => {
  const html = await open('ch')
  expect(html).toContain('Tema')
  expect(html).toContain('Metas do trimestre')
  expect(html).toContain('Onde os agentes respondem')
})
