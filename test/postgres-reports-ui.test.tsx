// The actual browser store, routes, reports and access events on a simulated PostgreSQL server.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { toAgent } from '../src/shared/agents'
import { setLang } from '../src/shared/lang'
import type { CoreEvent, Method, Params } from '../src/shared/rpc'
import type { Conversation, ExecutionPage, ExecutionStep, Report, UsageReport } from '../src/shared/types'
import { setServed } from '../src/renderer/src/served'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  location: { hash: '#/report', pathname: '/', search: '' }, history: { replaceState() {} },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }
})
Object.assign(window, { __TUCANO_WEB__: true, tucano: { onNavigate() {}, viewing() {} } })
vi.mock('open-bot-avatar/dom', () => ({ mountAvatar: () => new Proxy({}, { get: () => () => {} }) }))
const methods: Method[] = ['snapshot', 'report', 'usage', 'executions', 'executionSteps', 'markRead']
const timeZone = 'Pacific/Kiritimati'
const room: Conversation = { id: 'room', kind: 'channel', name: 'news', members: ['desk'] }
const agent = toAgent({ id: 'desk', name: 'Desk', handle: 'desk', instructions: '', wiki: 'none', createdAt: 1, updatedAt: 1 }, false)
const me = { id: 'me', name: 'Sam', role: 'admin', about: '' } as const
const start = Date.parse('2027-01-31T10:00:00Z') // Monday, February 1, midnight on the server
const rate = { replies: 2, ok: 1 }
const report: Report = {
  since: start, until: start + 7 * 86400000, skills: [], work: [],
  tools: [{ tool: 'wiki_read', uses: 2, p95: 200, errorRate: 0.5 }],
  agents: [{ agentId: agent.id, total: rate, failed: 1, cut: 0, paused: 0, approvals: { asked: 0, refused: 0 },
    avgTokens: 0, avgMs: 0, weeks: [{ start, rate, avgTokens: 0 }],
    problems: [{ kind: 'failed', at: start, conversationId: room.id, messageId: 'request' }] }]
}
const usage: UsageReport = {
  monthStart: start, daysInMonth: 28, total: 413, replies: 1, apiUsd: 789, avgMs: 1500,
  days: [{ desk: 413 }], who: [{ id: agent.id, tokens: 413, replies: 1, avgMs: 1500 }],
  models: [{ engine: 'endpoint', model: 'desk-model', tokens: 413 }]
}
const attempt = { id: 'attempt', conversationId: room.id, agentId: agent.id, preview: '', at: start, status: 'failed', tools: 1 } as const
const page: ExecutionPage = {
  count: 2, rows: [attempt, { ...attempt, id: 'answer', preview: 'Private answer', model: 'desk-model', tokens: 413, status: 'done' }]
}
const api = {
  report: vi.fn<(p: Params<'report'>) => Promise<Report>>(),
  usage: vi.fn<() => Promise<UsageReport>>(),
  executions: vi.fn<(p: Params<'executions'>) => Promise<ExecutionPage>>(),
  executionSteps: vi.fn<(p: Params<'executionSteps'>) => Promise<ExecutionStep[]>>()
}
let emit: (event: CoreEvent) => void
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: (method: Method, params: never) => {
    if (method === 'snapshot') return Promise.resolve({
      postgres: { methods, timeZone, agents: { service: 'available', manage: true } },
      you: me.id, people: [me], settings: { workspaceName: 'Office', language: 'en', theme: 'system', onboarding: { done: true } },
      agents: [agent], messages: [], conversations: [room], connectors: [], approvals: [], memories: [],
      artifacts: [], computers: [], browsers: [], routines: [], skills: []
    })
    if (method === 'markRead') return Promise.resolve()
    if (method in api) return api[method as keyof typeof api](params)
    throw new Error(`Unexpected RPC ${method}`)
  }
}))
const { createRoot } = await import('react-dom/client')
const store = await import('../src/renderer/src/store')
const { Hub } = await import('../src/renderer/src/components/Hubs')
const { PAGES } = await import('../src/renderer/src/components/Dialogs')
const { ReportPage } = await import('../src/renderer/src/components/Report')
const { UsagePage } = await import('../src/renderer/src/components/Usage')
const { Executions } = await import('../src/renderer/src/components/Executions')
const rootElement = document.getElementById('root')!
let root: ReturnType<typeof createRoot>
const render = (node: ReactNode) => act(async () => root.render(node))
const text = () => rootElement.textContent ?? ''
const click = (button: string | Element) => act(async () => {
  const el = typeof button === 'string' ? [...rootElement.querySelectorAll('button')].find(b => b.textContent?.trim() === button) : button
  if (!el) throw new Error(`Missing button ${button}`)
  el.dispatchEvent(new window.Event('click', { bubbles: true }))
})
function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}
beforeAll(async () => {
  await store.start()
  expect(store.getState().view?.kind).toBe('report')
})
beforeEach(() => {
  setLang('en')
  setServed({ postgres: { methods, timeZone } })
  emit({ type: 'people', people: [me] })
  emit({ type: 'conversation', conversation: room })
  store.navigate({ kind: 'report' })
  root = createRoot(rootElement)
  api.report.mockReset().mockResolvedValue(report)
  api.usage.mockReset().mockResolvedValue(usage)
  api.executions.mockReset().mockResolvedValue(page)
  api.executionSteps.mockReset().mockResolvedValue([{ id: 's', label: 'docs_search', status: 'done', ms: 500 }])
})
afterEach(async () => {
  await act(async () => root.unmount())
})

