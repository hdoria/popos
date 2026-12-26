// What an agent's answer proposed, over the field on PostgreSQL (components/PostgresToolApprovals.tsx): a pending
// proposal is a card with Approve and Refuse that calls decideApproval with its id, read again from the server's
// replies after a reload; once decided it says how it ended, with the new channel to open when it was made. The page
// shows only what the server sent, which is whoever asked's own replies.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentReplyView } from '../src/shared/agents'
import { L } from '../src/shared/lang'
import type { ToolProposalView } from '../src/shared/tool-approvals'
import type { Agent } from '../src/shared/types'
import { describeSchedule } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'

const calls: { method: string; params: unknown }[] = []
let stored: AgentReplyView[] = []
// The answer to a decision got lost on its way.
let lost = false
vi.mock('../src/renderer/src/rpc', async (original) => {
  const real = await original<typeof import('../src/renderer/src/rpc')>()
  return {
    ...real,
    call: async (method: string, params: unknown) => {
      calls.push({ method, params })
      if (lost && method === 'decideApproval') {
        throw new Error('lost')
      }
      return method === 'agentReplies' ? stored : undefined
    }
  }
})
const desk = { id: 'a1', name: 'Desk', handle: 'desk', role: '', color: 'sky', instructions: '', modelId: '', effort: 'low', limit: 0, used: 0, grants: {}, memory: 'read', computer: false, archived: false } as Agent
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, useStore: <T,>(select: (s: State) => T): T => select({ ...real.getState(), agents: [desk] } as State) }
})
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
// linkedom keeps no focus: what was given it, and what has it, as in a browser.
const focusing = vi.fn<() => void>()
window.HTMLElement.prototype.focus = focusing
let focused: Element | null = null
Object.defineProperty(document, 'activeElement', { configurable: true, get: () => focused ?? document.body })
const { createRoot } = await import('react-dom/client')
const { setServed } = await import('../src/renderer/src/served')
const { agentNews, setAgentAccess } = await import('../src/renderer/src/postgres-agents')
const { AgentReplyStatus } = await import('../src/renderer/src/components/PostgresAgents')

const proposal = (more: Partial<Extract<ToolProposalView, { tool: 'create_channel' }>> = {}): ToolProposalView => ({ id: 'p1', tool: 'create_channel', channelName: 'launch-plan', status: 'pending', state: 'pending', createdAt: 1, expiresAt: 2, ...more })
const reply = (p?: ToolProposalView): AgentReplyView => ({ id: 'r1', agentId: 'a1', conversationId: 'dm', requestId: 'm1', status: 'done', createdAt: 1, ...(p ? { proposal: p } : {}) })
const why = (): (string | null)[] => [...document.querySelectorAll('[data-proposal="p1"] .approval__why')].map((p) => p.textContent)
const serviceCard = (): Element | null => document.querySelector('[data-proposal="p2"]')
const taskCard = (): Element | null => document.querySelector('[data-proposal="p3"]')
const routineCard = (): Element | null => document.querySelector('[data-proposal="p4"]')
const pageCard = (): Element | null => document.querySelector('[data-proposal="p5"]')
const paperCard = (): Element | null => document.querySelector('[data-proposal="p6"]')
// The server's news of a conversation.
const hear = (conversationId: string, ...replies: AgentReplyView[]): void => {
  act(() => {
    agentNews({ conversationId, replies, type: 'agent_replies' })
  })
}
const flush = (): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, 0))))

