// Archiving an agent and bringing it back are confirmed, and the window closes on stale state. The wiki switch on the
// agent's page is shown as the server says and sent only once touched, so a save that leaves it alone keeps the server's
// value, even one another manager changed while the page was open.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { L } from '../src/shared/lang'
import type { Agent } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'

const calls: { method: string; params: unknown }[] = []
let failure: string | undefined
vi.mock('../src/renderer/src/rpc', async (original) => {
  const real = await original<typeof import('../src/renderer/src/rpc')>()
  return {
    ...real,
    call: async (method: string, params: unknown) => {
      // Read as the page opens; these tests are about what it saves.
      if (method === 'aiOptions') {
        return { accounts: [], providers: [], default: null }
      }
      if (method === 'docs') {
        return { can: {}, dates: [], docs: [], folders: [], forAll: [] }
      }
      calls.push({ method, params })
      if (failure) throw new Error(failure)
      return {}
    }
  }
})
let desk = { id: 'a1', name: 'Desk', handle: 'desk', role: '', color: 'sky', instructions: '', modelId: '', effort: 'low', limit: 0, used: 0, grants: {}, memory: 'read', wiki: 'none', computer: false, archived: false } as Agent
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, useStore: <T,>(select: (s: State) => T): T => select({ ...real.getState(), agents: [desk], docsRev: 0 } as State) }
})
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
// React types into a field through `input` events only where the document says it has them.
Object.assign(document, { oninput: null })
const { createRoot } = await import('react-dom/client')
const { setAgentAccess } = await import('../src/renderer/src/postgres-agents')
const { setServed } = await import('../src/renderer/src/served')
const { AgentArchiveDialog } = await import('../src/renderer/src/components/AgentArchive')
const { PostgresAgentPage } = await import('../src/renderer/src/components/PostgresAgentPage')
const { setTab } = await import('../src/renderer/src/store')

const flush = (): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, 0))))
const wiki = (): Element => document.querySelector('[role="switch"]')!
const click = (el: Element): Promise<void> => act(async () => void el.dispatchEvent(new window.Event('click', { bubbles: true })))
const primary = (): Element => [...document.querySelectorAll('button.btn--primary')].at(-1)!
let root: ReturnType<typeof createRoot>

const button = (key: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === L(key))

const ask = (close: () => void) => act(async () => { root.render(<AgentArchiveDialog id={desk.id} onClose={close} />) })
const page = async (tab: string): Promise<void> => {
  setTab('agent', tab)
  await act(async () => { root.render(<PostgresAgentPage id={desk.id} />) })
  await flush()
}

describe('archiving an agent, and the wiki on its page, on PostgreSQL', () => {
  beforeEach(() => {
    calls.length = 0
    failure = undefined
    desk = { ...desk, wiki: 'none', archived: false }
    setAgentAccess({ service: 'available', manage: true })
    root = createRoot(document.getElementById('root')!)
  })
  afterEach(() => {
    act(() => root.unmount())
    setAgentAccess(undefined)
    setServed({})
  })

  it('archives only once confirmed, sending only its id', async () => {
    const close = vi.fn<() => void>()
    await ask(close)
    expect(document.body.textContent).toContain(L('ui.pages.archiveName', { name: desk.name }))
    await click(button('ui.dialogs.cancel')!)
    expect(calls).toEqual([])
    expect(close).toHaveBeenCalledTimes(1)
    const confirm = primary()
    await act(async () => {
      confirm.dispatchEvent(new window.Event('click', { bubbles: true }))
      confirm.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
    expect(calls).toEqual([{ method: 'archiveAgent', params: { id: desk.id, archived: true } }])
    expect(close).toHaveBeenCalledTimes(2)
  })

  it('offers only restoration of an archived agent and keeps a refusal visible', async () => {
    const close = vi.fn<() => void>()
    desk = { ...desk, archived: true }
    await ask(close)
    failure = 'No places left'
    await click(button('ui.dialogs.reactivate')!)
    expect(calls).toEqual([{ method: 'archiveAgent', params: { id: desk.id, archived: false } }])
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(failure)
    expect(close).not.toHaveBeenCalled()
    await act(async () => setAgentAccess({ service: 'available', manage: false }))
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(close).toHaveBeenCalled()
  })

  it('does not offer an absent method or turn a stale confirmation into the opposite action', async () => {
    const close = vi.fn<() => void>()
    const more = () => document.querySelector(`[aria-label="${L('ui.pages.moreActions')}"]`)
    setServed({ postgres: { methods: ['createAgent', 'updateAgent'] } })
    await page('perfil')
    expect(more()).toBeNull()
    setServed({ postgres: { methods: ['createAgent', 'updateAgent', 'archiveAgent'] } })
    await page('perfil')
    expect(more()).not.toBeNull()
    await ask(close)
    desk = { ...desk, archived: true }
    await ask(close)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(close).toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('shows the wiki as the server says, keeps it when untouched, and sends it once touched', async () => {
    desk = { ...desk, wiki: 'read' }
    await page('ferramentas')
    expect(wiki().getAttribute('aria-checked')).toBe('true')
    // Another manager turns it off while this page is open: the switch follows, with nothing to save.
    desk = { ...desk, wiki: 'none' }
    await page('ferramentas')
    expect(wiki().getAttribute('aria-checked')).toBe('false')
    expect(button('ui.dialogs.save')).toBeUndefined()
    await click(wiki())
    expect(wiki().getAttribute('aria-checked')).toBe('true')
    // The save is there on the other tabs too.
    await page('perfil')
    await click(button('ui.dialogs.save')!)
    await flush()
    expect(calls).toEqual([{ method: 'updateAgent', params: { id: 'a1', wiki: 'read' } }])
  })
})