it('limits tabs, search, addresses and saved history to current admins and served methods', async () => {
  const tabs = () => [...rootElement.querySelectorAll('[data-tab]')].map(b => b.textContent)
  await render(<Hub tab="report"><ReportPage /></Hub>)
  expect(tabs()).toEqual(['Report', 'Usage'])
  expect(PAGES(true).map(p => p.label)).toEqual(['Report', 'Usage', 'Executions'])
  expect(PAGES(false)).toEqual([])
  await click('Usage')
  expect(store.getState().view?.kind).toBe('usage')
  act(() => emit({ type: 'people', people: [{ ...me, role: 'member' }] }))
  expect(text()).not.toContain('wiki_read')
  expect(tabs()).toEqual([])
  expect(store.getState().navBack.some(v => v.kind === 'report')).toBe(false)
  for (const people of [[{ ...me, role: 'member' as const }], []]) {
    act(() => {
      emit({ type: 'people', people })
      store.navigate({ kind: 'usage' })
      location.hash = '#/report'
      window.dispatchEvent(new window.Event('hashchange'))
    })
    expect(store.getState().view?.kind).toBe('conversation')
    expect(PAGES()).toEqual([])
    await render(<><UsagePage /><ReportPage /><Executions /></>)
    expect(text()).toBe('')
  }
  expect(api.report).toHaveBeenCalledOnce()
  expect(api.usage).not.toHaveBeenCalled()
  expect(api.executions).not.toHaveBeenCalled()
  setServed({ postgres: { methods: ['snapshot', 'report'], timeZone } })
  await act(async () => emit({ type: 'people', people: [{ ...me, role: 'owner' }] }))
  expect(text()).toContain('wiki_read')
  expect(text()).not.toContain('executions')
  expect(PAGES(true).map(p => p.label)).toEqual(['Report'])
  expect(api.usage).not.toHaveBeenCalled()
})

it('uses the server calendar and links from the read-only report to visible messages and filtered executions', async () => {
  await render(<Hub tab="report"><ReportPage /></Hub>)
  expect(api.report).toHaveBeenCalledWith({ week: undefined })
  for (const shown of ['Feb', '02/01', timeZone, '2 attempts', '50%', 'wiki_read']) expect(text()).toContain(shown)
  expect(rootElement.querySelector('button.rep-line__who')).toBeNull()
  expect(text()).not.toContain('0 tokens')
  await click(rootElement.querySelector('.cal-nav button')!)
  expect(api.report).toHaveBeenLastCalledWith({ week: report.since - 1 })
  await click(rootElement.querySelector('.rep-problems button')!)
  expect(store.getState().view).toEqual({ kind: 'conversation', id: room.id, message: 'request' })
  await click(rootElement.querySelector('.rep-line__runs')!)
  await render(<UsagePage />)
  expect(api.executions).toHaveBeenCalledWith({ days: 7, agentId: agent.id })
})

