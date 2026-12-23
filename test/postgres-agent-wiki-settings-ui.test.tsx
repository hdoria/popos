// The agent editor confirms archive and restore, and closes on stale state. Its wiki box is off for a new agent and sent only
// once ticked; for an agent, shown as the server says and sent only once touched, so a save that leaves it alone
// keeps the server's value, even one another manager changed while the editor was open.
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
      // The models to pick from are read as the editor opens; these tests are about what it saves.
      if (method === 'aiOptions') {
        return { accounts: [], providers: [], default: null }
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
  return { ...real, useStore: <T,>(select: (s: State) => T): T => select({ ...real.getState(), agents: [desk] } as State) }
})
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
// React types into a field through `input` events only where the document says it has them.
Object.assign(document, { oninput: null })
const { createRoot } = await import('react-dom/client')
const { setAgentAccess } = await import('../src/renderer/src/postgres-agents')
const { setServed } = await import('../src/renderer/src/served')
const { AgentEditor } = await import('../src/renderer/src/components/PostgresAgents')

const flush = (): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, 0))))
const box = (): HTMLInputElement => document.querySelector('input[type="checkbox"]') as HTMLInputElement
const click = (el: Element): Promise<void> => act(async () => void el.dispatchEvent(new window.Event('click', { bubbles: true })))
const tick = async (): Promise<void> => {
  const el = box()
  await act(async () => {
    el.checked = !el.checked
    el.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
}
const saveButton = (): Element => [...document.querySelectorAll('button.btn--primary')].at(-1)!
const nameField = (): HTMLInputElement => [...document.querySelectorAll('label.field')].find((l) => l.querySelector('.field__label')?.textContent === L('ui.postgresAgents.name'))!.querySelector('input') as HTMLInputElement
const type = async (input: HTMLInputElement, value: string): Promise<void> => {
  if (!input.getAttribute('type')) input.setAttribute('type', 'text')
  let proto: object | null = Object.getPrototypeOf(input)
  let set: ((v: string) => void) | undefined
  while (proto && !set) (set = Object.getOwnPropertyDescriptor(proto, 'value')?.set), (proto = Object.getPrototypeOf(proto))
  await act(async () => {
    set!.call(input, value)
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}
const remount = (): void => {
  act(() => root.unmount())
  root = createRoot(document.getElementById('root')!)
  calls.length = 0
}
let root: ReturnType<typeof createRoot>

describe('the agent editor on PostgreSQL', () => {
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

  const button = (key: string) => [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === L(key))

  it('confirms the saved agent, cancels without losing edits, then archives only its id', async () => {
    const close = vi.fn()
    await act(async () => root.render(<AgentEditor id={desk.id} onClose={close} />))
    await type(nameField(), 'Unsaved')
    await click(button('ui.pages.archive')!)
    expect(document.body.textContent).toContain(L('ui.pages.archiveName', { name: desk.name }))
    expect(calls).toEqual([])
    await click(button('ui.dialogs.cancel')!)
    expect(nameField().value).toBe('Unsaved')
    await click(button('ui.pages.archive')!)
    const confirm = saveButton()
    await act(async () => {
      confirm.dispatchEvent(new window.Event('click', { bubbles: true }))
      confirm.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
    expect(calls).toEqual([{ method: 'archiveAgent', params: { id: desk.id, archived: true } }])
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('offers only restoration of an archived agent and keeps a refusal visible', async () => {
    const close = vi.fn()
    desk = { ...desk, archived: true }
    await act(async () => root.render(<AgentEditor id={desk.id} onClose={close} />))
    expect(document.querySelector('textarea')).toBeNull()
    expect(calls).toEqual([])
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
    const close = vi.fn()
    const show = () => act(async () => root.render(<AgentEditor id={desk.id} onClose={close} />))
    setServed({ postgres: { methods: ['createAgent', 'updateAgent'] } })
    await show()
    expect(button('ui.pages.archive')).toBeUndefined()
    setServed({ postgres: { methods: ['createAgent', 'updateAgent', 'archiveAgent'] } })
    await show()
    await click(button('ui.pages.archive')!)
    desk = { ...desk, archived: true }
    await show()
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(close).toHaveBeenCalled()
    expect(calls).toEqual([])
  })

  it('is off for a new agent and goes with the save only once ticked', async () => {
    await act(async () => root.render(<AgentEditor onClose={() => undefined} />))
    expect(document.body.textContent).toContain(L('ui.postgresAgents.readWiki'))
    expect(button('ui.pages.archive')).toBeUndefined()
    expect(box().checked).toBe(false)
    await type(nameField(), 'Helper')
    await click(saveButton())
    await flush()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe('createAgent')
    expect(calls[0]!.params).not.toHaveProperty('wiki')

    remount()
    await act(async () => root.render(<AgentEditor onClose={() => undefined} />))
    await type(nameField(), 'Helper')
    await tick()
    expect(box().checked).toBe(true)
    await click(saveButton())
    await flush()
    expect(calls[0]).toMatchObject({ method: 'createAgent', params: { wiki: 'read' } })
  })

  it('shows what the server says, keeps it when untouched, and sends it once touched', async () => {
    desk = { ...desk, wiki: 'read' }
    await act(async () => root.render(<AgentEditor id="a1" onClose={() => undefined} />))
    expect(box().checked).toBe(true)
    // Another manager turns it off while this editor is open: the box follows, and a save leaves it alone.
    desk = { ...desk, wiki: 'none' }
    await act(async () => root.render(<AgentEditor id="a1" onClose={() => undefined} />))
    expect(box().checked).toBe(false)
    await click(saveButton())
    await flush()
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe('updateAgent')
    expect(calls[0]!.params).not.toHaveProperty('wiki')

    // A save leaves the editor waiting for the server; a fresh one sends the box once touched.
    remount()
    await act(async () => root.render(<AgentEditor id="a1" onClose={() => undefined} />))
    await tick()
    await click(saveButton())
    await flush()
    expect(calls[0]).toMatchObject({ method: 'updateAgent', params: { id: 'a1', wiki: 'read' } })
  })
})
