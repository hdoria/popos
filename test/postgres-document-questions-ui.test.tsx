// The real Documents screens, store events and confirmation dialog, with a fake RPC boundary.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setServed } from '../src/renderer/src/served'
import type { Doc, DocAnswer, DocsTree } from '../src/shared/docs'
import { L } from '../src/shared/lang'
import type { CoreEvent } from '../src/shared/rpc'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(document, { oninput: null })
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
})

const doc: Doc = {
  id: 'contract', folderId: 'mine', name: 'Contract.txt', kind: 'text', summary: '', size: 12, hash: 'h', version: 2,
  origin: {}, createdBy: 'person:me', createdAt: 1, updatedBy: 'person:me', updatedAt: 2, trashedAt: null,
  status: null, officialVersion: null, statusBy: null, statusAt: null, statusNote: '', routineId: null, catalogedAt: null, filing: null
}
const tree: DocsTree = {
  folders: [{ id: 'mine', parentId: null, name: 'My files', rule: '', access: null, privateTo: 'me', needsApproval: false, createdBy: 'person:me', createdAt: 1 }],
  docs: [doc], dates: [], can: { mine: 'edit' }, forAll: []
}
const question = 'When does it renew?'
const answer: DocAnswer = { found: true, answer: 'Next April [1]', sources: [{ n: 1, doc, snippet: 'April renewal' }] }
const ask = vi.fn()
const search = vi.fn()
let emit: (e: CoreEvent) => void
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: async (method: string, params: unknown) => {
    if (method === 'docAsk') return ask(params)
    if (method === 'docSearch') return search(params)
    if (method === 'docs') return tree
    if (method === 'docText') return { text: 'Contract text' }
    if (method === 'docHistory') return { events: [], versions: [{ n: 1, at: 1, by: 'person:me' }] }
    if (method === 'snapshot') return {
      you: 'me', people: [{ id: 'me', name: 'Sam', role: 'member', about: '' }],
      settings: { language: 'en', theme: 'system' }, agents: [], messages: [], conversations: [],
      connectors: [], approvals: [], memories: [], artifacts: [], computers: [], browsers: [], routines: [], skills: []
    }
    throw new Error(`Unexpected RPC ${method}`)
  }
}))
const { createRoot } = await import('react-dom/client')
const store = await import('../src/renderer/src/store')
const { DocumentsView } = await import('../src/renderer/src/components/docs/Documents')
const { DocAskPanel } = await import('../src/renderer/src/components/docs/DocAsk')
const { LeveSearch } = await import('../src/renderer/src/components/leve/Folder')
await store.start()

let root: Root
const service = (available: boolean) => emit({ type: 'agent_access', access: { service: available ? 'available' : 'unavailable', manage: false } })
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  setServed({ postgres: { methods: ['docs', 'docAsk', 'docSearch', 'docText', 'docHistory'] } })
  service(true)
  ask.mockReset().mockResolvedValue(answer)
  search.mockReset().mockResolvedValue([{ doc, snippet: 'Search result' }])
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.useRealTimers()
  setServed({})
})

const show = (view: { q?: string; folder?: string; doc?: string } = {}) => act(async () => {
  store.navigate({ kind: 'documents', ...view })
  root.render(<DocumentsView />)
})
const field = () => document.querySelector<HTMLInputElement>('.dc-search input')!
const type = (text: string) => act(async () => {
  field().type = 'text'
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(field(), text)
  field().dispatchEvent(new window.Event('input', { bubbles: true }))
})
const enter = () => act(async () => void field().dispatchEvent(Object.assign(new window.Event('keydown', { bubbles: true }), { key: 'Enter' })))
const click = (selector: string) => act(async () => document.querySelector<HTMLButtonElement>(selector)!.click())
const request = () => click('.dc-ask-btn')
const confirm = () => click('.modal__foot .btn--primary')
const dialog = () => document.querySelector('[role="dialog"]')?.textContent

it('keeps ordinary search and requires a separate confirmation for a question, including Enter and retry', async () => {
  await show({ q: question })
  await act(async () => vi.advanceTimersByTimeAsync(300))
  expect(search).toHaveBeenCalledWith({ q: question })
  expect(document.body.textContent).toContain('Search result')
  expect(dialog()).toBeUndefined()
  await enter()
  for (const line of [question, L('ui.docs.docAsk.disclosure'), L('ui.docs.docAsk.scopeAll'), L('ui.docs.docAsk.latest')]) expect(dialog()).toContain(line)
  await click('.modal__foot .btn--ghost')
  expect(dialog()).toBeUndefined()
  expect(document.body.textContent).toContain('Search result')
  await request()
  expect(ask).not.toHaveBeenCalled()
  ask.mockRejectedValueOnce(new Error('No answer'))
  await confirm()
  expect(ask.mock.calls).toEqual([[{ q: question, consent: true }]])
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('No answer')
  await click('[role="alert"] + button')
  expect(dialog()).toContain(question)
  expect(ask).toHaveBeenCalledTimes(1)
  await confirm()
  expect(ask).toHaveBeenCalledTimes(2)
  expect(document.querySelector('.dc-answer')?.textContent).toContain('Next April')
  expect(document.querySelector('.dc-src')?.textContent).toContain('April renewal')
  await click('.dc-src .dc-row__main')
  expect(store.getState().view).toEqual({ kind: 'documents', doc: doc.id, folder: doc.folderId })
  expect(document.querySelector('.dc-answer')).toBeNull()
})

