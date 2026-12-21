// Exercise Chegada and the file menu with the real picker and dialogs. Files and RPC stay in memory.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setServed } from '../src/renderer/src/served'
import type { State } from '../src/renderer/src/store'
import { noAccess, type Doc, type DocFolder, type DocsTree } from '../src/shared/docs'
import { L } from '../src/shared/lang'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
const read = vi.fn()
Object.assign(document, { oninput: null })
Object.assign(window, { tucano: {}, __TUCANO_WEB__: true, innerWidth: 1200, innerHeight: 800 })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  FileReader: class {
    result = 'data:text/plain;base64,QQ=='
    onload!: () => void
    readAsDataURL(file: File): void { read(file.name); this.onload() }
  }
})
const mine: DocFolder = {
  id: 'mine', name: 'Personal', parentId: null, privateTo: 'me', rule: '', access: null,
  needsApproval: false, createdAt: 1, createdBy: 'person:me'
}
const team: DocFolder = {
  ...mine, id: 'team', name: 'Project', privateTo: null, audience: 'first',
  access: { ...noAccess(), people: { reader: 'view' }, agents: { bot: 'read', unseen: 'read' } }
}
const other: DocFolder = { ...team, id: 'other', name: 'Archive', audience: 'other-readers', access: { ...noAccess(), everyone: 'view' } }
const doc: Doc = {
  id: 'doc', folderId: 'mine', name: 'notes.txt', kind: 'text', version: 2, hash: 'abc', size: 1, summary: '', origin: {},
  createdAt: 1, createdBy: 'person:me', updatedAt: 2, updatedBy: 'person:me', trashedAt: null, status: null, statusNote: '',
  officialVersion: null, statusBy: null, statusAt: null, routineId: null, catalogedAt: null,
  filing: { state: 'kept', by: 'me', at: Date.now(), note: 'Awaiting review', suggestedFolderId: 'team', suggestedName: 'Project notes.txt' }
}
let state: State
let tree: DocsTree
const { add, move, undo, toast } = vi.hoisted(() => ({ add: vi.fn(), move: vi.fn(), undo: vi.fn(), toast: vi.fn() }))
vi.mock('../src/renderer/src/rpc', () => ({
  call: async (method: string, params: unknown) => {
    if (method === 'docs') return tree
    if (method === 'docInboxAdd') return add(params)
    if (method === 'docMove') return move(params)
    if (method === 'docUnfile') return undo(params)
    throw new Error('Unexpected RPC ' + method)
  }
}))
vi.mock('../src/renderer/src/store', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/store')>()), toast,
  getState: () => state, useStore: <T,>(select: (s: State) => T) => select(state)
}))
const { createRoot } = await import('react-dom/client')
const initial = (await vi.importActual<typeof import('../src/renderer/src/store')>('../src/renderer/src/store')).getState()
const { setAgentAccess } = await import('../src/renderer/src/postgres-agents')
const { DocumentsView } = await import('../src/renderer/src/components/docs/Documents')
let root: Root
let revision = 0
const show = () => act(async () => root.render(<DocumentsView />))
const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click())
const press = (label: string) => act(async () => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label)!.click())
const dialog = () => document.querySelector('[role=dialog]')?.textContent
const confirm = () => click('.modal__foot .btn--primary')
const cancel = () => click('.modal__foot .btn--ghost')
const drop = (...names: string[]) => act(async () => {
  const files = names.map(name => new File(['A'], name))
  document.querySelector('.dc-dropzone')!.dispatchEvent(Object.assign(new window.Event('drop', { bubbles: true }), { dataTransfer: { files } }))
})
const choose = () => press(L('ui.docs.docArrivals.chooseAFolder'))
const toggle = '[role=switch]'

beforeEach(() => {
  setServed({ postgres: { methods: ['docs', 'docInboxAdd', 'docMove', 'docUnfile'] } })
  setAgentAccess({ service: 'available', manage: false })
  tree = { folders: [mine, team, other], docs: [doc], dates: [], forAll: [], can: { mine: 'edit', team: 'edit', other: 'edit' } }
  state = {
    ...initial, you: 'me', me: { name: 'Sam', initials: 'S' }, view: { kind: 'documents' }, docsRev: ++revision,
    people: [{ id: 'me', name: 'Sam', role: 'owner', about: '' }, { id: 'reader', name: 'Alex', role: 'member', about: '' }],
    agents: [{ id: 'bot', name: 'Cedar' } as State['agents'][number]]
  }
  vi.clearAllMocks()
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setAgentAccess(undefined)
  setServed({})
})

