// Who reads a closed channel, in the browser: leaving it and handing it on show only where the server answers them
// (src/renderer/src/served.ts), so a PostgreSQL server that doesn't serve them yet offers neither, and one that does
// offers both, with the keeper picking who looks after it next. The store is mocked; the people are made up.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

let state: Record<string, unknown>
const left = vi.fn((..._: unknown[]) => Promise.resolve())
const passed = vi.fn((..._: unknown[]) => Promise.resolve())
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: unknown) => unknown) => select(state),
  agentById: () => undefined,
  canEditChannel: (s: { you: string }, c: { createdBy?: string }) => c.createdBy === s.you,
  keepsChannel: (s: { you: string }, c: { createdBy?: string }) => c.createdBy === s.you,
  leaveChannel: (...a: unknown[]) => left(...a),
  passChannel: (...a: unknown[]) => passed(...a),
  setChannelPeople: vi.fn(() => Promise.resolve()),
  initials: (n: string) => n.slice(0, 1),
  roleLabel: () => '',
  navigate: vi.fn(),
  completoStart: () => ({ kind: 'home' }),
  openDialog: vi.fn(),
  getState: () => state
}))
vi.mock('../src/renderer/src/components/Modal', () => ({ Modal: ({ title, children }: { title: string; children: ReactNode }) => <div data-title={title}>{children}</div> }))
vi.mock('../src/renderer/src/components/ui', () => ({ AgentAvatar: () => null, Icon: () => null, MeAvatar: () => null }))
vi.mock('../src/renderer/src/components/WorkspaceManager', () => ({ WorkspaceManager: () => null }))
vi.mock('../src/renderer/src/components/LoginTerminal', () => ({ LoginHost: () => null }))
vi.mock('../src/renderer/src/components/Feedback', () => ({ FeedbackDialog: () => null }))
const { createRoot } = await import('react-dom/client')
const { Dialogs } = await import('../src/renderer/src/components/Dialogs')
const { setServed } = await import('../src/renderer/src/served')
let root: ReturnType<typeof createRoot>

const people = [
  { id: 'ana', name: 'Ana Ficticia', role: 'member', about: '' },
  { id: 'bia', name: 'Bia Ficticia', role: 'member', about: '' },
  { id: 'caio', name: 'Caio Ficticio', role: 'member', about: '' }
]
const board = { id: 'board', kind: 'channel', name: 'conselho', members: [], createdBy: 'ana', people: [{ id: 'ana', since: 0 }, { id: 'bia', since: 0 }, { id: 'caio', since: 0 }] }
const alone = { id: 'alone', kind: 'channel', name: 'notas', members: [], createdBy: 'ana', people: [{ id: 'ana', since: 0 }] }

beforeEach(() => {
  left.mockClear()
  passed.mockClear()
  state = { conversations: [board, alone], dialog: null, people, you: 'ana' }
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})
const show = async (id: string, you = 'ana'): Promise<string> => {
  state.you = you
  state.dialog = { kind: 'channel-people', id }
  await act(async () => root.render(<Dialogs />))
  return document.getElementById('root')!.innerHTML
}
const click = async (el: Element): Promise<void> => act(async () => void el.dispatchEvent(new window.Event('click', { bubbles: true })))
const button = (text: string): Element | undefined => [...document.querySelectorAll('button')].find((b) => b.textContent?.includes(text))
const served = (...more: string[]): void => setServed({ postgres: { methods: ['snapshot', 'setChannelPeople', ...more] } } as never)

it('offers neither leaving nor handing on where the server answers neither', async () => {
  served()
  const html = await show('board')
  expect(button('Sair do canal')).toBeUndefined()
  expect(button('Passar pra')).toBeUndefined()
  expect(html).not.toContain('<select')
})

it("lets the keeper hand it to whoever they pick and stay, or leave naming them", async () => {
  served('leaveChannel', 'passChannel', 'restoreChannel')
  await show('board')
  expect(button('Passar pra Bia Ficticia')).toBeDefined()
  await click(button('Passar pra')!)
  expect(passed).toHaveBeenCalledWith('board', 'bia')
  await show('board')
  await click(button('Sair do canal')!)
  expect(left).toHaveBeenCalledWith('board', 'bia')
})

it('lets someone else in it leave, with nothing to pick and nothing to hand on', async () => {
  served('leaveChannel', 'passChannel')
  const html = await show('board', 'bia')
  expect(html).not.toContain('<select')
  expect(button('Passar pra')).toBeUndefined()
  await click(button('Sair do canal')!)
  expect(left).toHaveBeenCalledWith('board', undefined)
})

it('says that its only person sets it aside', async () => {
  served('leaveChannel', 'passChannel')
  const html = await show('alone')
  expect(html).toContain('Só você está aqui')
  expect(button('Passar pra')).toBeUndefined()
  await click(button('Guardar o canal')!)
  expect(left).toHaveBeenCalledWith('alone', undefined)
})

it('lets someone who does not look after it leave even when they see no one else in it', async () => {
  served('leaveChannel', 'passChannel')
  state.conversations = [{ ...alone, id: 'waiting', people: [{ id: 'bia', since: 0 }] }]
  const html = await show('waiting', 'bia')
  expect(html).not.toContain('Só você está aqui')
  expect(button('Guardar o canal')).toBeUndefined()
  await click(button('Sair do canal')!)
  expect(left).toHaveBeenCalledWith('waiting', undefined)
})
