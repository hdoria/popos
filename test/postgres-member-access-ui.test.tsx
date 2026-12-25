// PostgreSQL membership scope on the people page. Only the visible part of a grant travels back to the server.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, test, vi } from 'vitest'
import { EVERYTHING } from '../src/shared/access'
import type { AccessView, Permission } from '../src/shared/administration'
import { L } from '../src/shared/lang'
import type { Method, Params } from '../src/shared/rpc'
import type { TeamView } from '../src/shared/teams'
import type { Person, PersonAccess } from '../src/shared/types'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

const empty: PersonAccess = { mode: 'picked', sectors: [], channels: [], agents: [] }
const reader = { id: 'reader', name: 'Ari Fictícia', role: 'owner', about: '' } satisfies Person
const member = { id: 'member', name: 'Noa Fictício', role: 'member', about: '' } satisfies Person
const admin = { id: 'admin', name: 'Lua Fictícia', role: 'admin', about: '' } satisfies Person
const channel = { id: 'room', kind: 'channel', name: 'geral' }
const state = {
  people: [] as Person[], settings: {}, invitesRev: 0,
  agents: [{ id: 'bot', name: 'Apoio', archived: false }, { id: 'gone', name: 'Oculto', archived: true }, { id: 'trial', name: 'Ensaio', archived: false, testing: true }, { id: 'system', name: 'Tuca', kind: 'tuca' }],
  conversations: [channel, { ...channel, id: 'closed', name: 'fechado', people: [] }, { ...channel, id: 'pair', name: 'par', pair: true },
    { ...channel, id: 'dm', name: 'privado', kind: 'dm' }, { ...channel, id: 'old', name: 'arquivo', archived: true }]
}
const who = () => state.people[0]!
const readAccess = vi.fn(async (): Promise<AccessView> => ({ id: who().id, role: who().role, permissions: ['manage_members', 'invite_members'], roles: [] }))
const setPersonAccess = vi.fn(async (_p: Params<'setPersonAccess'>) => {})
const invitePerson = vi.fn(async (_p: Params<'invitePerson'>) => ({ code: 'fake' }))
const sales: TeamView = { id: 'sales', name: 'Vendas', people: [], agents: [], channels: ['room'], right: 'edit', createdAt: 0, updatedAt: 0 }
const listTeams = vi.fn<() => Promise<TeamView[]>>()
const openDialog = vi.fn<(d: unknown) => void>()
const renewInvite = vi.fn<(p: unknown) => void>()
let permissions: Permission[] = []
let carried: { teams?: string[] } = {}
vi.mock('../src/renderer/src/rpc', () => ({
  call: (method: Method, params: unknown) => {
    if (method === 'peopleAndRoles') return readAccess().then((access) => ({ access, people: state.people.map((p) => ({ id: p.id, role: p.role, name: p.name, permissions })), roles: [], members: [] }))
    if (method === 'openInvites') return Promise.resolve([{ id: 'link', role: 'member', about: '', name: 'Ira Fictícia', ...carried }])
    if (method === 'invitePerson') return invitePerson(params as Params<'invitePerson'>)
    if (method === 'setPersonAccess') return setPersonAccess(params as Params<'setPersonAccess'>)
    if (method === 'renewInvite') {
      renewInvite(params)
      return Promise.resolve({ code: 'outro' })
    }
    if (method === 'teams') {
      return listTeams()
    }
    throw Error(method)
  }
}))
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: typeof state) => unknown) => select(state),
  youPerson: () => who(), initials: () => '', roleLabel: (role: string) => role, inviteLink: () => '', openDialog: (d: unknown): void => { openDialog(d) }, toast: vi.fn()
}))
vi.mock('../src/renderer/src/brand', () => ({ productName: () => 'Produto' }))
vi.mock('../src/renderer/src/components/Dialogs', () => ({ confirmDialog: vi.fn() }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: (e: Error) => e.message }))
vi.mock('../src/renderer/src/components/InviteFlow', () => ({ inviteDates: () => '' }))
vi.mock('../src/renderer/src/components/ui', () => ({ Icon: () => null, MeAvatar: () => null }))
vi.mock('../src/renderer/src/components/Pages', () => ({
  Page: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  Card: ({ action, children }: { action: ReactNode; children: ReactNode }) => <section>{action}{children}</section>
}))

