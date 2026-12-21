// Voluntary departure from People and roles, including the real confirmation modal.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AccessView } from '../src/shared/administration'
import { L, setLang } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

const me = { id: 'me', name: 'Nilo Fictício', role: 'member' }
const access: AccessView = { id: me.id, role: 'member', permissions: [], roles: [] }
const state = { people: [me], settings: {}, invitesRev: 0 }
const myAccess = vi.fn(async () => access)
const leave = vi.fn(async (..._params: unknown[]): Promise<void> => {})
vi.mock('../src/renderer/src/rpc', () => ({
  call: (method: Method, ...params: unknown[]) => {
    if (method === 'myAccess') return myAccess()
    if (method === 'peopleAndRoles') return Promise.resolve({ people: state.people, roles: [], members: [] })
    if (method === 'leave') return leave(...params)
    throw Error(method)
  }
}))
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: typeof state) => unknown) => select(state),
  youPerson: () => me,
  initials: () => '',
  roleLabel: (role: string) => role
}))
vi.mock('../src/renderer/src/brand', () => ({ productName: () => 'Produto' }))
vi.mock('../src/renderer/src/components/Dialogs', () => ({ confirmDialog: vi.fn() }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: vi.fn() }))
vi.mock('../src/renderer/src/components/InviteFlow', () => ({ inviteDates: vi.fn() }))
vi.mock('../src/renderer/src/components/ui', () => ({ Icon: () => null, MeAvatar: () => null }))
vi.mock('../src/renderer/src/components/Pages', () => ({
  Page: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  Card: ({ action, children }: { action?: ReactNode; children: ReactNode }) => <section>{action}{children}</section>
}))

const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { setServed } = await import('../src/renderer/src/served')
let root: ReturnType<typeof createRoot>
const draw = async (...methods: Method[]): Promise<void> => {
  setServed({ postgres: { methods: ['myAccess', 'peopleAndRoles', ...methods] } })
  await act(async () => root.render(<PeopleRolesPage />))
}
const dialog = () => document.querySelector('[role=dialog]')
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label)
const click = (label: string) => act(async () => button(label)!.click())

beforeEach(() => {
  vi.resetAllMocks()
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
  setLang('pt')
})

it.each(['member', 'admin'] as const)('lets a %s cancel or explicitly leave without sending a person id', async (role) => {
  myAccess.mockResolvedValueOnce({ ...access, role })
  await draw()
  expect(button(L('ui.personExit.leave'))).toBeUndefined()
  await draw('leave')
  await click(L('ui.personExit.leave'))
  expect(dialog()!.getAttribute('aria-label')).toBe(L('ui.personExit.leaveTitle'))
  expect(dialog()!.textContent).toContain(L('ui.personExit.leaveBody'))
  expect(dialog()!.textContent).toContain(L('ui.personExit.deleted'))
  expect(dialog()!.textContent).toContain(L('ui.personExit.retained'))
  await click(L('ui.dialogs.cancel'))
  expect(dialog()).toBeNull()
  expect(leave).not.toHaveBeenCalled()
  await click(L('ui.personExit.leave'))
  await click(L('ui.personExit.leaveConfirm'))
  expect(leave).toHaveBeenCalledExactlyOnceWith()
  expect(button(L('ui.personExit.leave'))!.disabled).toBe(true)
})

it('hides the action and closes a pending confirmation when access changes to owner', async () => {
  await draw('leave')
  await click(L('ui.personExit.leave'))
  myAccess.mockResolvedValueOnce({ ...access, role: 'owner' })
  state.people = [me]
  await draw('leave')
  expect(dialog()).toBeNull()
  expect(button(L('ui.personExit.leave'))).toBeUndefined()
  expect(leave).not.toHaveBeenCalled()
})

it('reports a refusal without details and waits for another explicit confirmation', async () => {
  setLang('en')
  leave.mockRejectedValueOnce(new Error('internal details'))
  await draw('leave')
  await click('Leave the team')
  await click('Leave and delete my data')
  expect(document.querySelector('[role=alert]')!.textContent).toBe(L('ui.personExit.leaveFailed'))
  expect(document.body.textContent).not.toContain('internal details')
  expect(leave).toHaveBeenCalledTimes(1)
  await click(L('ui.dialogs.cancel'))
  expect(button(L('ui.personExit.leave'))!.disabled).toBe(false)
})
