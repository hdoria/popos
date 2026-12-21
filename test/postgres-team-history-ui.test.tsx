// Exercise the whole access check, including a demotion while a history page is still in flight.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ACTIVITY_PAGE_SIZE, AUDIT_KINDS, type AccessView } from '../src/shared/administration'
import { L } from '../src/shared/lang'
import type { Method, Params } from '../src/shared/rpc'
import type { ActivityEntry } from '../src/shared/types'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

const reader = { id: 'reader', name: 'Ira Fictícia', role: 'admin' }
const departed = { id: 'left', name: 'Noa Fictício', role: 'member', removedAt: 5_000 }
const entry = { id: 'row', at: 5_000, personId: reader.id, kind: 'person.removed', target: departed.id }
const access: AccessView = { id: reader.id, role: 'admin', permissions: ['manage_members'], roles: [] }
const state = { people: [reader], settings: {}, invitesRev: 0, agents: [] as string[] }
const myAccess = vi.fn(async () => access)
const removedPeople = vi.fn(async () => [departed])
const activity = vi.fn(async (_params: Params<'activity'>): Promise<ActivityEntry[]> => [entry])
vi.mock('../src/renderer/src/rpc', () => ({
  call: (method: Method, params: Params<'activity'>) => {
    if (method === 'myAccess') return myAccess()
    if (method === 'peopleAndRoles') return Promise.resolve({ people: state.people, roles: [], members: [] })
    if (method === 'removedPeople') return removedPeople()
    if (method === 'activity') return activity(params)
    throw Error(method)
  }
}))
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: typeof state) => unknown) => select(state),
  youPerson: () => reader,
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
  Card: ({ title, lead, children }: { title: string; lead: string; children: ReactNode }) => <section data-card={title}>{lead}{children}</section>
}))

const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { setServed } = await import('../src/renderer/src/served')
let root: ReturnType<typeof createRoot>
const draw = async (...history: Method[]): Promise<void> => {
  setServed({ postgres: { methods: ['myAccess', 'peopleAndRoles', ...history] } })
  await act(async () => root.render(<PeopleRolesPage />))
}
const open = (): Promise<void> => draw('activity', 'removedPeople')
const log = () => document.querySelector(`[data-card="${L('ui.people.activity')}"]`)
const departures = () => document.querySelector(`[data-card="${L('ui.leve.team.people.whoLeft')}"]`)
const rows = () => [...log()!.querySelectorAll('[role=listitem]')]
const older = () => act(async () => log()!.querySelector('button')!.click())
const filter = async (label: string, value: string): Promise<void> => {
  const select = log()!.querySelector(`select[aria-label="${label}"]`)!
  select.querySelector<HTMLOptionElement>(`option[value="${value}"]`)!.selected = true
  await act(async () => { select.dispatchEvent(new window.Event('change', { bubbles: true })) })
}

