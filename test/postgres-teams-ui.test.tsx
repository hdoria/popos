// Teams in People and roles: what each reader is offered, what is sent, and what a page does when someone else changes
// a team under it.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { AccessView, Permission } from '../src/shared/administration'
import { L } from '../src/shared/lang'
import type { Method, Params } from '../src/shared/rpc'
import type { EffectiveAccess, TeamView } from '../src/shared/teams'
import type { Person, PersonAccess } from '../src/shared/types'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

const picked = (agents: string[] = [], channels: string[] = []): PersonAccess => ({ mode: 'picked', sectors: [], agents, channels })
const reader: Person = { id: 'reader', name: 'Ari Fictícia', role: 'owner', about: '' }
const noa: Person = { id: 'noa', name: 'Noa Fictício', role: 'member', about: '', access: picked([], ['general']) }
const lia: Person = { id: 'lia', name: 'Lia Fictícia', role: 'member', about: '', access: picked() }
const eva: Person = { id: 'eva', name: 'Eva Fictícia', role: 'member', about: '' }
const state = {
  people: [] as Person[], settings: {}, invitesRev: 0, coreDown: false,
  agents: [{ id: 'proposals', name: 'Propostas', archived: false }, { id: 'stock', name: 'Estoque', archived: false }, { id: 'gone', name: 'Oculto', archived: true }],
  conversations: [{ id: 'general', kind: 'channel', name: 'geral' }, { id: 'deals', kind: 'channel', name: 'negocios' }, { id: 'closed', kind: 'channel', name: 'fechado', people: [] }]
}
const sales: TeamView = { id: 'sales', name: 'Vendas', people: [{ id: 'noa', manager: false }], agents: ['proposals'], channels: ['general', 'deals'], right: 'edit', createdAt: 0, updatedAt: 0 }
let list: TeamView[] = []
let permissions: Permission[] = []
const teams = vi.fn(async () => list)
const effective: EffectiveAccess = {
  personId: 'noa',
  agents: [{ id: 'proposals', origins: [{ from: 'team', id: 'sales', name: 'Vendas' }] }],
  channels: [{ id: 'general', origins: [{ from: 'direct' }, { from: 'team', id: 'sales', name: 'Vendas' }] }]
}
const effectiveAccess = vi.fn(async (_p: Params<'effectiveAccess'>) => effective)
const change = vi.fn(async (_method: Method, _params: unknown): Promise<unknown> => undefined)
const toast = vi.fn()
const confirmDialog = vi.fn(async (_o: { title: string; body?: string; danger?: boolean }) => true)
vi.mock('../src/renderer/src/rpc', () => ({
  call: (method: Method, params: unknown) => {
    const me = state.people[0]!
    if (method === 'myAccess') return Promise.resolve({ id: me.id, role: me.role, permissions, roles: [] } satisfies AccessView)
    if (method === 'peopleAndRoles') return Promise.resolve({ people: state.people.map((p) => ({ id: p.id, role: p.role, name: p.name, permissions: [] })), roles: [], members: [] })
    if (method === 'teams') return teams()
    if (method === 'effectiveAccess') return effectiveAccess(params as Params<'effectiveAccess'>)
    return change(method, params)
  }
}))
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: typeof state) => unknown) => select(state),
  youPerson: () => state.people[0], initials: () => '', roleLabel: (role: string) => role, inviteLink: () => '', openDialog: vi.fn(), toast: (text: string) => toast(text)
}))
vi.mock('../src/renderer/src/brand', () => ({ productName: () => 'Produto' }))
vi.mock('../src/renderer/src/components/Dialogs', () => ({ confirmDialog: (o: { title: string }) => confirmDialog(o) }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: (e: Error) => e.message }))
vi.mock('../src/renderer/src/components/InviteFlow', () => ({ inviteDates: () => '' }))
vi.mock('../src/renderer/src/components/ui', () => ({ Icon: () => null, MeAvatar: () => null }))
vi.mock('../src/renderer/src/components/Pages', () => ({
  Page: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  Card: ({ title, action, children }: { title: string; action: ReactNode; children: ReactNode }) => <section data-card={title}>{action}{children}</section>
}))

