// "Quem entra em <pasta>" on PostgreSQL (components/docs/DocAccess.tsx): an owner or an admin lets agents read a team
// folder, every agent or one by one, with only "can't read" and "reads" to pick, no sector and no saving. Members see
// a summary. Revoking the grant for all agents takes an explicit null, since the server keeps an omitted grant. On the
// SQLite core the dialog stays as it was, sectors and "reads and saves" included. Made-up people, agents and folders.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

type P = { id: string; name: string; role: 'owner' | 'admin' | 'member' }
type A = { id: string; name: string; reportsTo?: string | null; kind?: string; testing?: true }
let state: { you: string; people: P[]; agents: A[] }
const calls: [string, unknown][] = []
vi.mock('../src/renderer/src/store', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/store')>()),
  useStore: (select: (s: unknown) => unknown) => select(state),
  toast: () => undefined
}))
vi.mock('../src/renderer/src/rpc', () => ({ call: async (m: string, p: unknown) => void calls.push([m, p]) }))
vi.mock('../src/renderer/src/components/Dialogs', () => ({ ContextMenu: () => null }))
vi.mock('../src/renderer/src/components/docs/DocActions', () => ({ useDocActions: () => ({ dialogs: null }) }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: (e: unknown) => String(e) }))
vi.mock('../src/renderer/src/components/ui', () => ({ Icon: () => null, AgentAvatar: () => null, MeAvatar: () => null }))
vi.mock('../src/renderer/src/components/Modal', () => ({ Modal: ({ title, children }: { title: string; children: ReactNode }) => <div data-title={title}>{children}</div> }))

const { createRoot } = await import('react-dom/client')
const { DocFolderView } = await import('../src/renderer/src/components/docs/DocFolder')
const { setServed } = await import('../src/renderer/src/served')
const { L } = await import('../src/shared/lang')
const { noAccess } = await import('../src/shared/docs')
type DocFolder = import('../src/shared/docs').DocFolder
type DocsTree = import('../src/shared/docs').DocsTree

const folder = (o: Partial<DocFolder> = {}): DocFolder => ({
  id: 'financeiro',
  parentId: null,
  name: 'Financeiro ficticio',
  rule: '',
  access: { ...noAccess(), everyone: 'view' },
  privateTo: null,
  needsApproval: false,
  createdBy: 'person:dono',
  createdAt: 1,
  ...o
})
const tree = (f: DocFolder): DocsTree => ({ folders: [f], docs: [], dates: [], can: { [f.id]: 'edit' }, forAll: [] })

let root: ReturnType<typeof createRoot>
const draw = async (f: DocFolder, postgres = true): Promise<void> => {
  setServed(postgres ? { postgres: { methods: ['docs', 'docFolderSave'] } } : {})
  const words = { short: () => 'Acesso', long: () => 'Acesso da pasta' }
  const upload = { sending: [], refused: [], dismiss: () => undefined, send: async () => undefined }
  await act(async () => root.render(<DocFolderView folder={f} tree={tree(f)} words={words} upload={upload} />))
  await act(async () => void document.querySelector(`button[title="${L('ui.docs.docFolder.whoSeesThisFolder')}"]`)!.dispatchEvent(new window.Event('click', { bubbles: true })))
}
const choices = (label: string): string[] => [...document.querySelectorAll(`[role="radiogroup"][aria-label="${label}"] [role="radio"]`)].map((b) => (b.textContent ?? '').trim())
const pick = (label: string, choice: string): Promise<void> =>
  act(
    async () =>
      void [...document.querySelectorAll(`[role="radiogroup"][aria-label="${label}"] [role="radio"]`)]
        .find((b) => (b.textContent ?? '').trim() === choice)!
        .dispatchEvent(new window.Event('click', { bubbles: true }))
  )
const save = (): Promise<void> =>
  act(async () => void [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === L('ui.docs.docAccess.save'))!.dispatchEvent(new window.Event('click', { bubbles: true })))

