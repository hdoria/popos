import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { State } from '../src/renderer/src/store'
import { setServed } from '../src/renderer/src/served'
import { L } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'
import type { Role } from '../src/shared/types'
import { WIKI_METHODS } from '../src/server/postgres-wiki'
import { WIKI_CHANGE_METHODS } from '../src/server/postgres-wiki-changes'
import { WIKI_REVIEW_METHODS } from '../src/server/postgres-wiki-review'

const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true, matchMedia: () => ({ matches: false }) })
Object.assign(window, { tucano: {} })
Object.assign(globalThis, { ResizeObserver: class { observe(): void {} unobserve(): void {} disconnect(): void {} }, requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined })

let fake: State
let root: Root
const { rpc, navigate } = vi.hoisted(() => ({ rpc: vi.fn(), navigate: vi.fn() }))
vi.mock('../src/renderer/src/rpc', async (original) => ({ ...(await original<typeof import('../src/renderer/src/rpc')>()), call: rpc }))
vi.mock('../src/renderer/src/store', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/store')>()), navigate, useStore: <T,>(select: (s: State) => T): T => select(fake)
}))
const { createRoot } = await import('react-dom/client')
const { WikiView } = await import('../src/renderer/src/components/Wiki')
const base = (await import('../src/renderer/src/store')).getState()
const host = document.getElementById('root')!
const buttons = () => [...host.querySelectorAll('button')].map((b) => b.textContent?.trim())
const click = async (label: string) => {
  const button = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === label || b.title === label)
  expect(button, label).toBeDefined()
  expect(button!.disabled).toBe(false)
  await act(async () => button!.click())
}

let failed: Method | undefined
function available(...methods: Method[]) {
  setServed({ postgres: { methods: ['snapshot', ...WIKI_METHODS, ...methods] } })
}

async function render(view: State['view'], role: Role = 'owner') {
  fake = { ...base, ready: true, view, people: [{ id: 'one', name: 'Dora Exemplo', role, about: '' }], you: 'one' }
  await act(async () => root.render(<WikiView />))
}

beforeEach(() => {
  root = createRoot(host)
  failed = undefined
  rpc.mockReset().mockImplementation(async (method: Method, params?: { state?: string }) => {
    if (method === failed) throw new Error('Refusal from server')
    if (method === 'wiki') return { dir: '', pages: [], kinds: [], log: [], pending: 0, findings: 0, server: true, graph: { nodes: [], edges: [] }, recent: [], sources: 0 }
    if (method === 'wikiSources') return []
    if (method === 'wikiSchema') return 'Team instructions'
    if (method === 'wikiReview') return { running: false, findings: [{ id: '7', kind: 'log', text: 'Long history', pages: ['A'], at: 50 }], at: 50 }
    if (method === 'wikiChanges') {
      const state = params?.state ?? 'applied'
      return (state === 'pending' ? ['pending', 'second'] : [state]).map((id) => ({ id, state, at: 1, by: 'one', ops: [{ op: 'create', page: 'A', text: 'Text' }] }))
    }
    return undefined
  })
  navigate.mockClear()
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('offers the review independently and recovers from both review and dismissal failures', async () => {
  available(...WIKI_REVIEW_METHODS)
  await render({ kind: 'wiki', tab: 'review' })
  expect(host.textContent).toContain('Long history')
  expect(buttons()).toContain(L('ui.wiki.reviewTheWiki'))
  expect(buttons()).not.toContain(L('ui.wiki.curatorsChanges'))
  failed = 'wikiRunReview'
  await click(L('ui.wiki.reviewNow'))
  expect(host.textContent).toContain('Refusal from server')
  failed = 'wikiDismissFinding'
  await click(L('ui.wiki.reviewNow'))
  expect(host.textContent).not.toContain('Refusal from server')
  await click(L('ui.wiki.dismiss'))
  expect(rpc).toHaveBeenCalledWith('wikiDismissFinding', { id: '7' })
  expect(host.textContent).toContain('Refusal from server')
  expect(rpc.mock.calls.map(([method]) => method)).not.toContain('wikiChanges')
})

it('lets a member read findings without administrative actions or a schema editor', async () => {
  available(...WIKI_REVIEW_METHODS, 'wikiSchema', 'wikiSaveSchema')
  await render({ kind: 'wiki', tab: 'review' }, 'member')
  expect(host.textContent).toContain('Long history')
  expect(buttons()).not.toContain(L('ui.wiki.reviewNow'))
  expect(buttons()).not.toContain(L('ui.wiki.dismiss'))
  await render({ kind: 'wiki', edit: true }, 'member')
  expect(host.querySelector('.wk-icon-btn')).toBeNull()
  expect(rpc.mock.calls.map(([method]) => method)).not.toContain('wikiSchema')
})

it('handles proposals without the review, omits regenerate and reports a refusal', async () => {
  available(...WIKI_CHANGE_METHODS)
  await render({ kind: 'wiki', tab: 'pending' }, 'admin')
  expect(host.querySelector('.wiki-change--conflict')).not.toBeNull()
  expect(buttons()).not.toContain(L('ui.wiki.regenerateChange'))
  expect(buttons()).not.toContain(L('ui.wiki.reviewTheWiki'))
  failed = 'wikiApplyChange'
  await click(L('ui.wiki.approve'))
  expect(host.textContent).toContain('Refusal from server')
  expect(rpc).toHaveBeenCalledWith('wikiApplyChange', { id: 'pending' })
})

it('edits the schema without folder, Git, import or global settings and keeps the text on failure', async () => {
  available('wikiSchema', 'wikiSaveSchema')
  await render({ kind: 'wiki' })
  await click(L('ui.wiki.wikiSettings'))
  expect(host.querySelector('.wk-settings')?.textContent).toContain(L('ui.wiki.wikiSchema'))
  for (const label of ['ui.wiki.storageFolder', 'ui.wiki.syncWithGit', 'ui.wiki.weeklyReview', 'ui.wiki.importAnObsidianVault']) {
    expect(host.textContent).not.toContain(L(label))
  }
  await click(L('ui.wiki.edit'))
  expect(navigate).toHaveBeenCalledWith({ kind: 'wiki', edit: true })
  await render({ kind: 'wiki', edit: true })
  failed = 'wikiSaveSchema'
  await click(L('ui.wiki.save2'))
  expect(host.textContent).toContain('Refusal from server')
  expect(host.querySelector('textarea')!.value).toBe('Team instructions')
  failed = undefined
  await click(L('ui.wiki.save2'))
  expect(navigate).toHaveBeenLastCalledWith({ kind: 'wiki' })
  expect(rpc.mock.calls.map(([method]) => method)).toEqual(['wiki', 'wikiSchema', 'wikiSaveSchema', 'wikiSaveSchema'])
})

it('sends only the shown pending ids to PostgreSQL, leaving conflicts out of the count and decision', async () => {
  available(...WIKI_CHANGE_METHODS)
  await render({ kind: 'wiki', tab: 'pending' })
  failed = 'wikiApplyWaiting'
  await click(L('ui.wiki.approveAllListcount', { listCount: 2 }))
  expect(rpc).toHaveBeenCalledWith('wikiApplyWaiting', { ids: ['pending', 'second'] })
  expect(host.textContent).toContain('Refusal from server')
})

it('retains the unfiltered batch action on the original client', async () => {
  setServed({})
  await render({ kind: 'wiki', tab: 'pending' })
  failed = 'wikiApplyWaiting'
  await click(L('ui.wiki.approveAllListcount', { listCount: 3 }))
  expect(rpc).toHaveBeenCalledWith('wikiApplyWaiting', {})
})
