// My devices on PostgreSQL's people page (docs/postgres-devices.md): the same list Settings shows on SQLite
// (MyDevices), offered only while the server answers both myDevices and removeDevice, marking the device this page is
// on, disconnecting another at once and this one only after a confirmation. Made-up people and devices.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

const DEVICES = [
  { id: `d_${'a'.repeat(43)}`, label: 'Notebook', createdAt: 1_000, seenAt: 2_000, current: true },
  { id: `d_${'b'.repeat(43)}`, label: 'iPhone', createdAt: 500 }
]
let state: { you: string; people: { id: string; name: string; role: string; about: string }[]; settings: Record<string, unknown>; invitesRev: number }
const myDevices = vi.fn(async () => DEVICES)
const removeDevice = vi.fn(async (_id: string) => undefined)
const confirmDialog = vi.fn(async () => true)
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: unknown) => unknown) => select(state),
  youPerson: (s: typeof state) => s.people.find((p) => p.id === s.you),
  myDevices: () => myDevices(),
  removeDevice: (id: string) => removeDevice(id),
  setMyTheme: vi.fn(),
  initials: () => '',
  inviteLink: () => '',
  openDialog: vi.fn(),
  roleLabel: (r: string) => r,
  toast: vi.fn()
}))
vi.mock('../src/renderer/src/rpc', () => ({ call: () => new Promise(() => undefined) }))
vi.mock('../src/renderer/src/brand', () => ({ productName: () => 'Produto' }))
vi.mock('../src/renderer/src/components/Dialogs', () => ({ confirmDialog: () => confirmDialog() }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: (e: unknown) => (e instanceof Error ? e.message : String(e)) }))
vi.mock('../src/renderer/src/components/InviteFlow', () => ({ inviteDates: () => '' }))
vi.mock('../src/renderer/src/components/Modal', () => ({ Modal: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock('../src/renderer/src/components/ui', () => ({ Icon: () => null, MeAvatar: () => null, ago: () => 'agora', time: () => '' }))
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

const card = (): Element | null => document.querySelector(`[data-card="${L('ui.leve.team.sharedDevices.yourDevices')}"]`)
const rows = (): Element[] => [...(card()?.querySelectorAll('.table__row') ?? [])]
const draw = async (): Promise<void> => act(async () => root.render(<PeopleRolesPage />))
const disconnect = async (row: Element): Promise<void> => act(async () => (row.querySelector('button') as unknown as HTMLButtonElement).click())

beforeEach(() => {
  myDevices.mockClear()
  removeDevice.mockClear()
  confirmDialog.mockClear()
  state = { you: 'ana', people: [{ id: 'ana', name: 'Ana Lima', role: 'member', about: '' }], settings: {}, invitesRev: 0 }
  setServed({ postgres: { methods: ['myAccess', 'peopleAndRoles', 'setMyTheme', 'myDevices', 'removeDevice'] } } as never)
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('lists my devices, marking the one this page is on', async () => {
  await draw()
  expect(myDevices).toHaveBeenCalled()
  expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('Notebook'), expect.stringContaining('iPhone')])
  expect(rows()[0]!.textContent).toContain(L('ui.people.thisOne'))
  expect(rows()[1]!.textContent).not.toContain(L('ui.people.thisOne'))
})

it('disconnects another device at once, and reads the list again', async () => {
  await draw()
  const before = myDevices.mock.calls.length
  await disconnect(rows()[1]!)
  expect(confirmDialog).not.toHaveBeenCalled()
  expect(removeDevice).toHaveBeenCalledWith(DEVICES[1]!.id)
  expect(myDevices.mock.calls.length).toBeGreaterThan(before)
})

it('asks before disconnecting the device this page is on', async () => {
  await draw()
  await disconnect(rows()[0]!)
  expect(confirmDialog).toHaveBeenCalledTimes(1)
  expect(removeDevice).toHaveBeenCalledWith(DEVICES[0]!.id)
})

it('is not offered where the server does not answer both methods', async () => {
  setServed({ postgres: { methods: ['myAccess', 'peopleAndRoles', 'setMyTheme', 'myDevices'] } } as never)
  await draw()
  expect(card()).toBeNull()
  expect(myDevices).not.toHaveBeenCalled()
})
