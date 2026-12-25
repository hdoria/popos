// Teams in People and roles: what each reader is offered, what is sent, and what a page does when someone else changes
// a team under it.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AccessView, Permission, PersonAdmin } from '../src/shared/administration'
import { L } from '../src/shared/lang'
import type { Method, Params } from '../src/shared/rpc'
import type { EffectiveAccess, TeamLosses, TeamView } from '../src/shared/teams'
import type { Person, PersonAccess } from '../src/shared/types'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

// linkedom keeps no focus: what has it here, as in a browser. What is gone or disabled has none.
let focused: (HTMLElement & { disabled?: boolean }) | null = null
window.HTMLElement.prototype.focus = function (this: HTMLElement) { if (!(this as HTMLButtonElement).disabled) focused = this }
Object.defineProperty(document, 'activeElement', { configurable: true, get: () => (focused && document.body.contains(focused) && !focused.disabled ? focused : document.body) })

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
const lost: TeamLosses = { people: ['noa'], agents: [{ id: 'proposals', people: 1 }], channels: [{ id: 'deals', people: 1 }] }
const nothingLost: TeamLosses = { people: [], agents: [], channels: [] }
const teamLosses = vi.fn(async (_p: Params<'teamLosses'>) => lost)
const change = vi.fn(async (_method: Method, _params: unknown): Promise<unknown> => undefined)
// What peopleAndRoles waits for.
const personLists = vi.fn(async (): Promise<unknown> => undefined)
let suspended: PersonAdmin[] = []
let holds: Record<string, Permission[]> = {}
const toast = vi.fn()
const confirmDialog = vi.fn(async (_o: { title: string; body?: string; danger?: boolean }) => true)
vi.mock('../src/renderer/src/rpc', () => ({
  call: (method: Method, params: unknown) => {
    const me = state.people[0]!
    if (method === 'peopleAndRoles') return personLists().then(() => ({ access: { id: me.id, role: me.role, permissions, roles: [] } satisfies AccessView, people: state.people.map((p) => ({ id: p.id, role: p.role, name: p.name, permissions: holds[p.id] ?? [] })), suspended, roles: [], members: [] }))
    if (method === 'teams') return teams()
    if (method === 'effectiveAccess') return effectiveAccess(params as Params<'effectiveAccess'>)
    if (method === 'teamLosses') return teamLosses(params as Params<'teamLosses'>)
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
const { NoAnswer, Refused } = await import('../src/renderer/src/rpc-errors')
const TEAMS: Method[] = ['teams', 'teamLosses', 'effectiveAccess', 'saveTeam', 'deleteTeam', 'setTeamPeople', 'setTeamManagers', 'setTeamGrants']
let root: ReturnType<typeof createRoot>
const draw = async (methods = TEAMS): Promise<void> => {
  setServed({ postgres: { methods: ['peopleAndRoles', 'setPersonAccess', ...methods] } })
  await act(async () => root.render(<PeopleRolesPage />))
}
// The 'people' event: a new roster, and the teams as the server has them by then.
const heard = async (next: TeamView[]): Promise<void> => {
  list = next
  state.people = [...state.people]
  await draw()
}
const card = () => document.querySelector(`[data-card="${L('ui.teams.title')}"]`)
const invites = () => document.querySelector(`[data-card="${L('ui.peopleRoles.invites')}"]`)?.textContent
const accounts = () => document.querySelector(`[data-card="${L('ui.aiProviders.title')}"]`)?.textContent
const dialogs = () => [...document.querySelectorAll<HTMLElement>('[role=dialog]')]
const dialog = () => dialogs().at(-1)
const own = (b: Element): string => [...b.childNodes].filter((n) => !(n as Element).classList?.contains('sr-only')).map((n) => n.textContent).join('').trim()
const button = (label: string, within: ParentNode = document) => [...within.querySelectorAll('button')].filter((b) => own(b) === label).at(-1)
const click = async (label: string, within?: ParentNode): Promise<void> => {
  const target = button(label, within)
  if (!target) throw Error(`no button ${label}`)
  await act(async () => target.click())
}
const type = (text: string) => act(async () => {
  const input = [...dialog()!.querySelectorAll<HTMLInputElement>('input')].at(-1)!
  const props = Object.entries(input).find(([k]) => k.startsWith('__reactProps'))![1] as { onChange: (e: unknown) => void }
  props.onChange({ target: { value: text } })
})
const press = (key: string) => act(async () => {
  const e = new window.Event('keydown', { bubbles: true, cancelable: true })
  Object.assign(e, { key })
  window.dispatchEvent(e)
})
const focus = (): string => (focused && document.activeElement === focused ? focused.id || own(focused) : 'nothing')
// Clicking gives a button the focus.
const use = async (label: string, within?: ParentNode): Promise<void> => {
  button(label, within)?.focus()
  await click(label, within)
}
// An answer held back until the test lets it go.
const held = <T,>() => {
  let give!: (v: T) => void
  let fail!: (e: Error) => void
  const promise = new Promise<T>((a, b) => { give = a; fail = b })
  return { promise, give: (v: T) => act(async () => give(v)), fail: (e: Error) => act(async () => fail(e)) }
}
const away = () => new NoAnswer('sem resposta')
const manage = () => click(L('ui.teams.manage'), card()!)
const grants = () => act(async () => document.querySelector<HTMLElement>('[data-tab=grants]')!.click())
const toggle = async (name: string): Promise<void> => {
  const input = [...dialog()!.querySelectorAll<HTMLInputElement>('input[type=checkbox]')].find((c) => c.closest('label')!.textContent!.startsWith(name))!
  await act(async () => { input.checked = !input.checked; input.click() })
}

beforeEach(() => {
  vi.resetAllMocks()
  teams.mockImplementation(async () => list)
  effectiveAccess.mockImplementation(async () => effective)
  teamLosses.mockImplementation(async () => lost)
  change.mockImplementation(async () => undefined)
  confirmDialog.mockImplementation(async () => true)
  personLists.mockImplementation(async () => undefined)
  focused = null
  state.people = [reader, noa, lia, eva]
  state.coreDown = false
  permissions = ['manage_members', 'manage_roles', 'manage_agents']
  list = [sales]
  suspended = []
  holds = {}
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
  expect(teamLosses).toHaveBeenCalledExactlyOnceWith({ id: 'sales', agents: [], channels: ['general'] })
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
  expect(teamLosses).toHaveBeenCalledExactlyOnceWith({ id: 'sales', people: ['noa'] })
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
  expect(teamLosses).toHaveBeenCalledExactlyOnceWith({ id: 'sales' })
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

// ---------- the server away, as a browser sees it: nothing sets coreDown, calls just go unanswered ----------

it('keeps the window, what was ticked and the reason when the change and the read after it get no answer', async () => {
  await draw()
  await manage()
  await grants()
  await toggle('Estoque')
  change.mockRejectedValueOnce(away())
  teams.mockRejectedValueOnce(away())
  await click(L('ui.people.save'), dialog())
  expect(dialogs()).toHaveLength(1)
  expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe(L('ui.teams.noAnswer'))
  expect(dialog()!.textContent).toContain(L('ui.teams.stale'))
  expect(dialog()!.textContent).toContain(L('ui.teams.pending', { add: 1, remove: 0 }))
  expect(button(L('ui.people.save'), dialog())!.disabled).toBe(true)
  expect(focus()).toBe(L('ui.peopleRoles.tryAgain'))
  expect(card()!.querySelector('[data-team=Vendas]')).not.toBeNull()
  // The server is back: the same change goes out.
  await click(L('ui.peopleRoles.tryAgain'), dialog())
  expect(dialog()!.textContent).not.toContain(L('ui.teams.stale'))
  await click(L('ui.people.save'), dialog())
  expect(change).toHaveBeenLastCalledWith('setTeamGrants', { id: 'sales', addAgents: ['stock'], removeAgents: [], addChannels: [], removeChannels: [] })
})

it('keeps the window when the page’s own lists can’t be read again after a people event', async () => {
  await draw()
  await manage()
  await grants()
  await toggle('Estoque')
  personLists.mockRejectedValueOnce(away())
  teams.mockRejectedValueOnce(away())
  await heard([sales])
  expect(dialogs()).toHaveLength(1)
  expect(dialog()!.textContent).toContain(L('ui.teams.pending', { add: 1, remove: 0 }))
})

it('confirms nothing it could not check', async () => {
  await draw()
  await manage()
  teamLosses.mockRejectedValue(away())
  await use(L('ui.teams.takeOut'), dialog())
  expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe(L('ui.teams.lossUnknown'))
  expect(focus()).toBe(L('ui.teams.takeOut'))
  await grants()
  await toggle('#geral')
  await click(L('ui.people.save'), dialog())
  expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe(L('ui.teams.lossUnknown'))
  await click(L('ui.teams.discard'), dialog())
  await click(L('ui.teams.deleteTeam'), dialog())
  expect(dialog()!.textContent).toContain(L('ui.teams.lossUnknown'))
  expect(dialog()!.textContent).not.toContain(L('ui.teams.deleteImpact', { n: 0 }))
  expect(button(L('ui.teams.deleteTeam'), dialog())!.disabled).toBe(true)
  expect(confirmDialog).not.toHaveBeenCalled()
  expect(change).not.toHaveBeenCalled()
  teamLosses.mockResolvedValue(lost)
  await click(L('ui.peopleRoles.tryAgain'), dialog())
  expect(button(L('ui.teams.deleteTeam'), dialog())!.disabled).toBe(false)
})

it('takes no second click while a change is on its way', async () => {
  await draw()
  await manage()
  const answer = held<undefined>()
  change.mockImplementationOnce(() => answer.promise)
  await click(L('ui.teams.makeManager'), dialog())
  for (const label of [L('ui.teams.makeManager'), L('ui.teams.takeOut'), L('ui.teams.addPeople'), L('ui.teams.rename')]) expect(button(label, dialog())!.disabled, label).toBe(true)
  await answer.give(undefined)
  expect(button(L('ui.teams.makeManager'), dialog())!.disabled).toBe(false)
})

it('asks once when the button is pressed again while the losses are being read', async () => {
  await draw()
  await manage()
  const answer = held<TeamLosses>()
  teamLosses.mockImplementationOnce(() => answer.promise)
  await click(L('ui.teams.takeOut'), dialog())
  expect(button(L('ui.teams.takeOut'), dialog())!.disabled).toBe(true)
  await answer.give(lost)
  expect(confirmDialog).toHaveBeenCalledTimes(1)
})

it('creates one team however many times Enter is pressed', async () => {
  await draw()
  const answer = held<TeamView>()
  change.mockImplementation(() => answer.promise)
  await click(L('ui.teams.newTeam'))
  await type('Financeiro')
  const enter = () => act(async () => {
    const props = Object.entries(dialog()!.querySelector('input')!).find(([k]) => k.startsWith('__reactProps'))![1] as { onKeyDown: (e: unknown) => void }
    props.onKeyDown({ key: 'Enter' })
  })
  await enter()
  await enter()
  expect(change).toHaveBeenCalledTimes(1)
  expect(button(L('ui.teams.create'), dialog())!.disabled).toBe(true)
})

it('reads the losses again after a deletion that failed', async () => {
  await draw()
  await manage()
  await click(L('ui.teams.deleteTeam'), dialog())
  const answer = held<undefined>()
  change.mockImplementationOnce(() => answer.promise)
  await click(L('ui.teams.deleteTeam'), dialog())
  expect(button(L('ui.teams.deleteTeam'), dialog())!.disabled).toBe(true)
  teamLosses.mockResolvedValue({ people: ['noa', 'lia'], agents: [{ id: 'stock', people: 2 }], channels: [] })
  await heard([sales])
  await answer.fail(away())
  expect(dialog()!.textContent).toContain(L('ui.teams.noAnswer'))
  expect(dialog()!.textContent).toContain(L('ui.teams.deleteImpact', { n: 2 }))
  expect(dialog()!.textContent).toContain('Estoque')
})

// ---------- reads out of order ----------

// The news of a change can arrive before its answer.
it('announces nothing when the list without the team it deleted arrives before the answer', async () => {
  await draw()
  await manage()
  await click(L('ui.teams.deleteTeam'), dialog())
  const answer = held<undefined>()
  change.mockImplementationOnce(() => answer.promise)
  await click(L('ui.teams.deleteTeam'), dialog())
  await heard([])
  expect(dialogs()).toEqual([])
  await answer.give(undefined)
  expect(toast.mock.calls).toEqual([[L('ui.teams.teamDeleted', { team: 'Vendas' })]])
})

it('announces nothing when the list without the team the manager left arrives before the answer', async () => {
  state.people = [{ ...reader, role: 'member' }, noa]
  permissions = []
  list = [{ ...sales, right: 'people', people: [{ id: 'reader', manager: true }, { id: 'noa', manager: false }] }]
  await draw()
  await manage()
  const answer = held<undefined>()
  change.mockImplementationOnce(() => answer.promise)
  await click(L('ui.teams.leave'), dialog())
  await heard([])
  await answer.give(undefined)
  expect(dialogs()).toEqual([])
  expect(toast.mock.calls).toEqual([[L('ui.teams.youLeft', { team: 'Vendas' })]])
})

it('drops an older list that arrives after a newer one', async () => {
  const [older, newer] = [held<TeamView[]>(), held<TeamView[]>()]
  teams.mockImplementationOnce(() => older.promise).mockImplementationOnce(() => newer.promise)
  await draw()
  await heard([])
  await newer.give([{ ...sales, name: 'Nova' }])
  await older.give([{ ...sales, name: 'Antiga' }])
  expect(card()!.querySelector('[data-team=Nova]')).not.toBeNull()
  expect(card()!.querySelector('[data-team=Antiga]')).toBeNull()
})

it('keeps a new team’s window open when a list from before it arrives', async () => {
  await draw()
  const older = held<TeamView[]>()
  teams.mockImplementationOnce(() => older.promise)
  await heard([sales])
  await click(L('ui.teams.newTeam'))
  await type('Financeiro')
  const made: TeamView = { ...sales, id: 'made', name: 'Financeiro', people: [], agents: [], channels: [] }
  change.mockImplementationOnce(async () => {
    list = [made, sales]
    return made
  })
  await click(L('ui.teams.create'))
  await older.give([sales])
  expect(dialog()!.getAttribute('aria-label')).toBe('Financeiro')
  expect(toast).not.toHaveBeenCalled()
})

// ---------- names ----------

it('renames again after an answer was lost, and closes when the name was saved after all', async () => {
  await draw()
  await manage()
  await click(L('ui.teams.rename'), dialog())
  await type('Comercial')
  change.mockImplementationOnce(async () => {
    list = [{ ...sales, name: 'Comercial' }]
    throw away()
  })
  teams.mockRejectedValueOnce(away())
  await click(L('ui.people.save'), dialog())
  expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe(L('ui.teams.noAnswer'))
  await type('Comercial Sul')
  await heard(list)
  await click(L('ui.people.save'), dialog())
  expect(change).toHaveBeenLastCalledWith('saveTeam', { id: 'sales', wasName: 'Comercial', name: 'Comercial Sul' })
  await click(L('ui.teams.rename'), dialogs()[0])
  await type('Comercial  Norte')
  change.mockImplementationOnce(async () => {
    list = [{ ...sales, name: 'Comercial Norte' }]
    throw away()
  })
  await click(L('ui.people.save'), dialog())
  expect(dialogs()).toHaveLength(1)
})

it('still sends the name it opened on when someone else renamed the team', async () => {
  await draw()
  await manage()
  await click(L('ui.teams.rename'), dialog())
  await type('Comercial')
  await heard([{ ...sales, name: 'Outra' }])
  await click(L('ui.people.save'), dialog())
  expect(change).toHaveBeenLastCalledWith('saveTeam', { id: 'sales', wasName: 'Vendas', name: 'Comercial' })
})

// ---------- what is said before something is taken away ----------

it('says who loses what before a grant goes, and saves only when confirmed', async () => {
  await draw()
  await manage()
  await grants()
  await toggle('Propostas')
  await toggle('#negocios')
  confirmDialog.mockResolvedValueOnce(false)
  await use(L('ui.people.save'), dialog())
  expect(teamLosses).toHaveBeenCalledExactlyOnceWith({ id: 'sales', agents: ['proposals'], channels: ['deals'] })
  const one = L('ui.peopleRoles.holders', { n: 1 })
  expect(confirmDialog.mock.calls[0]![0]).toMatchObject({
    danger: true,
    body: `${L('ui.teams.grantsLose', { n: 1, names: noa.name, more: 0 })}\n\n${L('ui.teams.grantsLost', { items: `#negocios (${one}), Propostas (${one})`, more: 0 })}`
  })
  expect(change).not.toHaveBeenCalled()
  expect(focus()).toBe(L('ui.people.save'))
  await click(L('ui.people.save'), dialog())
  expect(change).toHaveBeenCalledExactlyOnceWith('setTeamGrants', { id: 'sales', addAgents: [], removeAgents: ['proposals'], addChannels: [], removeChannels: ['deals'] })
})

it('asks nothing when no one loses anything, and not even the server when it only adds', async () => {
  await draw()
  await manage()
  await grants()
  await toggle('Estoque')
  await click(L('ui.people.save'), dialog())
  expect(teamLosses).not.toHaveBeenCalled()
  teamLosses.mockResolvedValueOnce(nothingLost)
  await toggle('#geral')
  await click(L('ui.people.save'), dialog())
  expect(teamLosses).toHaveBeenCalledOnce()
  expect(confirmDialog).not.toHaveBeenCalled()
  expect(change).toHaveBeenCalledTimes(2)
})

it('says that taking a manager out ends their managing too', async () => {
  const boss: Person = { id: 'boss', name: 'Rui Fictício', role: 'admin', about: '' }
  state.people = [reader, noa, lia, eva, boss]
  list = [{ ...sales, people: [{ id: 'noa', manager: true }, { id: 'eva', manager: false }, { id: 'boss', manager: false }] }]
  await draw()
  await manage()
  const row = (name: string) => dialog()!.querySelector(`[data-team-person="${name}"]`)!
  await click(L('ui.teams.takeOut'), row(noa.name))
  expect(confirmDialog.mock.calls[0]![0].body).toContain(L('ui.teams.removeEndsManaging', { name: noa.name }))
  teamLosses.mockResolvedValueOnce(nothingLost)
  await click(L('ui.teams.takeOut'), row(eva.name))
  expect(confirmDialog.mock.calls[1]![0]).toMatchObject({ body: L('ui.teams.removeLosesNothing', { name: eva.name }), danger: false })
  // Whoever runs the installation sees every team's board, in it or not.
  teamLosses.mockResolvedValueOnce(nothingLost)
  await click(L('ui.teams.takeOut'), row(boss.name))
  expect(confirmDialog.mock.calls[2]![0]).toMatchObject({ body: L('ui.teams.removeKeepsAll', { name: boss.name }), danger: false })
})

it('tells a manager who leaves what they lose, or that they lose nothing', async () => {
  state.people = [{ ...reader, role: 'member' }, noa]
  permissions = []
  list = [{ ...sales, right: 'people', people: [{ id: 'reader', manager: true }] }]
  await draw()
  await manage()
  confirmDialog.mockResolvedValue(false)
  await click(L('ui.teams.leave'), dialog())
  expect(effectiveAccess).toHaveBeenLastCalledWith({ personId: 'reader' })
  expect(confirmDialog.mock.calls[0]![0].body).toBe(L('ui.teams.leaveLoses', { items: 'Propostas', more: 0 }))
  effectiveAccess.mockResolvedValueOnce({ personId: 'reader', agents: [{ id: 'proposals', origins: [{ from: 'all' }, { from: 'team', id: 'sales', name: 'Vendas' }] }], channels: [] })
  await click(L('ui.teams.leave'), dialog())
  expect(confirmDialog.mock.calls[1]![0]).toMatchObject({ body: L('ui.teams.leaveLosesNothing'), danger: false })
  expect(teamLosses).not.toHaveBeenCalled()
})

it('explains a manager’s limits only for the refusal they cause', async () => {
  state.people = [{ ...reader, role: 'member' }, noa]
  permissions = []
  list = [{ ...sales, right: 'people', people: [{ id: 'reader', manager: true }, { id: 'noa', manager: false }] }]
  await draw()
  await manage()
  const alert = () => dialog()!.querySelector('[role=alert]')!.textContent
  for (const [error, text] of [[new Refused('Não pode.', 'not-allowed'), `Não pode. ${L('ui.teams.managerLimits')}`], [new Refused('Sumiu.', 'not-found'), 'Sumiu.'], [away(), L('ui.teams.noAnswer')], [new Error('Falhou.'), 'Falhou.']] as const) {
    change.mockRejectedValueOnce(error)
    await click(L('ui.teams.takeOut'), dialog())
    expect(alert()).toBe(text)
  }
})

// ---------- the focus ----------

it('gives the focus back to a sensible place after each action', async () => {
  await draw()
  await use(L('ui.teams.manage'), card()!)
  await use(L('ui.teams.addPeople'), dialog())
  await use(L('ui.invite.cancel'), dialog())
  expect(focus(), 'cancel adding').toBe(L('ui.teams.addPeople'))
  await use(L('ui.teams.addPeople'), dialog())
  await toggle(lia.name)
  await use(L('ui.teams.addN', { n: 1 }), dialog())
  expect(focus(), 'added').toBe(L('ui.teams.addPeople'))
  change.mockImplementationOnce(async () => { list = [{ ...sales, people: [{ id: 'noa', manager: true }] }] })
  await use(L('ui.teams.makeManager'), dialog())
  expect(focus(), 'made a manager').toBe(L('ui.teams.stopManaging'))
  confirmDialog.mockResolvedValueOnce(false)
  await use(L('ui.teams.takeOut'), dialog())
  expect(focus(), 'canceled a removal').toBe(L('ui.teams.takeOut'))
  await use(L('ui.teams.rename'), dialog())
  await use(L('ui.invite.cancel'), dialog())
  expect(focus(), 'canceled a name').toBe(L('ui.teams.rename'))
  await use(L('ui.teams.rename'), dialog())
  await type('Comercial')
  await use(L('ui.people.save'), dialog())
  expect(focus(), 'renamed').toBe(L('ui.teams.rename'))
  await use(L('ui.teams.deleteTeam'), dialog())
  await use(L('ui.invite.cancel'), dialog())
  expect(focus(), 'canceled a deletion').toBe(L('ui.teams.deleteTeam'))
  await use(L('ui.teams.takeOut'), dialog())
  expect(focus(), 'taken out').toBe('team-panel')
  await grants()
  await toggle('Estoque')
  await use(L('ui.teams.discard'), dialog())
  expect(focus(), 'discarded').toBe('team-panel')
  await toggle('Estoque')
  await use(L('ui.people.save'), dialog())
  expect(focus(), 'saved').toBe('team-panel')
  change.mockImplementationOnce(async () => { list = [] })
  await use(L('ui.teams.deleteTeam'), dialog())
  await use(L('ui.teams.deleteTeam'), dialog())
  expect(focus(), 'deleted').toBe(L('ui.teams.newTeam'))
})

it('gives the focus back when a window whose own field took it closes', async () => {
  await draw()
  await use(L('ui.teams.newTeam'))
  expect(focus()).toBe('')
  await press('Escape')
  expect(dialogs()).toEqual([])
  expect(focus()).toBe(L('ui.teams.newTeam'))
  // Something else took it meanwhile: it stays there.
  await use(L('ui.teams.newTeam'))
  const other = button(L('ui.teams.manage'), card()!)!
  other.focus()
  await press('Escape')
  expect(focus()).toBe(own(other))
})

it('keeps what someone sees open, and its link in place, while the people are read again', async () => {
  state.people = [reader, { ...noa, sees: picked(['proposals'], ['general', 'deals']) }]
  await draw()
  const link = () => document.querySelector<HTMLElement>(`[data-person="${noa.name}"] .teams__link`)
  await act(async () => link()!.click())
  const before = link()
  const next = held<undefined>()
  personLists.mockImplementationOnce(() => next.promise)
  await heard(list)
  expect(link()).toBe(before)
  expect(dialogs()).toHaveLength(1)
  await next.give(undefined)
  expect(link()).toBe(before)
  expect(dialogs()).toHaveLength(1)
  // Someone demoted loses it at once, before anything is read.
  personLists.mockImplementationOnce(() => new Promise(() => undefined))
  state.people = [{ ...reader, role: 'member' }, ...state.people.slice(1)]
  await draw()
  expect(link()?.textContent ?? '').not.toMatch(/1.*2/)
})

const SUSPENSION: Method[] = ['suspendPerson', 'reactivatePerson']
const iris: PersonAdmin = { id: 'iris', name: 'Iris Fictícia', role: 'member', roles: [], permissions: [] }

it('shows nothing of suspensions on a server that does not serve both methods', async () => {
  suspended = [iris]
  for (const methods of [[], ['suspendPerson'], ['reactivatePerson']] as Method[][]) {
    await draw(methods)
    expect(button(L('ui.suspension.suspend'))).toBeUndefined()
    expect(document.body.textContent).not.toContain(iris.name)
  }
})

it('offers suspending only where the server would allow it, and says what stops and what stays before it', async () => {
  const boss: Person = { id: 'boss', name: 'Rui Fictício', role: 'admin', about: '' }
  const keeper: Person = { ...lia, id: 'keeper', name: 'Zoe Fictícia' }
  holds = { boss: ['manage_members'], keeper: ['manage_members'] }
  suspended = [iris, { ...iris, id: 'leader', name: 'Teo Fictício', role: 'admin', permissions: ['manage_members'] }]
  const offered = (label: string): string[] => state.people.map((p) => p.name).concat(suspended.map((p) => p.name)).filter((name) => {
    const row = document.querySelector(`[data-person="${name}"], [data-suspended="${name}"]`)
    return row && button(label, row)
  })
  state.people = [reader, boss, keeper, noa]
  await draw(SUSPENSION)
  expect(offered(L('ui.suspension.suspend'))).toEqual([boss.name, keeper.name, noa.name])
  expect(offered(L('ui.dialogs.reactivate'))).toEqual([iris.name, 'Teo Fictício'])
  state.people = [{ ...reader, role: 'admin' }, boss, keeper, noa]
  await draw(SUSPENSION)
  expect(offered(L('ui.suspension.suspend'))).toEqual([noa.name])
  expect(offered(L('ui.dialogs.reactivate'))).toEqual([iris.name])

  const row = document.querySelector(`[data-person="${noa.name}"]`)!
  confirmDialog.mockResolvedValueOnce(false)
  await click(L('ui.suspension.suspend'), row)
  const asked = confirmDialog.mock.calls[0]![0]
  for (const line of [L('ui.suspension.accessEnds', { name: noa.name }), L('ui.suspension.workStops'), L('ui.suspension.kept')]) expect(asked.body).toContain(line)
  expect(change).not.toHaveBeenCalled()
  change.mockRejectedValueOnce(new Error('Não pode'))
  await click(L('ui.suspension.suspend'), row)
  expect(change).toHaveBeenCalledExactlyOnceWith('suspendPerson', { id: noa.id })
  expect(toast).toHaveBeenCalledExactlyOnceWith('Não pode')
})

it('lets someone with a role that manages members suspend, and says who reactivates', async () => {
  state.people = [{ ...reader, role: 'member' }, noa]
  permissions = ['manage_members']
  suspended = [iris]
  await draw(SUSPENSION)
  const away = document.querySelector(`[data-suspended="${iris.name}"]`)!
  expect(button(L('ui.dialogs.reactivate'), away)).toBeUndefined()
  expect(button(L('ui.people.remove'), away)).toBeDefined()
  expect(document.body.textContent).toContain(L('ui.suspension.whoReactivates'))
  confirmDialog.mockResolvedValueOnce(false)
  await click(L('ui.suspension.suspend'), document.querySelector(`[data-person="${noa.name}"]`)!)
  expect(confirmDialog.mock.calls[0]![0].body).toContain(L('ui.suspension.whoReactivates'))
})

it('hands over the new link once, and says the routines stay paused', async () => {
  suspended = [iris]
  await draw(SUSPENSION)
  change.mockResolvedValueOnce({ code: 'c', link: 'app://c', browser: 'https://pomar.example.test/?code=c', expiresAt: Date.UTC(2026, 0, 2) })
  await click(L('ui.dialogs.reactivate'))
  expect(change).toHaveBeenCalledExactlyOnceWith('reactivatePerson', { id: iris.id })
  expect(dialog()!.querySelector('input')!.getAttribute('value')).toBe('https://pomar.example.test/?code=c')
  expect(dialog()!.textContent).toContain(L('ui.suspension.routinesPaused', { name: iris.name }))
  // The account left the list as it opened: the window with its only link stays.
  suspended = []
  state.people = [...state.people]
  await draw(SUSPENSION)
  expect(document.querySelector('[data-suspended]')).toBeNull()
  expect(dialogs()).toHaveLength(1)
  await click(L('ui.invite.done'), dialog())
  expect(dialogs()).toEqual([])
})

// ---------- a read the network lost: the event that asked for it can be the last one on this page ----------

const seconds = async (n: number): Promise<void> => {
  await act(async () => { await vi.advanceTimersByTimeAsync(n * 1000) })
}
describe('a read the network lost', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('comes by itself, and closes the window of a team someone deleted', async () => {
    await draw()
    await manage()
    teams.mockRejectedValueOnce(away())
    await heard([])
    expect(dialog()!.textContent).toContain(L('ui.teams.stale'))
    await seconds(1)
    expect(dialogs()).toStrictEqual([])
    expect(toast).toHaveBeenCalledExactlyOnceWith(L('ui.teams.teamIsGone'))
  })

  it('comes by itself, with a new name and what waits for the list', async () => {
    await draw()
    personLists.mockRejectedValueOnce(away())
    state.people = [reader, { ...noa, name: 'Noa Lopes' }, lia, eva]
    await draw()
    expect(document.querySelector('[data-person="Noa Lopes"]')).toBeNull()
    expect(button(L('ui.people.editAccess'))).toBeUndefined()
    await seconds(1)
    expect(document.querySelector('[data-person="Noa Lopes"]')).not.toBeNull()
    expect(button(L('ui.people.editAccess'))).toBeDefined()
    expect(document.body.textContent).not.toContain(L('ui.peopleRoles.couldntLoad'))
  })

  it('comes by itself, with the invites', async () => {
    permissions = [...permissions, 'invite_members']
    change.mockRejectedValueOnce(away())
    change.mockResolvedValue([{ id: 'invite', role: 'member', name: 'Davi Fictício', createdBy: reader.id, createdAt: 0, expiresAt: Date.UTC(2100, 0, 1) }])
    await draw(['openInvites'])
    expect(document.body.textContent).not.toContain('Davi Fictício')
    await seconds(1)
    expect(document.body.textContent).toContain('Davi Fictício')
  })

  it('never says there are no invites before the list comes', async () => {
    permissions = [...permissions, 'invite_members']
    change.mockRejectedValue(away())
    await draw(['openInvites'])
    // The first one lost is not worth a word: the next is on its way.
    expect(invites()).toBe(L('ui.account.loading'))
    await seconds(1)
    expect(invites()).toContain(L('ui.peopleRoles.couldntLoad'))
    await seconds(60)
    expect(change).toHaveBeenCalledTimes(4)
    expect(invites()).toContain(L('ui.peopleRoles.couldntLoad'))
    expect(invites()).not.toContain(L('ui.peopleRoles.noPendingInvites'))
    change.mockResolvedValue([])
    await click(L('ui.peopleRoles.tryAgain'))
    expect(invites()).toBe(L('ui.peopleRoles.noPendingInvites'))
  })

  it('leaves the invites on the page when a later one is lost', async () => {
    permissions = [...permissions, 'invite_members']
    change.mockResolvedValue([{ id: 'invite', role: 'member', name: 'Davi Fictício', createdBy: reader.id, createdAt: 0, expiresAt: Date.UTC(2100, 0, 1) }])
    await draw(['openInvites'])
    change.mockRejectedValue(away())
    state.people = [...state.people]
    await draw(['openInvites'])
    expect(invites()).toContain('Davi Fictício')
    expect(invites()).not.toContain(L('ui.peopleRoles.couldntLoad'))
    await seconds(1 + 3 + 9)
    expect(change).toHaveBeenCalledTimes(5)
    expect(invites()).toContain('Davi Fictício')
    expect(invites()).toContain(L('ui.peopleRoles.couldntLoad'))
    // The last list had none, and nobody knows if that still holds.
    change.mockResolvedValueOnce([])
    await click(L('ui.peopleRoles.tryAgain'))
    expect(invites()).toBe(L('ui.peopleRoles.noPendingInvites'))
    state.people = [...state.people]
    await draw(['openInvites'])
    await seconds(1)
    expect(invites()).toContain(L('ui.peopleRoles.couldntLoad'))
    expect(invites()).not.toContain(L('ui.peopleRoles.noPendingInvites'))
  })

  it('takes the invites off the page once the server refuses them', async () => {
    permissions = [...permissions, 'invite_members']
    change.mockResolvedValue([{ id: 'invite', role: 'member', name: 'Davi Fictício', createdBy: reader.id, createdAt: 0, expiresAt: Date.UTC(2100, 0, 1) }])
    await draw(['openInvites'])
    expect(invites()).toContain('Davi Fictício')
    change.mockRejectedValue(new Refused('no', 'not-allowed'))
    state.people = [...state.people]
    await draw(['openInvites'])
    expect(invites()).not.toContain('Davi Fictício')
    expect(invites()).toContain(L('ui.peopleRoles.couldntLoad'))
  })

  it('is said of the AI accounts from the second one lost on', async () => {
    change.mockRejectedValue(away())
    await draw(['aiSettings'])
    expect(accounts()).toBe(L('ui.account.loading'))
    await seconds(1)
    expect(accounts()).toContain(L('ui.peopleRoles.couldntLoad'))
    change.mockResolvedValue({ accounts: [], connections: [], default: null })
    await seconds(3)
    expect(change).toHaveBeenCalledTimes(3)
    expect(accounts()).toContain(L('ui.aiProviders.empty'))
    expect(accounts()).not.toContain(L('ui.peopleRoles.couldntLoad'))
  })

  it('comes by itself, with the AI accounts, and is left to the person after the last one', async () => {
    const at: number[] = []
    let now = 0
    change.mockImplementation(async () => {
      at.push(now)
      throw away()
    })
    await draw(['aiSettings'])
    expect(accounts()).toBe(L('ui.account.loading'))
    for (now = 1; now <= 60; now += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one second after the other
      await seconds(1)
    }
    expect(at).toStrictEqual([0, 1, 4, 13])
    expect(accounts()).toContain(L('ui.peopleRoles.couldntLoad'))
    // Asked by hand, it has the same three again.
    change.mockRejectedValueOnce(away())
    change.mockResolvedValue({ accounts: [], connections: [], default: null })
    await click(L('ui.peopleRoles.tryAgain'))
    expect(accounts()).toContain(L('ui.peopleRoles.couldntLoad'))
    await seconds(1)
    expect(accounts()).toContain(L('ui.aiProviders.empty'))
    expect(accounts()).not.toContain(L('ui.peopleRoles.couldntLoad'))
  })

  it('is not asked for again when the server refused the invites or the AI accounts', async () => {
    permissions = [...permissions, 'invite_members']
    change.mockRejectedValue(new Refused('no', 'not-allowed'))
    await draw(['openInvites', 'aiSettings'])
    expect(invites()).toContain(L('ui.peopleRoles.couldntLoad'))
    expect(accounts()).toContain(L('ui.peopleRoles.couldntLoad'))
    await seconds(60)
    expect(change).toHaveBeenCalledTimes(2)
  })

  it('is asked for after 1, 3 and 9 seconds, and then left to the person', async () => {
    const at: number[] = []
    let now = 0
    teams.mockImplementation(async () => {
      at.push(now)
      throw away()
    })
    await draw()
    for (now = 1; now <= 60; now += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one second after the other
      await seconds(1)
    }
    expect(at).toStrictEqual([0, 1, 4, 13])
    teams.mockResolvedValue([sales])
    await click(L('ui.peopleRoles.tryAgain'), card()!)
    expect(teams).toHaveBeenCalledTimes(5)
    expect(card()!.textContent).toContain('Vendas')
  })

  it('is not asked for again when the server refused, nor once the page is left', async () => {
    teams.mockRejectedValueOnce(new Refused('no', 'not-allowed'))
    await draw()
    await seconds(60)
    expect(teams).toHaveBeenCalledOnce()
    teams.mockRejectedValueOnce(away())
    await heard([sales])
    expect(teams).toHaveBeenCalledTimes(2)
    await act(async () => { root.render(null) })
    await seconds(60)
    expect(teams).toHaveBeenCalledTimes(2)
  })
})
