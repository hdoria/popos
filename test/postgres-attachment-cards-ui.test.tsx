import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, test, vi } from 'vitest'
import { setServed } from '../src/renderer/src/served'
import type { State } from '../src/renderer/src/store'
import { L } from '../src/shared/lang'
import type { Artifact, Message } from '../src/shared/types'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
Object.assign(window, { __TUCANO_WEB__: true })
let fake: State
const rpc = vi.hoisted(() => vi.fn())
vi.mock('../src/renderer/src/rpc', async (original) => ({ ...(await original<typeof import('../src/renderer/src/rpc')>()), call: rpc }))
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return {
    ...real, useStore: <T,>(select: (s: State) => T): T => select(fake), getState: () => fake ?? real.getState(),
    openLightbox: vi.fn(), openPanel: vi.fn(), saveArtifact: vi.fn(), toast: vi.fn()
  }
})
const { createRoot } = await import('react-dom/client')
const { MessageRow } = await import('../src/renderer/src/components/Conversation')
const { Dialogs } = await import('../src/renderer/src/components/Dialogs')
const store = await import('../src/renderer/src/store')
const msg: Message = { id: 'm1', author: { kind: 'person', id: 'one' }, conversationId: 'c1', text: '', at: 1 }
const file = (name: string, kind: Artifact['kind']): Artifact => ({
  id: name, agentId: '', conversationId: msg.conversationId, messageId: msg.id, kind, name, title: name, source: 'anexo', size: 42, createdAt: 1
})
const host = document.getElementById('root')!
const keep = `button[aria-label="${L('ui.docs.saveToDocs.keepInDocuments')}"]`
const click = async (selector: string) => { await act(async () => document.querySelector<HTMLButtonElement>(selector)!.click()) }
const render = async (message = msg) => { await act(async () => root.render(<><MessageRow message={message} grouped /><Dialogs /></>)) }
let root: Root

beforeEach(() => {
  root = createRoot(host)
  setServed({ postgres: { methods: ['docs', 'docSaveArtifact'] } })
  fake = {
    ...store.getState(), ready: true, you: 'one', conversations: [{ kind: 'channel', id: 'c1', name: 'Work', members: [] }],
    artifacts: [file('a.png', 'image'), file('b.png', 'image'), file('c.docx', 'file'), file('d.zip', 'file'), file('e.pdf', 'pdf')]
  }
  rpc.mockImplementation(async (method) => method === 'docs'
    ? { folders: [{ id: 'mine', name: 'Mine', parentId: null, privateTo: 'one' }], can: { mine: 'edit' }, docs: [] }
    : { id: 'doc', folderId: 'mine' })
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
  vi.clearAllMocks()
})

it('keeps each eligible attachment without a side panel, separately from viewing and downloading it', async () => {
  await render()
  expect(host.querySelectorAll(keep)).toHaveLength(3)
  expect(host.querySelector('button button')).toBeNull()
  for (const [selector, id] of [['.artifact-image:nth-child(2)', 'b.png'], ['.artifact-card:nth-child(3)', 'c.docx']] as const) {
    await click(`${selector} ${keep}`)
    expect(host.querySelector('.dc-picker')).toBeNull() // the card would clip it
    await click('.dc-picker .modal__foot .btn--primary')
    expect(document.querySelector('.modal__card:not(.dc-picker)')?.textContent).toContain(id)
    await click('.modal__card:not(.dc-picker) .btn--primary')
    expect(rpc).toHaveBeenCalledWith('docSaveArtifact', expect.objectContaining({ artifactId: id, folderId: 'mine', consent: true }))
  }
  expect(store.openPanel).not.toHaveBeenCalled()
  expect(store.openLightbox).not.toHaveBeenCalled()
  expect(store.saveArtifact).not.toHaveBeenCalled()
  await click('.artifact-image__show')
  expect(store.openLightbox).toHaveBeenCalledWith(expect.any(Array), 0)
  await click('.artifact-card__main')
  expect(store.saveArtifact).toHaveBeenCalledWith(fake.artifacts[2])
})

it.each([true, false])('leaves existing cards alone when saving is unavailable or on SQLite (postgres=%s)', async (postgres) => {
  setServed(postgres ? { postgres: { methods: ['docs'] } } : {})
  await render()
  expect(host.querySelector(keep)).toBeNull()
  expect(host.querySelectorAll('.artifact-image__show')).toHaveLength(2)
  expect(host.querySelectorAll('.artifact-card__main')).toHaveLength(3)
})

const made = { ...msg, author: { kind: 'agent', id: 'maker' }, text: 'Here is the plan.' } satisfies Message

test.each(['completo', 'leve'] as const)('shows a file an agent made as one a person sent (%s)', async (viewMode) => {
  fake = { ...fake, settings: { ...fake.settings, viewMode }, artifacts: [file('plan.docx', 'file')] }
  await render(made)
  expect(host.textContent).toContain('Here is the plan.')
  expect(host.textContent).toContain('plan.docx')
  expect(host.querySelectorAll('.artifact-card__main')).toHaveLength(1)
  await click('.artifact-card__main')
  expect(store.saveArtifact).toHaveBeenCalledWith(fake.artifacts[0])
})

test('keeps a file an agent made in Documents, and shows none under what a routine writes', async () => {
  fake = { ...fake, artifacts: [file('plan.docx', 'file')] }
  await render(made)
  await click(`.artifact-card ${keep}`)
  await click('.dc-picker .modal__foot .btn--primary')
  await click('.modal__card:not(.dc-picker) .btn--primary')
  expect(rpc).toHaveBeenCalledWith('docSaveArtifact', expect.objectContaining({ artifactId: 'plan.docx', consent: true }))
  await render({ ...made, author: { kind: 'routine', id: 'daily' } })
  expect(host.querySelector('.artifact-card')).toBeNull()
})
