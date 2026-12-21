// Exercise the channel panel and the real event reducer with the server replaced at the RPC boundary.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { L } from '../src/shared/lang'
import type { ChannelSummaryView, CoreEvent } from '../src/shared/rpc'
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
const first: Message = { id: 'first', conversationId: channel.id, author: { kind: 'person', id: 'me' }, at: 2, text: 'Plan' }
let emit: (e: CoreEvent) => void

const initial: ChannelSummaryView = { text: '', updatedAt: null, until: null, canEdit: true }
const read = vi.fn<(params: unknown) => Promise<ChannelSummaryView>>()
const write = vi.fn()
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: async (method: string, params: unknown) => {
    if (method === 'channelSummary') return read(params)
    if (method === 'editSummary' || method === 'summarizeNow') return write(method, params)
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
  setServed({ postgres: { methods: ['channelSummary', 'editSummary', 'summarizeNow'] } })
  emit({ type: 'agent_access', access: { service: 'available', manage: false } })
  read.mockReset().mockResolvedValue(initial)
  write.mockReset()
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  for (const id of [channel.id, 'next']) emit({ type: 'conversation_removed', id })
  setServed({})
})

async function show(overrides: Partial<Conversation> = {}) {
  const conversation = { ...channel, ...overrides }
  await act(async () => {
    emit({ type: 'conversation', conversation })
    emit({ type: 'message', message: { ...first, conversationId: conversation.id } })
    root.render(<ConversationView id={conversation.id} />)
  })
}
const toggle = () => document.querySelector<HTMLButtonElement>(`button[title="${L('ui.conversation.whatThisConversationHasCovered')}"]`)
const field = () => document.querySelector<HTMLTextAreaElement>('.summary textarea')!
const generate = () => document.querySelector<HTMLButtonElement>('.summary__head .btn')
const save = () => document.querySelector<HTMLButtonElement>('.summary .btn--primary')
const click = (el: HTMLButtonElement | null) => act(async () => el!.click())
const type = (text: string) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), text)
  field().dispatchEvent(new window.Event('input', { bubbles: true }))
})

const changed = () => emit({ type: 'channel_summary_changed', conversationId: channel.id })
function holdRead() {
  let finish!: (view: ChannelSummaryView) => void
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  return finish
}

it('reads only on demand, ignores conversation text and uses server permissions even for a channel creator', async () => {
  read.mockResolvedValue({ text: 'Visible', updatedAt: 3, until: first.at, canEdit: false })
  await show({ summary: 'Stale', people: [{ id: 'me', since: 1 }] })
  expect(read).not.toHaveBeenCalled()
  await click(toggle())
  expect(read).toHaveBeenCalledExactlyOnceWith({ conversationId: 'room' })
  expect(field().defaultValue).toBe('Visible')
  expect(field().hasAttribute('readOnly')).toBe(true)
  expect(generate()).toBeNull()
  expect(save()).toBeNull()
  expect(document.querySelector('.summary')?.textContent).toContain(L('ui.conversation.channelSummaryReadOnly'))
  await click(toggle())
  act(changed)
  expect(read).toHaveBeenCalledTimes(1)
})

it('accepts a saved edit and a clear by version, even without the AI service or a pushed event', async () => {
  emit({ type: 'agent_access', access: { service: 'unavailable', manage: false } })
  await show({ createdBy: 'other' })
  await click(toggle())
  expect(generate()?.disabled).toBe(true)
  await type('Plan')
  read.mockResolvedValue({ ...initial, text: 'Plan', updatedAt: 3, until: first.at })
  await click(save())
  expect(write).toHaveBeenCalledWith('editSummary', { conversationId: 'room', text: 'Plan', expectedAt: 0 })
  expect(field().defaultValue).toBe('Plan')
  expect(save()).toBeNull()
  await type('')
  read.mockResolvedValue({ ...initial, updatedAt: 5 })
  await click(save())
  expect(write).toHaveBeenLastCalledWith('editSummary', { conversationId: 'room', text: '', expectedAt: 3 })
  expect(field().value).toBe('')
  expect(save()).toBeNull()
})