it('shows receipt totals and configured model, with no billing, quotas or editing', async () => {
  store.navigate({ kind: 'usage' })
  await render(<Hub tab="usage"><UsagePage /></Hub>)
  for (const shown of ['February 2027', '413', 'Desk', 'desk-model', 'configured model', 'receipts', timeZone]) expect(text()).toContain(shown)
  for (const hidden of ['789', 'limit', 'subscription', 'Behind the scenes', 'API cost']) expect(text()).not.toContain(hidden)
  expect(rootElement.querySelector('.usage-agent, .usage-quota, .usage-meter')).toBeNull()
  expect(rootElement.querySelector('button.usage-receipt .mono')?.textContent).toBe('—')
  await click(rootElement.querySelector('button.usage-receipt')!)
  expect(api.executionSteps).toHaveBeenCalledWith({ messageId: attempt.id })
  expect(text()).toContain('docs_search')
  expect(text()).not.toContain('Open in conversation')
  await click(rootElement.querySelectorAll('button.usage-receipt')[1]!)
  expect(api.executionSteps).toHaveBeenLastCalledWith({ messageId: 'answer' })
  await click('Open in conversation')
  expect(store.getState().view).toEqual({ kind: 'conversation', id: room.id, message: 'answer' })
})

describe('a run with nothing new', () => {
  it('opens the request that says so, as it left no answer to open', async () => {
    api.executions.mockResolvedValue({ count: 1, rows: [{ ...attempt, ask: 'request', noWork: true, preview: 'Nothing new.', routine: true, status: 'done' }] })
    await render(<Executions />)
    await click(rootElement.querySelector('button.usage-receipt')!)
    await click('Open in conversation')
    expect(store.getState().view).toStrictEqual({ kind: 'conversation', id: room.id, message: 'request' })
  })
})

async function opened(n: number) {
  await click(rootElement.querySelectorAll('button.usage-receipt')[n]!)
  return rootElement.querySelector('.exec-steps')?.textContent
}

describe('the subscription an execution went through', () => {
  it('is named in the open row, even once it was removed or the steps fail', async () => {
    const [failed, answered] = page.rows
    api.executions.mockResolvedValue({ count: 3, rows: [failed!, { ...answered!, account: { name: 'Claude Sam' } }, { ...answered!, id: 'old', account: {} }] })
    await render(<Executions />)
    expect(text()).not.toContain('Claude Sam')
    const keyed = await opened(0)
    expect(keyed).toContain('docs_search')
    expect(keyed).not.toContain('subscription')
    api.executionSteps.mockRejectedValueOnce(new Error('gone'))
    await expect(opened(1)).resolves.toContain('Claude Sam (subscription)')
    const removed = await opened(2)
    expect(removed).toContain('Removed subscription')
    expect(removed).not.toContain('Claude Sam')
  })
})

it('leaves unavailable actions out and distinguishes missing token counts from no receipts', async () => {
  setLang('pt')
  setServed({ postgres: { methods: ['usage'], timeZone } })
  api.usage.mockResolvedValue({ ...usage, total: 0, days: [{}], models: [{ ...usage.models[0]!, tokens: 0 }], who: [{ ...usage.who[0]!, tokens: 0 }] })
  await render(<UsagePage />)
  expect(text()).toContain('Nenhum token informado')
  expect(text()).toContain('desk-model')
  expect(text()).not.toContain('NaN')
  expect(text()).toContain('1 resposta')
  expect(text()).not.toContain('Nenhum recibo')
  expect(text()).not.toContain('execuções')
  expect(api.executions).not.toHaveBeenCalled()
  setServed({ postgres: { methods: ['executions'], timeZone } })
  await render(<Executions />)
  expect(rootElement.querySelector('button.usage-receipt')).toBeNull()
  expect(text()).toContain('Private answer')
  expect(text()).not.toContain('Abra uma linha')
  expect(api.executionSteps).not.toHaveBeenCalled()
})

