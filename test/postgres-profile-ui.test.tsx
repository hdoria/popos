// My own name and what I do on PostgreSQL's people page: the profile's form (MyNameForm, the same as the SQLite core's
// people page), shown only while the server answers setMyName, filled with what the server says of me, saving both
// together, and starting over when the server says something new. Made-up people.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

let state: { you: string; people: { id: string; name: string; role: string; about: string }[]; settings: Record<string, unknown>; invitesRev: number }
const setMyName = vi.fn(async (_name: string, _about?: string) => undefined)
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: unknown) => unknown) => select(state),
  youPerson: (s: typeof state) => s.people.find((p) => p.id === s.you),
  setMyName: (name: string, about?: string) => setMyName(name, about),
  setMyTheme: vi.fn(),
  initials: () => '',
  inviteLink: () => '',
  openDialog: vi.fn(),
  roleLabel: (r: string) => r,
  toast: vi.fn()
}))
// The page's own reads wait: only what it shows before they answer is looked at here.
vi.mock('../src/renderer/src/rpc', () => ({ call: () => new Promise(() => undefined) }))
vi.mock('../src/renderer/src/brand', () => ({ productName: () => 'Produto' }))
vi.mock('../src/renderer/src/components/Dialogs', () => ({ confirmDialog: vi.fn() }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: (e: unknown) => (e instanceof Error ? e.message : String(e)) }))
vi.mock('../src/renderer/src/components/InviteFlow', () => ({ inviteDates: () => '' }))
vi.mock('../src/renderer/src/components/Modal', () => ({ Modal: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock('../src/renderer/src/components/ui', () => ({ Icon: () => null, MeAvatar: () => null }))
vi.mock('../src/renderer/src/components/Pages', () => ({
  Page: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  Card: ({ title, children }: { title: string; children: ReactNode }) => <section data-card={title}>{children}</section>,
  Field: ({ label, children }: { label: string; children: ReactNode }) => <label data-field={label}>{children}</label>
}))
const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { setServed } = await import('../src/renderer/src/served')
const { L } = await import('../src/shared/lang')
let root: ReturnType<typeof createRoot>

const SERVED = ['myAccess', 'peopleAndRoles', 'setMyTheme', 'setMyName'] as const
const fields = (): HTMLInputElement[] => [...document.querySelectorAll(`[data-card="${L('ui.people.you2')}"] input`)] as unknown as HTMLInputElement[]
const saveButton = (): HTMLButtonElement => document.querySelector(`[data-card="${L('ui.people.you2')}"] button`) as unknown as HTMLButtonElement
const draw = async (): Promise<void> => act(async () => root.render(<PeopleRolesPage />))
// Typing into a field: its own change handler, as the other linkedom tests reach it (agent-autosave-ui.test.tsx).
const type = async (input: HTMLInputElement, value: string): Promise<void> =>
  act(async () => {
    const props = Object.entries(input).find(([k]) => k.startsWith('__reactProps'))![1] as { onChange: (e: unknown) => void }
    props.onChange({ target: { value } })
  })

beforeEach(() => {
  setMyName.mockClear()
  state = { you: 'ana', people: [{ id: 'ana', name: 'Ana Lima', role: 'member', about: 'Vendas' }, { id: 'bia', name: 'Bia Souza', role: 'owner', about: '' }], settings: {}, invitesRev: 0 }
  setServed({ postgres: { methods: [...SERVED] } } as never)
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('shows my name and what I do, with nothing to save until I change them', async () => {
  await draw()
  expect(fields().map((f) => f.value)).toEqual(['Ana Lima', 'Vendas'])
  expect(saveButton().disabled).toBe(true)
})

it('saves my name and what I do together, trimmed', async () => {
  await draw()
  const [name, about] = fields()
  await type(name!, '  Ana Clara  ')
  await type(about!, ' Vendas e contratos ')
  expect(saveButton().disabled).toBe(false)
  await act(async () => saveButton().click())
  expect(setMyName).toHaveBeenCalledWith('Ana Clara', 'Vendas e contratos')
})

it('starts over from what the server says of me when it changes', async () => {
  await draw()
  state = { ...state, people: [{ id: 'ana', name: 'Ana Clara', role: 'member', about: 'Contratos' }, ...state.people.slice(1)] }
  await draw()
  expect(fields().map((f) => f.value)).toEqual(['Ana Clara', 'Contratos'])
})

it('is not offered where the server does not answer setMyName', async () => {
  setServed({ postgres: { methods: ['myAccess', 'peopleAndRoles', 'setMyTheme'] } } as never)
  await draw()
  expect(fields()).toEqual([])
})