it('requests generation explicitly, using the current revision and only fresh channel messages', async () => {
  read.mockResolvedValue({ ...initial, text: 'Before', updatedAt: 4, until: first.at })
  await show()
  await click(toggle())
  expect(document.querySelector('.summary')?.textContent).toContain(L('ui.conversation.channelSummaryHint'))
  expect(generate()?.disabled).toBe(true)
  act(() => emit({ type: 'message', message: { ...first, id: 'reply', threadId: first.id, at: 5 } }))
  expect(generate()?.disabled).toBe(true)
  act(() => emit({ type: 'message', message: { ...first, id: 'more', at: 6 } }))
  expect(generate()?.disabled).toBe(false)
  expect(write).not.toHaveBeenCalled()
  read.mockResolvedValue({ ...initial, text: 'Generated', updatedAt: 7, until: 6 })
  await click(generate())
  expect(write).toHaveBeenCalledExactlyOnceWith('summarizeNow', { conversationId: 'room', expectedAt: 4 })
  expect(field().defaultValue).toBe('Generated')
  expect(generate()?.disabled).toBe(true)
})

it('keeps a refused draft against its original version and prevents overwriting a concurrent change', async () => {
  read.mockResolvedValue({ ...initial, text: 'Before', updatedAt: 2 })
  await show()
  await click(toggle())
  await type('Draft')
  expect(generate()?.disabled).toBe(true)
  write.mockRejectedValueOnce(new Error('Refused'))
  read.mockResolvedValue({ ...initial, text: 'Concurrent', updatedAt: 5 })
  await click(save())
  expect(write).toHaveBeenCalledExactlyOnceWith('editSummary', { conversationId: 'room', text: 'Draft', expectedAt: 2 })
  expect(store.getState().toasts.at(-1)?.text).toContain('Refused')
  expect(field().defaultValue).toBe('Draft')
  expect(field().hasAttribute('readOnly')).toBe(true)
  expect(save()).toBeNull()
  expect(document.querySelector('.summary')?.textContent).toContain(L('ui.conversation.threadSummaryConflict'))
  await click(document.querySelector('.summary .row button'))
  expect(field().value).toBe('Concurrent')
})

it('leaves the editor mounted and the draft untouched when another channel changes', async () => {
  emit({ type: 'conversation', conversation: { ...channel, id: 'next' } })
  await show()
  await click(toggle())
  await type('In progress')
  const editor = field()
  await act(async () => emit({ type: 'channel_summary_changed', conversationId: 'next' }))
  expect(read).toHaveBeenCalledTimes(1)
  expect(field()).toBe(editor)
  expect(field().value).toBe('In progress')
})

it('hides a draft across failed reads and restores it only after revalidation', async () => {
  read.mockResolvedValue({ ...initial, text: 'Saved', updatedAt: 4 })
  await show()
  await click(toggle())
  await type('In progress')
  read.mockRejectedValueOnce(new Error('Disconnected'))
  await act(async () => changed())
  expect(field()).toBeNull()
  expect(document.querySelector('.summary')?.textContent).not.toContain('In progress')
  const finish = holdRead()
  await click(document.querySelector('.summary .text-btn'))
  expect(field()).toBeNull()
  await act(async () => finish({ ...initial, text: 'Saved', updatedAt: 4 }))
  expect(field().defaultValue).toBe('In progress')
  await click(save())
  expect(write).toHaveBeenCalledExactlyOnceWith('editSummary', { conversationId: 'room', text: 'In progress', expectedAt: 4 })
})

it('withdraws a draft until revalidated, discards late reads and never upgrades the draft version', async () => {
  await show()
  await click(toggle())
  await type('Local')
  const late = holdRead()
  await act(async () => changed())
  expect(field()).toBeNull()
  read.mockResolvedValue({ ...initial, text: 'Current', updatedAt: 7 })
  await act(async () => changed())
  await act(async () => late({ ...initial, text: 'Obsolete', updatedAt: 5 }))
  expect(field().defaultValue).toBe('Local')
  expect(save()).toBeNull()
  await click(document.querySelector('.summary .row button'))
  expect(field().value).toBe('Current')
  expect(write).not.toHaveBeenCalled()
})