it('names the folder and subfolders, or the single file, and sends only that scope', async () => {
  await show({ folder: 'mine' })
  await type(question)
  await request()
  expect(dialog()).toContain(L('ui.docs.docAsk.scopeFolder', { name: 'My files' }))
  expect(ask).not.toHaveBeenCalled()
  await confirm()
  expect(ask).toHaveBeenLastCalledWith({ q: question, folderId: 'mine', consent: true })
  await show({ doc: doc.id })
  await type('  Renewal?  ')
  await request()
  expect(dialog()).toContain(L('ui.docs.docAsk.scopeFile', { name: doc.name }))
  expect(ask).toHaveBeenCalledTimes(1)
  await confirm()
  expect(ask).toHaveBeenLastCalledWith({ q: 'Renewal?', docId: doc.id, consent: true })
  await click('.dc-ver__actions button')
  expect(document.querySelector('.dc-askdoc')).toBeNull()
})

it('drops consent on revision or navigation, and discards answers on edit, revision or access changes', async () => {
  await show({ q: question })
  await request()
  await act(async () => emit({ type: 'docs' }))
  expect(dialog()).toBeUndefined()
  await request()
  await act(async () => service(false))
  await act(async () => service(true))
  expect(dialog()).toBeUndefined()
  await request()
  await show({ folder: 'mine' })
  expect(dialog()).toBeUndefined()
  expect(ask).not.toHaveBeenCalled()
  await type(question)
  for (const change of [() => type('Other question?'), () => act(async () => emit({ type: 'docs' })), () => act(async () => service(false))]) {
    let finish!: (a: DocAnswer) => void
    ask.mockReturnValueOnce(new Promise<DocAnswer>((resolve) => { finish = resolve }))
    await request()
    await confirm()
    expect(document.querySelector('.dc-reading')).toBeTruthy()
    await change()
    expect(document.querySelector('.dc-reading')).toBeNull()
    await act(async () => finish(answer))
    expect(document.querySelector('.dc-answer')).toBeNull()
  }
  await act(async () => service(true))
  await request()
  await confirm()
  expect(document.querySelector('.dc-src')).toBeTruthy()
  await act(async () => emit({ type: 'people', people: store.getState().people }))
  expect(document.querySelector('.dc-src')).toBeNull()
})

it('shows only search without the method or service, and never submits an automatic Leve question', async () => {
  await act(async () => root.render(<LeveSearch tree={tree} q={question} />))
  expect(dialog()).toBeUndefined()
  await act(async () => service(false))
  await show({ q: question })
  expect(field().placeholder).toBe(L('ui.docs.docAsk.findFile'))
  expect(document.querySelector('.dc-ask-btn')).toBeNull()
  await enter()
  await act(async () => vi.advanceTimersByTimeAsync(300))
  expect(document.body.textContent).toContain('Search result')
  await show({ doc: doc.id })
  expect(document.querySelector('.dc-askdoc')).toBeNull()
  setServed({ postgres: { methods: ['docs', 'docSearch'] } })
  await act(async () => service(true))
  await show({ q: question })
  expect(document.querySelector('.dc-ask-btn')).toBeNull()
  await enter()
  expect(dialog()).toBeUndefined()
  expect(ask).not.toHaveBeenCalled()
})

it('only offers the current text-bearing file outside drafts, pending files and trash', async () => {
  for (const patch of [{ status: 'draft' }, { status: 'review' }, { status: 'official', officialVersion: 1 }, { kind: 'image' }, { trashedAt: 1 }, { filing: { state: 'pending', by: 'me', at: 1 } }] as const) {
    await act(async () => root.render(<DocAskPanel doc={{ ...doc, ...patch }} />))
    expect(document.querySelector('.dc-askdoc')).toBeNull()
  }
  await act(async () => root.render(<DocAskPanel doc={{ ...doc, status: 'official', officialVersion: doc.version }} />))
  expect(document.querySelector('.dc-askdoc')).toBeTruthy()
  await type('?')
  expect(document.querySelector('.dc-ask-btn')).toBeNull()
})

it('keeps SQLite questions immediate with the original payload', async () => {
  setServed({})
  service(false)
  await show({ doc: doc.id })
  await type(question)
  await enter()
  expect(dialog()).toBeUndefined()
  expect(ask.mock.calls).toEqual([[{ q: question, docId: doc.id }]])
  expect(document.querySelector('.dc-answer')?.textContent).toContain('Next April')
})

it('ignores an unchanged service and explains when a revision invalidates a pending answer', async () => {
  await show({ q: question })
  let finish!: (a: DocAnswer) => void
  ask.mockReturnValueOnce(new Promise<DocAnswer>(resolve => { finish = resolve }))
  await request()
  await confirm()
  await act(async () => service(true))
  expect(document.querySelector('.dc-reading')).toBeTruthy()
  await act(async () => emit({ type: 'docs' }))
  await act(async () => finish(answer))
  expect(document.querySelector('.dc-answer')).toBeNull()
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(L('core.documentQuestions.changed'))
})