it('asks for each valid file before reading it and never carries consent over to the next file', async () => {
  await show()
  await drop('bad.zip', 'one.txt', 'two.txt', 'three.txt')
  expect(document.querySelector('[role=alert]')?.textContent).toContain('bad.zip')
  expect(dialog()).toContain('one.txt')
  expect(dialog()).toContain(L('ui.docs.arrivalServer.disclosure'))
  expect(dialog()).toContain(L('ui.docs.arrivalServer.save'))
  await click(toggle)
  expect(read).not.toHaveBeenCalled()
  expect(add).not.toHaveBeenCalled()
  await press(L('ui.docs.arrivalServer.saveAndAsk'))
  expect(dialog()).toContain('two.txt')
  expect(document.querySelector(toggle)?.getAttribute('aria-checked')).toBe('false')
  await press(L('ui.docs.arrivalServer.save'))
  expect(dialog()).toContain('three.txt')
  await cancel()
  expect(dialog()).toBeUndefined()
  expect(read.mock.calls).toEqual([['one.txt'], ['two.txt']])
  expect(add.mock.calls).toEqual([[{ name: 'one.txt', data: 'QQ==', consent: true }], [{ name: 'two.txt', data: 'QQ==' }]])
  expect(move).not.toHaveBeenCalled()
})

it('waits for the first catalogue response before asking about the next file, including a later drop', async () => {
  let finish!: () => void
  add.mockReturnValueOnce(new Promise<void>(resolve => { finish = resolve }))
  await show()
  await drop('first.txt', 'next.txt')
  await click(toggle)
  await confirm()
  expect(dialog()).toBeUndefined()
  expect(document.querySelector('.dc-send')?.textContent).toContain('first.txt')
  await drop('last.txt')
  expect(dialog()).toBeUndefined()
  expect(add).toHaveBeenCalledTimes(1)
  await act(async () => finish())
  expect(dialog()).toContain('next.txt')
  await click(toggle)
  await confirm()
  expect(dialog()).toContain('last.txt')
  await cancel()
  expect(add.mock.calls).toEqual([[{ name: 'first.txt', data: 'QQ==', consent: true }], [{ name: 'next.txt', data: 'QQ==', consent: true }]])
})

it('clears an opt-in on service changes and still offers private storage without the service', async () => {
  await show()
  await drop('notes.txt')
  await click(toggle)
  await act(async () => setAgentAccess({ service: 'unavailable', manage: false }))
  expect(document.querySelector(toggle)).toBeNull()
  await act(async () => setAgentAccess({ service: 'available', manage: false }))
  expect(document.querySelector(toggle)?.getAttribute('aria-checked')).toBe('false')
  await act(async () => setAgentAccess({ service: 'unavailable', manage: false }))
  await confirm()
  expect(add.mock.calls).toEqual([[{ name: 'notes.txt', data: 'QQ==' }]])
})