beforeEach(() => {
  vi.resetAllMocks()
  state.invitesRev = 0
  state.agents = []
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it.each(['owner', 'admin'] as const)('shows read-only dated departures and human activity for the %s', async (role) => {
  myAccess.mockResolvedValueOnce({ ...access, role })
  await open()
  expect(departures()!.textContent).toContain(L('ui.teamHistory.recent'))
  expect(departures()!.textContent).toContain(departed.name)
  expect(departures()!.textContent).toContain(departed.role)
  expect(departures()!.querySelector('time')!.getAttribute('dateTime')).toBe(new Date(departed.removedAt).toISOString())
  expect(departures()!.querySelector('button')).toBeNull()
  expect(rows()[0]!.textContent).toContain(`${reader.name} ${L('ui.people.removedNamed', { named: departed.name })}`)
})

it('does not ask unless both the base role and the permission allow it', async () => {
  myAccess.mockResolvedValueOnce({ ...access, role: 'member' }).mockResolvedValueOnce({ ...access, permissions: ['manage_roles'] })
  await open()
  state.people = [reader]
  await open()
  expect(myAccess).toHaveBeenCalledTimes(2)
  expect(removedPeople).not.toHaveBeenCalled()
  expect(activity).not.toHaveBeenCalled()
  expect(departures()).toBeNull()
  expect(log()).toBeNull()
})

it('requests only the sections the server offers, with an empty state for each', async () => {
  activity.mockResolvedValueOnce([])
  removedPeople.mockResolvedValueOnce([])
  await draw()
  expect(log()).toBeNull()
  expect(departures()).toBeNull()
  await draw('activity')
  expect(log()!.textContent).toContain(L('ui.people.nothingHereYet'))
  expect(removedPeople).not.toHaveBeenCalled()
  await draw('removedPeople')
  expect(departures()!.textContent).toContain(L('ui.people.nothingHereYet'))
  expect(log()).toBeNull()
  expect(activity).toHaveBeenCalledTimes(1)
})

it('keeps ids and arbitrary details out of the text, even for unknown events or missing names', async () => {
  activity.mockResolvedValueOnce([...AUDIT_KINDS, 'hidden.kind'].map((kind, i) => ({
    kind, id: String(i), at: 1, personId: 'hidden.actor', target: 'hidden.target', detail: { name: 'hidden.name', role: 'admin', to: 'member' }
  })))
  await open()
  expect(rows()).toHaveLength(AUDIT_KINDS.length + 1)
  expect(log()!.textContent).not.toMatch(/hidden|undefined|ui\.teamHistory/)
  expect(log()!.textContent).toContain(L('ui.people.someone2'))
  expect(log()!.textContent).toContain(L('ui.teamHistory.changedRoles', { who: L('ui.people.someone') }))
  expect(log()!.textContent).toContain(L('ui.teamHistory.renewed'))
})

it('paginates within the filters by time and id, then refreshes from the top on an invitation', async () => {
  await open()
  await filter(L('ui.people.person'), departed.id)
  const page = Array.from({ length: ACTIVITY_PAGE_SIZE }, (_, i) => ({ ...entry, personId: departed.id, id: String(i), kind: 'invite.revoked' }))
  activity.mockResolvedValueOnce(page).mockResolvedValueOnce([{ ...page[0]!, id: 'older' }])
  await filter(L('ui.people.kind'), 'invite')
  const params = { personId: departed.id, kind: 'invite' }
  expect(activity).toHaveBeenLastCalledWith(params)
  await older()
  expect(activity).toHaveBeenLastCalledWith({ ...params, before: entry.at, beforeId: page.at(-1)!.id })
  expect(rows()).toHaveLength(ACTIVITY_PAGE_SIZE + 1)
  expect(log()!.querySelector('button')).toBeNull()
  state.invitesRev++
  await open()
  expect(activity).toHaveBeenLastCalledWith(params)
  expect(rows()).toHaveLength(1)
})

it('hides old results immediately during an access check and ignores a late reply after demotion', async () => {
  await open()
  let finish!: (entries: ActivityEntry[]) => void
  activity.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
  await filter(L('ui.people.kind'), 'person')
  let decide!: (a: AccessView) => void
  myAccess.mockReturnValueOnce(new Promise((resolve) => { decide = resolve }))
  state.people = [reader]
  await open()
  expect(log()).toBeNull()
  expect(departures()).toBeNull()
  await act(async () => decide({ ...access, role: 'member' }))
  await act(async () => finish([entry]))
  expect(document.body.textContent).not.toContain(departed.name)
  expect(activity).toHaveBeenCalledTimes(2)
})

it('does not fall back to prior access if the server cannot confirm it', async () => {
  await open()
  myAccess.mockRejectedValueOnce(new Error('unavailable'))
  state.people = [reader]
  await open()
  expect(document.body.textContent).not.toContain(departed.name)
  expect(document.body.textContent).toContain(L('ui.peopleRoles.tryAgain'))
  expect(activity).toHaveBeenCalledTimes(1)
  expect(removedPeople).toHaveBeenCalledTimes(1)
})

it('ignores an old filter response and refreshes the current filter when agents change', async () => {
  await open()
  let finish!: (entries: ActivityEntry[]) => void
  activity.mockReturnValueOnce(new Promise((resolve) => { finish = resolve })).mockResolvedValueOnce([])
  await filter(L('ui.people.kind'), 'invite')
  expect(log()!.textContent).toContain(L('ui.account.loading'))
  await filter(L('ui.people.kind'), 'agent')
  await act(async () => finish([entry]))
  expect(rows()).toHaveLength(0)
  expect(log()!.textContent).toContain(L('ui.people.nothingHereYet'))
  state.agents = ['agent']
  await open()
  expect(activity).toHaveBeenCalledTimes(4)
  expect(activity).toHaveBeenLastCalledWith({ kind: 'agent' })
  expect(rows()).toHaveLength(1)
})

it('discards the history on refusal and retries without exposing the error', async () => {
  await open()
  activity.mockRejectedValueOnce(new Error('internal details'))
  await filter(L('ui.people.kind'), 'agent')
  expect(document.body.textContent).not.toContain(departed.name)
  expect(document.body.textContent).not.toContain('internal details')
  await act(async () => document.querySelector<HTMLButtonElement>('[role=alert] button')!.click())
  expect(rows()).toHaveLength(1)
  expect(removedPeople).toHaveBeenCalledTimes(2)
})