const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { setServed } = await import('../src/renderer/src/served')
let root: ReturnType<typeof createRoot>
const draw = async (scope = true, teams = false): Promise<void> => {
  const methods: Method[] = ['peopleAndRoles', 'openInvites', 'invitePerson', 'renewInvite', 'revokeInvite']
  if (scope) methods.push('setPersonAccess')
  if (teams) {
    methods.push('teams')
  }
  setServed({ postgres: { methods } })
  await act(async () => root.render(<PeopleRolesPage />))
}
const dialog = () => document.querySelector<HTMLElement>('[role=dialog]')
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label)
const click = (label: string) => act(async () => button(label)!.click())
const edit = () => click(L('ui.people.editAccess'))
const invite = () => click(L('ui.people.invite'))
const create = () => click(L('ui.invite.createInvite'))
const mode = async (value: PersonAccess['mode']) => {
  const select = dialog()!.querySelector('select')!
  select.querySelector<HTMLOptionElement>(`option[value="${value}"]`)!.selected = true
  await act(async () => { select.dispatchEvent(new window.Event('change', { bubbles: true })) })
}
const checks = () => [...dialog()!.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]
const toggle = async (name: string) => {
  const input = checks().find((c) => c.closest('label')?.textContent === name)!
  await act(async () => { input.checked = !input.checked; input.click() })
}

