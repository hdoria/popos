// The wiki's screen on PostgreSQL (src/renderer/src/components/Wiki.tsx): with only the team wiki's methods served,
// it asks the server for nothing else and offers none of the SQLite wiki's curator, sources, review, settings,
// import or "Save to wiki" in the chat; pages are still written, read, searched, deleted and restored from their
// history. On SQLite (nothing listed as served) the same screen keeps everything. Every page is made up.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { State } from '../src/renderer/src/store'
import { setServed } from '../src/renderer/src/served'
import { WIKI_METHODS } from '../src/server/postgres-wiki'
import type { WikiPage } from '../src/shared/types'

const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true, matchMedia: () => ({ matches: false }) })
Object.assign(window, { tucano: {} })
Object.assign(globalThis, { ResizeObserver: class { observe(): void {} unobserve(): void {} disconnect(): void {} }, requestAnimationFrame: () => 0, cancelAnimationFrame: () => undefined })

let fake: State
const { asked } = vi.hoisted(() => ({ asked: [] as string[] }))
const PAGE: WikiPage = { title: 'Marcos Lima', kind: 'Pessoa', summary: 'Cliente.', updatedAt: 1, updatedBy: 'ana', body: 'Cliente. Cita [[fontes/2026-01-01 0900 Conversa]].\n', meta: {}, hash: '0123456789abcdef', links: [], missing: [], backlinks: [], file: '' }
const OVERVIEW = { dir: '', pages: [], kinds: [], log: [], pending: 0, findings: 0, server: true, graph: { nodes: [], edges: [] }, recent: [], sources: 0 }
vi.mock('../src/renderer/src/rpc', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/rpc')>()),
  call: async (method: string) => {
    asked.push(method)
    return method === 'wiki' ? OVERVIEW : method === 'wikiPage' ? PAGE : method === 'wikiHistory' ? [] : method === 'wikiChanges' || method === 'wikiSources' ? [] : null
  }
}))
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, useStore: <T,>(select: (s: State) => T): T => select(fake), getState: () => fake }
})
const { createRoot } = await import('react-dom/client')
const { WikiView, KeepInWiki } = await import('../src/renderer/src/components/Wiki')
const base = (await vi.importActual<typeof import('../src/renderer/src/store')>('../src/renderer/src/store')).getState()

let root: Root
const owner = { id: 'ana', name: 'Ana', role: 'owner', about: '' }
const render = async (view: State['view'], node = <WikiView />): Promise<string> => {
  fake = { ...fake, view }
  await act(async () => root.render(node))
  await act(async () => new Promise((r) => setTimeout(r, 10)))
  return document.getElementById('root')!.innerHTML
}

beforeEach(() => {
  fake = { ...base, ready: true, people: [owner], you: 'ana', me: { ...base.me, name: 'Ana' }, agents: [], settings: {} } as unknown as State
  asked.length = 0
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

describe('the wiki on PostgreSQL', () => {
  beforeEach(() => setServed({ postgres: { methods: ['snapshot', ...WIKI_METHODS] } } as never))

  it('opens on pages alone: no settings, sources, curator, review, import or file drop, and asks for nothing else', async () => {
    const html = await render({ kind: 'wiki' })
    expect(html).toContain('wk-empty')
    expect(html).not.toContain('wk-foot')
    expect(html).not.toContain('wk-icon-btn')
    expect(html.match(/<button/g)?.length).toBe(3) // search, new page, write the first page
    expect(new Set(asked)).toEqual(new Set(['wiki']))
  })

  it('reads a page with its history and no sources, and leaves a source or a curator tab empty', async () => {
    const html = await render({ kind: 'wiki', title: 'Marcos Lima' })
    expect(html).toContain('Marcos Lima')
    expect(html).not.toContain('wk-page__source')
    expect(asked).not.toContain('wikiSources')
    for (const view of [{ kind: 'wiki', source: 'fontes/x' }, { kind: 'wiki', tab: 'pending' }, { kind: 'wiki', tab: 'sources' }, { kind: 'wiki', tab: 'review' }] as const) expect(await render(view)).not.toContain('wk-panel')
    expect(asked.every((m) => (WIKI_METHODS as readonly string[]).includes(m)), asked.join()).toBe(true)
  })

  it('offers no "Save to wiki" on a message', async () => {
    expect(await render({ kind: 'chat' } as never, <KeepInWiki messageId="m1" />)).toBe('')
  })
})

describe('the wiki on SQLite', () => {
  it('keeps its sources, curator, settings and import', async () => {
    const html = await render({ kind: 'wiki' })
    expect(html).toContain('wk-foot')
    expect(html).toContain('wk-icon-btn')
    expect(asked).toEqual(expect.arrayContaining(['wiki', 'wikiChanges', 'wikiSources']))
    expect(await render({ kind: 'chat' } as never, <KeepInWiki messageId="m1" />)).toContain('wiki-keep')
  })
})
