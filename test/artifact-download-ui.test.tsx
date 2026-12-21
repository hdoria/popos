// The server page shown in a browser and Electron downloads an attachment under its
// own name. Files with a preview also open in the panel or the image viewer.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Artifact, Person } from '../src/shared/types'
import { setServed } from '../src/renderer/src/served'
import type { State } from '../src/renderer/src/store'

const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
vi.mock('open-bot-avatar/dom', () => ({ mountAvatar: () => new Proxy({}, { get: () => () => {} }) }))
const fire = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock('../src/renderer/src/rpc', async (original) => ({ ...(await original<typeof import('../src/renderer/src/rpc')>()), call: fire }))

let fake: State
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, useStore: <T,>(select: (s: State) => T): T => select(fake), getState: () => fake ?? real.getState(), openPanel: vi.fn(), openLightbox: vi.fn() }
})
const store = await import('../src/renderer/src/store')
const { createRoot } = await import('react-dom/client')
const { ArtifactCard, SidePanel } = await import('../src/renderer/src/components/Panel')

const ana: Person = { id: 'ana', name: 'Ana', role: 'owner', about: '' }
const bia: Person = { id: 'bia', name: 'Bia', role: 'member', about: '' }
const art = (p: Partial<Artifact>): Artifact => ({ id: 'a1', agentId: 'lia', conversationId: 'c1', messageId: 'm1', kind: 'file', name: 'Comparativo_Email_Reluzir_BRAXT.docx', title: 'Comparativo e-mail Reluzir', source: '/x', size: 38_000, createdAt: 1, ...p })

const web = (on: boolean): void => {
  ;(window as { __TUCANO_WEB__?: boolean }).__TUCANO_WEB__ = on
  ;(globalThis as { __TUCANO_WEB__?: boolean }).__TUCANO_WEB__ = on
}
// What a click on the card's download made: the link the browser follows, under the file's name.
let links: { href: string; download: string }[]
const realCreate = document.createElement.bind(document)

let root: Root
const render = async (a: Artifact, you: Person = ana, view: 'card' | 'panel' = 'card'): Promise<void> => {
  fake = { ...store.getState(), ready: true, people: [ana, bia], you: you.id, artifacts: [a], panel: view === 'panel' ? { kind: 'artifact', id: a.id } : null, panelWide: true }
  await act(async () => root.render(view === 'panel' ? <SidePanel /> : <ArtifactCard id={a.id} />))
}
const buttons = (): string[] => [...document.querySelectorAll('button')].map((b) => b.textContent ?? '')
const click = async (text: string): Promise<void> => {
  const b = [...document.querySelectorAll('button')].find((x) => x.textContent === text)!
  await act(async () => void b.dispatchEvent(new window.Event('click', { bubbles: true })))
}
const clickCard = async (): Promise<void> => {
  const b = document.querySelector('.artifact-card__main, .artifact-image__show')!
  await act(async () => void b.dispatchEvent(new window.Event('click', { bubbles: true })))
}

beforeEach(() => {
  web(true)
  setServed({ postgres: { methods: ['artifactText', 'docs'] } })
  root = createRoot(document.getElementById('root')!)
  links = []
  document.createElement = ((tag: string) => {
    const el = realCreate(tag)
    if (tag === 'a') (el as unknown as { click: () => void }).click = () => links.push({ href: el.getAttribute('href') ?? '', download: el.getAttribute('download') ?? '' })
    return el
  }) as typeof document.createElement
})
afterEach(async () => {
  await act(async () => root.unmount())
  document.createElement = realCreate
  web(false)
  setServed({})
  vi.clearAllMocks()
})

