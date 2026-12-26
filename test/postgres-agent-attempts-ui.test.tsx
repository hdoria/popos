// A new attempt uses the reply id shown to the person, never the original send or its sharing choices.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AgentReplyView } from '../src/shared/agents'
import { L, setLang } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'
import type { State } from '../src/renderer/src/store'

let stored: AgentReplyView[]
const attempt = vi.fn<(method: string, params: unknown) => Promise<void>>()
const toast = vi.fn()
vi.mock('../src/renderer/src/rpc', async (original) => ({
  ...await original<typeof import('../src/renderer/src/rpc')>(),
  call: async (method: string, params: unknown) => method === 'agentReplies' ? stored : attempt(method, params)
}))
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  const agents = [{ id: 'a1', name: 'Desk' }, { id: 'a2', name: 'Help' }, { id: 'a3', name: 'Old', archived: true }]
  return { ...real, toast, useStore: <T,>(select: (s: State) => T): T => select({ ...real.getState(), agents } as State) }
})
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
Object.assign(document, { oninput: null })
const { createRoot } = await import('react-dom/client')
const { setServed } = await import('../src/renderer/src/served')
const { agentNews, setAgentAccess } = await import('../src/renderer/src/postgres-agents')
const { AgentReplyStatus } = await import('../src/renderer/src/components/PostgresAgents')
const { ReplyRows } = await import('../src/renderer/src/components/ReplyRows')

const reply = (id: string, status: AgentReplyView['status'], more: Partial<AgentReplyView> = {}): AgentReplyView =>
  ({ id, status, requestId: 'm1', agentId: 'a1', conversationId: 'dm', createdAt: 1, ...more })
const choice = (id: string, more: Partial<AgentReplyView> = {}): AgentReplyView => reply(id, 'failed', { picked: 'choosing', reason: 'interrupted', requestId: `m-${id}`, ...more })
const click = (button: Element): Promise<void> => act(async () => void button.dispatchEvent(new window.Event('click', { bubbles: true })))
const button = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === L(label))
const retry = () => button('ui.conversation.tryAgain')
const resume = () => button('ui.conversation.continue')
const confirm = () => document.querySelector<HTMLButtonElement>('[role=dialog] .btn--primary')!
// The first of the lines over the field.
const dismiss = async (): Promise<void> => {
  await click(document.querySelector(`button[aria-label="${L('ui.postgresAgents.dismiss')}"]`)!)
}
const news = (...replies: AgentReplyView[]): Promise<void> => act(async () => agentNews({ type: 'agent_replies', conversationId: 'dm', replies }))
const type = (text: string): Promise<void> => act(async () => {
  const field = document.querySelector('textarea')!
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')!.set!.call(field, text)
  field.dispatchEvent(new window.Event('input', { bubbles: true }))
})