it('removes private text on denied revalidation and while access is revoked', async () => {
  read.mockResolvedValue({ ...initial, text: 'Restricted', updatedAt: 2 })
  await show({ people: [{ id: 'me', since: 1 }] })
  await click(toggle())
  await type('Private draft')
  read.mockRejectedValueOnce(new Error('Denied'))
  await act(async () => changed())
  expect(field()).toBeNull()
  expect(document.querySelector('.summary')?.textContent).toContain(L('ui.conversation.channelSummaryUnavailable'))
  read.mockResolvedValue(initial)
  await click(document.querySelector('.summary .text-btn'))
  expect(field().value).toBe('')
  const late = holdRead()
  await act(async () => changed())
  act(() => emit({ type: 'conversation_removed', id: channel.id }))
  await act(async () => late({ ...initial, text: 'Late private text' }))
  expect(toggle()).toBeNull()
  expect(field()).toBeNull()
})

it('never carries a draft or a pending response to a different channel', async () => {
  await show()
  await click(toggle())
  await type('First')
  const late = holdRead()
  await act(async () => changed())
  read.mockResolvedValue({ ...initial, text: 'Second', updatedAt: 3 })
  await show({ id: 'next' })
  expect(field()).toBeNull()
  expect(read).not.toHaveBeenCalledWith({ conversationId: 'next' })
  await click(toggle())
  await act(async () => late({ ...initial, text: 'Private', updatedAt: 8 }))
  expect(field().defaultValue).toBe('Second')
  expect(save()).toBeNull()
  expect(read).toHaveBeenLastCalledWith({ conversationId: 'next' })
})

it('hides unsupported methods, pairs, archives and channels outside the current audience', async () => {
  setServed({ postgres: { methods: ['editSummary', 'summarizeNow'] } })
  await show()
  expect(toggle()).toBeNull()
  setServed({ postgres: { methods: ['channelSummary'] } })
  await show()
  await click(toggle())
  expect(field().hasAttribute('readOnly')).toBe(true)
  expect(generate()).toBeNull()
  for (const conv of [{ pair: true }, { archived: true }, { people: [{ id: 'other', since: 1 }] }]) {
    await show(conv)
    expect(toggle()).toBeNull()
    expect(field()).toBeNull()
  }
  expect(read).toHaveBeenCalledTimes(1)
})

it('keeps the existing PostgreSQL DM path', async () => {
  await show({ kind: 'dm', owner: 'me', summary: 'Private' })
  await click(toggle())
  expect(field().defaultValue).toBe('Private')
  await type('Edited')
  await click(save())
  expect(write).toHaveBeenCalledExactlyOnceWith('editSummary', { conversationId: 'room', text: 'Edited' })
  expect(read).not.toHaveBeenCalled()
})

it.each([false, true])('forgets the previous text and draft if the keeper loses access to the source history (failed read first: %s)', async (failed) => {
  read.mockResolvedValue({ ...initial, text: 'Old source', updatedAt: 6, until: first.at })
  await show()
  await click(toggle())
  await type('Old source plus an edit')
  if (failed) {
    read.mockRejectedValueOnce(new Error('Disconnected'))
    await act(async () => changed())
    expect(field()).toBeNull()
  }
  read.mockResolvedValue({ ...initial, updatedAt: 6 })
  await act(async () => changed())
  expect(field().defaultValue).toBe('')
  expect(save()).toBeNull()
  await type('New summary')
  await click(save())
  expect(write).toHaveBeenCalledWith('editSummary', { conversationId: 'room', text: 'New summary', expectedAt: 6 })
})

