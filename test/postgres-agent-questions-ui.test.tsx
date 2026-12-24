// A question an agent asked in its DM, over the field on PostgreSQL (components/PostgresAgentQuestions.tsx): an open
// question is a card with its choices and Decline, each a normal send in the DM with the question's stable send id; it
// is read again from the server's replies after a reload, and goes once the server says it closed. A failed send lets
// the person try again; a question that isn't open, or an agent the page no longer has, shows nothing.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { type AgentQuestionView, questionClientId } from '../src/shared/agent-questions'
import type { AgentReplyView } from '../src/shared/agents'
import { L } from '../src/shared/lang'
import type { Decision } from '../src/shared/questions'
import type { Agent } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'

const calls: { method: string; params: unknown }[] = []
let stored: AgentReplyView[] = []
let failSends = false
vi.mock('../src/renderer/src/rpc', async (original) => {
  const real = await original<typeof import('../src/renderer/src/rpc')>()
  return {
    ...real,
    call: async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (method === 'sendMessage' && failSends) throw new Error('offline')
      return method === 'agentReplies' ? stored : undefined
    }
  }
})
const desk = { id: 'a1', name: 'Desk', handle: 'desk', role: '', color: 'sky', instructions: '', modelId: '', effort: 'low', limit: 0, used: 0, grants: {}, memory: 'read', computer: false, archived: false } as Agent
let agents: Agent[] = [desk]
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, useStore: <T,>(select: (s: State) => T): T => select({ ...real.getState(), agents } as State) }
})
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
const { createRoot } = await import('react-dom/client')
const { setServed } = await import('../src/renderer/src/served')
const { agentNews, setAgentAccess } = await import('../src/renderer/src/postgres-agents')
const { AgentReplyStatus } = await import('../src/renderer/src/components/PostgresAgents')

const question = (more: Partial<AgentQuestionView> = {}): AgentQuestionView => ({ id: 'q1', question: 'Which report?', choices: ['Sales', 'Costs'], status: 'open', messageId: 'm2', createdAt: 1, expiresAt: Date.now() + 60_000, ...more })
const reply = (q?: AgentQuestionView): AgentReplyView => ({ id: 'r1', agentId: 'a1', conversationId: 'dm', requestId: 'm1', status: 'done', answerId: 'm2', createdAt: 1, ...(q ? { question: q } : {}) })
const flush = (): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, 0))))
const click = (b: Element): Promise<void> => act(async () => void b.dispatchEvent(new window.Event('click', { bubbles: true })))
const explain = () => [...document.querySelectorAll('[data-question] .ask__foot button')].find((b) => b.textContent === L('ui.decisions.explainBetter'))!
const sends = () => calls.filter((c) => c.method === 'sendMessage').map((c) => c.params as { conversationId: string; text: string; clientId: string })

