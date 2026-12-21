// The Documents reading pane, with a fake RPC boundary: a Word file whose first read failed gets its text from an
// identical re-upload (same id, name and version), and the open pane reads it again once the tree says so.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setServed } from '../src/renderer/src/served'
import type { Doc, DocsTree } from '../src/shared/docs'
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

const unread: Doc = {
  id: 'report', folderId: 'mine', name: 'Report.docx', kind: 'docx', summary: '', size: 12, hash: 'h', version: 1,
  origin: {}, createdBy: 'person:me', createdAt: 1, updatedBy: 'person:me', updatedAt: 2, trashedAt: null,
  status: null, officialVersion: null, statusBy: null, statusAt: null, statusNote: '', routineId: null, catalogedAt: null, filing: null,
  textless: true
}
const { textless: _, ...read } = { ...unread, summary: 'Fictitious quarterly figures' }
let tree: DocsTree
let text: string | null
const docText = vi.fn()
let emit: (e: CoreEvent) => void
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: async (method: string, params: unknown) => {
    if (method === 'docs') return tree
    if (method === 'docText') return docText(params)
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
await store.start()

const treeWith = (doc: Doc): DocsTree => ({
  folders: [{ id: 'mine', parentId: null, name: 'My files', rule: '', access: null, privateTo: 'me', needsApproval: false, createdBy: 'person:me', createdAt: 1 }],
  docs: [doc], dates: [], can: { mine: 'edit' }, forAll: []
})
let root: Root
beforeEach(() => {
  setServed({ postgres: { methods: ['docs', 'docText', 'docHistory'] } })
  tree = treeWith(unread)
  text = null
  docText.mockReset().mockImplementation(async () => ({ text }))
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

const reading = () => document.querySelector('.fv-reading')?.textContent

it('reads the open file again when an identical upload filled its text, and only then', async () => {
  await act(async () => {
    store.navigate({ kind: 'documents', doc: unread.id })
    root.render(<DocumentsView />)
  })
  expect(reading()).toBe(L('ui.docs.docView.iCouldntReadThisFileRight'))
  expect(docText).toHaveBeenCalledTimes(1)

  // A change elsewhere: this file still has no text, so the pane asks for nothing.
  await act(async () => emit({ type: 'docs' }))
  expect(docText).toHaveBeenCalledTimes(1)

  // The same bytes uploaded again were read: same id, name and version, and now text.
  text = 'Fictitious quarterly figures'
  tree = treeWith(read)
  await act(async () => emit({ type: 'docs' }))
  expect(reading()).toBe('Fictitious quarterly figures')
  expect(docText).toHaveBeenCalledTimes(2)

  await act(async () => emit({ type: 'docs' }))
  expect(docText).toHaveBeenCalledTimes(2)
})