it('drops edit rights on a role change and withdraws the panel immediately if the channel grant is removed', async () => {
  const self = store.getState().people[0]!
  read.mockResolvedValue({ ...initial, text: 'Shared', updatedAt: 2 })
  await show()
  await click(toggle())
  await type('Local')
  const finish = holdRead()
  await act(async () => emit({ type: 'people', people: [self] }))
  expect(field()).toBeNull()
  await act(async () => finish({ ...initial, text: 'Shared', updatedAt: 2, canEdit: false }))
  expect(field().defaultValue).toBe('Shared')
  expect(field().hasAttribute('readOnly')).toBe(true)
  expect(save()).toBeNull()
  expect(generate()).toBeNull()
  act(() => emit({ type: 'people', people: [{ ...self, access: { mode: 'picked', sectors: [], agents: [], channels: [] } }] }))
  expect(toggle()).toBeNull()
  expect(field()).toBeNull()
  await act(async () => emit({ type: 'people', people: [self] }))
})

it('does not offer to generate from a message that predates the history limit', async () => {
  await show()
  act(() => emit({ type: 'message', message: { ...first, at: 1 } }))
  await click(toggle())
  await type('From old history')
  await act(async () => emit({ type: 'invites', summaryFloor: 2 }))
  expect(field().defaultValue).toBe('')
  expect(generate()?.disabled).toBe(true)
  act(() => emit({ type: 'message', message: { ...first, id: 'new', at: 2 } }))
  expect(generate()?.disabled).toBe(false)
})


it('preserves a draft when someone else clears the saved text in a newer revision', async () => {
  read.mockResolvedValue({ ...initial, text: 'Shared', updatedAt: 4 })
  await show()
  await click(toggle())
  await type('Local')
  read.mockResolvedValue({ ...initial, updatedAt: 6 })
  await act(async () => changed())
  expect(field().defaultValue).toBe('Local')
  expect(save()).toBeNull()
  expect(document.querySelector('.summary')?.textContent).toContain(L('ui.conversation.threadSummaryConflict'))
  await click(document.querySelector('.summary .row button'))
  expect(field().value).toBe('')
})

it('does not attach a newer version to a pending edit or show its late refusal in another channel', async () => {
  read.mockResolvedValue({ ...initial, text: 'Old', updatedAt: 4 })
  await show()
  await click(toggle())
  await type('Draft')
  let refuse!: (e: Error) => void
  write.mockReturnValueOnce(new Promise((_, reject) => { refuse = reject }))
  await click(save())
  expect(field().hasAttribute('readOnly')).toBe(true)
  expect(write).toHaveBeenCalledExactlyOnceWith('editSummary', { conversationId: 'room', text: 'Draft', expectedAt: 4 })
  read.mockResolvedValue({ ...initial, text: 'New', updatedAt: 6 })
  await act(async () => changed())
  expect(field().defaultValue).toBe('Draft')
  expect(save()).toBeNull()
  await show({ id: 'next' })
  await act(async () => refuse(new Error('Previous channel')))
  expect(store.getState().toasts.some(t => t.text.includes('Previous channel'))).toBe(false)
  expect(field()).toBeNull()
  expect(write).toHaveBeenCalledTimes(1)
})

it('offers another summary only for a message missing from the server’s coverage at the same millisecond', async () => {
  const before = { ...initial, text: 'First', updatedAt: 4, until: first.at }
  read.mockResolvedValue(before)
  await show()
  await click(toggle())
  act(() => emit({ type: 'message', message: { ...first, id: 'later' } }))
  expect(generate()?.disabled).toBe(true) // An older server did not send coverage.
  read.mockResolvedValue({ ...before, coveredIds: [first.id] })
  await act(async () => changed())
  expect(generate()?.disabled).toBe(false)
  read.mockResolvedValue({ ...before, text: 'Both', updatedAt: 5, coveredIds: ['later', first.id] })
  await click(generate())
  expect(write).toHaveBeenCalledExactlyOnceWith('summarizeNow', { conversationId: 'room', expectedAt: 4 })
  expect(generate()?.disabled).toBe(true)
})
