// The board's to-dos on PostgreSQL (components/Board.tsx): the page offers only what the server answers. Writing,
// editing and removing a to-do work with or without agents; Start shows only while the server takes startTask, there
// is an agent and agents answer there; a to-do goes to its agent's DM or to a channel the agent is in, never one set
// aside or between two people, and a destination the person lost shows as unavailable, never as the DM; one start per to-do
// at a time, its error said once and never sent again; a start opens the DM only if the person is still on the board;
// and an edited to-do whose words couldn't be saved stays open with them. Made-up agents and to-dos.
import { parseHTML } from 'linkedom'
import { act, useSyncExternalStore, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Method } from '../src/shared/rpc'
import type { Agent, Task } from '../src/shared/types'
import type { State, View } from '../src/renderer/src/store'

const h = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const box = { state: undefined as unknown, version: 0 }
  return {
    box,
    listeners,
    change: (f: (s: never) => unknown): void => {
      box.state = f(box.state as never)
      box.version++
      listeners.forEach((l) => l())
    }
  }
})
const state = (): State => h.box.state as State
const setState = (f: (s: State) => State): void => h.change(f as never)

// The server, as the page sees it: the person's to-dos, and what each method answers.
const calls: { method: string; params: unknown }[] = []
const toasts: string[] = []
let list: Task[] = []
let refuseSave: string | undefined
let onStart: (() => Promise<{ conversationId: string }>) | undefined
const told = (): void => setState((s) => ({ ...s, tasks: [...list] }))
const rpc = async (method: string, params: unknown): Promise<unknown> => {
  calls.push({ method, params })
  if (method === 'tasks') return [...list]
  if (method === 'saveTask') {
    if (refuseSave) throw new Error(refuseSave)
    const input = (params as { task: Partial<Task> & { title: string } }).task
    const was = input.id ? list.find((t) => t.id === input.id) : undefined
    const saved: Task = { ...(was ?? { id: `t${list.length + 1}`, owner: 'ana', createdAt: 1, position: -list.length }), ...input, id: was?.id ?? `t${list.length + 1}` } as Task
    list = was ? list.map((t) => (t.id === saved.id ? saved : t)) : [saved, ...list]
    queueMicrotask(told)
    return saved
  }
  if (method === 'removeTask') {
    list = list.filter((t) => t.id !== (params as { id: string }).id)
    queueMicrotask(told)
    return undefined
  }
  if (method === 'startTask') return onStart ? onStart() : { conversationId: 'dm-desk' }
  return undefined
}
vi.mock('../src/renderer/src/rpc', async (original) => ({ ...(await original<typeof import('../src/renderer/src/rpc')>()), call: (m: string, p: unknown) => rpc(m, p) }))
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  const subscribe = (l: () => void): (() => void) => {
    h.listeners.add(l)
    return () => void h.listeners.delete(l)
  }
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T => {
      useSyncExternalStore(subscribe, () => h.box.version)
      return select(h.box.state as State)
    },
    getState: () => h.box.state as State,
    navigate: (view: View) => h.change((s: State) => ({ ...s, view }) as never),
    toast: (t: string) => void toasts.push(t),
    loadTasks: async () => {
      const tasks = (await rpc('tasks', undefined)) as Task[]
      h.change((s: State) => ({ ...s, tasks }) as never)
    },
    useWholeSteps: () => ({ failed: false, retry: () => undefined })
  }
})
// The shared pieces the board draws with: not what this file checks.
vi.mock('../src/renderer/src/components/Conversation', () => ({ ApprovalCard: () => null, QuestionCard: () => null, ReplyText: () => null, StepsLoading: () => null }))
vi.mock('../src/renderer/src/components/Panel', () => ({ ArtifactCard: () => null }))
vi.mock('../src/renderer/src/components/DelegationActions', () => ({ DelegationActions: () => null }))
vi.mock('../src/renderer/src/components/docs/DocBoardLine', () => ({ DocBoardLine: () => null }))
vi.mock('../src/renderer/src/components/ui', () => ({ ago: () => 'agora', tokens: (n: number) => String(n), AgentAvatar: ({ agent }: { agent: { name: string } }): ReactNode => <i data-face={agent.name} /> }))

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
const rect = () => ({ top: 100, bottom: 136, left: 100, right: 300, width: 200, height: 36, x: 100, y: 100, toJSON: () => ({}) })
Object.assign(window.HTMLElement.prototype, { getBoundingClientRect: rect, animate: () => ({ onfinish: null, cancel: () => undefined }), focus: () => undefined, scrollIntoView: () => undefined })
Object.assign(globalThis, {
  window,
  document,
  HTMLElement: window.HTMLElement,
  Node: window.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
  getComputedStyle: () => ({ transform: 'none' }),
  innerWidth: 1280,
  innerHeight: 800,
  addEventListener: window.addEventListener.bind(window),
  removeEventListener: window.removeEventListener.bind(window)
})
for (const proto of [window.HTMLInputElement.prototype, window.HTMLTextAreaElement.prototype] as unknown as { attachEvent?: () => void; detachEvent?: () => void }[]) {
  proto.attachEvent ??= () => {}
  proto.detachEvent ??= () => {}
}
const real = await vi.importActual<typeof import('../src/renderer/src/store')>('../src/renderer/src/store')
const { createRoot } = await import('react-dom/client')
const { setServed } = await import('../src/renderer/src/served')
const { setAgentAccess, agentNews } = await import('../src/renderer/src/postgres-agents')
const { BoardPage } = await import('../src/renderer/src/components/Board')
const { L } = await import('../src/shared/lang')