beforeEach(() => {
  vi.resetAllMocks()
  permissions = []
  carried = {}
  state.people = [reader, member, admin]
  state.agents[0]!.archived = false
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it.each(['owner', 'admin'] as const)('lets the %s explicitly grant a member no agents or open channels', async (role) => {
  state.people = [{ ...reader, role }, member, admin]
  await draw()
  expect(document.querySelector(`[data-person="${member.name}"]`)!.textContent).toContain(L('ui.people.editAccess'))
  for (const p of [reader, admin]) expect(document.querySelector(`[data-person="${p.name}"]`)!.textContent).not.toContain(L('ui.people.editAccess'))
  await edit()
  expect(button(L('ui.people.save'))!.disabled).toBe(true)
  await mode('picked')
  expect(checks().map((c) => c.closest('label')!.textContent).sort()).toEqual(['#geral', 'Apoio'])
  await click(L('ui.people.save'))
  expect(setPersonAccess).toHaveBeenCalledExactlyOnceWith({ id: member.id, access: empty, wasAccess: EVERYTHING })
  expect(dialog()).toBeNull()
})

it('edits only visible grants and includes the original selection for concurrency checks', async () => {
  state.people = [reader, { ...member, access: { ...empty, agents: ['gone', 'trial', 'bot'], channels: ['closed', 'old', 'hidden'] } }]
  await draw()
  await edit()
  expect(dialog()!.textContent).not.toMatch(/Oculto|Ensaio|#fechado|#arquivo|hidden/)
  expect(checks().filter((c) => c.checked).map((c) => c.closest('label')!.textContent)).toEqual(['Apoio'])
  await toggle('Apoio')
  await toggle('#geral')
  await click(L('ui.people.save'))
  expect(setPersonAccess).toHaveBeenCalledExactlyOnceWith({ id: member.id, wasAccess: { ...empty, agents: ['bot'] }, access: { ...empty, channels: ['room'] } })
})

it('sends an explicit all with no stale ids and shows a refusal without retrying', async () => {
  const access = { ...empty, channels: [channel.id] }
  state.people = [reader, { ...member, access }]
  setPersonAccess.mockRejectedValueOnce(new Error('Mudou'))
  await draw()
  await edit()
  await mode('all')
  await click(L('ui.people.save'))
  expect(setPersonAccess).toHaveBeenCalledExactlyOnceWith({ id: member.id, wasAccess: access, access: EVERYTHING })
  expect(dialog()!.querySelector('[role=alert]')!.textContent).toBe('Mudou')
})

it('never offers editing to a member with management rights, for a protected member as admin or on an older server', async () => {
  await draw(false)
  expect(button(L('ui.people.editAccess'))).toBeUndefined()
  state.people = [{ ...reader, role: 'member' }, member]
  await draw()
  expect(button(L('ui.people.editAccess'))).toBeUndefined()
  state.people = [admin, member]
  permissions = ['manage_roles']
  await draw()
  expect(button(L('ui.people.editAccess'))).toBeUndefined()
})

it('discards the editor during an access check and does not reopen on a promotion or a later demotion', async () => {
  await draw()
  await edit()
  let finish!: (access: AccessView) => void
  readAccess.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
  state.people = [reader, { ...member, role: 'admin' }]
  await draw()
  expect(dialog()).toBeNull()
  await act(async () => finish({ id: reader.id, role: 'owner', permissions: ['manage_members'], roles: [] }))
  expect(button(L('ui.people.editAccess'))).toBeUndefined()
  state.people = [reader, member]
  await draw()
  expect(dialog()).toBeNull()
  await edit()
  state.people = [{ ...reader, role: 'member' }, member]
  await draw()
  expect(dialog()).toBeNull()
  expect(setPersonAccess).not.toHaveBeenCalled()
})

it('starts over from the member’s current grants after an edit elsewhere', async () => {
  await draw()
  await edit()
  await mode('picked')
  await toggle('#geral')
  state.people = [reader, { ...member, access: { ...empty, agents: ['bot'] } }]
  await draw()
  expect(dialog()).toBeNull()
  await edit()
  expect(checks().filter((c) => c.checked).map((c) => c.closest('label')!.textContent)).toEqual(['Apoio'])
  expect(button(L('ui.people.save'))!.disabled).toBe(true)
  expect(setPersonAccess).not.toHaveBeenCalled()
})

it.each(['owner', 'admin'] as const)('starts the %s’s new member invite with no grants and sends explicit choices', async (role) => {
  state.people = [{ ...reader, role }, member]
  await draw()
  await invite()
  expect(checks().every((c) => !c.checked)).toBe(true)
  await toggle('#geral')
  await toggle('Apoio')
  await create()
  expect(invitePerson).toHaveBeenCalledExactlyOnceWith({ role: 'member', access: { ...empty, channels: ['room'], agents: ['bot'] } })
})

it('does not carry a member scope into an admin invite or grant all without a choice', async () => {
  await draw()
  await invite()
  await create()
  expect(invitePerson).toHaveBeenLastCalledWith({ role: 'member', access: empty })
  await invite()
  await mode('all')
  await create()
  expect(invitePerson).toHaveBeenLastCalledWith({ role: 'member', access: EVERYTHING })
  await invite()
  await toggle('Apoio')
  await act(async () => dialog()!.querySelectorAll<HTMLButtonElement>('button[role=radio]')[1]!.click())
  expect(checks()).toHaveLength(0)
  await create()
  expect(invitePerson).toHaveBeenLastCalledWith({ role: 'admin' })
})

it('blocks sending a selection that became unavailable and closes the invite after loss of access', async () => {
  await draw()
  await invite()
  await toggle('Apoio')
  state.agents[0]!.archived = true
  await draw()
  expect(button(L('ui.invite.createInvite'))!.disabled).toBe(true)
  state.people = [{ ...reader, role: 'member', access: empty }, member]
  await draw()
  expect(dialog()).toBeNull()
  expect(button(L('ui.people.invite'))).toBeUndefined()
  expect(button(L('ui.invite.makeAnotherLink'))).toBeUndefined()
  expect(button(L('ui.invite.cancelInvite'))).toBeDefined()
  expect(invitePerson).not.toHaveBeenCalled()
})

it('keeps ordinary invitations unscoped when a role authorizes a member to invite', async () => {
  state.people = [{ ...reader, role: 'member' }, member]
  await draw()
  await invite()
  expect(dialog()!.querySelector('select')).toBeNull()
  await create()
  expect(invitePerson).toHaveBeenCalledExactlyOnceWith({ role: 'member' })
})

it('does not send a new scope to a server that lacks setPersonAccess', async () => {
  await draw(false)
  await invite()
  expect(dialog()!.querySelector('select')).toBeNull()
  await create()
  expect(invitePerson).toHaveBeenCalledExactlyOnceWith({ role: 'member' })
})

test('puts whoever is invited in the teams ticked, and only offers those the reader adds people to', async () => {
  const stock = { ...sales, id: 'stock', name: 'Estoque', channels: [] }
  listTeams.mockResolvedValue([stock, sales, { ...sales, id: 'watched', name: 'Compras', right: 'read' }])
  await draw(true, true)
  await invite()
  expect(checks().map((c) => c.closest('label')!.textContent)).toStrictEqual(['#geral', 'Apoio', 'Estoque', 'Vendas'])
  expect(dialog()!.textContent).toContain(L('ui.peopleRoles.noGrants'))
  // A team that gives nothing yet changes nothing.
  await toggle('Estoque')
  expect(dialog()!.textContent).toContain(L('ui.peopleRoles.noGrants'))
  await toggle('Estoque')
  await toggle('Vendas')
  expect(dialog()!.textContent).not.toContain(L('ui.peopleRoles.noGrants'))
  expect(dialog()!.textContent).toContain(L('ui.invite.teamsHint'))
  await mode('all')
  expect(dialog()!.textContent).toContain(L('ui.invite.teamsSeesAll'))
  await create()
  expect(invitePerson).toHaveBeenCalledExactlyOnceWith({ role: 'member', access: EVERYTHING, teams: ['sales'] })
  expect(openDialog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ summary: `member · ${L('ui.peopleRoles.allOpen')} · ${L('ui.invite.inTeams', { teams: 'Vendas' })}` }))
})

test('says which teams a pending invite carries, and again with its new link', async () => {
  carried = { teams: ['Estoque', 'Vendas'] }
  const named = L('ui.invite.inTeams', { teams: 'Estoque, Vendas' })
  await draw()
  expect(document.body.textContent).toContain(named)
  await act(async () => { button(L('ui.invite.makeAnotherLink'))!.click() })
  expect(renewInvite).toHaveBeenCalledExactlyOnceWith({ id: 'link' })
  expect(openDialog).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ summary: `member · ${named}` }))
})