const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { setServed } = await import('../src/renderer/src/served')
const TEAMS: Method[] = ['teams', 'effectiveAccess', 'saveTeam', 'deleteTeam', 'setTeamPeople', 'setTeamManagers', 'setTeamGrants']
let root: ReturnType<typeof createRoot>
const draw = async (methods = TEAMS): Promise<void> => {
  setServed({ postgres: { methods: ['myAccess', 'peopleAndRoles', 'setPersonAccess', ...methods] } })
  await act(async () => root.render(<PeopleRolesPage />))
}
// The 'people' event: a new roster, and the teams as the server has them by then.
const heard = async (next: TeamView[]): Promise<void> => {
  list = next
  state.people = [...state.people]
  await draw()
}
const card = () => document.querySelector(`[data-card="${L('ui.teams.title')}"]`)
const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role=dialog]')]
const dialog = () => dialogs().at(-1)
const own = (b: Element): string => [...b.childNodes].filter((n) => !(n as Element).classList?.contains('sr-only')).map((n) => n.textContent).join('').trim()
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll('button')].filter((b) => own(b) === label).at(-1)
const click = async (label: string, within?: ParentNode): Promise<void> => {
  const target = button(label, within)
  if (!target) throw Error(`no button ${label}`)
  await act(async () => target.click())
}
const manage = () => click(L('ui.teams.manage'), card()!)
const grants = () => act(async () => document.querySelector<HTMLElement>('[data-tab=grants]')!.click())
const toggle = async (name: string): Promise<void> => {
  const input = [...dialog()!.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find((c) => c.closest('label')!.textContent!.startsWith(name))!
  await act(async () => { input.checked = !input.checked; input.click() })
}

beforeEach(() => {
  vi.clearAllMocks()
  state.people = [reader, noa, lia, eva]
  state.coreDown = false
  permissions = ['manage_members', 'manage_roles', 'manage_agents']
  list = [sales]
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('shows and asks nothing on a server without teams', async () => {
  await draw([])
  expect(card()).toBeNull()
  expect(teams).not.toHaveBeenCalled()
  expect(document.querySelector('.teams__link')).toBeNull()
  expect(document.body.textContent).not.toContain(L('shared.access.seesEverything'))
  await click(L('ui.people.editAccess'))
  expect(document.querySelector('.teams__adds')).toBeNull()
  expect(effectiveAccess).not.toHaveBeenCalled()
})

it('offers creating to an administrator with no team, and nothing to a member without one', async () => {
  list = []
  await draw()
  expect(card()!.textContent).toContain(L('ui.teams.empty'))
  expect(button(L('ui.teams.newTeam'))).toBeDefined()
  state.people = [{ ...reader, role: 'member' }, noa]
  permissions = []
  await draw()
  expect(card()).toBeNull()
})

it('says the list failed to load and tries again', async () => {
  teams.mockRejectedValueOnce(new Error('internal details'))
  await draw()
  expect(card()!.querySelector('[role=alert]')!.textContent).toContain(L('ui.peopleRoles.couldntLoad'))
  expect(card()!.textContent).not.toContain('internal details')
  await click(L('ui.peopleRoles.tryAgain'))
  expect(card()!.textContent).toContain('Vendas')
})

it('adds the ticked people and says who already sees everything', async () => {
  await draw()
  await manage()
  await click(L('ui.teams.addPeople'))
  const rows = [...dialog()!.querySelectorAll('.teams__pick')].map((r) => r.textContent!)
  expect(rows).toHaveLength(2)
  expect(rows.find((r) => r.startsWith(eva.name))).toContain(L('ui.teams.alreadySeesAll'))
  expect(rows.find((r) => r.startsWith(lia.name))).not.toContain(L('ui.teams.alreadySeesAll'))
  expect(dialog()!.textContent).toContain(L('ui.teams.pickedOnly'))
  await toggle(lia.name)
  await click(L('ui.teams.addN', { n: 1 }))
  expect(change).toHaveBeenCalledExactlyOnceWith('setTeamPeople', { id: 'sales', add: ['lia'], remove: [] })
})

it('sends only what was ticked, over what another administrator changed meanwhile', async () => {
  await draw()
  await manage()
  await grants()
  expect(dialog()!.textContent).not.toMatch(/Oculto|fechado/)
  await toggle('Estoque')
  await toggle('#geral')
  await heard([{ ...sales, agents: [], channels: ['general'] }])
  await click(L('ui.people.save'))
  expect(change).toHaveBeenCalledExactlyOnceWith('setTeamGrants', { id: 'sales', addAgents: ['stock'], removeAgents: [], addChannels: [], removeChannels: ['general'] })
})

it('has nothing left to send when the other administrator made the same change', async () => {
  await draw()
  await manage()
  await grants()
  await toggle('Estoque')
  await heard([{ ...sales, agents: ['proposals', 'stock'] }])
  expect(button(L('ui.people.save'), dialog())).toBeUndefined()
})

it('chooses a manager and shows a refusal in the server’s words', async () => {
  await draw()
  await manage()
  change.mockRejectedValueOnce(new Error('Não pode'))
  await click(L('ui.teams.makeManager'), dialog())
  expect(change).toHaveBeenCalledExactlyOnceWith('setTeamManagers', { id: 'sales', add: ['noa'], remove: [] })
  expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe('Não pode')
  expect(teams).toHaveBeenCalledTimes(2)
})

it('says what a person loses before taking them out, and does nothing when it is canceled', async () => {
  await draw()
  await manage()
  confirmDialog.mockResolvedValueOnce(false)
  await click(L('ui.teams.takeOut'), dialog())
  expect(confirmDialog.mock.calls[0]![0].body).toBe(L('ui.teams.removeLoses', { name: noa.name, items: '#negocios, Propostas', more: 0 }))
  expect(change).not.toHaveBeenCalled()
  await click(L('ui.teams.takeOut'), dialog())
  expect(change).toHaveBeenCalledExactlyOnceWith('setTeamPeople', { id: 'sales', add: [], remove: ['noa'] })
})

it('counts who loses what before deleting, and closes the team without calling it a surprise', async () => {
  await draw()
  await manage()
  await click(L('ui.teams.deleteTeam'), dialog())
  expect(dialog()!.textContent).toContain(L('ui.teams.deleteImpact', { n: 1 }))
  expect(dialog()!.textContent).toContain('#negocios')
  expect(dialog()!.textContent).not.toContain('#geral')
  change.mockImplementationOnce(async () => { list = [] })
  await click(L('ui.teams.deleteTeam'), dialog())
  expect(change).toHaveBeenCalledExactlyOnceWith('deleteTeam', { id: 'sales' })
  expect(dialogs()).toEqual([])
  expect(toast.mock.calls).toEqual([[L('ui.teams.teamDeleted', { team: 'Vendas' })]])
})

it('closes the window and says why when the team is deleted elsewhere', async () => {
  await draw()
  await manage()
  await heard([])
  expect(dialogs()).toEqual([])
  expect(toast).toHaveBeenCalledExactlyOnceWith(L('ui.teams.teamIsGone'))
})

it('still says so when it is a team the person left before and can read', async () => {
  state.people = [{ ...reader, role: 'member' }, noa]
  permissions = ['manage_members']
  list = [{ ...sales, right: 'people', people: [{ id: 'reader', manager: true }, { id: 'noa', manager: false }] }]
  await draw()
  await manage()
  change.mockImplementationOnce(async () => { list = [{ ...sales, right: 'read', people: [{ id: 'noa', manager: false }] }] })
  await click(L('ui.teams.leave'), dialog())
  expect(dialogs()).toEqual([])
  await click(L('ui.teams.view'), card()!)
  toast.mockClear()
  await heard([])
  expect(dialogs()).toEqual([])
  expect(toast).toHaveBeenCalledExactlyOnceWith(L('ui.teams.teamIsGone'))
})

it('separates what a pending change adds from what it takes, one of each included', () => {
  expect([[1, 1], [2, 1], [1, 0], [0, 1]].map(([add, remove]) => L('ui.teams.pending', { add: add!, remove: remove! }).includes(', '))).toEqual([true, true, false, false])
})

it('blocks changes while the server is away', async () => {
  state.coreDown = true
  await draw()
  expect(button(L('ui.teams.newTeam'))!.disabled).toBe(true)
  await manage()
  expect(dialog()!.textContent).toContain(L('ui.teams.offline'))
  for (const label of [L('ui.teams.addPeople'), L('ui.teams.takeOut'), L('ui.teams.makeManager'), L('ui.teams.deleteTeam')]) expect(button(label, dialog())!.disabled, label).toBe(true)
})

it('gives a manager people to move and a way out, and no control over the rest', async () => {
  state.people = [{ ...reader, role: 'member' }, ...[noa, lia, eva].map(({ access: _, ...p }) => p)]
  permissions = []
  list = [{ ...sales, right: 'people', people: [{ id: 'reader', manager: true }, { id: 'noa', manager: false }, { id: 'lia', manager: true }] }]
  await draw()
  expect(button(L('ui.teams.newTeam'))).toBeUndefined()
  await manage()
  const row = (name: string) => dialog()!.querySelector(`[data-team-person="${name}"]`)!
  for (const label of [L('ui.teams.makeManager'), L('ui.teams.stopManaging'), L('ui.teams.rename'), L('ui.teams.deleteTeam')]) expect(button(label), label).toBeUndefined()
  expect(button(L('ui.teams.takeOut'), row(noa.name))).toBeDefined()
  expect(button(L('ui.teams.takeOut'), row(lia.name))).toBeUndefined()
  expect(dialog()!.textContent).not.toContain(L('ui.teams.alreadySeesAll'))
  await grants()
  expect(dialog()!.querySelectorAll('input')).toHaveLength(0)
  await act(async () => document.querySelector<HTMLElement>('[data-tab=people]')!.click())
  change.mockImplementationOnce(async () => { list = [] })
  await click(L('ui.teams.leave'), row(reader.name))
  expect(change).toHaveBeenCalledExactlyOnceWith('setTeamPeople', { id: 'sales', add: [], remove: ['reader'] })
  expect(toast.mock.calls).toEqual([[L('ui.teams.youLeft', { team: 'Vendas' })]])
  expect(card()).toBeNull()
})

it('shows teams read-only to whoever manages members', async () => {
  state.people = [{ ...reader, role: 'member' }, noa]
  permissions = ['manage_members']
  list = [{ ...sales, right: 'read' }]
  await draw()
  await click(L('ui.teams.view'), card()!)
  expect(dialog()!.textContent).toContain(noa.name)
  expect([...dialog()!.querySelectorAll('.people-roles__actions button, .teams__foot button')]).toEqual([])
})

it('counts teams in the people list and says where each part comes from', async () => {
  state.people = [reader, { ...noa, sees: picked(['proposals'], ['general', 'deals']) }]
  await draw()
  const row = document.querySelector(`[data-person="${noa.name}"]`)!
  const link = row.querySelector<HTMLElement>('.teams__link')!
  expect(link.textContent).toMatch(/1.*2/)
  await act(async () => link.click())
  expect(effectiveAccess).toHaveBeenCalledExactlyOnceWith({ personId: 'noa' })
  expect([...dialog()!.querySelectorAll('.teams__grants li')].map((li) => [...li.querySelectorAll('span')].map((s) => s.textContent))).toEqual([
    ['Propostas', 'Vendas', 'Vendas'],
    ['#geral', `${L('ui.teams.direct')}Vendas`, L('ui.teams.direct'), 'Vendas']
  ])
})

it('shows what teams add beside the direct selection and never saves it there', async () => {
  state.people = [reader, { ...noa, sees: picked(['proposals'], ['general', 'deals']) }]
  await draw()
  await click(L('ui.people.editAccess'))
  expect(document.querySelector('.teams__adds')!.textContent).toContain('Propostas')
  await toggle('Estoque')
  await click(L('ui.people.save'), dialog())
  expect(change).toHaveBeenCalledExactlyOnceWith('setPersonAccess', { id: 'noa', wasAccess: noa.access, access: picked(['stock'], ['general']) })
})