it('also asks for picked files and never offers AI for an image', async () => {
  await show()
  await act(async () => {
    const picker = document.querySelector('.dc-arrival + input')!
    Object.assign(picker, { files: [new File(['A'], 'sample.png')] })
    picker.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  expect(dialog()).toContain('sample.png')
  expect(document.querySelector(toggle)).toBeNull()
  expect(add).not.toHaveBeenCalled()
  await confirm()
  expect(add.mock.calls).toEqual([[{ name: 'sample.png', data: 'QQ==' }]])
})

it('proposes an editable folder, previews known readers and lets the sender review the suggested name', async () => {
  await show()
  expect(document.querySelector('.dc-arr')?.textContent).toContain(team.name)
  await choose()
  expect(document.querySelector('.dc-pick.is-on')?.textContent).toContain(team.name)
  expect(document.querySelector('.dc-pick.is-on')?.textContent).toContain(L('ui.docs.docUi.suggested'))
  await confirm()
  expect(move).not.toHaveBeenCalled()
  for (const line of [team.name, doc.name, 'Alex', 'Cedar', L('ui.saveAttachment.team'), L('ui.docs.arrivalServer.share')]) expect(dialog()).toContain(line)
  expect(dialog()).not.toContain('unseen')
  const input = document.querySelector<HTMLInputElement>('.modal input')!
  expect(input.value).toBe('notes')
  await click('.modal .text-btn')
  expect(input.value).toBe('Project notes')
  await act(async () => {
    input.type = 'text'
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(input, 'Reviewed')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await confirm()
  expect(move.mock.calls).toEqual([[{ id: 'doc', folderId: 'team', name: 'Reviewed.txt', version: 2, audience: 'first' }]])
})

it('lets the sender cancel, then choose another folder and keep the original name', async () => {
  await show()
  await choose()
  await confirm()
  await cancel()
  expect(move).not.toHaveBeenCalled()
  await choose()
  await click('.dc-pick:first-child')
  await confirm()
  expect(dialog()).toContain(other.name)
  await confirm()
  expect(move.mock.calls).toEqual([[{ id: 'doc', folderId: 'other', version: 2, audience: 'other-readers' }]])
})

it('discards a read-only suggestion, ignores other senders and refuses a missing team audience', async () => {
  tree.can.team = 'view'
  tree.docs.push({ ...doc, id: 'else', name: 'Hidden.txt', filing: { state: 'kept', by: 'else', at: Date.now(), note: 'other' } })
  tree.folders = [mine, team, { ...other, audience: undefined }]
  await show()
  expect(document.querySelector('.dc-arrivals')?.textContent).not.toContain('Hidden.txt')
  expect(document.querySelector('.dc-arrivals')?.textContent).not.toContain(team.name)
  await choose()
  expect(dialog()).not.toContain(team.name)
  await confirm()
  expect(dialog()).toContain(L('ui.docs.documents.thatFileOrFolderIsntHere'))
  expect(move).not.toHaveBeenCalled()
})

it('applies the same safeguards from the regular file menu and pins the reviewed version and audience', async () => {
  state.view = { kind: 'documents', folder: mine.id }
  tree.docs = [{ ...doc, filing: null }]
  await show()
  await click('.dc-row__more')
  await press(L('ui.docs.docActions.moveToAnotherFolder'))
  await click('.dc-pick:nth-child(2)')
  await confirm()
  expect(dialog()).toContain('Alex')
  expect(move).not.toHaveBeenCalled()
  tree = { ...tree, folders: [mine, { ...team, audience: 'later' }, other], docs: [{ ...doc, version: 3 }] }
  state.docsRev = ++revision
  await show()
  move.mockRejectedValueOnce(new Error('Changed'))
  await confirm()
  expect(move.mock.calls).toEqual([[{ id: 'doc', folderId: 'team', version: 2, audience: 'first' }]])
  expect(dialog()).toContain('Changed')
  expect(toast).not.toHaveBeenCalled()
})

it('explains the restriction and surfaces refusal to take back a shared file', async () => {
  tree.docs = [{ ...doc, folderId: team.id, filing: { state: 'filed', by: 'me', at: Date.now() } }]
  undo.mockRejectedValueOnce(new Error('Other readers'))
  await show()
  await click('.dc-arr .icon-btn')
  expect(document.querySelector('.menu')?.textContent).toContain(L('ui.docs.arrivalServer.undoLimit'))
  await press(L('ui.docs.arrivalServer.takeBack'))
  expect(undo.mock.calls).toEqual([[{ id: 'doc', version: 2 }]])
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Other readers'))
})

it('moves an already shared arrival with its current version and the target audience', async () => {
  tree.docs = [{ ...doc, folderId: team.id, filing: { state: 'filed', by: 'me', at: Date.now() } }]
  await show()
  await click('.dc-arr .icon-btn')
  await press(L('ui.docs.docArrivals.move'))
  await confirm()
  expect(move.mock.calls).toEqual([[{ id: 'doc', folderId: 'other', version: 2, audience: 'other-readers' }]])
})

it('keeps the original SQLite upload and move payloads without a consent dialog', async () => {
  setServed({})
  await show()
  await drop('notes.txt')
  expect(dialog()).toBeUndefined()
  expect(add.mock.calls).toEqual([[{ name: 'notes.txt', data: 'QQ==' }]])
  await choose()
  await confirm()
  expect(move.mock.calls).toEqual([[{ id: 'doc', folderId: 'other' }]])
})
