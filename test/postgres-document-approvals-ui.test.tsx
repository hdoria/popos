// Approval in Documentos on PostgreSQL, as the page shows it (components/docs/DocStatus.tsx, useDocs.ts): only the
// owner and the admins get "Approve" and "Ask for changes" on a file that waits, since there an editor's save is what
// waits; an editor reads that it waits. A draft counts as it is by whoever decides where approval is asked, and by
// whoever may change the folder elsewhere. On the SQLite core an editor decides too. The answers go to docDecide with
// the version on the screen, and to docMakeOfficial. Made-up people, folders and files.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

type P = { id: string; name: string; role: 'owner' | 'admin' | 'member' }
let state: { you: string; people: P[]; routines: unknown[] }
const calls: [string, unknown][] = []
const toast = vi.fn()
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: unknown) => unknown) => select(state),
  personName: (s: typeof state, id: string) => s.people.find((p) => p.id === id)?.name ?? id,
  toast: (t: string) => toast(t)
}))
vi.mock('../src/renderer/src/rpc', () => ({ call: async (m: string, p: unknown) => void calls.push([m, p]) }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: (e: unknown) => String(e) }))
vi.mock('../src/renderer/src/components/ui', () => ({ Icon: () => null }))

const { createRoot } = await import('react-dom/client')
const { DocStatusBanner } = await import('../src/renderer/src/components/docs/DocStatus')
const { mayDecide, mayMakeOfficial } = await import('../src/renderer/src/components/docs/useDocs')
const { setServed } = await import('../src/renderer/src/served')
const { L } = await import('../src/shared/lang')
const { noAccess } = await import('../src/shared/docs')
type Doc = import('../src/shared/docs').Doc
type DocsTree = import('../src/shared/docs').DocsTree
type DocFolder = import('../src/shared/docs').DocFolder

const folder = (id: string, needsApproval: boolean, privateTo: string | null = null): DocFolder => ({
  id,
  parentId: null,
  name: id,
  rule: '',
  access: privateTo ? null : { ...noAccess(), people: { ana: 'edit' } },
  privateTo,
  needsApproval,
  createdBy: 'person:dono',
  createdAt: 1
})
const TREE: DocsTree = {
  folders: [folder('asks', true), folder('free', false), folder('mine', false, 'ana')],
  docs: [],
  dates: [],
  can: { asks: 'edit', free: 'edit', mine: 'edit' },
  forAll: []
}
const doc = (folderId: string, status: Doc['status'], note = ''): Doc => ({
  id: `doc-${folderId}`,
  folderId,
  name: 'contrato.txt',
  kind: 'text',
  summary: '',
  size: 4,
  hash: 'h'.repeat(64),
  version: 2,
  origin: {},
  createdBy: 'person:ana',
  createdAt: 1,
  updatedBy: 'person:ana',
  updatedAt: 2,
  trashedAt: null,
  status,
  officialVersion: 1,
  statusBy: 'person:ana',
  statusAt: 2,
  statusNote: note,
  routineId: null,
  catalogedAt: null,
  filing: null
})

let root: ReturnType<typeof createRoot>
const POSTGRES = ['docs', 'docDecide', 'docMakeOfficial']
const draw = async (you: string, d: Doc, served: string[] | null = POSTGRES): Promise<void> => {
  setServed(served ? ({ postgres: { methods: served } } as never) : {})
  state = { ...state, you }
  await act(async () => root.render(<DocStatusBanner doc={d} tree={TREE} />))
}
const buttons = (): string[] => [...document.querySelectorAll('button')].map((b) => (b.textContent ?? '').trim())
const click = (label: string): Promise<void> =>
  act(async () => void [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(label))!.dispatchEvent(new window.Event('click', { bubbles: true })))

beforeEach(() => {
  calls.length = 0
  toast.mockClear()
  state = {
    you: 'ana',
    people: [
      { id: 'dono', name: 'Dono Ficticio', role: 'owner' },
      { id: 'adm', name: 'Adm Ficticia', role: 'admin' },
      { id: 'ana', name: 'Ana Ficticia', role: 'member' }
    ],
    routines: []
  }
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('on PostgreSQL shows an editor that the file waits, and gives the owner and the admins the two answers', async () => {
  await draw('ana', doc('asks', 'review'))
  expect(document.body.textContent).toContain(L('ui.docs.docStatus.waitingForApproval2'))
  expect(buttons()).toEqual([])
  for (const who of ['adm', 'dono']) {
    await draw(who, doc('asks', 'review'))
    expect(document.body.textContent).toContain(L('ui.docs.docStatus.itNeedsYourYes'))
    expect(buttons()).toEqual([L('ui.docs.docStatus.askForChanges'), L('ui.docs.docStatus.approve')])
  }
  await click(L('ui.docs.docStatus.approve'))
  // The version on the screen goes with the yes, so a newer one that came since is not approved unseen.
  expect(calls).toEqual([['docDecide', { id: 'doc-asks', ok: true, version: 2 }]])
  expect(toast).toHaveBeenCalledWith(L('ui.docs.docStatus.approvedThisIsNowTheOfficial'))
})

it('on the SQLite core lets whoever may change the folder decide, as before', async () => {
  await draw('ana', doc('asks', 'review'), null)
  expect(buttons()).toEqual([L('ui.docs.docStatus.askForChanges'), L('ui.docs.docStatus.approve')])
})

it('lets a draft count where approval is asked only for whoever decides, and elsewhere for an editor', async () => {
  await draw('ana', doc('asks', 'draft', 'Faltou a assinatura'))
  expect(document.body.textContent).toContain('Faltou a assinatura')
  expect(buttons()).toEqual([])
  await draw('adm', doc('asks', 'draft', 'Faltou a assinatura'))
  expect(buttons()).toEqual([L('ui.docs.docStatus.markAsOfficial')])
  await draw('ana', doc('free', 'draft'))
  expect(buttons()).toEqual([L('ui.docs.docStatus.markAsOfficial')])
  await click(L('ui.docs.docStatus.markAsOfficial'))
  expect(calls).toEqual([['docMakeOfficial', { id: 'doc-free', version: 2 }]])
})

it('never makes anyone a decider in a personal folder, nor out of the tree', () => {
  setServed({ postgres: { methods: POSTGRES } } as never)
  const dono = { id: 'dono', role: 'owner' as const }
  expect(mayDecide(TREE, dono, 'mine')).toBe(false)
  expect(mayDecide(TREE, dono, 'gone')).toBe(false)
  expect(mayDecide(TREE, { id: 'ana', role: 'member' }, 'asks')).toBe(false)
  expect(mayMakeOfficial(TREE, { id: 'ana', role: 'member' }, 'mine')).toBe(true)
  expect(mayMakeOfficial(TREE, { id: 'ana', role: 'member' }, 'asks')).toBe(false)
})