beforeEach(() => {
  calls.length = 0
  state = {
    you: 'dono',
    people: [
      { id: 'dono', name: 'Dono Ficticio', role: 'owner' },
      { id: 'adm', name: 'Admin Ficticia', role: 'admin' },
      { id: 'ana', name: 'Ana Ficticia', role: 'member' }
    ],
    agents: [
      { id: 'agente-chefe', name: 'Chefe Ficticio', reportsTo: null },
      { id: 'agente-ajuda', name: 'Ajuda Ficticia', reportsTo: 'agente-chefe' }
    ]
  }
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it.each(['dono', 'adm'])('on PostgreSQL lets %s grant reading only, to every agent or one by one, with no sector', async (you) => {
  state.you = you
  await draw(folder())
  expect(document.body.textContent).toContain(L('ui.docs.docAccess.agents'))
  const readOnly = [L('ui.docs.docAccess.cantRead'), L('ui.docs.docAccess.reads')]
  expect(choices(L('ui.docs.docAccess.allAgents'))).toEqual(readOnly)
  expect(choices('Chefe Ficticio')).toEqual(readOnly)
  expect(choices('Ajuda Ficticia')).toEqual(readOnly)
  expect(document.body.textContent).not.toContain(L('ui.docs.docAccess.readsAndSaves'))
  expect(document.body.textContent).not.toContain(L('ui.docs.docAccess.pickAgentByAgent'))
})

it('shows a read-only access summary to members even when they can edit files', async () => {
  state.you = 'ana'
  await draw(folder({ access: { ...noAccess(), everyone: 'edit', allAgents: 'read' } }))
  expect(document.body.textContent).toContain(L('ui.docs.docFolder.whoeverRunsTucanoCanChange'))
  expect(document.querySelector('[role="radiogroup"]')).toBeNull()
  expect(document.body.textContent).not.toContain(L('ui.docs.docAccess.save'))
  expect(calls).toEqual([])
})

it('sends individual reading grants and explicitly revokes the grant for all agents with null', async () => {
  await draw(folder())
  await pick('Ajuda Ficticia', L('ui.docs.docAccess.reads'))
  await save()
  expect(calls).toEqual([['docFolderSave', { id: 'financeiro', parentId: null, name: 'Financeiro ficticio', rule: '', access: { everyone: 'view', people: {}, sectors: {}, agents: { 'agente-ajuda': 'read' }, allAgents: null } }]])

  calls.length = 0
  await act(async () => root.unmount())
  root = createRoot(document.getElementById('root')!)
  await draw(folder({ access: { ...noAccess(), everyone: 'view', allAgents: 'read', agents: { 'agente-ajuda': 'read' } } }))
  await pick(L('ui.docs.docAccess.allAgents'), L('ui.docs.docAccess.cantRead'))
  await pick('Ajuda Ficticia', L('ui.docs.docAccess.cantRead'))
  await save()
  expect(calls).toEqual([['docFolderSave', { id: 'financeiro', parentId: null, name: 'Financeiro ficticio', rule: '', access: { everyone: 'view', people: {}, sectors: {}, agents: {}, allAgents: null } }]])
})

it('on the SQLite core keeps sectors and reading and saving', async () => {
  await draw(folder({ access: { ...noAccess(), everyone: 'view', sectors: { 'agente-chefe': 'write' } } }), false)
  expect(choices(L('ui.docs.docAccess.allAgents'))).toEqual([L('ui.docs.docAccess.cantRead'), L('ui.docs.docAccess.reads'), L('ui.docs.docAccess.readsAndSaves')])
  expect(document.body.textContent).toContain(L('ui.docs.docAccess.pickAgentByAgent'))
  await pick(L('ui.docs.docAccess.wholeTeam'), L('ui.docs.docAccess.edits'))
  await save()
  expect(calls).toEqual([['docFolderSave', { id: 'financeiro', parentId: null, name: 'Financeiro ficticio', rule: '', access: { everyone: 'edit', people: {}, sectors: { 'agente-chefe': 'write' }, agents: {} } }]])
})

it('shows no agent row for a personal folder', async () => {
  await draw(folder({ id: 'mine', privateTo: 'dono', access: null }))
  expect(document.querySelectorAll('[role="radiogroup"]').length).toBe(0)
  expect(document.body.textContent).toContain(L('ui.docs.docAccess.onlyYouCanSeeThisFolder'))
})

const picked = (label: string): string | undefined => document.querySelector(`[role="radiogroup"][aria-label="${label}"] [aria-checked="true"]`)?.textContent?.trim()
describe('an agent in test', () => {
  it('is not reached by the grant for all agents, and can be named', async () => {
    state.agents = state.agents.map((a) => (a.id === 'agente-ajuda' ? { ...a, testing: true } : a))
    await draw(folder({ access: { ...noAccess(), everyone: 'view', allAgents: 'read' } }))
    expect(picked(L('ui.docs.docAccess.allAgents'))).toBe(L('ui.docs.docAccess.reads'))
    expect(picked('Ajuda Ficticia')).toBe(L('ui.docs.docAccess.cantRead'))
    // Under "every agent reads", its row says why it doesn't, once and only there.
    const why = L('ui.docs.docAccess.inTest')
    expect(document.body.textContent?.split(why)).toHaveLength(2)
    expect([...document.querySelectorAll('.dc-acc--agent')].find((row) => row.textContent?.includes(why))?.textContent).toContain('Ajuda Ficticia')
    await pick('Ajuda Ficticia', L('ui.docs.docAccess.reads'))
    expect(document.body.textContent).not.toContain(why)
    await save()
    const access = { everyone: 'view', people: {}, sectors: {}, agents: { 'agente-ajuda': 'read' }, allAgents: 'read' }
    expect(calls).toStrictEqual([['docFolderSave', { id: 'financeiro', parentId: null, name: 'Financeiro ficticio', rule: '', access }]])
  })

  it('says nothing of the test where nothing is open to every agent', async () => {
    state.agents = state.agents.map((a) => (a.id === 'agente-ajuda' ? { ...a, testing: true } : a))
    await draw(folder())
    expect(picked('Ajuda Ficticia')).toBe(L('ui.docs.docAccess.cantRead'))
    expect(document.body.textContent).not.toContain(L('ui.docs.docAccess.inTest'))
  })
})
