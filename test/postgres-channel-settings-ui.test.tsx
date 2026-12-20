// Channel names and topics use the existing editor on both clients. Pairs have no channel settings.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

let state: Record<string, unknown>
let editor = true
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: unknown) => unknown) => select(state),
  agentById: () => undefined,
  canEditChannel: () => editor,
  // One person here: on SQLite the threads choice would show to whoever edits.
  mentionsOnly: () => false,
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
  state = { conversations: [channel, pair], dialog: null, people: [], you: 'ana' }
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})
const open = async (id: string): Promise<string> => {
  state.dialog = { kind: 'settings', id }
  await act(async () => root.render(<Dialogs />))
  return document.getElementById('root')!.innerHTML
}
const onPostgres = (): void => setServed({ postgres: { methods: ['snapshot', 'createChannel', 'renameChannel', 'setTopic', 'openPair'] } })

it('shows the name and topic on PostgreSQL, editable by whoever may edit it', async () => {
  onPostgres()
  const html = await open('ch')
  expect(html).toContain('Configurações de #vendas')
  expect(html).toContain('value="vendas"')
  expect(html).not.toMatch(/readonly/i)
  expect(html).toContain('Tema')
  expect(html).toContain('Metas do trimestre')
  expect(html).not.toContain('Onde os agentes respondem')
})

it('tells whoever may not edit it who does, with the name read-only', async () => {
  onPostgres()
  editor = false
  const html = await open('ch')
  expect(html).toMatch(/readonly/i)
  expect(html).toContain('quem muda é quem criou o canal ou um admin')
})

it('opens no settings for a conversation between two people', async () => {
  onPostgres()
  expect(await open('par')).toBe('')
})

it('keeps the topic and the threads choice where they are served', async () => {
  const html = await open('ch')
  expect(html).toContain('Tema')
  expect(html).toContain('Metas do trimestre')
  expect(html).toContain('Onde os agentes respondem')
})
