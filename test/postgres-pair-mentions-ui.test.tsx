// Between two people on PostgreSQL no agent is called (src/core/postgres/agent-replies.ts), so an @handle written
// there shows as the text it is, never as the agent's chip. In a channel, and on SQLite (where a pair may call an
// agent both of them see), the chip stays.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Conversation, Message, Person } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'
import { setServed } from '../src/renderer/src/served'

let fake: Partial<State> = {}
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, useStore: <T,>(select: (s: State) => T): T => select({ ...real.getState(), ...fake } as State) }
})
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  matchMedia: () => ({ matches: false }),
  ResizeObserver: class { observe(): void {} disconnect(): void {} },
  CSS: { supports: () => false, escape: (value: string) => value }
})
Object.assign(window.HTMLElement.prototype, { scrollIntoView: vi.fn() })
const { createRoot } = await import('react-dom/client')
const { Composer, MessageList, ReplyText } = await import('../src/renderer/src/components/Conversation')
const { setComposerDraft } = await import('../src/renderer/src/composer-drafts')

const lia = { id: 'a1', name: 'Lia', handle: 'lia', role: '', color: 'sky', instructions: '', modelId: '', effort: 'low', limit: 1, used: 0, grants: {}, memory: 'auto', computer: false, archived: false } as Agent
const ana: Person = { id: 'ana', name: 'Ana', role: 'owner', about: '' }
const bruno: Person = { id: 'bruno', name: 'Bruno', role: 'member', about: '' }
const geral: Conversation = { id: 'ch', kind: 'channel', name: 'geral', members: [] } as Conversation
const pair: Conversation = { id: 'pair', kind: 'channel', name: 'Bruno', members: [], pair: true, people: [{ id: 'ana', since: 0 }, { id: 'bruno', since: 0 }] } as Conversation

const shown = async (conversationId: string): Promise<string> => {
  fake = { ready: true, agents: [lia], people: [ana, bruno], you: 'ana', conversations: [geral, pair] }
  const said: Message = { id: `m-${conversationId}`, conversationId, author: { kind: 'person', id: 'bruno' }, text: '@lia pode resumir?', at: 1 }
  const root = createRoot(document.getElementById('root')!)
  await act(async () => root.render(<MessageList messages={[said]} conversationId={conversationId} />))
  const html = document.querySelector('.messages')?.outerHTML ?? ''
  act(() => root.unmount())
  return html
}

it('on PostgreSQL, leaves archived handles as typed in messages and drafts alongside active mentions', async () => {
  setServed({ postgres: { methods: ['snapshot', 'sendMessage'] } })
  const active = { ...lia, id: 'a2', name: 'Leo', handle: 'leo' }
  fake = { ready: true, agents: [{ ...lia, archived: true }, active], people: [ana], you: 'ana', conversations: [geral] }
  const text = '@Lia e @leo'
  setComposerDraft(geral.id, text)
  const root = createRoot(document.getElementById('root')!)
  try {
    await act(async () => root.render(<><ReplyText text={text} /><Composer conversationId={geral.id} members={[]} placeholder="" /></>))
    expect(document.querySelector('p')?.innerHTML).toMatch(/^@Lia e /)
    expect(document.querySelector('.mention')?.textContent).toContain('@leo')
    expect(document.querySelector('.composer__mirror')?.textContent?.trim()).toBe(text)
    expect([...document.querySelectorAll('.composer__mirror mark')].map((m) => m.textContent)).toEqual(['@leo'])
  } finally {
    act(() => root.unmount())
    setComposerDraft(geral.id, '')
    setServed({})
  }
})

describe('an @handle in a conversation between two people', () => {
  afterEach(() => setServed({}))

  it('on PostgreSQL, stays text: no chip, no call', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'openPair'] } })
    const html = await shown('pair')
    expect(html).toContain('@lia')
    expect(html).toContain('pode resumir?')
    expect(html).not.toContain('class="mention')
    expect(html).not.toContain('data-mention')
  })

  it('on PostgreSQL, in a channel, is still the agent it calls', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'openPair'] } })
    expect(await shown('ch')).toContain('class="mention')
  })

  it('on SQLite, where a pair may call an agent, is still its chip', async () => {
    setServed({})
    expect(await shown('pair')).toContain('class="mention')
  })
})

describe('an empty conversation between two people', () => {
  afterEach(() => setServed({}))
  const empty = async (): Promise<string> => {
    fake = { ready: true, agents: [lia], people: [ana, bruno], you: 'ana', conversations: [geral, pair] }
    const root = createRoot(document.getElementById('root')!)
    await act(async () => root.render(<MessageList messages={[]} conversationId="pair" />))
    const text = document.querySelector('.group-start')?.textContent ?? ''
    act(() => root.unmount())
    return text
  }

  it('on PostgreSQL, says only the two read it and an @ calls no agent', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'openPair'] } })
    const text = await empty()
    expect(text).toContain('Só vocês dois leem, e um @ aqui não chama nenhum agente.')
    expect(text).not.toMatch(/agente agir|marque com @/)
  })

  it('on SQLite, still says how to call an agent there', async () => {
    setServed({})
    expect(await empty()).toContain('Pra um agente agir, marque com @.')
  })
})
