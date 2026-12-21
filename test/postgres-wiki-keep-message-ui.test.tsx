import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setServed } from '../src/renderer/src/served'
import type { State } from '../src/renderer/src/store'
import { L } from '../src/shared/lang'
import type { Conversation, Message } from '../src/shared/types'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
Object.assign(window, { tucano: {} })
let fake: State
const { ask, rpc, toast } = vi.hoisted(() => ({ ask: vi.fn(), rpc: vi.fn(), toast: vi.fn() }))
vi.mock('../src/renderer/src/rpc', async (original) => ({ ...(await original<typeof import('../src/renderer/src/rpc')>()), call: rpc }))
vi.mock('../src/renderer/src/components/Dialogs', async (original) => ({ ...(await original<typeof import('../src/renderer/src/components/Dialogs')>()), confirmDialog: ask }))
vi.mock('../src/renderer/src/store', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/store')>()), toast, useStore: <T,>(select: (s: State) => T): T => select(fake)
}))
const { createRoot } = await import('react-dom/client')
const { MessageRow } = await import('../src/renderer/src/components/Conversation')
const { getState } = await import('../src/renderer/src/store')
const channel: Conversation = { kind: 'channel', name: 'general', id: 'c1', members: [] }
const person: Message = { id: 'm1', author: { kind: 'person', id: 'one' }, conversationId: channel.id, text: 'Release plan', at: 100 }
const reply: Message = { ...person, id: 'm2', author: { kind: 'agent', id: 'bot' }, run: { status: 'done', steps: [] } }
const host = document.getElementById('root')!
let root: Root
const render = async (msg: Message, where: Partial<Conversation> = {}) => {
  fake = { ...getState(), ready: true, you: 'one', conversations: [{ ...channel, ...where }] }
  await act(async () => root.render(<MessageRow message={{ ...msg }} grouped />))
}
const button = () => host.querySelector<HTMLButtonElement>('.wiki-keep button')
const click = async () => { await act(async () => button()!.click()) }

beforeEach(() => {
  setServed({ postgres: { methods: ['snapshot', 'wikiKeepMessage'] } })
  root = createRoot(host)
  ask.mockReset().mockResolvedValue(true)
  rpc.mockReset().mockResolvedValue(0)
  toast.mockClear()
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it.each([person, reply])('asks before copying only the text of $id into a team source, and zero edits is a success', async (msg) => {
  await render(msg)
  expect(button()?.title).toBe(L('ui.wiki.keepText'))
  ask.mockResolvedValueOnce(false)
  await click()
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({ body: L('ui.wiki.confirmKeepText') }))
  expect(rpc).not.toHaveBeenCalled()
  await click()
  expect(rpc.mock.calls).toEqual([['wikiKeepMessage', { messageId: msg.id }]])
  expect(toast).toHaveBeenCalledWith(L('ui.wiki.textKept'))
  expect(button()).toBeNull()
})

it('hides the command in private, archived and unknown conversations and on empty or system messages', async () => {
  for (const where of [{ kind: 'dm' }, { people: [] }, { pair: true }, { archived: true }, { id: 'elsewhere' }] as const) {
    await render(person, where as Partial<Conversation>)
    expect(button()).toBeNull()
    await render(reply, where as Partial<Conversation>)
    expect(button()).toBeNull()
  }
  await render({ ...person, text: '   ' })
  expect(button()).toBeNull()
  await render({ ...person, author: { kind: 'system' } })
  expect(button()).toBeNull()
  setServed({ postgres: { methods: ['snapshot'] } })
  await render(reply)
  expect(button()).toBeNull()
  expect(ask).not.toHaveBeenCalled()
  expect(rpc).not.toHaveBeenCalled()
})

it('shows a refusal and allows another attempt', async () => {
  await render(person)
  rpc.mockRejectedValueOnce(new Error('Not allowed'))
  await click()
  expect(host.textContent).toContain('Not allowed')
  expect(button()?.disabled).toBe(false)
  await click()
  expect(toast).toHaveBeenCalledWith(L('ui.wiki.textKept'))
})

it('keeps the original SQLite reply behavior', async () => {
  setServed({})
  await render(person)
  expect(button()).toBeNull()
  await render(reply)
  expect(button()?.title).toBe(L('ui.wiki.saveToWiki'))
  await click()
  expect(ask).not.toHaveBeenCalled()
  expect(button()?.title).toBe(L('ui.wiki.nothingToSave'))
  expect(toast).not.toHaveBeenCalled()
})