const desk = { id: 'a1', name: 'Desk', handle: 'desk', role: 'Suporte', color: 'sky', instructions: '', modelId: '', effort: 'low', limit: 0, used: 0, grants: {}, memory: 'read', computer: false, archived: false } as Agent
const task = (id: string, extra: Partial<Task> = {}): Task => ({ id, owner: 'ana', title: `Tarefa ${id}`, createdAt: 1, position: 0, ...extra }) as Task
const BOARD: Method[] = ['snapshot', 'sendMessage', 'tasks', 'saveTask', 'removeTask']

const flush = (): Promise<void> => act(async () => void (await new Promise((r) => setTimeout(r, 0))))
const click = (b: Element): Promise<void> => act(async () => void b.dispatchEvent(new window.Event('click', { bubbles: true })))
const buttons = (text: string): HTMLButtonElement[] => [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim().startsWith(text)) as HTMLButtonElement[]
const startButtons = (): HTMLButtonElement[] => buttons(L('ui.board.start'))
const card = (id: string): HTMLElement => document.querySelector(`[data-card="t:${id}"]`) as HTMLElement
const panel = (): HTMLElement | null => document.querySelector('aside.bd-side')
const key = (k: string): Promise<void> =>
  act(async () => {
    const e = new window.Event('keydown', { bubbles: true, cancelable: true })
    Object.assign(e, { key: k, metaKey: false, ctrlKey: false, altKey: false })
    window.dispatchEvent(e)
  })