describe('what the AI spent outside the replies', () => {
  it('shows it for everyone together, even in a month with no reply', async () => {
    await render(<UsagePage />)
    expect(text()).not.toContain('Behind the scenes')
    api.usage.mockResolvedValue({
      ...usage, total: 0, replies: 0, days: [{}], who: [], models: [],
      others: [{ what: 'summaries', calls: 3, tokens: 612 }, { what: 'documents', calls: 1, tokens: 0 }, { what: 'wiki', calls: 2 }]
    })
    await click('Refresh')
    expect(text()).toContain('No receipts this month')
    expect(text()).toContain('Behind the scenes')
    expect(text()).not.toContain('By agent')
    const rows = [...rootElement.querySelectorAll('.usage-card .usage-list__row')].map((r) => [...r.children].map((c) => c.textContent))
    expect(rows).toStrictEqual([['Summaries', '3 calls', '612'], ['Documents', '1 call', '0'], ['Wiki', '2 calls', '']])
  })
})

it('forgets usage, rows, statistics, steps and late pagination when a conversation disappears', async () => {
  const more = deferred<ExecutionPage>()
  const steps = deferred<ExecutionStep[]>()
  const fresh = deferred<UsageReport>()
  api.executions.mockResolvedValueOnce({ ...page, next: { id: 'answer', at: start } }).mockReturnValueOnce(more.promise).mockResolvedValue({ rows: [], count: 0 })
  api.executionSteps.mockReturnValueOnce(steps.promise)
  api.usage.mockResolvedValueOnce(usage).mockReturnValueOnce(fresh.promise)
  await render(<UsagePage />)
  await click(rootElement.querySelector('button.usage-receipt')!)
  await click('Show more')
  expect(api.executions).toHaveBeenLastCalledWith({ days: 1, beforeId: 'answer', beforeAt: start })
  act(() => emit({ type: 'conversation_removed', id: room.id }))
  for (const lost of ['Private answer', '413', 'desk-model', 'p95']) expect(text()).not.toContain(lost)
  await act(async () => {
    fresh.resolve({ ...usage, total: 0, replies: 0, models: [], days: [{}], who: [] })
    steps.resolve([{ id: 'old', label: 'private_step', status: 'done' }])
    more.resolve(page)
  })
  expect(text()).toContain('No receipts')
  expect(text()).not.toContain('Private answer')
  expect(text()).not.toContain('private_step')
})

it('rejects old weeks after a membership change and old usage even after becoming admin again', async () => {
  const week = deferred<Report>()
  const old = deferred<UsageReport>()
  api.report.mockReturnValueOnce(week.promise).mockRejectedValue(new Error('private error'))
  api.usage.mockReturnValueOnce(old.promise).mockRejectedValue(new Error('private error'))
  await render(<ReportPage />)
  await act(async () => emit({ type: 'conversation', conversation: { ...room, people: [{ id: me.id, since: 123 }] } }))
  await act(async () => week.resolve(report))
  expect(text()).not.toContain('wiki_read')
  expect(text()).not.toContain('private error')
  await render(<><ReportPage /><UsagePage /></>)
  expect(api.usage).toHaveBeenCalledOnce()
  await act(async () => {
    emit({ type: 'people', people: [] })
    emit({ type: 'people', people: [me] })
    old.resolve(usage)
  })
  expect(text()).not.toContain('413')
  expect(text()).not.toContain('desk-model')
  expect(api.usage).toHaveBeenCalledTimes(2)
  expect(rootElement.querySelectorAll('[role=alert]')).toHaveLength(2)
})