describe('attachment downloads on the server page', () => {
  it('a .docx card offers Download, not an Open that would show nothing, and a click downloads it', async () => {
    await render(art({}))
    expect(buttons()).toContain('Baixar')
    expect(buttons()).not.toContain('Abrir')
    fire.mockClear() // Ignore the card's initial request for Documentos.
    await click('Baixar')
    await clickCard()
    const href = `./artifact/a1/${encodeURIComponent('Comparativo_Email_Reluzir_BRAXT.docx')}?download=1`
    expect(links).toEqual([
      { href, download: 'Comparativo_Email_Reluzir_BRAXT.docx' },
      { href, download: 'Comparativo_Email_Reluzir_BRAXT.docx' }
    ])
    expect(store.openPanel).not.toHaveBeenCalled()
    expect(fire).not.toHaveBeenCalled()
  })

  it('a file the browser shows keeps Open (the panel), with Download beside it', async () => {
    const pdf = art({ kind: 'pdf', name: 'relatório.pdf', title: 'Relatório' })
    await render(pdf)
    expect(buttons()).toEqual(expect.arrayContaining(['Abrir', 'Baixar']))
    await click('Abrir')
    expect(store.openPanel).toHaveBeenCalledWith({ kind: 'artifact', id: 'a1' })
    await click('Baixar')
    // (linkedom hands the address back decoded; a browser sends it encoded)
    expect(links.map((l) => ({ ...l, href: decodeURIComponent(l.href) }))).toEqual([{ href: './artifact/a1/relatório.pdf?download=1', download: 'relatório.pdf' }])
    await render(pdf, ana, 'panel')
    const src = document.querySelector('.side-panel__body iframe')!.getAttribute('src')!
    expect(decodeURIComponent(src)).toBe('./artifact/a1/relatório.pdf#navpanes=0&view=FitH')
    expect(document.querySelector('.side-panel__head button[title="relatório.pdf"]')?.textContent?.trim()).toBe('Baixar')
  })

  it('an image (a PNG, an SVG) has Download under it, for a member too', async () => {
    await render(art({ kind: 'image', name: 'fluxo-atendimento-brenda.svg', title: 'fluxo-atendimento-brenda.svg' }), bia)
    expect(buttons()).toContain('Baixar')
    await click('Baixar')
    expect(links).toEqual([{ href: './artifact/a1/fluxo-atendimento-brenda.svg?download=1', download: 'fluxo-atendimento-brenda.svg' }])
    await clickCard()
    expect(store.openLightbox).toHaveBeenCalledWith([{ url: './artifact/a1/fluxo-atendimento-brenda.svg', title: 'fluxo-atendimento-brenda.svg', artifact: { id: 'a1', name: 'fluxo-atendimento-brenda.svg' } }], 0)
  })

  it('lets a member download from the panel when the file has no preview', async () => {
    const file = art({ name: 'arquivo.zip' })
    await render(file, bia, 'panel')
    const fallback = document.querySelector('.side-panel__empty button')!
    expect(fallback.textContent?.trim()).toBe('Baixar')
    fire.mockClear()
    await act(async () => void fallback.dispatchEvent(new window.Event('click', { bubbles: true })))
    expect(links).toEqual([{ href: './artifact/a1/arquivo.zip?download=1', download: file.name }])
    expect(fire).not.toHaveBeenCalled()
  })

  it('stacks Open and Download below the subline when the text is taller than 3 rows', async () => {
    const cbs: ResizeObserverCallback[] = []
    class RO {
      constructor(cb: ResizeObserverCallback) { cbs.push(cb) }
      observe() {}
      disconnect() {}
    }
    ;(globalThis as unknown as { ResizeObserver: typeof ResizeObserver }).ResizeObserver = RO as unknown as typeof ResizeObserver
    await render(art({ kind: 'pdf', name: 'report.pdf', title: 'A very long title that wraps across several lines in a narrow card' }))
    const card = document.querySelector('.artifact-card') as HTMLElement
    const text = document.querySelector('.artifact-card__text') as HTMLElement
    Object.defineProperty(text, 'offsetHeight', { configurable: true, get: () => 80 })
    for (const cb of cbs) await act(async () => cb([], [] as unknown as ResizeObserver))
    expect(card.className).toContain('is-stacked')
    const actions = document.querySelector('.artifact-card__actions')
    expect([...actions!.querySelectorAll('button')].map(b => b.textContent)).toEqual(['Abrir', 'Baixar'])
    delete (globalThis as unknown as { ResizeObserver?: typeof ResizeObserver }).ResizeObserver
  })
})