const type = async (field: HTMLInputElement | HTMLTextAreaElement, text: string): Promise<void> => {
  // React reads a field without a type as no text field (linkedom has no default type): a text one, as a browser has.
  if (field.tagName === 'INPUT' && !field.getAttribute('type')) field.setAttribute('type', 'text')
  // The field's own setter (under React's tracker), wherever on its prototypes it is.
  let setter: ((v: string) => void) | undefined
  for (let p = Object.getPrototypeOf(field) as object | null; p && !setter; p = Object.getPrototypeOf(p) as object | null) setter = Object.getOwnPropertyDescriptor(p, 'value')?.set
  await act(async () => void field.dispatchEvent(new window.Event('focusin', { bubbles: true })))
  await act(async () => {
    if (setter) setter.call(field, text)
    else field.value = text
    field.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  // Without linkedom's input event, React's own fallback notices the new value on the next key: a key let go.
  await act(async () => void field.dispatchEvent(Object.assign(new window.Event('keyup', { bubbles: true }), { key: 'o' })))
}
const enter = (field: HTMLElement): Promise<void> =>
  act(async () => {
    const e = new window.Event('keydown', { bubbles: true, cancelable: true })
    Object.assign(e, { key: 'Enter', isComposing: false })
    field.dispatchEvent(e)
    await new Promise((r) => setTimeout(r, 0))
  })
const pause = async (paused: boolean): Promise<void> => {
  await act(async () => {
    setState((s) => ({ ...s, settings: { ...s.settings, paused } }))
    await Promise.resolve()
  })
}
const of = (method: string): unknown[] => calls.filter((c) => c.method === method).map((c) => c.params)

describe('the board on PostgreSQL', () => {
  let root: ReturnType<typeof createRoot>
  const open = async (opts: { methods?: Method[]; agents?: Agent[]; service?: 'available' | 'unavailable'; tasks?: Task[]; view?: View; conversations?: unknown[] } = {}): Promise<void> => {
    setServed({ postgres: { methods: opts.methods ?? [...BOARD, 'startTask'] } })
    setAgentAccess({ service: opts.service ?? 'available', manage: false })
    list = opts.tasks ?? []
    const base = real.getState()
    h.box.state = {
      ...base,
      you: 'ana',
      agents: opts.agents ?? [desk],
      conversations: opts.conversations ?? [{ id: 'dm-desk', kind: 'dm', name: 'Desk', members: ['ana', 'a1'] }, { id: 'c-geral', kind: 'channel', name: 'geral', members: ['ana', 'a1'] }],
      messages: {},
      delegations: [],
      routines: [],
      tasks: undefined,
      view: opts.view ?? { kind: 'board' }
    } as unknown as State
    await act(async () => root.render(<BoardPage />))
    await flush()
  }
  beforeEach(() => {
    calls.length = 0
    toasts.length = 0
    refuseSave = undefined
    onStart = undefined
    root = createRoot(document.getElementById('root')!)
  })
  afterEach(() => {
    act(() => root.unmount())
    setServed({})
    setAgentAccess(undefined)
  })

  it('writes, edits and removes a to-do with no agents, and offers no start', async () => {
    await open({ agents: [], service: 'unavailable' })
    const add = document.querySelector('.bd-add input') as HTMLInputElement
    expect(add).not.toBeNull()
    await type(add, 'revisar o contrato')
    await enter(add)
    await flush()
    expect(of('saveTask')).toEqual([{ task: { title: 'Revisar o contrato' } }])
    expect(card('t1')?.textContent).toContain('Revisar o contrato')
    expect(startButtons()).toHaveLength(0)
    await key('s')
    await click(card('t1'))
    expect(panel()).not.toBeNull()
    // No agent yet: its DM, or any channel.
    expect([...panel()!.querySelectorAll('select option')].map((o) => o.getAttribute('value'))).toEqual(['', 'c-geral'])
    expect(panel()!.textContent).toContain(L('ui.postgresAgents.serviceOffMention'))
    expect(startButtons()).toHaveLength(0)
    await click(buttons(L('ui.board.delete'))[0]!)
    await flush()
    expect(of('removeTask')).toEqual([{ id: 't1' }])
    expect(card('t1')).toBeNull()
    expect(of('startTask')).toEqual([])
  })

  it('offers no start where the server lacks startTask, or while agents do not answer', async () => {
    await open({ methods: BOARD, tasks: [task('t1', { agentId: 'a1' })] })
    expect(card('t1')).not.toBeNull()
    expect(startButtons()).toHaveLength(0)
    act(() => root.unmount())
    root = createRoot(document.getElementById('root')!)
    await open({ service: 'unavailable', tasks: [task('t1', { agentId: 'a1' })] })
    expect(startButtons()).toHaveLength(0)
    await click(card('t1'))
    await key('Escape')
    await key('s')
    expect(of('startTask')).toEqual([])
  })

  it('offers no start while agents are paused, and again once they work', async () => {
    await open({ tasks: [task('t1', { agentId: 'a1' })] })
    await pause(true)
    expect(startButtons()).toHaveLength(0)
    await click(card('t1'))
    expect(panel()!.textContent).toContain(L('ui.postgresAgents.paused'))
    await pause(false)
    expect(startButtons()).not.toHaveLength(0)
    expect(panel()!.textContent).not.toContain(L('ui.postgresAgents.paused'))
  })

  it('counts a private reply as work before there is an answer and releases the agent on cancellation', async () => {
    await open({})
    const now = Date.now()
    const reply = { id: 'r', requestId: 'ask', agentId: 'a1', conversationId: 'dm-desk', createdAt: now }
    await act(async () => {
      setState((s) => ({ ...s, messages: { 'dm-desk': [{ id: 'ask', conversationId: 'dm-desk', text: 'Review this', author: { kind: 'person', id: 'ana' }, at: now }] } }))
      agentNews({ type: 'agent_replies', conversationId: 'dm-desk', replies: [{ ...reply, status: 'running' }] })
    })
    expect(document.querySelector('[data-col=doing] .bd-card')?.textContent).toContain('Review this')
    expect(document.querySelector('.bd-now b')?.textContent).toBe('1')
    await act(async () => {
      agentNews({ type: 'agent_replies', conversationId: 'dm-desk', replies: [{ ...reply, status: 'cancelled' }] })
    })
    expect(document.querySelector('.bd-now b')?.textContent).toBe('0')
  })

  it('takes a pending tool decision to the DM where it can be reviewed', async () => {
    await open({ methods: [...BOARD, 'decideApproval'] })
    const now = Date.now()
    await act(async () => {
      setState((s) => ({ ...s, messages: { 'dm-desk': [{ id: 'ask', conversationId: 'dm-desk', text: 'Review this', author: { kind: 'person', id: 'ana' }, at: now }] } }))
      agentNews({ type: 'agent_replies', conversationId: 'dm-desk', replies: [{
        id: 'r', requestId: 'ask', agentId: 'a1', conversationId: 'dm-desk', createdAt: now, status: 'done',
        proposal: { id: 'p', tool: 'create_channel', channelName: 'notes', status: 'pending', state: 'pending', createdAt: now, expiresAt: now + 60000 }
      }] })
    })
    expect(document.querySelector('[data-col=you] .bd-card')?.textContent).toContain(L('ui.board.wantsApproval'))
    await click(buttons(L('ui.board.openInTheConversation'))[0]!)
    expect(state().view).toEqual({ kind: 'conversation', id: 'dm-desk' })
    expect(of('decideApproval')).toEqual([])
  })

  it('starts a to-do once, and opens its DM when the answer comes if the person is still on the board', async () => {
    let answer!: (v: { conversationId: string }) => void
    onStart = () => new Promise((r) => (answer = r))
    await open({ tasks: [task('t1', { agentId: 'a1' })] })
    // The key on the focused card, twice, then the button: one start on its way.
    await key('ArrowDown')
    await key('s')
    await key('s')
    await click(startButtons()[0]!)
    expect(of('startTask')).toEqual([{ id: 't1' }])
    expect(startButtons()[0]!.disabled).toBe(true)
    await act(async () => answer({ conversationId: 'dm-desk' }))
    await flush()
    expect(state().view).toEqual({ kind: 'conversation', id: 'dm-desk' })
    expect(toasts).toEqual([L('ui.board.agentStarted', { name: 'Desk', hasName: true })])
  })

  it('does not take the person away when they left the board before the answer', async () => {
    let answer!: (v: { conversationId: string }) => void
    onStart = () => new Promise((r) => (answer = r))
    await open({ tasks: [task('t1', { agentId: 'a1' })] })
    await click(startButtons()[0]!)
    setState((s) => ({ ...s, view: { kind: 'conversation', id: 'c-geral' } }))
    await act(async () => answer({ conversationId: 'dm-desk' }))
    await flush()
    expect(state().view).toEqual({ kind: 'conversation', id: 'c-geral' })
  })

  it('asks who does a to-do without an agent, gives it to them and starts it', async () => {
    await open({ tasks: [task('t1')] })
    await click(startButtons()[0]!)
    const pick = [...document.querySelectorAll('.bd-pop button')].find((b) => b.textContent?.includes('Desk'))
    expect(pick).toBeDefined()
    await click(pick!)
    await flush()
    expect(of('saveTask')).toEqual([{ task: { id: 't1', title: 'Tarefa t1', agentId: 'a1' } }])
    expect(of('startTask')).toEqual([{ id: 't1' }])
  })

  it('says why a start failed, once, and never tries again by itself', async () => {
    onStart = async () => {
      throw new Error('Os agentes não respondem neste servidor agora.')
    }
    await open({ tasks: [task('t1', { agentId: 'a1' })] })
    await click(startButtons()[0]!)
    await flush()
    await flush()
    expect(of('startTask')).toHaveLength(1)
    expect(toasts).toEqual(['Os agentes não respondem neste servidor agora.'])
    expect(state().view).toEqual({ kind: 'board' })
    expect(card('t1')).not.toBeNull()
    expect(startButtons()[0]!.disabled).toBe(false)
  })

  it('keeps an edited to-do open with its words when they could not be saved', async () => {
    await open({ tasks: [task('t1', { agentId: 'a1' })] })
    await click(card('t1'))
    const title = panel()!.querySelector('input.title-in') as HTMLInputElement
    await type(title, 'Título novo')
    refuseSave = 'Não consegui salvar a tarefa.'
    await click(panel()!.querySelector(`button[aria-label="${L('ui.board.close')}"]`)!)
    await flush()
    expect(panel()).not.toBeNull()
    expect((panel()!.querySelector('input.title-in') as HTMLInputElement).value).toBe('Título novo')
    await key('Escape')
    await flush()
    expect(panel()).not.toBeNull()
    // Start doesn't go without the words either.
    await click(panel()!.querySelector('.bd-side-foot .bd-btn.ink')!)
    await flush()
    expect(of('startTask')).toEqual([])
    refuseSave = undefined
    calls.length = 0
    await key('Escape')
    await flush()
    expect(panel()).toBeNull()
    expect(of('saveTask')).toEqual([{ task: { id: 't1', title: 'Título novo', notes: '' } }])
    expect(card('t1')?.textContent).toContain('Título novo')
  })
  const places = (): (string | null)[] => [...panel()!.querySelectorAll('select option')].map((o) => o.getAttribute('value'))
  const choose = async (value: string): Promise<void> => {
    const select = panel()!.querySelector('select') as HTMLSelectElement
    await act(async () => {
      for (const o of select.querySelectorAll('option')) {
        if (o.getAttribute('value') === value) o.setAttribute('selected', '')
        else o.removeAttribute('selected')
      }
      select.dispatchEvent(new window.Event('change', { bubbles: true }))
    })
    await flush()
  }
  const rooms = [
    { id: 'dm-desk', kind: 'dm', name: 'Desk', members: ['a1'] },
    { id: 'c-geral', kind: 'channel', name: 'geral', members: ['a1'] },
    { id: 'c-outro', kind: 'channel', name: 'outro', members: ['a2'] },
    { id: 'c-guardado', kind: 'channel', name: 'guardado', members: ['a1'], archived: true, people: [{ id: 'ana', since: 1 }] },
    { id: 'c-par', kind: 'channel', name: 'par', members: [], pair: true, people: [{ id: 'ana', since: 1 }, { id: 'bia', since: 1 }] }
  ]

  it.each(['c-geral', 'c-guardado', 'c-outro', 'dm-desk'])('opens completed work in %s and drops its card when the conversation disappears', async conversationId => {
    await open({ conversations: rooms })
    const now = Date.now()
    await act(async () => {
      setState((s) => ({ ...s, messages: { [conversationId]: [
        { id: 'ask', conversationId, text: 'Review this', author: { kind: 'person', id: 'ana' }, at: now },
        { id: 'answer', conversationId, text: 'Reviewed', author: { kind: 'agent', id: 'a1' }, at: now }
      ] } }))
      agentNews({ type: 'agent_replies', conversationId, replies: [{
        id: 'r', requestId: 'ask', answerId: 'answer', agentId: 'a1', conversationId, createdAt: now, finishedAt: now, status: 'done'
      }] })
    })
    const done = () => document.querySelector('[data-col=done] .bd-card')
    expect(done()?.textContent).toContain('Reviewed')
    await click(done()!)
    expect(state().view).toEqual({ kind: 'conversation', id: conversationId })
    expect(panel()).toBeNull()
    expect(buttons(L('ui.board.doItAgain'))).toHaveLength(0)

    // Even if the old messages and reply progress are still cached, the card is gone.
    await act(async () => setState((s) => ({ ...s, view: { kind: 'board' }, conversations: s.conversations.filter(c => c.id !== conversationId) })))
    expect(done()).toBeNull()
    expect(of('saveTask')).toEqual([])
    expect(of('startTask')).toEqual([])
  })

  it('sends a to-do to a channel its agent is in, never one set aside or between two people, and opens it once started', async () => {
    onStart = async () => ({ conversationId: 'c-geral' })
    await open({ conversations: rooms, tasks: [task('t1', { agentId: 'a1' })] })
    await click(card('t1'))
    expect(places()).toEqual(['', 'c-geral'])
    expect(panel()!.querySelector('select option')!.textContent).toBe(L('ui.board.dmWithName', { name: 'Desk' }))
    await choose('c-geral')
    expect(of('saveTask')).toEqual([{ task: { id: 't1', title: 'Tarefa t1', conversationId: 'c-geral' } }])
    expect(card('t1').textContent).toContain('#geral')
    await click(panel()!.querySelector('.bd-side-foot .bd-btn.ink')!)
    await flush()
    expect(of('startTask')).toEqual([{ id: 't1' }])
    expect(state().view).toEqual({ kind: 'conversation', id: 'c-geral' })
  })

  it('shows a destination the person lost as unavailable, never as the DM, and lets the server say why it does not start', async () => {
    onStart = async () => {
      throw new Error("That channel isn't available to you.")
    }
    await open({ conversations: rooms, tasks: [task('t1', { agentId: 'a1', conversationId: 'c-sumiu' }), task('t2', { agentId: 'a1', conversationId: 'c-guardado' })] })
    for (const id of ['t1', 't2']) expect(card(id).textContent).toContain(L('ui.board.channelUnavailable'))
    expect(card('t1').textContent).not.toContain('DM')
    await click(card('t1'))
    const select = panel()!.querySelector('select') as HTMLSelectElement
    expect(places()).toEqual(['', 'c-sumiu', 'c-geral'])
    const chosen = [...select.querySelectorAll('option')].find((o) => o.getAttribute('value') === 'c-sumiu')!
    expect(chosen.textContent).toBe(L('ui.board.channelUnavailable'))
    expect(chosen.hasAttribute('disabled')).toBe(true)
    // Opening it names no channel and saves nothing.
    expect(panel()!.textContent).not.toContain('sumiu')
    expect(of('saveTask')).toEqual([])
    await click(panel()!.querySelector('.bd-side-foot .bd-btn.ink')!)
    await flush()
    expect(of('startTask')).toEqual([{ id: 't1' }])
    expect(toasts).toEqual(["That channel isn't available to you."])
    expect(state().view).toEqual({ kind: 'board' })
    // Back to the DM only when the person picks it.
    await choose('')
    expect(of('saveTask')).toEqual([{ task: { id: 't1', title: 'Tarefa t1', conversationId: '' } }])
  })

  it('offers only agents in the chosen channel when a start requires an assignee', async () => {
    const lea = { ...desk, id: 'a2', name: 'Lea', handle: 'lea' } as Agent
    await open({ agents: [desk, lea], conversations: rooms, tasks: [task('t1', { conversationId: 'c-geral' })] })
    await click(startButtons()[0]!)
    const picks = [...document.querySelectorAll('.bd-pop button')]
    expect(picks).toHaveLength(1)
    expect(picks[0]?.textContent).toContain('Desk')
    expect(of('startTask')).toEqual([])
  })

  it('takes a to-do out of a channel when it goes to an agent who is not there', async () => {
    const lea = { ...desk, id: 'a2', name: 'Lea', handle: 'lea' } as Agent
    await open({ agents: [desk, lea], conversations: rooms, tasks: [task('t1', { agentId: 'a1', conversationId: 'c-geral' })] })
    await click(card('t1'))
    await click(buttons('Lea')[0]!)
    await flush()
    expect(of('saveTask')).toEqual([{ task: { id: 't1', title: 'Tarefa t1', agentId: 'a2', conversationId: '' } }])
  })

  it.each(['c-sumiu', 'c-guardado'])('keeps unavailable destination %s on reassignment until the person chooses the DM', async conversationId => {
    const lea = { ...desk, id: 'a2', name: 'Lea', handle: 'lea' } as Agent
    await open({ agents: [desk, lea], conversations: rooms, tasks: [task('t1', { agentId: 'a1', conversationId })] })
    await click(card('t1'))
    await click(buttons('Lea')[0]!)
    await flush()
    expect(of('saveTask')).toEqual([{ task: { id: 't1', title: 'Tarefa t1', agentId: 'a2' } }])
    expect(card('t1').textContent).toContain(L('ui.board.channelUnavailable'))
    expect(places()).toContain(conversationId)
    await choose('')
    expect(of('saveTask').at(-1)).toEqual({ task: { id: 't1', title: 'Tarefa t1', conversationId: '' } })
    expect(card('t1').textContent).not.toContain(L('ui.board.channelUnavailable'))
  })

  it('preserves the SQLite board’s reassignment to a DM for a missing channel', async () => {
    const lea = { ...desk, id: 'a2', name: 'Lea', handle: 'lea' } as Agent
    await open({ agents: [desk, lea], conversations: rooms, tasks: [task('t1', { agentId: 'a1', conversationId: 'c-sumiu' })] })
    setServed({})
    await click(card('t1'))
    await click(buttons('Lea')[0]!)
    await flush()
    expect(of('saveTask')).toEqual([{ task: { id: 't1', title: 'Tarefa t1', agentId: 'a2', conversationId: '' } }])
  })
})