describe('trying again and continuing a reply on PostgreSQL', () => {
  let root: ReturnType<typeof createRoot>
  const open = async (replies: AgentReplyView[], methods: Method[] = ['retryAgentReply', 'continueAgentReply']) => {
    stored = replies
    setServed({ postgres: { methods: ['agentReplies', ...methods] } })
    await act(async () => root.render(<><ReplyRows conversationId="dm" /><AgentReplyStatus conversationId="dm" /></>))
  }
  beforeEach(() => {
    attempt.mockReset().mockResolvedValue(undefined)
    toast.mockClear()
    setAgentAccess({ service: 'available', manage: false })
    root = createRoot(document.getElementById('root')!)
  })
  afterEach(() => {
    act(() => root.unmount())
    setLang('pt')
    setServed({})
    setAgentAccess(undefined)
  })

  it('asks before retrying a failure, keeps the direction on error and prevents duplicate submits', async () => {
    await open([reply('r1', 'failed', { reason: 'timeout' })])
    expect(document.body.textContent).toContain(L('ui.postgresAgents.failTimeout', { name: 'Desk' }))
    await click(retry()!)
    expect(document.querySelector('[role=dialog]')?.textContent).toContain(L('ui.postgresAgents.attemptHint'))
    expect(document.querySelector('textarea')?.getAttribute('maxLength')).toBe('1000')
    await type('  Give one example.  ')
    expect(attempt).not.toHaveBeenCalled()
    attempt.mockRejectedValueOnce(new Error('Please wait.'))
    await click(confirm())
    expect(toast).toHaveBeenCalledWith('Please wait.')
    await click(retry()!)
    expect(document.querySelector('textarea')?.value.trim()).toBe('Give one example.')
    let accept!: () => void
    attempt.mockReturnValueOnce(new Promise<void>((resolve) => { accept = resolve }))
    const submit = confirm()
    await act(async () => {
      submit.dispatchEvent(new window.Event('click', { bubbles: true }))
      submit.dispatchEvent(new window.Event('click', { bubbles: true }))
    })
    expect(retry()?.disabled).toBe(true)
    expect(attempt).toHaveBeenCalledTimes(2)
    expect(attempt).toHaveBeenLastCalledWith('retryAgentReply', { id: 'r1', note: 'Give one example.' })
    await act(async () => accept())
    expect(retry()).toBeUndefined()
    await news(reply('r2', 'pending'))
    expect(document.body.textContent).toContain(L('ui.postgresAgents.queued', { name: 'Desk' }))
  })

  it('allows a retry after stopping, without a note or a running status', async () => {
    await open([reply('r1', 'cancelled')], ['retryAgentReply'])
    expect(document.querySelector('.agent-status')).toBeNull()
    await click(retry()!)
    await type('   ')
    await click(confirm())
    expect(attempt.mock.calls).toEqual([['retryAgentReply', { id: 'r1' }]])
  })

  it('names no agent while the AI had not chosen one', async () => {
    await open([reply('r1', 'cancelled', { picked: 'choosing' })])
    expect(document.body.textContent).toContain(L('ui.channelAnswers.stopped'))
    await click(retry()!)
    expect(document.querySelector('[role=dialog]')?.textContent).toContain(L('ui.channelAnswers.retryNote'))
    expect(document.body.textContent).not.toContain('Desk')
  })

  it.each(['empty', 'incomplete', 'interrupted'] as const)('says no agent was chosen when the choice ended %s', async (reason) => {
    await open([reply('r1', 'failed', { picked: 'choosing', reason })])
    expect(document.body.textContent).toContain(L('ui.channelAnswers.notChosen'))
    expect(document.body.textContent).not.toContain('Desk')
  })

  it.each([
    { code: 'en', said: "Desk's answer was cancelled because the routine was changed, turned off or deleted." },
    { code: 'pt', said: 'A resposta de Desk foi cancelada porque a rotina mudou, foi desligada ou foi apagada.' },
    { code: 'tr', said: 'Desk yanıtını tamamlamadı: rutin değiştirildi, kapatıldı ya da silindi.' }
  ])('says that the routine is what changed, and not the access, in $code', async ({ code, said }) => {
    setLang(code)
    await open([reply('r1', 'refused', { reason: 'interrupted' })])
    expect(document.querySelector('.agent-status')?.textContent).toBe(said)
    expect(retry()).toBeUndefined()
    // Whoever lost access, and every run that ended before the page told the two apart.
    await news(reply('r2', 'refused', { reason: 'revoked' }))
    expect(document.querySelector('.agent-status')?.textContent).toBe(L('ui.postgresAgents.cancelled', { name: 'Desk' }))
    expect(retry()).toBeUndefined()
  })

  it('drops a cancelled draft and allows dismissing the action without a send', async () => {
    await open([reply('r1', 'cancelled')])
    await click(retry()!)
    await type('Do not send')
    await click(button('ui.dialogs.cancel')!)
    await click(retry()!)
    expect(document.querySelector('textarea')?.value).toBe('')
    await click(button('ui.dialogs.cancel')!)
    await click(document.querySelector(`button[aria-label="${L('ui.postgresAgents.dismiss')}"]`)!)
    await news(reply('r1', 'cancelled'))
    expect(retry()).toBeUndefined()
    // Nor does a lead's reading that ends without a word bring it back.
    const reading = reply('l1', 'running', { requestId: 'm2', picked: 'lead', reading: true, createdAt: 2 })
    await news(reading, reply('r1', 'cancelled'))
    expect(document.querySelector('.reply-rows .msg')).not.toBeNull()
    await news(reply('r1', 'cancelled'))
    expect(retry()).toBeUndefined()
    // Nor does asking that lead again, after it failed.
    await news(reply('l1', 'failed', { requestId: 'm2', picked: 'lead', reason: 'timeout', createdAt: 2 }), reply('r1', 'cancelled'))
    await news(reply('l2', 'pending', { requestId: 'm2', picked: 'lead', createdAt: 2 }), reply('r1', 'cancelled'))
    expect(retry()).toBeUndefined()
    // One not dismissed stays on screen through a reading.
    await news(reading, reply('r2', 'cancelled', { requestId: 'm3' }))
    expect(retry()).toBeDefined()
    expect(attempt).not.toHaveBeenCalled()
  })

  it('keeps a choice dismissed whatever becomes of the agents left to choose', async () => {
    const nobody = { attemptUnavailable: true as const }
    await open([choice('r1')])
    expect(document.body.textContent).toContain(L('ui.channelAnswers.notChosen'))
    await dismiss()
    expect(document.querySelector('.agent-status__line')).toBeNull()
    // The last agent leaves the channel: the same reply, in other words.
    await news(choice('r1', nobody))
    expect(document.querySelector('.agent-status__line')).toBeNull()
    // The next one is another.
    await news(choice('r2', nobody), choice('r1', nobody))
    expect(document.body.textContent).toContain(L('ui.channelAnswers.mentionOne'))
    await dismiss()
    await news(choice('r2'), choice('r1'))
    expect(document.querySelector('.agent-status__line')).toBeNull()
  })

  it('dismisses one of the agents a message called, and keeps the other', async () => {
    const [first, second] = [reply('r1', 'failed', { reason: 'timeout' }), reply('r2', 'failed', { agentId: 'a2', reason: 'empty' })]
    await open([first, second])
    await dismiss()
    await news(first, second)
    expect([...document.querySelectorAll('.agent-status__line [role=status]')].map((e) => e.textContent)).toStrictEqual([L('ui.postgresAgents.failEmpty', { name: 'Help' })])
    await dismiss()
    await news(first, second)
    expect(document.querySelector('.agent-status__line')).toBeNull()
  })

  it('continues only a truncated answer, without a direction and with the same sharing notice', async () => {
    await open([reply('r1', 'done', { answerId: 'a' })])
    expect(resume()).toBeUndefined()
    await news(reply('r1', 'done', { answerId: 'a', truncated: true }))
    expect(retry()).toBeUndefined()
    await click(resume()!)
    expect(document.querySelector('textarea')).toBeNull()
    expect(document.querySelector('[role=dialog]')?.textContent).toContain(L('ui.postgresAgents.truncated', { name: 'Desk' }))
    expect(document.querySelector('[role=dialog]')?.textContent).toContain(L('ui.postgresAgents.attemptHint'))
    await click(confirm())
    expect(attempt.mock.calls).toEqual([['continueAgentReply', { id: 'r1' }]])
  })

  it('checks each method separately and drops a draft if access changes or the attempt is superseded', async () => {
    await open([reply('r1', 'done', { truncated: true })], ['retryAgentReply'])
    expect(resume()).toBeUndefined()
    await news(reply('r2', 'failed', { reason: 'network' }))
    await click(retry()!)
    await type('Draft')
    await news(reply('r3', 'cancelled'))
    expect(document.querySelector('[role=dialog]')).toBeNull()
    await click(retry()!)
    expect(document.querySelector('textarea')?.value).toBe('')
    await act(async () => agentNews({ type: 'agent_access', access: { service: 'unavailable', manage: false } }))
    expect(document.querySelector('[role=dialog]')).toBeNull()
    expect(retry()).toBeUndefined()
    expect(attempt).not.toHaveBeenCalled()
  })

  it('offers the choice again whatever became of the agent it held, and not an answer of one set aside', async () => {
    await open([reply('r1', 'failed', { agentId: 'a3', picked: 'choosing', reason: 'incomplete' })])
    expect(document.body.textContent).toContain(L('ui.channelAnswers.notChosen'))
    await click(retry()!)
    await click(confirm())
    expect(attempt.mock.calls).toStrictEqual([['retryAgentReply', { id: 'r1' }]])
    await news(reply('r2', 'failed', { agentId: 'a3', picked: 'auto', reason: 'timeout' }))
    expect(document.body.textContent).toContain(L('ui.postgresAgents.failTimeout', { name: 'Old' }))
    expect(retry()).toBeUndefined()
  })

  it.each(['empty', 'interrupted', 'timeout', 'unavailable'] as const)('does not send anyone to a button that is not there when a choice that ended %s has no one left', async (reason) => {
    await open([reply('r1', 'failed', { attemptUnavailable: true, picked: 'choosing', reason })])
    expect(document.querySelector('.agent-status')?.textContent).toBe(L('ui.channelAnswers.mentionOne'))
    expect(retry()).toBeUndefined()
  })

  it('keeps saying what someone has to see to when a choice has no one left', async () => {
    await open([reply('r1', 'failed', { attemptUnavailable: true, picked: 'choosing', reason: 'spending-limit' })])
    expect(document.body.textContent).toContain(L('ui.postgresAgents.failSpendingLimit', { name: L('ui.channelAnswers.chooser') }))
  })

  it('offers only eligible replies to the latest request, including a second agent', async () => {
    await open([reply('r2', 'done'), reply('r1', 'failed', { agentId: 'a2', reason: 'empty' }), reply('old', 'cancelled', { requestId: 'm0' })])
    expect(document.body.textContent).toContain(L('ui.postgresAgents.failEmpty', { name: 'Help' }))
    await click(retry()!)
    await click(confirm())
    expect(attempt.mock.calls).toEqual([['retryAgentReply', { id: 'r1' }]])
    await news(reply('r3', 'cancelled', { attemptUnavailable: true }))
    expect(retry()).toBeUndefined()
    for (const status of ['refused', 'pending', 'running', 'done'] as const) {
      await news(reply('r3', status))
      expect(retry()).toBeUndefined()
      expect(resume()).toBeUndefined()
    }
  })

  it('tells whoever chooses the lead what keeps it from answering, once and with nothing to try again', async () => {
    const out = (id: string, reason: NonNullable<AgentReplyView['reason']>) => reply(id, 'failed', { agentId: 'a2', requestId: 'm9', picked: 'lead', reason, leadOut: true })
    const line = (): string => document.querySelector('.agent-status')?.textContent ?? ''
    const limit = L('ui.postgresAgents.failSpendingLimit', { name: 'Help' })
    await open([out('o1', 'spending-limit')])
    expect(line()).toBe(`${limit} ${L('ui.channelAnswers.out')}`)
    expect(retry()).toBeUndefined()
    // What this person asked for keeps its own line and its button.
    await news(reply('r1', 'failed', { reason: 'timeout' }), out('o1', 'spending-limit'))
    expect(retry()).toBeDefined()
    expect(line()).toContain(limit)
    // Dismissed, the next message left out for the same reason doesn't bring it back.
    await click(document.querySelector(`.agent-status button[aria-label="${L('ui.postgresAgents.dismiss')}"]`)!)
    await news(out('o2', 'spending-limit'))
    expect(line()).toBe('')
    await news(out('o3', 'account-private'))
    expect(line()).toContain(L('ui.channelAnswers.outPrivate', { name: 'Help' }))
    // Where the AI couldn't say which agent answers, none is named.
    const name = L('ui.channelAnswers.chooser')
    await news({ ...out('o4', 'spending-limit'), agentId: '', picked: 'choosing' })
    expect(line()).toBe(`${L('ui.postgresAgents.failSpendingLimit', { name })} ${L('ui.channelAnswers.out')}`)
    await news()
    expect(line()).toBe('')
  })

  it('does not offer retries on a server that only supports continuing', async () => {
    await open([reply('r1', 'failed', { reason: 'timeout' })], ['continueAgentReply'])
    expect(document.body.textContent).toContain(L('ui.postgresAgents.failTimeout', { name: 'Desk' }))
    expect(retry()).toBeUndefined()
    await news(reply('r2', 'cancelled'))
    expect(retry()).toBeUndefined()
  })
})
