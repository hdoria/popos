// Stopping a reply from its row in the conversation on PostgreSQL (components/ReplyRows.tsx): a reply waiting or being
// written has a stop button that calls cancelAgentReply with its id; the row stays until the server's news says it is cancelled,
// and then goes. A refusal is said, and nothing else changes. No button where the server doesn't take the method, and
// none on a reply that ended.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentReplyView, ReplyStatus } from '../src/shared/agents'
import { L } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'
import type { Agent } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'

const calls: { method: string; params: unknown }[] = []
const toasts: string[] = []
let stored: AgentReplyView[] = []
let refuse: string | undefined
vi.mock('../src/renderer/src/rpc', async (original) => {
  const real = await original<typeof import('../src/renderer/src/rpc')>()
  return {
    ...real,
    call: async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (method === 'cancelAgentReply' && refuse) throw new Error(refuse)
      return method === 'agentReplies' ? stored : undefined
    }
  }
})
const desk = { id: 'a1', name: 'Desk', handle: 'desk', role: '', color: 'sky', instructions: '', modelId: '', effort: 'low', limit: 0, used: 0, grants: {}, memory: 'read', computer: false, archived: false } as Agent
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, toast: (t: string) => void toasts.push(t), useStore: <T,>(select: (s: State) => T): T => select({ ...real.getState(), agents: [desk] } as State) }
})
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { setServed } = await import('../src/renderer/src/served')
const { agentNews, setAgentAccess } = await import('../src/renderer/src/postgres-agents')
const { AgentReplyStatus } = await import('../src/renderer/src/components/PostgresAgents')
const { ReplyRows } = await import('../src/renderer/src/components/ReplyRows')
// The end of the conversation, and what is over its field.
const page = <><ReplyRows conversationId="dm" threadId={undefined} /><AgentReplyStatus conversationId="dm" /></>

const reply = (id: string, status: ReplyStatus): AgentReplyView => ({ id, agentId: 'a1', conversationId: 'dm', requestId: `m-${id}`, status, createdAt: 1 })
const flush = (): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, 0))))
const stopButtons = (): HTMLButtonElement[] => [...document.querySelectorAll(`button[aria-label="${L('ui.postgresAgents.cancelReply')}"]`)] as HTMLButtonElement[]
const click = (b: Element): Promise<void> => act(async () => void b.dispatchEvent(new window.Event('click', { bubbles: true })))

describe('stopping a reply from its row on PostgreSQL', () => {
  let root: ReturnType<typeof createRoot>
  const serve = (methods: Method[]): void => setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentReplies', ...methods] } })
  beforeEach(() => {
    calls.length = 0
    toasts.length = 0
    refuse = undefined
    serve(['cancelAgentReply'])
    setAgentAccess({ service: 'available', manage: false })
    root = createRoot(document.getElementById('root')!)
  })
  afterEach(() => {
    act(() => root.unmount())
    setServed({})
    setAgentAccess(undefined)
  })

  it('stops a waiting or running reply by its id, and the row goes once the server says it is cancelled', async () => {
    stored = [reply('r2', 'pending'), reply('r1', 'running')]
    await act(async () => root.render(page))
    await flush()
    expect(document.querySelectorAll('.reply-rows .msg')).toHaveLength(2)
    // The latest comes last, as in the conversation.
    const [, latest] = stopButtons()
    await click(latest!)
    await flush()
    expect(calls.filter((c) => c.method === 'cancelAgentReply')).toEqual([{ method: 'cancelAgentReply', params: { id: 'r2' } }])
    // Nothing changes on the page until the server's news.
    expect(document.querySelectorAll('.reply-rows .msg')).toHaveLength(2)
    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'dm', replies: [reply('r2', 'cancelled'), reply('r1', 'running')] }))
    expect(document.querySelectorAll('.reply-rows .msg')).toHaveLength(1)
    expect(document.querySelector('.reply-rows')?.textContent).toContain('Desk')
    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'dm', replies: [reply('r1', 'cancelled'), reply('r2', 'cancelled')] }))
    expect(document.querySelector('.reply-rows .msg')).toBeNull()
    expect(toasts).toEqual([])
  })

  it('says a refusal and keeps the row, and offers no stop where it cannot be asked', async () => {
    refuse = 'That agent is not available.'
    stored = [reply('r1', 'running')]
    await act(async () => root.render(page))
    await flush()
    await click(stopButtons()[0]!)
    await flush()
    expect(toasts).toEqual(['That agent is not available.'])
    expect(document.querySelectorAll('.reply-rows .msg')).toHaveLength(1)
    expect(stopButtons()[0]?.disabled).toBe(false)

    // A reply that ended has no stop, only the dismiss of its note.
    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'dm', replies: [{ ...reply('r1', 'failed'), reason: 'timeout' }] }))
    expect(stopButtons()).toHaveLength(0)

    // A server that doesn't take the method: no button.
    act(() => root.unmount())
    serve([])
    root = createRoot(document.getElementById('root')!)
    stored = [reply('r3', 'pending')]
    await act(async () => root.render(page))
    await flush()
    expect(document.querySelector('.reply-rows')?.textContent).toContain(L('ui.postgresAgents.queued', { name: 'Desk' }))
    expect(stopButtons()).toHaveLength(0)
  })
})
