// Exercise the whole access check, including a demotion while a history page is still in flight.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, test, vi } from 'vitest'
import { ACTIVITY_PAGE_SIZE, AUDIT_KINDS, type AccessView } from '../src/shared/administration'
import { L } from '../src/shared/lang'
import type { Method, Params, Result } from '../src/shared/rpc'
import type { ActivityEntry } from '../src/shared/types'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

const reader = { id: 'reader', name: 'Ira Fictícia', role: 'admin' }
const departed = { id: 'left', name: 'Noa Fictício', role: 'member' as const, about: '', removedAt: 5_000 }
const entry = { id: 'row', at: 5_000, personId: reader.id, kind: 'person.removed', target: departed.id }
const access: AccessView = { id: reader.id, role: 'admin', permissions: ['manage_members'], roles: [] }
const state = { people: [reader], settings: {}, invitesRev: 0, agents: [] as string[], conversations: [] }
const readAccess = vi.fn(async () => access)
const removedPeople = vi.fn(async (): Promise<Result<'removedPeople'>> => [departed])
const purgePerson = vi.fn(async (_params: Params<'purgePerson'>): Promise<void> => {})
const activity = vi.fn(async (_params: Params<'activity'>): Promise<ActivityEntry[]> => [entry])
vi.mock('../src/renderer/src/rpc', () => ({
  call: (method: Method, params: unknown) => {
    if (method === 'peopleAndRoles') return readAccess().then((own) => ({ access: own, people: state.people, roles: [], members: [] }))
    if (method === 'removedPeople') return removedPeople()
    if (method === 'activity') return activity(params as Params<'activity'>)
    if (method === 'teams') return Promise.resolve([])
    if (method === 'purgePerson') return purgePerson(params as Params<'purgePerson'>)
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
const { NoAnswer, Refused } = await import('../src/renderer/src/rpc-errors')
let root: ReturnType<typeof createRoot>
const draw = async (...history: Method[]): Promise<void> => {
  setServed({ postgres: { methods: ['peopleAndRoles', ...history] } })
  await act(async () => root.render(<PeopleRolesPage />))
}
const open = (): Promise<void> => draw('activity', 'removedPeople')
const withPurge = (): Promise<void> => draw('activity', 'removedPeople', 'purgePerson')
const log = () => document.querySelector(`[data-card="${L('ui.people.activity')}"]`)
const departures = () => document.querySelector(`[data-card="${L('ui.leve.team.people.whoLeft')}"]`)
const rows = () => [...log()!.querySelectorAll('[role=listitem]')]
const older = () => act(async () => log()!.querySelector('button')!.click())
const dialog = () => document.querySelector('[role=dialog]')
const click = (label: string) => act(async () => [...departures()!.querySelectorAll('button')].find((b) => b.textContent === label)!.click())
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

it.each(['owner', 'admin'] as const)('shows read-only departures for the %s when purge is not served', async (role) => {
  readAccess.mockResolvedValueOnce({ ...access, role })
  await open()
  expect(departures()!.textContent).toContain(L('ui.teamHistory.recent'))
  expect(departures()!.textContent).toContain(departed.name)
  expect(departures()!.textContent).toContain(departed.role)
  expect(departures()!.querySelector('time')!.getAttribute('dateTime')).toBe(new Date(departed.removedAt).toISOString())
  expect(departures()!.querySelector('button')).toBeNull()
  expect(rows()[0]!.textContent).toContain(`${reader.name} ${L('ui.people.removedNamed', { named: departed.name })}`)
})

it('keeps departures read-only for an admin even when the server offers purge', async () => {
  await withPurge()
  expect(departures()!.querySelector('button')).toBeNull()
})

it('asks the owner about the named person, then refreshes recent names and the current activity filter', async () => {
  readAccess.mockResolvedValueOnce({ ...access, role: 'owner' })
  const left = { ...departed, id: 'other', name: 'Ari Fictícia', purgedAt: 4_000 }
  removedPeople.mockResolvedValueOnce([left, departed]).mockResolvedValueOnce([left, { ...departed, purgedAt: 6_000 }])
  await withPurge()
  await filter(L('ui.people.kind'), 'person')
  expect(departures()!.querySelectorAll('button')).toHaveLength(1)
  await click(L('ui.personExit.purge'))
  expect(dialog()!.getAttribute('aria-label')).toBe(L('ui.personExit.purgeTitle', { name: departed.name }))
  expect(dialog()!.textContent).toContain(L('ui.personExit.deleted'))
  expect(dialog()!.textContent).toContain(L('ui.personExit.retained'))
  await click(L('ui.dialogs.cancel'))
  expect(dialog()).toBeNull()
  expect(purgePerson).not.toHaveBeenCalled()
  await click(L('ui.personExit.purge'))
  activity.mockResolvedValueOnce([
    { ...entry, kind: 'person.purged' },
    { ...entry, id: 'voluntary', kind: 'person.left', personId: left.id, target: left.id }
  ])
  await click(L('ui.people.deleteNow'))
  expect(purgePerson).toHaveBeenCalledExactlyOnceWith({ id: departed.id })
  expect(removedPeople).toHaveBeenCalledTimes(2)
  expect(departures()!.querySelector('button')).toBeNull()
  expect(departures()!.textContent).toContain(departed.name)
  expect(departures()!.textContent).toContain(L('ui.personExit.erased'))
  expect(activity).toHaveBeenLastCalledWith({ kind: 'person' })
  expect(rows()[0]!.textContent).toContain(`${reader.name} ${L('ui.teamHistory.purged', { who: departed.name })}`)
  expect(rows()[1]!.textContent).toContain(`${left.name} ${L('ui.teamHistory.left')}`)
})

const own = <T extends { detail: object; id: string }>(e: T): T => ({ ...e, detail: { ...e.detail, edited: 'yes' }, id: `${e.id}-own` })

test('says that the words of a proposal were changed before it was approved', async () => {
  const task = { ...entry, detail: { agent: 'Desk', tool: 'create_task' }, id: 'task', kind: 'agent.proposal', target: 'a1' }
  const call = { ...entry, detail: { agent: 'Desk', name: 'Tracker', outcome: 'done', tool: 'create_issue' }, id: 'call', kind: 'connector.action', target: 'c1' }
  activity.mockResolvedValueOnce([own(task), task, own(call), call])
  await open()
  const approved = L('ui.teamHistory.approvedTask', { agent: 'Desk' })
  const sent = L('ui.teamHistory.serviceAction', { agent: 'Desk', name: 'Tracker', outcome: 'done', tool: 'create_issue' })
  const said = rows().map((r) => r.textContent ?? '')
  for (const [at, what] of [[0, approved], [2, sent]] as const) {
    expect(said[at]).toContain(L('ui.teamHistory.withOwnWords', { what }))
    expect(said[at + 1]).toContain(what)
    expect(said[at + 1]).not.toContain(L('ui.teamHistory.withOwnWords', { what: '' }).trim())
  }
})

test('says what may have run or been read before what an agent asked of a service', async () => {
  const call = { ...entry, detail: { agent: 'Desk', name: 'Tracker', outcome: 'refused', tool: 'create_issue' }, id: 'call', kind: 'connector.action', target: 'c1' }
  const after = (before: string, more: object = {}): ActivityEntry => ({ ...call, detail: { ...call.detail, ...more, before }, id: `${before}-${Object.keys(more).length}` })
  activity.mockResolvedValueOnce([call, after('code'), after('reading'), after('both'), after('both', { edited: 'yes' })])
  await open()
  const what = L('ui.teamHistory.serviceAction', { agent: 'Desk', name: 'Tracker', outcome: 'refused', tool: 'create_issue' })
  const said = rows().map((r) => r.textContent ?? '')
  expect(said[0]).toContain(what)
  expect(said[0]).not.toContain(`${what} (`)
  expect(said[1]).toContain(`${what} (um agente pode ter rodado código antes do pedido)`)
  expect(said[2]).toContain(`${what} (um agente pode ter lido um arquivo, um documento, uma página da web ou um serviço conectado antes do pedido)`)
  const both = '(um agente pode ter rodado código e lido arquivos, documentos, páginas da web ou um serviço conectado antes do pedido)'
  expect(said[3]).toContain(`${what} ${both}`)
  expect(said[4]).toContain(`${L('ui.teamHistory.withOwnWords', { what })} ${both}`)
})

test('says which agent proposed what somebody approved, by what it was', async () => {
  const kinds = [['create_task', 'approvedTask'], ['remember', 'approvedMemory'], ['create_wiki_page', 'approvedPage'], ['edit_wiki_page', 'approvedPageEdit'], ['create_document', 'approvedDocument']] as const
  activity.mockResolvedValueOnce(kinds.map(([tool]) => ({ ...entry, detail: { agent: 'Desk', tool }, id: tool, kind: 'agent.proposal', target: 'a1' })))
  await open()
  const said = rows().map((r) => r.textContent ?? '')
  for (const [at, [, key]] of kinds.entries()) {
    expect(said[at]).toContain(L(`ui.teamHistory.${key}`, { agent: 'Desk' }))
  }
})

it('hides old names if purge is refused and retries reads only', async () => {
  readAccess.mockResolvedValueOnce({ ...access, role: 'owner' })
  purgePerson.mockRejectedValueOnce(new Error('internal details'))
  await withPurge()
  await click(L('ui.personExit.purge'))
  await click(L('ui.people.deleteNow'))
  expect(document.body.textContent).not.toContain(departed.name)
  expect(document.body.textContent).not.toContain('internal details')
  expect(document.querySelector('[role=alert]')!.textContent).toContain(L('ui.personExit.purgeFailed'))
  await act(async () => document.querySelector<HTMLButtonElement>('[role=alert] button')!.click())
  expect(removedPeople).toHaveBeenCalledTimes(2)
  expect(purgePerson).toHaveBeenCalledTimes(1)
})

it('closes the purge dialog during an access check and keeps it closed after demotion', async () => {
  readAccess.mockResolvedValueOnce({ ...access, role: 'owner' })
  await withPurge()
  await click(L('ui.personExit.purge'))
  state.people = [reader]
  await withPurge()
  expect(dialog()).toBeNull()
  expect(departures()!.querySelector('button')).toBeNull()
  expect(purgePerson).not.toHaveBeenCalled()
})

it('does not ask unless both the base role and the permission allow it', async () => {
  readAccess.mockResolvedValueOnce({ ...access, role: 'member' }).mockResolvedValueOnce({ ...access, permissions: ['manage_roles'] })
  await open()
  state.people = [reader]
  await open()
  expect(readAccess).toHaveBeenCalledTimes(2)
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
  // The name of a connector, a computer, a subscription or a search service is what its entries are about: they have a test of their own.
  const kinds = AUDIT_KINDS.filter((kind) => !/^(?:connector|computer|ai\.account|web\.(?:search|key))/u.test(kind))
  activity.mockResolvedValueOnce([...kinds, 'hidden.kind'].map((kind, i) => ({
    kind, id: String(i), at: 1, personId: 'hidden.actor', target: 'hidden.target', detail: { name: 'hidden.name', role: 'admin', to: 'member' }
  })))
  await open()
  expect(rows()).toHaveLength(kinds.length + 1)
  expect(log()!.textContent).not.toMatch(/hidden|undefined|ui\.teamHistory/)
  expect(log()!.textContent).toContain(L('ui.people.someone2'))
  expect(log()!.textContent).toContain(L('ui.teamHistory.changedRoles', { who: L('ui.people.someone') }))
  expect(log()!.textContent).toContain(L('ui.teamHistory.renewed'))
})

it('says what happened to team documents and routines and offers their filters', async () => {
  const about = [
    ['document.folder_access', { name: 'Finance › Payroll' }, L('ui.people.changedWhoSeesTheFolderNamed', { named: 'Finance › Payroll' })],
    ['document.folder_access', undefined, L('ui.people.changedWhoSeesAFolderInDocuments')],
    ['document.to_personal', { folder: 'Finance' }, L('ui.people.tookADocumentFromFolder', { folder: 'Finance' })],
    ['document.to_personal', undefined, L('ui.people.tookADocumentToTheirPersonal')],
    ['document.deleted', { name: 'old.txt', folder: 'Finance' }, L('ui.people.deletedTheDocumentNamedFor', { named: 'old.txt', hasFolder: true, folder: 'Finance' })],
    ['document.deleted', undefined, L('ui.people.deletedADocumentForGood')],
    ['routine.created', undefined, L('ui.people.createdAPersonalRoutine')],
    ['routine.created', { scope: 'me' }, L('ui.people.createdAPersonalRoutine')],
    ['routine.created', { scope: 'channel' }, L('ui.people.createdAChannelRoutine')],
    ['routine.updated', { scope: 'me' }, L('ui.people.changedAPersonalRoutine')],
    ['routine.updated', { scope: 'channel' }, L('ui.people.changedAChannelRoutine')],
    ['routine.removed', { scope: 'me' }, L('ui.people.deletedAPersonalRoutine')],
    ['routine.removed', { scope: 'channel' }, L('ui.people.deletedAChannelRoutine')]
  ] as const
  activity.mockResolvedValueOnce(about.map(([kind, detail], i) => ({ ...entry, id: String(i), kind, detail })))
  await open()
  about.forEach(([, , words], i) => expect(rows()[i]!.textContent).toContain(words))
  for (const kind of ['document', 'routine']) {
    await filter(L('ui.people.kind'), kind)
    expect(activity).toHaveBeenLastCalledWith({ kind })
  }
})

test('says what happened to connectors, browsers, computers, subscriptions and web searches, by the names they had', async () => {
  const about = [
    ['connector.connected', { name: 'Linear' }, L('ui.teamHistory.connectedService', { name: 'Linear' })],
    ['connector.reconnected', { name: 'Linear' }, L('ui.teamHistory.reconnectedService', { name: 'Linear' })],
    ['connector.checked', { name: 'Linear' }, L('ui.teamHistory.checkedService', { name: 'Linear' })],
    ['connector.renamed', { name: 'Issues', was: 'Linear' }, L('ui.teamHistory.renamedService', { name: 'Issues', was: 'Linear' })],
    ['connector.removed', { name: 'Issues' }, L('ui.teamHistory.removedService', { name: 'Issues' })],
    ['connector.access', { agent: 'Clio', level: 'read', name: 'Issues' }, L('ui.teamHistory.serviceAccess', { agent: 'Clio', level: 'read', name: 'Issues' })],
    ['connector.access', { agent: 'Clio', level: 'none', name: 'Issues' }, L('ui.teamHistory.serviceAccess', { agent: 'Clio', level: 'none', name: 'Issues' })],
    ['connector.access', undefined, L('ui.teamHistory.updated')],
    ['connector.used', { agent: 'Clio', name: 'Issues', tool: 'search' }, L('ui.teamHistory.usedService', { agent: 'Clio', name: 'Issues', tool: 'search' })],
    ['connector.used', { agent: 'Clio', name: 'Issues', routine: 'yes', tool: 'search' }, L('ui.teamHistory.routineUsedService', { agent: 'Clio', name: 'Issues', tool: 'search' })],
    ['destination.changed', { mode: 'listed', added: 'example.com, *.example.org' }, L('ui.teamHistory.destinations', { mode: 'listed', hasAdded: true, added: 'example.com, *.example.org', hasRemoved: false, removed: '' })],
    ['destination.changed', { mode: 'any', removed: 'example.com' }, L('ui.teamHistory.destinations', { mode: 'any', hasAdded: false, added: '', hasRemoved: true, removed: 'example.com' })],
    ['destination.refused', { agent: 'Clio', destination: 'mcp.linear.app', name: 'Linear' }, L('ui.teamHistory.destinationRefused', { by: 'agent', agent: 'Clio', destination: 'mcp.linear.app', hasService: true, service: 'Linear' })],
    ['destination.refused', { agent: 'Clio', destination: 'mcp.linear.app', name: 'Linear', routine: 'yes' }, L('ui.teamHistory.destinationRefused', { by: 'routine', agent: 'Clio', destination: 'mcp.linear.app', hasService: true, service: 'Linear' })],
    ['destination.refused', { destination: 'other.example' }, L('ui.teamHistory.destinationRefused', { by: 'person', agent: '', destination: 'other.example', hasService: false, service: '' })],
    ['browser.created', { agent: 'Clio', name: 'Loja' }, L('ui.teamHistory.createdBrowser', { agent: 'Clio', name: 'Loja' })],
    ['browser.changed', { agent: 'Clio', name: 'Loja' }, L('ui.teamHistory.changedBrowser', { agent: 'Clio', name: 'Loja' })],
    ['browser.removed', { agent: 'Clio', name: 'Loja' }, L('ui.teamHistory.removedBrowser', { agent: 'Clio', name: 'Loja' })],
    ['browser.taken', { agent: 'Clio', name: 'Loja' }, L('ui.teamHistory.tookBrowser', { agent: 'Clio', name: 'Loja' })],
    ['computer.connected', { name: 'Main' }, L('ui.teamHistory.connectedComputer', { name: 'Main' })],
    ['computer.removed', { name: 'Main' }, L('ui.teamHistory.removedComputer', { name: 'Main' })],
    ['computer.access', { agent: 'Clio', level: 'on' }, L('ui.teamHistory.computerAccess', { agent: 'Clio', level: 'on' })],
    ['computer.access', { agent: 'Clio', level: 'off' }, L('ui.teamHistory.computerAccess', { agent: 'Clio', level: 'off' })],
    ['computer.used', { agent: 'Clio', name: 'Main' }, L('ui.teamHistory.usedComputer', { agent: 'Clio', name: 'Main' })],
    ['ai.account_connected', { name: 'Claude Ira' }, L('ui.teamHistory.connectedAiAccount', { name: 'Claude Ira' })],
    ['ai.account_signed_in', { name: 'Claude Ira' }, L('ui.teamHistory.signedInAiAccount', { name: 'Claude Ira' })],
    ['ai.account_sign_in_undone', { name: 'Claude Ira' }, L('ui.teamHistory.undoneAiAccount', { name: 'Claude Ira' })],
    ['ai.account_removed', { name: 'Claude Ira' }, L('ui.teamHistory.removedAiAccount', { name: 'Claude Ira' })],
    ['ai.account_renamed', { name: 'Claude pessoal', was: 'Claude Ira' }, L('ui.teamHistory.renamedAiAccount', { name: 'Claude pessoal', was: 'Claude Ira' })],
    ['web.search', { agent: 'Clio', name: 'Exa' }, L('ui.teamHistory.webSearch', { agent: 'Clio', service: 'Exa' })],
    ['web.key_connected', { name: 'Exa' }, L('ui.teamHistory.webSearchKey', { change: 'connected', service: 'Exa' })],
    ['web.key_replaced', { name: 'Exa' }, L('ui.teamHistory.webSearchKey', { change: 'replaced', service: 'Exa' })],
    ['web.key_checked', { name: 'Exa' }, L('ui.teamHistory.webSearchKey', { change: 'checked', service: 'Exa' })],
    ['web.key_removed', { name: 'Exa' }, L('ui.teamHistory.webSearchKey', { change: 'removed', service: 'Exa' })]
  ] as const
  activity.mockResolvedValueOnce(about.map(([kind, detail], i) => ({ ...entry, id: String(i), kind, detail, target: undefined })))
  await open()
  const said = about.map((line) => line[2])
  for (const [i, words] of said.entries()) {
    expect(rows()[i]?.textContent).toContain(`${reader.name} ${words}`)
  }
  expect(new Set(said).size).toBe(said.length)
})

it('says what happened to teams, and offers their filter only where teams exist', async () => {
  const about = [
    ['team.created', L('ui.teamHistory.createdTeam')], ['team.renamed', L('ui.teamHistory.renamedTeam')], ['team.deleted', L('ui.teamHistory.deletedTeam')],
    ['team.people', L('ui.teamHistory.changedTeamPeople')], ['team.managers', L('ui.teamHistory.changedTeamManagers')], ['team.grants', L('ui.teamHistory.changedTeamGrants')]
  ] as const
  activity.mockResolvedValueOnce(about.map(([kind], i) => ({ ...entry, id: String(i), kind, target: undefined })))
  await open()
  about.forEach(([, words], i) => expect(rows()[i]!.textContent).toContain(`${reader.name} ${words}`))
  expect(new Set(about.map(([, words]) => words)).size).toBe(about.length)
  expect(log()!.querySelector('option[value=team]')).toBeNull()
  await draw('activity', 'removedPeople', 'teams')
  await filter(L('ui.people.kind'), 'team')
  expect(activity).toHaveBeenLastCalledWith({ kind: 'team' })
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
  readAccess.mockReturnValueOnce(new Promise((resolve) => { decide = resolve }))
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
  readAccess.mockRejectedValueOnce(new Error('unavailable'))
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

const seconds = async (n: number): Promise<void> => {
  await act(async () => { await vi.advanceTimersByTimeAsync(n * 1000) })
}
describe('a read the network lost', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('comes by itself in both cards, which stay as loading until then', async () => {
    activity.mockRejectedValueOnce(new NoAnswer('no answer'))
    removedPeople.mockRejectedValueOnce(new NoAnswer('no answer'))
    await open()
    expect(log()!.textContent).toContain(L('ui.account.loading'))
    expect(departures()!.textContent).toContain(L('ui.account.loading'))
    await seconds(1)
    expect(rows()).toHaveLength(1)
    expect(departures()!.textContent).toContain(departed.name)
    await seconds(60)
    expect(activity).toHaveBeenCalledTimes(2)
    expect(removedPeople).toHaveBeenCalledTimes(2)
  })

  it('takes both cards away after the last one, and leaves it to the person', async () => {
    activity.mockRejectedValue(new NoAnswer('no answer'))
    await open()
    await seconds(12)
    expect(departures()!.textContent).toContain(departed.name)
    await seconds(1)
    expect(activity).toHaveBeenCalledTimes(4)
    expect(log()).toBeNull()
    expect(departures()).toBeNull()
    expect(document.body.textContent).toContain(L('ui.peopleRoles.tryAgain'))
  })

  it('takes both cards away at once when the server refused', async () => {
    activity.mockRejectedValueOnce(new Refused('no', 'not-allowed'))
    await open()
    expect(log()).toBeNull()
    expect(departures()).toBeNull()
    await seconds(60)
    expect(activity).toHaveBeenCalledOnce()
  })

  it('keeps what is shown while the older entries are asked for again', async () => {
    activity.mockResolvedValueOnce(Array.from({ length: ACTIVITY_PAGE_SIZE }, (_, i) => ({ ...entry, id: String(i) })))
    await open()
    activity.mockRejectedValueOnce(new NoAnswer('no answer')).mockResolvedValueOnce([{ ...entry, id: 'older' }])
    await older()
    expect(rows()).toHaveLength(ACTIVITY_PAGE_SIZE)
    await seconds(1)
    expect(rows()).toHaveLength(ACTIVITY_PAGE_SIZE + 1)
  })

  it('is dropped by a new filter', async () => {
    await open()
    activity.mockRejectedValueOnce(new NoAnswer('no answer'))
    await filter(L('ui.people.kind'), 'invite')
    await filter(L('ui.people.kind'), 'person')
    await seconds(60)
    expect(activity.mock.calls.map(([asked]) => asked.kind)).toStrictEqual([undefined, 'invite', 'person'])
  })
})