test('says the teams are loading, and asks nothing of a server without them', async () => {
  listTeams.mockReturnValue(new Promise(() => {}))
  await draw(true, true)
  await invite()
  expect(dialog()!.querySelector('[role=status]')!.textContent).toBe(L('ui.account.loading'))
  await act(async () => { button(L('ui.invite.cancel'))!.click() })
  listTeams.mockClear()
  await draw()
  await invite()
  expect(dialog()!.querySelector('[role=status]')).toBeNull()
  expect(listTeams).not.toHaveBeenCalled()
})

test('sends no team with an admin invite', async () => {
  listTeams.mockResolvedValue([sales])
  await draw(true, true)
  await invite()
  await toggle('Vendas')
  await act(async () => {
    dialog()!.querySelectorAll<HTMLButtonElement>('button[role=radio]')[1]!.click()
  })
  expect(checks()).toHaveLength(0)
  await create()
  expect(invitePerson).toHaveBeenCalledExactlyOnceWith({ role: 'admin' })
})

test('lets a manager invite into the teams they manage, and says so when the teams do not load', async () => {
  state.people = [{ ...reader, role: 'member' }, member]
  listTeams.mockResolvedValue([{ ...sales, right: 'people' }])
  await draw(true, true)
  listTeams.mockRejectedValueOnce(new Error('sem resposta'))
  await invite()
  expect(checks()).toHaveLength(0)
  await act(async () => { dialog()!.querySelector<HTMLButtonElement>('[role=alert] button')!.click() })
  expect(dialog()!.querySelector('[role=alert]')).toBeNull()
  expect(dialog()!.textContent).toContain(L('ui.invite.teamsSeesAll'))
  await toggle('Vendas')
  await create()
  expect(invitePerson).toHaveBeenCalledExactlyOnceWith({ role: 'member', teams: ['sales'] })
})