describe('an agent question over the field on PostgreSQL', () => {
  let root: ReturnType<typeof createRoot>
  beforeEach(() => {
    calls.length = 0
    failSends = false
    agents = [desk]
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentReplies'] } })
    root = createRoot(document.getElementById('root')!)
  })
  afterEach(() => {
    act(() => root.unmount())
    setServed({})
    setAgentAccess(undefined)
  })

  it('reopens the batch on the first unanswered decision and submits the reviewed copy once', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentReplies', 'answerDecision', 'submitDecisions', 'cancelQuestion'] } })
    stored = [reply(question({
      decisions: [{ question: 'Language?', kind: 'text' }, { question: 'Platform?', kind: 'single', options: [{ label: 'Web' }] }],
      answers: [{ text: 'TypeScript' }, null]
    }))]
    setAgentAccess({ service: 'available', manage: false })
    await act(async () => root.render(<AgentReplyStatus conversationId="dm" />))
    const card = document.querySelector('[data-question]')!
    expect(card.textContent).toContain('Platform?')
    expect(card.querySelectorAll('.ask__segment')).toHaveLength(2)
    const web = [...card.querySelectorAll('button')].find((b) => b.textContent?.includes('Web'))!
    await click(web)
    await flush()
    expect(card.textContent).toContain('TypeScript')
    // A refresh caused by the first answer returns after the second click.
    // It carries a new array with just the first answer saved.
    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'dm', replies: structuredClone(stored) }))
    expect(card.textContent).toContain('Web')
    await click(card.querySelector('.ask__foot .btn--primary')!)
    await flush()
    expect(calls.filter(c => c.method === 'submitDecisions')).toEqual([
      { method: 'submitDecisions', params: { messageId: 'm2', answers: [{ text: 'TypeScript' }, { chosen: [0] }] } }
    ])
  })

  it('asks for a clearer question with an answer the server takes, whatever the kind of question', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentReplies', 'answerDecision', 'submitDecisions', 'cancelQuestion'] } })
    const decisions: Decision[] = [{ kind: 'text', question: 'Language?' }, { kind: 'single', options: [{ label: 'Web' }], question: 'Platform?' }]
    stored = [reply(question({ answers: [null, null], decisions }))]
    setAgentAccess({ manage: false, service: 'available' })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
    })
    await click(explain())
    await flush()
    await click(explain())
    await flush()
    const said = L('ui.decisions.explainBetterAnswer')
    // Only these fields count for each kind (cleanAnswer, src/shared/questions.ts).
    expect(calls.filter((c) => c.method === 'answerDecision').map((c) => c.params)).toStrictEqual([
      { answer: { text: said }, index: 0, messageId: 'm2' },
      { answer: { other: said }, index: 1, messageId: 'm2' }
    ])
  })

  it('retires an expired card on an open page without a new server event', async () => {
    vi.useFakeTimers()
    try {
      stored = [reply(question({ expiresAt: Date.now() + 5000 }))]
      setAgentAccess({ service: 'available', manage: false })
      await act(async () => root.render(<AgentReplyStatus conversationId="dm" />))
      expect(document.querySelector('[data-question]')).not.toBeNull()
      await act(async () => { await vi.advanceTimersByTimeAsync(5001) })
      expect(document.querySelector('[data-question]')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('reads the open question from the server on opening, and answers a choice as a send with its stable id', async () => {
    stored = [reply(question())]
    setAgentAccess({ service: 'available', manage: false })
    await act(async () => root.render(<AgentReplyStatus conversationId="dm" />))
    await flush()
    const card = document.querySelector('[data-question="q1"]')!
    expect(card.textContent).toContain('Which report?')
    const buttons = [...card.querySelectorAll('button')]
    expect(buttons.map((b) => b.textContent)).toEqual(['Sales', 'Costs', expect.any(String)])

    await click(buttons[1]!)
    expect(sends()).toEqual([expect.objectContaining({ conversationId: 'dm', text: 'Costs', clientId: questionClientId('q1', 'answer') })])
    // Taken: no second answer from this card while the server's news is on its way.
    await click(buttons[0]!)
    expect(sends()).toHaveLength(1)
    expect(buttons.every((b) => (b as HTMLButtonElement).disabled)).toBe(true)

    // The server's news after the commit: answered, and the card goes.
    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'dm', replies: [reply(question({ status: 'answered', answerId: 'm3', closedAt: 2 }))] }))
    expect(document.querySelector('[data-question]')).toBeNull()
  })

  it('declines with the decline id, and lets the person try again when the send fails', async () => {
    stored = [reply(question({ choices: [] }))]
    setAgentAccess({ service: 'available', manage: false })
    await act(async () => root.render(<AgentReplyStatus conversationId="dm" />))
    await flush()
    const decline = () => [...document.querySelector('[data-question="q1"]')!.querySelectorAll('button')].at(-1)!
    expect(document.querySelectorAll('[data-question="q1"] button')).toHaveLength(1)

    failSends = true
    await click(decline())
    await flush()
    expect(sends()).toEqual([expect.objectContaining({ conversationId: 'dm', clientId: questionClientId('q1', 'decline') })])
    expect((decline() as HTMLButtonElement).disabled).toBe(false)

    failSends = false
    await click(decline())
    await flush()
    // The same send again: the same id, so the server writes it once.
    expect(sends().map((s) => s.clientId)).toEqual([questionClientId('q1', 'decline'), questionClientId('q1', 'decline')])
    expect(sends()[0]!.text).toBe(sends()[1]!.text)
  })

  it('shows nothing for a question that is not open, an agent the page lacks, or where the server takes no sends', async () => {
    setAgentAccess({ service: 'available', manage: false })
    for (const status of ['answered', 'declined', 'expired', 'replaced'] as const) {
      stored = [reply(question({ status }))]
      await act(async () => root.render(<AgentReplyStatus conversationId={`dm-${status}`} />))
      await flush()
      expect(document.querySelector('[data-question]')).toBeNull()
    }
    stored = [reply(question())]
    agents = [{ ...desk, id: 'a2' }]
    await act(async () => root.render(<AgentReplyStatus conversationId="dm-gone" />))
    await flush()
    expect(document.querySelector('[data-question]')).toBeNull()

    agents = [desk]
    setServed({ postgres: { methods: ['snapshot', 'agentReplies'] } })
    await act(async () => root.render(<AgentReplyStatus conversationId="dm-unserved" />))
    await flush()
    expect(document.querySelector('[data-question]')).toBeNull()
  })
})
