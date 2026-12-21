// Exercise the thread panel and the real event reducer with the server replaced at the RPC boundary.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { L } from '../src/shared/lang'
import type { CoreEvent } from '../src/shared/rpc'
import type { Conversation, Message } from '../src/shared/types'
import { setServed } from '../src/renderer/src/served'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(document, { oninput: null })
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
  cancelAnimationFrame: clearTimeout
})
const channel: Conversation = { id: 'room', kind: 'channel', name: 'ops', members: [], createdBy: 'me' }
const first: Message = { id: 'first', conversationId: channel.id, author: { kind: 'person', id: 'me' }, at: 1, text: 'Plan' }
let emit: (e: CoreEvent) => void
const request = vi.fn()
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: async (method: string, params: unknown) => {
    if (method === 'editThreadSummary' || method === 'summarizeThreadNow') return request(method, params)
    if (method === 'snapshot') return {
      you: 'me', people: [{ id: 'me', name: 'Sam', role: 'member', about: '' }],
      settings: { language: 'en', theme: 'system' }, agents: [], messages: [], conversations: [],
      connectors: [], approvals: [], memories: [], artifacts: [], computers: [], browsers: [], routines: [], skills: []
    }
  }
}))
const { createRoot } = await import('react-dom/client')
const { ConversationView } = await import('../src/renderer/src/components/Conversation')
const store = await import('../src/renderer/src/store')
await store.start()

let root: Root
beforeEach(() => {
  setServed({ postgres: { methods: ['editThreadSummary', 'summarizeThreadNow'] } })
  emit({ type: 'agent_access', access: { service: 'available', manage: false } })
  request.mockReset()
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  emit({ type: 'conversation_removed', id: channel.id })
  setServed({})
})

async function show(conv: Partial<Conversation> = {}, message: Partial<Message> = {}) {
  await act(async () => {
    emit({ type: 'conversation', conversation: { ...channel, ...conv } })
    emit({ type: 'message', message: { ...first, ...message } })
    store.openThread(first.id)
    root.render(<ConversationView id={channel.id} />)
  })
}
const toggle = () => document.querySelector<HTMLButtonElement>(`button[aria-label="${L('ui.conversation.threadSummary')}"]`)
const field = () => document.querySelector<HTMLTextAreaElement>('.summary textarea')!
const generate = () => document.querySelector<HTMLButtonElement>('.summary__head .btn')
const save = () => document.querySelector<HTMLButtonElement>('.summary .btn--primary')
const click = (el: HTMLButtonElement | null) => act(async () => el!.click())
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), text)
  field().dispatchEvent(new window.Event('input', { bubbles: true }))
})
const saved = (text: string, at: number, rootId = first.id, conversationId = channel.id) =>
  emit({ type: 'thread_summary', rootId, conversationId, summary: { text, at, until: 1 } })

it('allows a DM owner to create and clear by version even without the AI service, retaining a refused edit', async () => {
  emit({ type: 'agent_access', access: { service: 'unavailable', manage: false } })
  await show({ kind: 'dm', owner: 'me' })
  await click(toggle())
  expect(field().value).toBe('')
  expect(generate()?.disabled).toBe(true)
  expect(request).not.toHaveBeenCalled()
  await type('Draft')
  request.mockRejectedValueOnce(new Error('Refused'))
  await click(save())
  expect(request).toHaveBeenCalledWith('editThreadSummary', { rootId: 'first', text: 'Draft', expectedAt: 0 })
  expect(store.getState().toasts.at(-1)?.text).toContain('Refused')
  expect(field().value).toBe('Draft')
  await click(save())
  act(() => saved('Draft', 4))
  expect(save()).toBeNull()
  await type('')
  await click(save())
  expect(request).toHaveBeenLastCalledWith('editThreadSummary', { rootId: 'first', text: '', expectedAt: 4 })
  act(() => saved('', 5))
  expect(field().value).toBe('')
  expect(save()).toBeNull()
  await type('Next')
  await click(save())
  expect(request).toHaveBeenLastCalledWith('editThreadSummary', { rootId: 'first', text: 'Next', expectedAt: 5 })
})

it('keeps a concurrent draft until discarded and never carries a draft to another thread', async () => {
  await show()
  await click(toggle())
  await type('Local')
  expect(generate()?.disabled).toBe(true)
  act(() => saved('Other session', 5))
  expect(field().value).toBe('Local')
  expect(save()).toBeNull()
  expect(document.querySelector('.summary')?.textContent).toContain(L('ui.conversation.threadSummaryConflict'))
  await click(document.querySelector('.summary .row button'))
  expect(field().value).toBe('Other session')
  await type('Private draft')
  act(() => {
    emit({ type: 'message', message: { ...first, id: 'second' } })
    store.openThread('second')
  })
  expect(field().value).toBe('')
  expect(request).not.toHaveBeenCalled()
})