describe('a proposal over the field on PostgreSQL', () => {
  let root: ReturnType<typeof createRoot>
  beforeEach(() => {
    calls.length = 0
    focusing.mockClear()
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentReplies', 'decideApproval'] } })
    root = createRoot(document.getElementById('root')!)
  })
  afterEach(() => {
    act(() => root.unmount())
    setServed({})
    setAgentAccess(undefined)
  })

  it('reads its pending proposal from the server on opening, as after a reload, and decides it by id', async () => {
    stored = [reply(proposal())]
    setAgentAccess({ service: 'unavailable', manage: false })
    await act(async () => root.render(<AgentReplyStatus conversationId="dm" />))
    await flush()
    expect(calls.filter((c) => c.method === 'agentReplies')).toEqual([{ method: 'agentReplies', params: { conversationId: 'dm' } }])
    const card = document.querySelector('[data-proposal="p1"]')!
    expect(card.textContent).toContain('launch-plan')
    expect(card.textContent).toContain('Desk')
    const [approve, refuse] = [...card.querySelectorAll('button')]
    expect([approve?.textContent, refuse?.textContent]).toHaveLength(2)

    await act(async () => void approve!.dispatchEvent(new window.Event('click', { bubbles: true })))
    expect(calls).toContainEqual({ method: 'decideApproval', params: { id: 'p1', decision: 'approved' } })

    // The server's news after the commit: made, with the channel to open; no buttons left.
    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'dm', replies: [reply(proposal({ status: 'done', state: 'approved', result: 'done', channelId: 'c-new' }))] }))
    const done = document.querySelector('[data-proposal="p1"]')!
    expect(done.querySelector('.approval__actions')).toBeNull()
    expect(done.querySelector('.approval__decided')?.textContent).toContain('#launch-plan')
  })

  it('reads out the topic the channel would have, and nothing about one it lacks', async () => {
    stored = [reply(proposal())]
    setAgentAccess({ manage: false, service: 'available' })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
      await Promise.resolve()
    })
    await flush()
    expect(why()).toStrictEqual([L('ui.toolApprovals.onlyYou')])
    act(() => {
      agentNews({ conversationId: 'dm', replies: [reply(proposal({ channelTopic: '<b>Dates</b>' }))], type: 'agent_replies' })
    })
    expect(why()).toStrictEqual([L('ui.toolApprovals.topic', { topic: '<b>Dates</b>' }), L('ui.toolApprovals.onlyYou')])
  })

  it('refuses by id, and shows nothing without a proposal or where the server does not decide them', async () => {
    stored = [reply(proposal())]
    setAgentAccess({ service: 'available', manage: false })
    await act(async () => root.render(<AgentReplyStatus conversationId="dm" />))
    await flush()
    const refuse = [...document.querySelectorAll('[data-proposal="p1"] button')][1]!
    await act(async () => void refuse.dispatchEvent(new window.Event('click', { bubbles: true })))
    expect(calls).toContainEqual({ method: 'decideApproval', params: { id: 'p1', decision: 'refused' } })

    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'dm', replies: [reply()] }))
    expect(document.querySelector('[data-proposal]')).toBeNull()

    setServed({ postgres: { methods: ['snapshot', 'agentReplies'] } })
    await act(async () => agentNews({ type: 'agent_replies', conversationId: 'dm', replies: [reply(proposal())] }))
    await act(async () => root.render(<AgentReplyStatus conversationId="dm" key="again" />))
    expect(document.querySelector('[data-proposal]')).toBeNull()
  })

  it('shows a service call as it goes, and how each decision ended', async () => {
    const call: ToolProposalView = { id: 'p2', tool: 'service_propose', service: 'Tracker', call: 'create_issue', arguments: '{\n  "title": "<b>Pear</b>"\n}', status: 'pending', state: 'pending', createdAt: 1, expiresAt: 2 }
    stored = [reply(call)]
    setAgentAccess({ service: 'available', manage: false })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
      await Promise.resolve()
    })
    await flush()
    expect(serviceCard()?.querySelector('pre')?.textContent).toBe(call.arguments)
    expect(serviceCard()?.textContent).toContain('create_issue')
    expect(serviceCard()?.textContent).toContain('Tracker')
    expect(serviceCard()?.querySelectorAll('button')).toHaveLength(2)
    // What came before it that may have shaped it, in one sentence, whatever it was.
    const said = (): (string | null)[] => [...(serviceCard()?.querySelectorAll('.approval__why') ?? [])].map((p) => p.textContent)
    const exactly = L('ui.toolApprovals.serviceExactly')
    expect(said()).toStrictEqual([exactly])
    const warnings = [
      [{ ranCode: true }, L('ui.toolApprovals.serviceAfterCode'), L('ui.toolApprovals.serviceCameAfterCode')],
      [{ readOutside: true }, L('ui.toolApprovals.serviceAfterReading'), L('ui.toolApprovals.serviceCameAfterReading')],
      [{ ranCode: true, readOutside: true }, L('ui.toolApprovals.serviceAfterBoth'), L('ui.toolApprovals.serviceCameAfterBoth')]
    ] as const
    for (const [before, words, since] of warnings) {
      act(() => {
        agentNews({ conversationId: 'dm', replies: [reply({ ...call, ...before })], type: 'agent_replies' })
      })
      expect(said()).toStrictEqual([exactly, words])
      // Decided, it still says so, and no longer asks to check anything.
      for (const [state, status] of [['approved', 'running'], ['approved', 'done'], ['refused', 'refused'], ['expired', 'expired']] as const) {
        act(() => {
          agentNews({ conversationId: 'dm', replies: [reply({ ...call, ...before, state, status })], type: 'agent_replies' })
        })
        expect(said()).toStrictEqual([since])
      }
    }
    // One from before the server kept it says nothing.
    act(() => {
      agentNews({ conversationId: 'dm', replies: [reply({ ...call, state: 'approved', status: 'done' })], type: 'agent_replies' })
    })
    expect(said()).toStrictEqual([])
    act(() => {
      agentNews({ conversationId: 'dm', replies: [reply(call)], type: 'agent_replies' })
    })
    // Read out by a screen reader only if it was there, empty, before the words came.
    const region = serviceCard()?.querySelector('[role="status"]')
    expect(region?.textContent).toBe('')

    const ends = [
      ['running', 'serviceRunning'],
      ['done', 'serviceDone'],
      ['refused', 'serviceRefused'],
      ['expired', 'serviceExpired'],
      ['revoked', 'serviceRevoked'],
      ['changed', 'serviceChanged'],
      ['failed', 'serviceFailed'],
      ['unknown', 'serviceUnknown'],
      ['reconnected', 'serviceReconnected'],
      ['blocked', 'serviceBlocked']
    ] as const
    for (const [status, key] of ends) {
      act(() => {
        agentNews({ type: 'agent_replies', conversationId: 'dm', replies: [reply({ ...call, state: 'approved', status })] })
      })
      expect(serviceCard()?.querySelector('.approval__decided')?.textContent).toBe(L(`ui.toolApprovals.${key}`))
      expect(serviceCard()?.querySelector('[role="status"]')).toBe(region)
      expect(serviceCard()?.querySelector('.approval__actions')).toBeNull()
      expect(serviceCard()?.querySelector('pre')?.textContent).toBe(call.arguments)
    }
  })

  it('shows a to-do whole, as the board would keep it, and the board once it is there', async () => {
    const task: ToolProposalView = { byAgent: true, createdAt: 1, due: '2027-01-15', expiresAt: 2, id: 'p3', notes: '- the price\n- <b>the date</b>', state: 'pending', status: 'pending', title: 'Call the supplier', tool: 'create_task' }
    const show = (more: Partial<typeof task>): void => {
      act(() => {
        agentNews({ conversationId: 'dm', replies: [reply({ ...task, ...more })], type: 'agent_replies' })
      })
    }
    stored = [reply(task)]
    setAgentAccess({ manage: false, service: 'available' })
    setServed({ postgres: { methods: ['snapshot', 'agentReplies', 'decideApproval', 'tasks'] } })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
      await Promise.resolve()
    })
    await flush()
    const said = (): (string | null)[] => [...(taskCard()?.querySelectorAll('.approval__why') ?? [])].map((p) => p.textContent)
    // The day it says, wherever the reader is: never the one before.
    const about = ['- the price\n- <b>the date</b>', L('ui.toolApprovals.taskDue', { day: 'sexta-feira, 15 de janeiro de 2027' }), L('ui.toolApprovals.taskByAgent', { agent: 'Desk' })]
    expect(taskCard()?.querySelector('strong')?.textContent).toBe('Call the supplier')
    expect(said()).toStrictEqual([...about, L('ui.toolApprovals.taskOnlyYou')])
    expect(taskCard()?.querySelectorAll('button')).toHaveLength(2)

    const ends = [
      ['done', 'taskDone'],
      ['refused', 'refused'],
      ['expired', 'expired'],
      ['revoked', 'revoked'],
      ['failed', 'taskFailed']
    ] as const
    for (const [status, key] of ends) {
      show({ state: 'approved', status })
      const words = taskCard()?.querySelector('.approval__decided')?.textContent ?? ''
      const link = status === 'done' ? ` ${L('ui.toolApprovals.openBoard')}` : ''
      expect(words).toBe(L(`ui.toolApprovals.${key}`) + link)
      expect(taskCard()?.querySelector('.approval__actions')).toBeNull()
      expect(said()).toStrictEqual(about)
    }

    // With only a title it says nobody is picked, and no more.
    show({ byAgent: undefined, due: undefined, notes: undefined })
    expect(said()).toStrictEqual([L('ui.toolApprovals.taskUnassigned'), L('ui.toolApprovals.taskOnlyYou')])

    // An agent this page doesn't have is still picked: the card never says that nobody is.
    act(() => {
      agentNews({ conversationId: 'dm', replies: [{ ...reply({ ...task, due: undefined, notes: undefined }), agentId: 'gone' }], type: 'agent_replies' })
    })
    expect(said()).toStrictEqual([L('ui.toolApprovals.taskByAgent', { agent: L('ui.pages.agent') }), L('ui.toolApprovals.taskOnlyYou')])
  })

  it('shows a routine whole, by the clock of the server, and the routines once it is there', async () => {
    const routine: ToolProposalView = { createdAt: 1, expiresAt: 2, id: 'p4', name: 'Prices', prompt: 'Compare:\n- <b>the prices</b>', schedule: { days: [1, 5], time: '09:00', times: ['09:00', '17:30'] }, state: 'pending', status: 'pending', tool: 'create_routine' }
    const show = (more: Partial<typeof routine>): void => {
      act(() => {
        agentNews({ conversationId: 'dm', replies: [reply({ ...routine, ...more })], type: 'agent_replies' })
      })
    }
    stored = [reply(routine)]
    setAgentAccess({ manage: false, service: 'available' })
    setServed({ postgres: { methods: ['snapshot', 'agentReplies', 'decideApproval', 'listRoutines'], timeZone: 'America/Sao_Paulo' } })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
      await Promise.resolve()
    })
    await flush()
    const said = (): (string | null)[] => [...(routineCard()?.querySelectorAll('.approval__why') ?? [])].map((p) => p.textContent)
    const about = [L('ui.toolApprovals.routineWhen', { when: describeSchedule(routine.schedule), zone: 'America/Sao_Paulo' }), routine.prompt, L('ui.toolApprovals.routineHere', { agent: 'Desk' })]
    expect(about[0]).toContain('17')
    expect(routineCard()?.querySelector('strong')?.textContent).toBe('Prices')
    expect(said()).toStrictEqual([...about, L('ui.toolApprovals.routineOnlyYou')])
    expect(routineCard()?.querySelectorAll('button')).toHaveLength(2)

    const ends = [
      ['done', 'routineDone'],
      ['refused', 'refused'],
      ['expired', 'expired'],
      ['revoked', 'revoked'],
      ['failed', 'routineFailed']
    ] as const
    for (const [status, key] of ends) {
      show({ state: 'approved', status })
      const link = status === 'done' ? ` ${L('ui.toolApprovals.openRoutines')}` : ''
      expect(routineCard()?.querySelector('.approval__decided')?.textContent).toBe(L(`ui.toolApprovals.${key}`) + link)
      expect(routineCard()?.querySelector('.approval__actions')).toBeNull()
      expect(said()).toStrictEqual(about)
    }
  })

  it('shows a wiki page whole, as it would be saved, and the page once it is there', async () => {
    const page: ToolProposalView = { body: 'We buy:\n- <b>on Friday</b>', createdAt: 1, expiresAt: 2, id: 'p5', state: 'pending', status: 'pending', title: 'Buying', tool: 'create_wiki_page' }
    const show = (more: Partial<typeof page>): void => {
      act(() => {
        agentNews({ conversationId: 'dm', replies: [reply({ ...page, ...more })], type: 'agent_replies' })
      })
    }
    stored = [reply(page)]
    setAgentAccess({ manage: false, service: 'available' })
    setServed({ postgres: { methods: ['snapshot', 'agentReplies', 'decideApproval', 'wiki'] } })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
      await Promise.resolve()
    })
    await flush()
    expect(pageCard()?.querySelector('h3')?.textContent).toBe(`${L('ui.toolApprovals.addPage')} Buying`)
    expect(pageCard()?.querySelector('[role="region"]')?.textContent).toBe(page.body)
    expect(pageCard()?.textContent).toContain(L('ui.toolApprovals.pageEveryone'))
    // Approved or refused as it is: its words are changed later, in the wiki.
    expect(pageCard()?.querySelectorAll('button')).toHaveLength(2)

    const ends = [
      ['done', 'pageDone'],
      ['refused', 'pageRefused'],
      ['expired', 'pageExpired'],
      ['revoked', 'pageRevoked'],
      ['failed', 'pageFailed']
    ] as const
    for (const [status, key] of ends) {
      show({ state: 'approved', status })
      const link = status === 'done' ? ` ${L('ui.toolApprovals.openPage')}` : ''
      expect(pageCard()?.querySelector('.approval__decided')?.textContent).toBe(L(`ui.toolApprovals.${key}`) + link)
      expect(pageCard()?.querySelector('.approval__actions')).toBeNull()
      expect(pageCard()?.querySelector('[role="region"]')?.textContent).toBe(page.body)
    }
  })

  it('shows a document whole, with its folder while they see it, and the folder to open once it is there', async () => {
    const paper: ToolProposalView = { content: '# Monday\n- <b>pears</b>', createdAt: 1, expiresAt: 2, folder: 'Team › Minutes', folderId: 'f1', id: 'p6', name: 'Monday.md', state: 'pending', status: 'pending', tool: 'create_document' }
    const show = (more: Partial<typeof paper>): void => {
      act(() => {
        agentNews({ conversationId: 'dm', replies: [reply({ ...paper, ...more })], type: 'agent_replies' })
      })
    }
    stored = [reply(paper)]
    setAgentAccess({ manage: false, service: 'available' })
    setServed({ postgres: { methods: ['snapshot', 'agentReplies', 'decideApproval', 'docs'] } })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
      await Promise.resolve()
    })
    await flush()
    const folder = L('ui.toolApprovals.documentFolder', { folder: 'Team › Minutes' })
    const gone = L('ui.toolApprovals.documentNoFolder')
    expect(paperCard()?.querySelector('h3')?.textContent).toBe(`${L('ui.toolApprovals.addDocument')} Monday.md`)
    expect(paperCard()?.querySelector('[role="region"]')?.textContent).toBe(paper.content)
    expect(paperCard()?.textContent).toContain(folder)
    expect(paperCard()?.textContent).toContain(L('ui.toolApprovals.documentReaders'))
    expect(paperCard()?.textContent).not.toContain(L('ui.toolApprovals.documentWaits'))
    expect(paperCard()?.querySelectorAll('button')).toHaveLength(2)

    show({ folder: undefined, folderId: undefined })
    expect(paperCard()?.textContent).toContain(gone)
    expect(paperCard()?.textContent).not.toContain('Minutes')

    const ends = [
      ['done', 'documentDone'],
      ['refused', 'pageRefused'],
      ['expired', 'pageExpired'],
      ['revoked', 'pageRevoked'],
      ['changed', 'documentChanged'],
      ['failed', 'documentFailed']
    ] as const
    for (const [status, key] of ends) {
      show({ state: 'approved', status })
      const link = status === 'done' ? ` ${L('ui.toolApprovals.openFolder')}` : ''
      expect(paperCard()?.querySelector('.approval__decided')?.textContent).toBe(L(`ui.toolApprovals.${key}`) + link)
      expect(paperCard()?.querySelector('.approval__actions')).toBeNull()
      expect(paperCard()?.querySelector('[role="region"]')?.textContent).toBe(paper.content)
    }
    // Saved in a folder they no longer see: there is nothing to open.
    show({ folder: undefined, folderId: undefined, state: 'approved', status: 'done' })
    expect(paperCard()?.querySelector('.approval__decided')?.textContent).toBe(L('ui.toolApprovals.documentDone'))
  })

  it('says of a document that its folder asks for approval, before they decide and once it is there', async () => {
    const paper: ToolProposalView = { content: 'Pears', createdAt: 1, expiresAt: 2, folder: 'Rules', folderId: 'f1', id: 'p6', name: 'Monday.md', state: 'pending', status: 'pending', tool: 'create_document', waits: true }
    const show = (more: Partial<typeof paper>): void => {
      act(() => {
        agentNews({ conversationId: 'dm', replies: [reply({ ...paper, ...more })], type: 'agent_replies' })
      })
    }
    const ended = (): string | null | undefined => paperCard()?.querySelector('.approval__decided')?.textContent
    stored = [reply(paper)]
    setAgentAccess({ manage: false, service: 'available' })
    setServed({ postgres: { methods: ['snapshot', 'agentReplies', 'decideApproval', 'docs'] } })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
      await Promise.resolve()
    })
    await flush()
    const waits = L('ui.toolApprovals.documentWaits')
    expect(paperCard()?.textContent).toContain(waits)
    show({ state: 'approved', status: 'done' })
    expect(ended()).toBe(`${L('ui.toolApprovals.documentDoneWaits')} ${L('ui.toolApprovals.openFolder')}`)
    show({ state: 'approved', status: 'refused' })
    expect(ended()).toBe(L('ui.toolApprovals.pageRefused'))
    expect(paperCard()?.textContent).not.toContain(waits)
  })

  it('shows what a change takes out of a page and what it puts there, and that a page changed since stays', async () => {
    const change: ToolProposalView = { after: '- We buy on Friday', before: '- We buy on Monday', createdAt: 1, expiresAt: 2, id: 'p5', state: 'pending', status: 'pending', title: 'Buying', tool: 'edit_wiki_page' }
    const show = (more: Partial<typeof change>): void => {
      act(() => {
        agentNews({ conversationId: 'dm', replies: [reply({ ...change, ...more })], type: 'agent_replies' })
      })
    }
    const passages = (): (string | undefined)[][] =>
      [...(pageCard()?.querySelectorAll('.approval__passage') ?? [])].map((one) => [...one.children].map((child) => child.textContent ?? undefined))
    stored = [reply(change)]
    setAgentAccess({ manage: false, service: 'available' })
    setServed({ postgres: { methods: ['snapshot', 'agentReplies', 'decideApproval', 'wiki'] } })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
      await Promise.resolve()
    })
    await flush()
    const [before, after] = [L('ui.toolApprovals.pageBefore'), L('ui.toolApprovals.pageAfter')]
    expect(pageCard()?.querySelector('h3')?.textContent).toBe(`${L('ui.toolApprovals.changePage')} Buying`)
    expect(passages()).toStrictEqual([[before, change.before], [after, change.after]])
    expect(pageCard()?.textContent).toContain(L('ui.toolApprovals.pageRest'))

    show({ after: '' })
    expect(passages()).toStrictEqual([[before, change.before], [after, L('ui.toolApprovals.pageRemoves')]])

    for (const [status, key] of [['done', 'pageDone'], ['changed', 'pageChanged'], ['failed', 'pageEditFailed']] as const) {
      show({ state: 'approved', status })
      const link = status === 'done' ? ` ${L('ui.toolApprovals.openPage')}` : ''
      expect(pageCard()?.querySelector('.approval__decided')?.textContent).toBe(L(`ui.toolApprovals.${key}`) + link)
      expect(pageCard()?.querySelector('.approval__actions')).toBeNull()
    }
  })

  it.each<[string, Parameters<typeof L>[0], ToolProposalView]>([
    ['a request', 'ui.toolApprovals.routineRequest', { createdAt: 1, expiresAt: 2, id: 'p4', name: 'Prices', prompt: 'Compare the prices', schedule: { days: [1], time: '09:00' }, state: 'pending', status: 'pending', tool: 'create_routine' }],
    ['a memory', 'ui.toolApprovals.memoryWords', { createdAt: 1, expiresAt: 2, id: 'p5', state: 'pending', status: 'pending', text: 'Prefers mornings', tool: 'remember' }]
  ])('lets the keyboard into %s too long for its box, and past one that fits', async (_what, label, long) => {
    // What a page measures, which no box has here.
    const measured: (() => void)[] = []
    vi.stubGlobal('ResizeObserver', class {
      disconnect = vi.fn<() => void>()
      observe = vi.fn<() => void>()
      constructor(told: () => void) {
        measured.push(told)
      }
    })
    stored = [reply(long)]
    setAgentAccess({ manage: false, service: 'available' })
    await act(async () => {
      root.render(<AgentReplyStatus conversationId="dm" />)
      await Promise.resolve()
    })
    await flush()
    const box = document.querySelector('.approval__notes')
    expect(box?.getAttribute('role')).toBe('region')
    expect(box?.getAttribute('aria-label')).toBe(L(label))
    const tall = (scrollHeight: number): void => {
      Object.defineProperties(box, { clientHeight: { configurable: true, value: 260 }, scrollHeight: { configurable: true, value: scrollHeight } })
      act(() => {
        for (const told of measured) {
          told()
        }
      })
    }
    tall(900)
    expect(box?.getAttribute('tabindex')).toBe('0')
    tall(260)
    expect(box?.getAttribute('tabindex')).toBeNull()
    vi.unstubAllGlobals()
  })

  // Proposals asked one after the other. What the page remembers of them lasts while it is open, so each test has its own.
  let page = 0
  const asked = (name: string, status: ToolProposalView['status'], createdAt: number, conversationId = 'dm'): AgentReplyView => {
    const id = `${name}-${page}`
    return { ...reply(proposal({ createdAt, id, state: status === 'pending' ? 'pending' : 'approved', status })), conversationId, createdAt, id: `r-${id}`, requestId: `m-${id}` }
  }
  const cards = (): (string | undefined)[] => [...document.querySelectorAll<HTMLElement>('[data-proposal]')].map((card) => card.dataset.proposal?.replace(`-${page}`, ''))
  const open = async (conversationId: string, ...replies: AgentReplyView[]): Promise<void> => {
    stored = replies
    await act(async () => {
      root.render(<AgentReplyStatus conversationId={conversationId} key={conversationId} />)
      await Promise.resolve()
    })
  }
  const close = (name: string): void => {
    expect(cards()).toContain(name)
    act(() => {
      document.querySelector(`[data-proposal="${name}-${page}"] + .tool-proposals__close`)?.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
    expect(cards()).not.toContain(name)
  }
  // The message that asked for it was deleted, or its file was, for good: the reply stays with no proposal. Or the reply
  // itself is no longer theirs to see.
  const gone: [string, (last: AgentReplyView) => AgentReplyView[]][] = [
    ['loses its words', ({ proposal: _words, ...rest }) => [rest]],
    ['goes from the list', () => []]
  ]
  const opened = async (): Promise<void> => {
    page += 1
    setAgentAccess({ manage: false, service: 'available' })
    await open('dm')
  }

  it.each(gone)('keeps every card they closed closed when the newest one %s', async (_how, without) => {
    await opened()
    const [first, second, third] = [asked('p1', 'refused', 1), asked('p2', 'done', 2), asked('p3', 'expired', 3)]
    hear('dm', first)
    close('p1')
    hear('dm', second, first)
    close('p2')
    hear('dm', third, second, first)
    close('p3')
    hear('dm', ...without(third), second, first)
    expect(cards()).toStrictEqual([])
    hear('dm', ...without(third), ...without(second), first)
    expect(cards()).toStrictEqual([])
    // Another one is news, as ever.
    hear('dm', asked('p4', 'failed', 4), first)
    expect(cards()).toStrictEqual(['p4'])
  })

  it.each(gone)('leaves behind what ended before another was asked for, also when that one %s', async (_how, without) => {
    await opened()
    const [first, second] = [asked('p1', 'refused', 1), asked('p2', 'pending', 2)]
    hear('dm', first)
    expect(cards()).toStrictEqual(['p1'])
    hear('dm', second, first)
    expect(cards()).toStrictEqual(['p2'])
    hear('dm', ...without(second), first)
    expect(cards()).toStrictEqual([])
  })

  it.each(gone)('leaves behind what ended with a newer one waiting, also when that one %s', async (_how, without) => {
    await opened()
    const newest = asked('p2', 'pending', 2)
    hear('dm', newest, asked('p1', 'pending', 1))
    expect(cards()).toStrictEqual(['p1', 'p2'])
    hear('dm', newest, asked('p1', 'refused', 1))
    expect(cards()).toStrictEqual(['p2'])
    hear('dm', ...without(newest), asked('p1', 'refused', 1))
    expect(cards()).toStrictEqual([])
  })

  it('goes on saying how the last one ended while they talk of something else', async () => {
    await opened()
    const talk = { ...reply(), createdAt: 2, id: 'r-talk', requestId: 'm-talk' }
    hear('dm', asked('p1', 'refused', 1))
    hear('dm', talk, asked('p1', 'refused', 1))
    expect(cards()).toStrictEqual(['p1'])
    hear('dm', talk, asked('p1', 'refused', 1))
    expect(cards()).toStrictEqual(['p1'])
  })

  it.each(gone)('still says how one ended that was not over when the newest one %s', async (_how, without) => {
    await opened()
    const newest = asked('p3', 'refused', 3)
    hear('dm', newest, asked('p2', 'running', 2), asked('p1', 'pending', 1))
    expect(cards()).toStrictEqual(['p1', 'p3'])
    close('p3')
    expect(cards()).toStrictEqual(['p1'])
    hear('dm', ...without(newest), asked('p2', 'running', 2), asked('p1', 'pending', 1))
    expect(cards()).toStrictEqual(['p1', 'p2'])
    hear('dm', ...without(newest), asked('p2', 'unknown', 2), asked('p1', 'pending', 1))
    expect(cards()).toStrictEqual(['p1', 'p2'])
    hear('dm', ...without(newest), ...without(asked('p2', 'unknown', 2)), asked('p1', 'refused', 1))
    expect(cards()).toStrictEqual(['p1'])
  })

  it('lets them close one only once it has ended, so its result is always told', async () => {
    await opened()
    const cross = (): Element | null => document.querySelector('.tool-proposals__close')
    hear('dm', asked('p1', 'running', 1))
    expect(cards()).toStrictEqual(['p1'])
    expect(cross()).toBeNull()
    hear('dm', asked('p1', 'unknown', 1))
    expect(cards()).toStrictEqual(['p1'])
    expect(document.querySelector('.approval__decided')?.textContent).toBe(L('ui.toolApprovals.badgeUnknown'))
    expect(cross()).not.toBeNull()
    close('p1')
  })

  it('remembers only what is still on the list', async () => {
    await opened()
    const talk = { ...reply(), createdAt: 2, id: 'r-talk', requestId: 'm-talk' }
    const ended = asked('p1', 'refused', 1)
    hear('dm', ended)
    close('p1')
    hear('dm', talk, ended)
    expect(cards()).toStrictEqual([])
    // Off the list, it is forgotten: back on it, it is news.
    hear('dm', talk)
    hear('dm', talk, ended)
    expect(cards()).toStrictEqual(['p1'])
  })

  it('keeps it closed when the page reads everything again, and shows the one they did not close', async () => {
    const again = (): void => {
      act(() => {
        setAgentAccess({ manage: false, service: 'available' })
      })
      expect(cards()).toStrictEqual([])
    }
    await opened()
    hear('dm', asked('p1', 'refused', 1))
    again()
    hear('dm', asked('p1', 'refused', 1))
    expect(cards()).toStrictEqual(['p1'])
    hear('dm', asked('p2', 'refused', 2), asked('p1', 'refused', 1))
    close('p2')
    again()
    hear('dm', asked('p1', 'refused', 1))
    expect(cards()).toStrictEqual([])
  })

  it('knows what they closed in each conversation when they go to another and come back', async () => {
    await opened()
    const dm = [asked('p2', 'refused', 2), asked('p1', 'pending', 1)]
    const ops = asked('o1', 'refused', 1, 'ops')
    const hr = asked('h1', 'refused', 1, 'hr')
    hear('dm', ...dm)
    close('p2')
    await open('ops', ops)
    expect(cards()).toStrictEqual(['o1'])
    close('o1')
    await open('hr', hr)
    expect(cards()).toStrictEqual(['h1'])
    await open('dm', ...dm)
    expect(cards()).toStrictEqual(['p1'])
    await open('ops', ops)
    expect(cards()).toStrictEqual([])
    // Not closed, it waits for them there.
    await open('hr', hr)
    expect(cards()).toStrictEqual(['h1'])
  })

  // What this person decides on this page, with others on the list.
  const decide = (name: string, how: 'approve' | 'refuse' = 'approve'): void => {
    act(() => {
      document.querySelector(`[data-proposal="${name}-${page}"] .approval__${how === 'approve' ? 'approve' : 'refuse-btn'}`)?.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
    expect(calls.at(-1)).toMatchObject({ method: 'decideApproval', params: { decision: how === 'approve' ? 'approved' : 'refused', id: `${name}-${page}` } })
  }
  // Those whose words leave the room to the others.
  const told = (): (string | undefined)[] => [...document.querySelectorAll<HTMLElement>('.tool-proposals__item--told [data-proposal]')].map((card) => card.dataset.proposal?.replace(`-${page}`, ''))
  const outcome = (name: string): string | null | undefined => document.querySelector(`[data-proposal="${name}-${page}"] .approval__decided`)?.textContent
  // Made, with the channel to open.
  const made = (name: string, createdAt: number): AgentReplyView => {
    const done = asked(name, 'done', createdAt)
    return { ...done, proposal: proposal({ channelId: `c-${name}`, createdAt, id: `${name}-${page}`, state: 'approved', status: 'done' }) }
  }
  const doneWithLink = `${L('ui.toolApprovals.done', { name: 'launch-plan' })} ${L('ui.toolApprovals.open', { name: 'launch-plan' })}`

  it('tells whoever decided an older one how it ended, with what it made, until they close it', async () => {
    await opened()
    const newest = asked('p2', 'pending', 2)
    hear('dm', newest, asked('p1', 'pending', 1))
    decide('p1')
    // The news may come before the answer to the decision.
    hear('dm', newest, made('p1', 1))
    expect(cards()).toStrictEqual(['p1', 'p2'])
    expect(told()).toStrictEqual(['p1'])
    expect(outcome('p1')).toBe(doneWithLink)
    await flush()
    hear('dm', { ...reply(), createdAt: 3, id: 'r-talk', requestId: 'm-talk' }, newest, made('p1', 1))
    expect(cards()).toStrictEqual(['p1', 'p2'])
    close('p1')
    hear('dm', newest, made('p1', 1))
    expect(cards()).toStrictEqual(['p2'])
  })

  it.each(gone)('keeps what they decided closed once they closed it, also when the newest one %s', async (_how, without) => {
    await opened()
    const newest = asked('p2', 'pending', 2)
    hear('dm', newest, asked('p1', 'pending', 1))
    decide('p1', 'refuse')
    hear('dm', newest, asked('p1', 'refused', 1))
    expect(outcome('p1')).toBe(L('ui.toolApprovals.refused'))
    close('p1')
    hear('dm', ...without(newest), asked('p1', 'refused', 1))
    expect(cards()).toStrictEqual([])
  })

  it('tells whoever sent a call to a service that it is running and how it ended, with a newer one waiting', async () => {
    await opened()
    const newest = asked('p2', 'pending', 2)
    hear('dm', newest, asked('p1', 'pending', 1))
    decide('p1')
    hear('dm', newest, asked('p1', 'running', 1))
    expect(cards()).toStrictEqual(['p1', 'p2'])
    // Its result is still to come: nothing to close.
    expect(document.querySelector('.tool-proposals__close')).toBeNull()
    // Another came and went while it ran.
    const between = asked('p3', 'refused', 3)
    hear('dm', between, newest, asked('p1', 'running', 1))
    hear('dm', between, newest, asked('p1', 'failed', 1))
    expect(cards()).toStrictEqual(['p1', 'p2', 'p3'])
    expect(outcome('p1')).toBe(L('ui.toolApprovals.failed'))
    close('p1')
  })

  it('tells how each ended when they decide two in a row, in the order of the list', async () => {
    await opened()
    const newest = asked('p3', 'pending', 3)
    hear('dm', newest, asked('p2', 'pending', 2), asked('p1', 'pending', 1))
    decide('p2')
    decide('p1', 'refuse')
    hear('dm', newest, made('p2', 2), asked('p1', 'pending', 1))
    expect(cards()).toStrictEqual(['p1', 'p2', 'p3'])
    hear('dm', newest, made('p2', 2), asked('p1', 'refused', 1))
    expect(cards()).toStrictEqual(['p1', 'p2', 'p3'])
    expect([outcome('p1'), outcome('p2'), outcome('p3')]).toStrictEqual([L('ui.toolApprovals.refused'), doneWithLink, ''])
    close('p2')
    expect(cards()).toStrictEqual(['p1', 'p3'])
  })

  it('says how it ended when the answer to their decision was lost', async () => {
    await opened()
    const newest = asked('p2', 'pending', 2)
    hear('dm', newest, asked('p1', 'pending', 1))
    lost = true
    decide('p1')
    await flush()
    lost = false
    expect(document.querySelector('.approval__unconfirmed')).not.toBeNull()
    hear('dm', newest, asked('p1', 'pending', 1))
    expect(focusing).not.toHaveBeenCalled()
    hear('dm', newest, made('p1', 1))
    expect(cards()).toStrictEqual(['p1', 'p2'])
    expect(outcome('p1')).toBe(doneWithLink)
    // It may be long after.
    expect(focusing).not.toHaveBeenCalled()
  })

  it('says nothing of one decided elsewhere, or out of time, with a newer one waiting', async () => {
    await opened()
    const newest = asked('p3', 'pending', 3)
    hear('dm', newest, asked('p2', 'pending', 2), asked('p1', 'pending', 1))
    hear('dm', newest, asked('p2', 'expired', 2), made('p1', 1))
    expect(cards()).toStrictEqual(['p3'])
  })

  it('still tells them after they go to another conversation and back, and never what they closed there', async () => {
    await opened()
    const newest = asked('p3', 'pending', 3)
    hear('dm', newest, asked('p2', 'pending', 2), asked('p1', 'pending', 1))
    decide('p1')
    decide('p2')
    hear('dm', newest, made('p2', 2), asked('p1', 'pending', 1))
    close('p2')
    await open('ops', asked('o1', 'refused', 1, 'ops'))
    expect(cards()).toStrictEqual(['o1'])
    // It ended while they were there.
    await open('dm', newest, made('p2', 2), made('p1', 1))
    expect(cards()).toStrictEqual(['p1', 'p3'])
    close('p1')
    await open('ops', asked('o1', 'refused', 1, 'ops'))
    await open('dm', newest, made('p2', 2), made('p1', 1))
    expect(cards()).toStrictEqual(['p3'])
  })

  it.each(gone)('keeps telling how one ended while another waits, and gives way once that one ends too, also when that one %s', async (_how, without) => {
    await opened()
    const newest = asked('p2', 'pending', 2)
    hear('dm', newest, asked('p1', 'pending', 1))
    decide('p1')
    hear('dm', newest, made('p1', 1))
    // Asked for after p1 ended.
    const later = asked('p3', 'pending', 3)
    hear('dm', later, newest, made('p1', 1))
    expect(cards()).toStrictEqual(['p1', 'p2', 'p3'])
    decide('p2')
    hear('dm', later, made('p2', 2), made('p1', 1))
    expect(cards()).toStrictEqual(['p1', 'p2', 'p3'])
    decide('p3')
    hear('dm', made('p3', 3), made('p2', 2), made('p1', 1))
    // p3 was already there when p2 ended: they are told together.
    expect(cards()).toStrictEqual(['p2', 'p3'])
    expect(told()).toStrictEqual(['p2', 'p3'])
    hear('dm', ...without(made('p3', 3)), made('p2', 2), made('p1', 1))
    expect(cards()).toStrictEqual(['p2'])
  })

  // The list goes by when each was asked for. Two agents at work may propose the other way round.
  it('keeps telling how one ended that was proposed after the first on the list', async () => {
    await opened()
    const newest = asked('p2', 'pending', 1)
    hear('dm', newest, asked('p1', 'pending', 5))
    decide('p1', 'refuse')
    hear('dm', newest, asked('p1', 'refused', 5))
    hear('dm', newest, asked('p1', 'refused', 5))
    expect(cards()).toStrictEqual(['p1', 'p2'])
    decide('p2', 'refuse')
    hear('dm', asked('p2', 'refused', 1), asked('p1', 'refused', 5))
    expect(cards()).toStrictEqual(['p1', 'p2'])
  })

  it('has one card at a time for whoever decides each before they ask for the next', async () => {
    await opened()
    const done: AgentReplyView[] = []
    for (const at of [1, 2, 3, 4]) {
      const name = `p${at}`
      hear('dm', asked(name, 'pending', at), ...done)
      decide(name)
      done.unshift(made(name, at))
      hear('dm', ...done)
      expect(cards()).toStrictEqual([name])
      expect(told()).toStrictEqual([])
    }
    // The next one has the last result beside it while it waits.
    hear('dm', asked('p5', 'pending', 5), ...done)
    expect(cards()).toStrictEqual(['p4', 'p5'])
  })

  it('leaves the keyboard on the card they decided, and lets whoever went on be', async () => {
    await opened()
    const newest = asked('p3', 'pending', 3)
    hear('dm', newest, asked('p2', 'pending', 2), asked('p1', 'pending', 1))
    decide('p1')
    expect(focusing).not.toHaveBeenCalled()
    hear('dm', newest, asked('p2', 'pending', 2), asked('p1', 'running', 1))
    const title = document.querySelector(`[data-proposal="p1-${page}"] .approval__title`)
    expect(title).not.toBeNull()
    expect(focusing.mock.contexts).toStrictEqual([title])
    // Once: its result is read out where it stands.
    hear('dm', newest, asked('p2', 'pending', 2), made('p1', 1))
    expect(focusing).toHaveBeenCalledOnce()
    // Pressed one after the other: the keyboard is with the last one, whichever ends first.
    const [older, last] = [asked('p4', 'pending', 4), asked('p5', 'pending', 5)]
    hear('dm', last, older)
    decide('p4')
    decide('p5')
    focusing.mockClear()
    hear('dm', last, made('p4', 4))
    expect(focusing).not.toHaveBeenCalled()
    hear('dm', made('p5', 5), made('p4', 4))
    expect(focusing.mock.contexts).toStrictEqual([document.querySelector(`[data-proposal="p5-${page}"] .approval__title`)])
    hear('dm', newest, asked('p2', 'pending', 2))
    // They pressed and went to write a message.
    decide('p2')
    focused = document.createElement('textarea')
    hear('dm', newest, made('p2', 2))
    focused = null
    // Decided on another device.
    hear('dm', made('p3', 3), made('p2', 2))
    expect(cards()).toContain('p3')
    expect(focusing).toHaveBeenCalledOnce()
  })
})