it('only generates on request, re-enables after failure and permits generation after a clear', async () => {
  await show({}, { threadSummary: { text: 'Already covered', until: 1, at: 5 } })
  await click(toggle())
  expect(generate()?.disabled).toBe(true)
  act(() => saved('', 6))
  expect(generate()?.disabled).toBe(false)
  expect(request).not.toHaveBeenCalled()
  request.mockRejectedValueOnce(new Error('No response'))
  await click(generate())
  expect(request).toHaveBeenCalledWith('summarizeThreadNow', { rootId: 'first' })
  expect(store.getState().toasts.at(-1)?.text).toContain('No response')
  expect(generate()?.disabled).toBe(false)
  let finish!: () => void
  request.mockReturnValueOnce(new Promise<void>((resolve) => { finish = resolve }))
  await click(generate())
  expect(generate()?.disabled).toBe(true)
  expect(field().hasAttribute('readOnly')).toBe(true)
  await act(async () => {
    saved('Generated', 7)
    finish()
  })
  expect(field().value).toBe('Generated')
  expect(generate()?.disabled).toBe(true)
  act(() => emit({ type: 'message', message: { ...first, id: 'reply', threadId: first.id, at: 8 } }))
  expect(generate()?.disabled).toBe(false)
})

it('shows the saved channel summary read only to a member who cannot update it', async () => {
  await show({ createdBy: 'other' }, { threadSummary: { text: 'Schedule', at: 4, until: 1 } })
  await click(toggle())
  // linkedom leaves the initial textarea value in defaultValue.
  expect(field().defaultValue).toBe('Schedule')
  expect(field().hasAttribute('readOnly')).toBe(true)
  expect(generate()).toBeNull()
  expect(save()).toBeNull()
  act(() => saved('Update', 5))
  expect(field().value).toBe('Update')
})

it('hides unavailable operations, pairs, archives and another person’s DM', async () => {
  setServed({ postgres: { methods: [] } })
  await show()
  expect(toggle()).toBeNull()
  setServed({ postgres: { methods: ['editThreadSummary'] } })
  await show()
  await click(toggle())
  expect(generate()).toBeNull()
  for (const conv of [{ pair: true }, { archived: true }, { kind: 'dm', owner: 'other' }] as const) {
    await show(conv)
    expect(toggle()).toBeNull()
    expect(field()).toBeNull()
  }
})

it('ignores unseen roots, replies, another conversation, old events and a replay after losing access', () => {
  emit({ type: 'conversation', conversation: channel })
  emit({ type: 'message', message: first })
  emit({ type: 'message', message: { ...first, id: 'reply', threadId: first.id } })
  saved('Missing', 5, 'missing')
  saved('Wrong', 5, first.id, 'elsewhere')
  saved('Nested', 5, 'reply')
  expect(store.messagesIn(store.getState(), channel.id).map((m) => m.threadSummary)).toEqual([undefined, undefined])
  saved('', 6)
  saved('Old', 5)
  saved('Duplicate', 6)
  emit({ type: 'message', message: first })
  emit({ type: 'message', message: { ...first, threadSummary: { text: 'Stale copy', at: 4, until: 1 } } })
  expect(store.messageById(store.getState(), first.id)?.threadSummary).toEqual({ text: '', at: 6, until: 1 })
  emit({ type: 'conversation_removed', id: channel.id })
  saved('Late', 7)
  expect(store.messagesIn(store.getState(), channel.id)).toEqual([])
})

it('keeps the unversioned edit on the legacy client', async () => {
  setServed({})
  await show({}, { threadSummary: { text: 'Before', until: 1, at: 5 } })
  await click(toggle())
  await type('After')
  await click(save())
  expect(request).toHaveBeenCalledWith('editThreadSummary', { rootId: 'first', text: 'After' })
})

it('drops earlier channel summaries at the first invite, including stale message and summary deliveries', async () => {
  const recap = { text: 'Before the team', at: 8, until: 1 }
  await show()
  await click(toggle())
  act(() => saved(recap.text, recap.at))
  expect(field().value).toBe(recap.text)
  act(() => emit({ type: 'invites', summaryFloor: 2 }))
  expect(toggle()).toBeNull()
  expect(field()).toBeNull()
  act(() => {
    saved('Delayed', 9)
    emit({ type: 'message', message: { ...first, threadSummary: recap } })
  })
  expect(store.getState().messages[channel.id]![0]!.threadSummary).toBeUndefined()
  await show({ kind: 'dm', owner: 'me' }, { threadSummary: recap })
  expect(store.getState().messages[channel.id]![0]!.threadSummary).toEqual(recap)
})

it('offers another summary when two replies arrive in the same millisecond', async () => {
  await show({ kind: 'dm', owner: 'me' })
  await click(toggle())
  const reply = (id: string) => emit({ type: 'message', message: { ...first, id, threadId: first.id, at: 8 } })
  const covered = (throughId: string, at: number) => emit({
    type: 'thread_summary', rootId: first.id, conversationId: channel.id,
    summary: { text: 'Decision', at, until: 8, coveredIds: throughId === 'later' ? ['included', 'later'] : ['included'] }
  })
  act(() => { reply('included'); covered('included', 9) })
  expect(generate()?.disabled).toBe(true)
  act(() => reply('later'))
  expect(generate()?.disabled).toBe(false)
  act(() => covered('later', 10))
  expect(generate()?.disabled).toBe(true)
})

it('uses server coverage even when earlier replies load after a newer one', async () => {
  await show({ kind: 'dm', owner: 'me' })
  await click(toggle())
  act(() => {
    for (const id of ['later', 'included']) emit({ type: 'message', message: { ...first, id, threadId: first.id, at: 8 } })
    emit({ type: 'thread_summary', rootId: first.id, conversationId: channel.id,
      summary: { text: 'Decision', at: 10, until: 8, coveredIds: ['included'] } })
  })
  expect(generate()?.disabled).toBe(false)
})
