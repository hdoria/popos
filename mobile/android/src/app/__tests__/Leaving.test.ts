import { beforeEach, describe, expect, test, vi } from 'vitest'
import { type DecodableLike, type JSON as Json, decodeWith } from '../../core/Models'
import { Incoming } from '../../core/Wire'
import { Notifications } from '../Notifications'
import { Offline } from '../Offline'
import type { Server } from '../Servers'
import { Store } from '../Store'
import phoneStorage, { disk, notifications, storage } from './phone'

/**
 * What a phone keeps of a conversation or of a permission this person no longer has: nothing, on the screens or on the
 * phone's disk. The server only says that it went. Only the Link and the phone itself are invented.
 */
const { line } = vi.hoisted(() => ({
  line: { call: (_method: string, _params: Record<string, unknown>): unknown => null, hear: (_: unknown): unknown => null },
}))
vi.mock('@react-native-async-storage/async-storage', () => import('./phone'))
vi.mock('expo-crypto', () => import('./phone'))
vi.mock('expo-file-system', () => import('./phone'))
vi.mock('expo-linking', () => ({}))
vi.mock('expo-notifications', () => import('./phone'))
vi.mock('react-native', () => import('./phone'))
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
vi.mock('../../core/Link', () => ({
  Link: class {
    static Failure = { Refused: class {}, SignedOut: class {} }
    incoming = (hear: (i: unknown) => unknown) => {
      line.hear = hear
      return () => {}
    }
    viewing = async () => true
    stop() {}
    async fetch(path: string) { return new Uint8Array(await line.call('fetch', { path }) as number[]) }
    async call(method: string, a?: unknown, b?: DecodableLike<unknown>) {
      const typed = typeof a === 'function' || typeof (a as { decode?: unknown } | undefined)?.decode === 'function'
      const type = typed ? (a as DecodableLike<unknown>) : b
      const answer = (await line.call(method, typed ? {} : ((a ?? {}) as Record<string, unknown>))) as Json
      return type === undefined ? answer : decodeWith(answer, type)
    }
  },
}))

type Fields = Record<string, Json>
const phone = { id: 's', origin: 'http://localhost', pin: null } as Server
const channel = (id: string, more: Fields = {}): Fields => ({ id, kind: 'channel', name: id, members: ['a'], ...more })
const message = (id: string, conversationId: string, at: number, more: Fields = {}): Fields => ({
  id, conversationId, author: { kind: 'person', id: 'p' }, text: `words of ${id}`, at, ...more,
})
const file = (id: string, conversationId: string, messageId: string): Fields => ({ id, agentId: 'a', conversationId, messageId, name: `${id}.pdf` })
const media = { images: [], docs: [{ name: 'plan.txt', mime: 'text/plain', data: 'AA', size: 1, thumbnail: null }] }

let state: Fields
let calls: [string, Record<string, unknown>][]
let pages: Record<string, Json>
let store: Store

const asked = (method: string): Record<string, unknown>[] => calls.filter(([name]) => name === method).map(([, params]) => params)
const news = async (event: Json): Promise<void> => {
  await line.hear(Incoming.parse('message', JSON.stringify({ event })))
}
const settled = (): Promise<void> => new Promise((done) => setTimeout(done))
const texts = (): string[] => [...store.messages.values()].map((m) => m.id).sort()
const written = (): string => [...disk, ...storage].flat().join('\n')
const offline = () => new Offline('s').recent()

/** Holds the answers of one method, to bring each when the test says. */
function held(method: string): ((body: Json) => void)[] {
  const bring: ((body: Json) => void)[] = []
  const others = line.call
  line.call = (name, params) => {
    const answer = others(name, params)
    return name === method ? new Promise((done) => bring.push(done)) : answer
  }
  return bring
}

beforeEach(async () => {
  disk.clear()
  storage.clear()
  notifications.clear()
  calls = []
  pages = {}
  state = {
    you: 'me',
    people: [{ id: 'me', name: 'Me' }, { id: 'p', name: 'Pat' }],
    agents: [{ id: 'a', name: 'Ana', instructions: 'Be brief' }],
    conversations: [channel('c'), channel('d')],
    since: { c: 10, d: 10 },
    messages: [message('c1', 'c', 11), message('c2', 'c', 12, { threadId: 'c1' }), message('d1', 'd', 13)],
    artifacts: [file('f1', 'c', 'c1'), file('f2', 'd', 'd1')],
    inbox: { approvals: [], questions: [] },
    postgres: { methods: ['agentReplies', 'inbox', 'listRoutines', 'readNotices', 'olderMessages', 'updateAgent', 'createAgent', 'editThreadSummary'], agents: { service: 'available', manage: true } },
  }
  line.call = (method, params) => {
    calls.push([method, params])
    if (method === 'snapshot') return state
    if (method === 'inbox') return state.inbox
    if (method === 'olderMessages') return pages[String(params.conversationId)] ?? { messages: [], since: 0 }
    if (method === 'agentReplies' || method === 'listRoutines') return []
    return null
  }
  store = new Store(phone, 'test')
  store.start()
  await line.hear({ kind: 'hello', client: 'x' })
  await settled()
  expect(store.phase).toBe('live')
  calls = []
})

describe('a conversation this person lost', () => {
  test('takes its messages and files from every screen', async () => {
    let drawn = 0
    store.subscribe(() => { drawn++ })
    await news({ type: 'conversation_removed', id: 'c' })
    await settled()
    expect(texts()).toEqual(['d1'])
    expect([store.artifactsOf('c1'), store.artifacts.map((a) => a.id)]).toEqual([[], ['f2']])
    expect([store.timeline('c'), store.thread('c1'), store.last('c')]).toEqual([[], [], null])
    expect(drawn).toBeGreaterThan(0)
  })

  test('leaves the copy on the phone at once', async () => {
    expect(offline()?.messages.map((m) => m.id).sort()).toEqual(['c1', 'c2', 'd1'])
    await news({ type: 'conversation_removed', id: 'c' })
    expect(offline()?.messages.map((m) => m.id)).toEqual(['d1'])
    expect(offline()?.conversations.map((c) => c.id)).toEqual(['d'])
    expect(written()).not.toContain('words of c')
  })

  test('leaves no copy at all when the new one cannot be written', async () => {
    const write = vi.spyOn(Offline.prototype as unknown as { write(name: string): void }, 'write').mockImplementation(() => { throw new Error('disk full') })
    await news({ type: 'conversation_removed', id: 'c' })
    write.mockRestore()
    expect(offline()).toBeNull()
    expect(texts()).toEqual(['d1'])
  })

  test('takes what was being written there, and what was typed on its way out', async () => {
    store.keepDraft('for c', 'c', null)
    store.keepDraft('for the thread', 'c', 'c1')
    store.keepDraft('for d', 'd', null)
    store.offline.saveDraft('c', null, media)
    store.offline.saveDraft('c', 'c9', media)
    store.offline.saveDraft('d', null, media)
    await news({ type: 'conversation_removed', id: 'c' })
    // The field on screen says what it has once more as it closes.
    store.keepDraft('for c', 'c', null)
    expect([store.draft('c', null), store.draft('c', 'c1'), store.draft('d', null)]).toEqual(['', '', 'for d'])
    expect(store.offline.draft('c', null).docs).toEqual([])
    const again = new Offline('s')
    expect([again.draft('c', null).docs.length, again.draft('c', 'c9').docs.length, again.draft('d', null).docs.length]).toEqual([0, 0, 1])
    expect([...storage.values()].join('')).toBe('{"d|":"for d"}')
  })

  test('takes what was waiting to be sent there', async () => {
    await line.hear({ kind: 'down' })
    store.enqueue('c', null, 'late', media)
    store.enqueue('d', null, 'fine', media)
    await news({ type: 'conversation_removed', id: 'c' })
    expect(store.offline.pending.map((p) => p.text)).toEqual(['fine'])
    expect(new Offline('s').pending.map((p) => p.text)).toEqual(['fine'])
  })

  test('one on its way out ends there, and does not stop the others', async () => {
    const sent = held('sendMessage')
    store.enqueue('c', null, 'late', media)
    await settled()
    store.enqueue('d', null, 'fine', media)
    await news({ type: 'conversation_removed', id: 'c' })
    sent[0]!(null)
    await settled()
    expect(asked('sendMessage').map((p) => p.text)).toEqual(['late', 'fine'])
    sent[1]!(null)
    await settled()
    expect(store.offline.pending).toEqual([])
  })

  test('takes its notifications from the phone, and only its own', async () => {
    const post = (server: Server, id: string): Promise<void> => Notifications.post(server, 'Ana', id, id, null, false)
    await post(phone, 'c')
    await post(phone, 'd')
    await post({ ...phone, id: 'other' } as Server, 'e')
    notifications.set('pushed', { server: 's', conversation: 'c', threadId: 'c1' })
    notifications.set('elsewhere', { server: 'other', conversation: 'c' })
    await news({ type: 'conversation_removed', id: 'c' })
    await settled()
    expect([...notifications.values()].map((d) => `${String(d.server)} ${String(d.conversation)}`).sort()).toEqual(['other c', 'other e', 's d'])
  })

  test('brings nothing back with news that comes late', async () => {
    await news({ type: 'conversation_removed', id: 'c' })
    await news({ type: 'message', message: message('c3', 'c', 14) })
    await news({ type: 'message_changed', message: message('c1', 'c', 11) })
    await news({ type: 'artifact', artifact: file('f3', 'c', 'c1') })
    await news({ type: 'agent_replies', conversationId: 'c', replies: [{ id: 'r', agentId: 'a', conversationId: 'c', requestId: 'c1', status: 'running', createdAt: 1 }] })
    expect(texts()).toEqual(['d1'])
    expect(store.artifacts.map((a) => a.id)).toEqual(['f2'])
    expect(store.working).toEqual([])
    // Let in again, it is a conversation like the others.
    await news({ type: 'conversation', conversation: channel('c') })
    await news({ type: 'message', message: message('c4', 'c', 15) })
    expect(texts()).toEqual(['c4', 'd1'])
  })

  test('brings its messages when it comes back, though the server sends only the conversation', async () => {
    await store.loadOlder('c')
    expect([...store.wholeHistory]).toEqual(['c'])
    await news({ type: 'conversation_removed', id: 'c' })
    calls = []
    pages.c = { messages: [message('c1', 'c', 11), message('c2', 'c', 12, { threadId: 'c1' })], since: 0 }
    await news({ type: 'conversation', conversation: channel('c') })
    await settled()
    // From the end, whatever this phone's clock says, and not from where it was before it went.
    expect(asked('olderMessages')).toEqual([{ conversationId: 'c', before: Number.MAX_SAFE_INTEGER }])
    expect(texts()).toEqual(['c1', 'c2', 'd1'])
    await news({ type: 'conversation', conversation: channel('c', { topic: 'plans' }) })
    await settled()
    expect(asked('olderMessages')).toHaveLength(1)
  })

  test('is not told of by a notification that comes late', async () => {
    const notify = (conversationId: string): unknown => line.hear({ kind: 'notify', title: 'Ana', body: 'hi', conversationId })
    await news({ type: 'conversation_removed', id: 'c' })
    await notify('c')
    await notify('d')
    await settled()
    expect([...notifications.values()].map((d) => d.conversation)).toEqual(['d'])
  })

  test('takes the bytes of its files that were kept', async () => {
    const others = line.call
    line.call = (method, params) => (method === 'fetch' ? [1] : others(method, params))
    const files = store.artifacts.map((a) => a.path)
    expect(files).toHaveLength(2)
    const read = async (): Promise<string[]> => {
      const paths: string[] = []
      const answer = line.call
      line.call = (method, params) => {
        if (method === 'fetch') paths.push(String(params.path))
        return answer(method, params)
      }
      for (const path of files) await store.fetch(path)
      line.call = answer
      return paths
    }
    expect([await read(), await read()]).toEqual([files, []])
    await news({ type: 'conversation_removed', id: 'c' })
    expect(await read()).toEqual([files[0]])
  })

  test('stays out when the whole state on its way is from before', async () => {
    const answers = held('snapshot')
    void store.reload()
    await settled()
    await news({ type: 'conversation_removed', id: 'c' })
    answers[0]!(state)
    await settled()
    expect(store.conversations.map((c) => c.id)).toEqual(['d'])
    expect([texts(), store.artifacts.map((a) => a.id)]).toEqual([['d1'], ['f2']])
    expect(written()).not.toContain('words of c')
  })

  test('that went while the app was closed takes what was kept for it', async () => {
    store.keepDraft('for c', 'c', null)
    store.offline.saveDraft('c', null, media)
    await Notifications.post(phone, 'Ana', 'hi', 'c', null, false)
    store.close()
    state = { ...state, conversations: [channel('d')], messages: [message('d1', 'd', 13)], artifacts: [] }
    store = new Store(phone, 'test')
    store.start()
    await settled()
    expect(store.draft('c', null)).toBe('for c')
    await line.hear({ kind: 'hello', client: 'y' })
    await settled()
    expect(store.draft('c', null)).toBe('')
    expect(written()).not.toMatch(/for c|media-/)
    expect(notifications.size).toBe(0)
  })

  test('leaves nothing behind, though the app died before it was all gone, or has no copy of what was here', async () => {
    // One conversation for each thing that may be all that is left of it.
    storage.set('store-s:drafts', JSON.stringify({ 'typed|': 'for typed', 'd|': 'for d' }))
    const box = new Offline('s')
    for (const id of ['sending', 'd']) {
      box.enqueue(id, null, `on its way to ${id}`, media)
      box.setState(box.pending.at(-1)!, 'sending')
    }
    for (const id of ['files', 'd']) box.saveDraft(id, 'x_1%|"', media)
    for (const id of ['told', 'd']) await Notifications.post(phone, 'Ana', 'hi', id, null, false)
    store.close()
    disk.delete([...disk.keys()].find((path) => path.endsWith('/recent.json'))!)
    state = { ...state, conversations: [channel('d')], messages: [message('d1', 'd', 13)], artifacts: [] }
    store = new Store(phone, 'test')
    store.start()
    await settled()
    await line.hear({ kind: 'hello', client: 'y' })
    await settled()
    const again = new Offline('s')
    expect(again.pending.map((p) => p.text)).toEqual(['on its way to d'])
    expect(['files', 'd'].map((id) => again.draft(id, 'x_1%|"').docs.length)).toEqual([0, 1])
    expect(storage.get('store-s:drafts')).toBe('{"d|":"for d"}')
    expect([...notifications.values()].map((d) => d.conversation)).toEqual(['d'])
  })

  test.each([['', false], [', also when it came back meanwhile', true]])('takes a draft the phone was still reading when it went%s', async (_, back) => {
    store.close()
    storage.set('store-s:drafts', JSON.stringify({ 'c|': 'for c', 'd|': 'for d' }))
    let bring = (): void => {}
    const slow = vi.spyOn(phoneStorage, 'getItem').mockImplementation((key) => new Promise((done) => { bring = () => done(storage.get(key) ?? null) }))
    store = new Store(phone, 'test')
    store.start()
    await line.hear({ kind: 'hello', client: 'y' })
    await news({ type: 'conversation_removed', id: 'c' })
    if (back) await news({ type: 'conversation', conversation: channel('c') })
    bring()
    await settled()
    slow.mockRestore()
    expect([store.draft('c', null), store.draft('d', null)]).toEqual(['', 'for d'])
    expect(storage.get('store-s:drafts')).toBe('{"d|":"for d"}')
  })

  test.each([
    ['news', () => news({ type: 'conversation_removed', id: 'c' })],
    ['the whole state', () => { state = { ...state, conversations: [channel('d')], messages: [], artifacts: [] }; return store.reload() }],
  ])('takes nothing more to keep or to send once %s said so', async (_, go) => {
    await go()
    store.keepMedia('c', null, media)
    store.keepMedia('d', null, media)
    expect([store.enqueue('c', null, 'late', media), store.enqueue('d', null, 'fine', media)]).toEqual([false, true])
    await settled()
    expect([new Offline('s').draft('c', null).docs.length, new Offline('s').draft('d', null).docs.length]).toEqual([0, 1])
    expect(asked('sendMessage').map((p) => p.text)).toEqual(['fine'])
  })
})

describe('older messages', () => {
  const page = { messages: [message('c0', 'c', 5)], since: 0 }

  test('that arrive after the conversation went, or after it went and came back, are dropped', async () => {
    const answers = held('olderMessages')
    for (const back of [false, true]) {
      const read = store.loadOlder('c')
      await settled()
      const answer = answers.at(-1)! // coming back asks for another
      await news({ type: 'conversation_removed', id: 'c' })
      if (back) await news({ type: 'conversation', conversation: channel('c') })
      answer(page)
      expect(await read).toBe(false)
      expect([texts(), store.wholeHistory.has('c')]).toEqual([['d1'], false])
      await news({ type: 'conversation', conversation: channel('c') })
    }
    expect(store.problem).toBeNull()
  })

  test('asked for before a new whole state came are dropped', async () => {
    const answers = held('olderMessages')
    const read = store.loadOlder('c')
    await settled()
    await store.reload()
    answers[0]!(page)
    expect([await read, texts(), store.wholeHistory.has('c')]).toEqual([false, ['c1', 'c2', 'd1'], false])
  })

  test('that could not come from a conversation that went are no problem to tell', async () => {
    const others = line.call
    let fail = (): void => {}
    line.call = (method, params) => (method === 'olderMessages' ? new Promise((_, no) => { fail = () => no(new Error('refused')) }) : others(method, params))
    const read = store.loadOlder('c')
    await settled()
    await news({ type: 'conversation_removed', id: 'c' })
    fail()
    expect([await read, store.problem]).toEqual([false, null])
    const other = store.loadOlder('d')
    await settled()
    fail()
    expect([await other, store.problem]).toEqual([false, 'Não consegui trazer as mensagens anteriores.'])
  })

  test('do not undo what changed while they were on their way', async () => {
    const answers = held('olderMessages')
    const read = store.loadOlder('c')
    await settled()
    await news({ type: 'message_changed', message: message('old1', 'c', 5, { text: 'better' }) })
    await news({ type: 'message_changed', message: message('old2', 'c', 6, { text: '', deletedAt: 9 }) })
    await news({ type: 'messages_removed', ids: ['old3'] })
    answers[0]!({ messages: [message('old1', 'c', 5), message('old2', 'c', 6), message('old3', 'c', 7), message('old4', 'c', 8)], since: 4 })
    expect(await read).toBe(true)
    expect(store.messageById('old1')?.text).toBe('better')
    expect(store.messageById('old2')?.deleted).toBe(true)
    expect(store.messageById('old3')).toBeNull()
    expect(store.messageById('old4')?.text).toBe('words of old4')
  })

  test("bring a thread's summary written while they were on their way, unless it was undone since", async () => {
    const summary = (text: string, at: number): Json => ({ text, until: 1, at })
    const answers = held('olderMessages')
    const read = store.loadOlder('c')
    await settled()
    await news({ type: 'thread_summary', conversationId: 'c', rootId: 'old1', summary: summary('new', 10) })
    await news({ type: 'message_changed', message: message('old2', 'c', 6, { text: 'better', threadSummary: summary('old', 9) }) })
    await news({ type: 'thread_summary', conversationId: 'c', rootId: 'old2', summary: summary('new', 10) })
    await news({ type: 'thread_summary', conversationId: 'c', rootId: 'old3', summary: summary('new', 10) })
    await news({ type: 'message_changed', message: message('old3', 'c', 7) })
    await news({ type: 'thread_summary', conversationId: 'c', rootId: 'old4', summary: summary('new', 10) })
    answers[0]!({
      messages: [message('old1', 'c', 5, { threadSummary: summary('old', 9) }), message('old2', 'c', 6), message('old3', 'c', 7), message('old4', 'c', 8, { threadSummary: summary('newest', 11) })],
      since: 4,
    })
    expect(await read).toBe(true)
    expect(['old1', 'old2', 'old3', 'old4'].map((id) => store.messageById(id)?.threadSummary)).toEqual(['new', 'new', null, 'newest'])
    expect(store.messageById('old2')?.text).toBe('better')
  })

  test('bring the words as they are now when they were asked for after the change', async () => {
    await news({ type: 'message_changed', message: message('old1', 'c', 5, { text: 'better' }) })
    line.call = () => ({ messages: [message('old1', 'c', 5, { text: 'best' })], since: 0 })
    await store.loadOlder('c')
    expect(store.messageById('old1')?.text).toBe('best')
  })
})

describe('a whole state from before', () => {
  test('does not undo what changed while it was on its way', async () => {
    const answers = held('snapshot')
    void store.reload()
    await settled()
    await news({ type: 'message_changed', message: message('c1', 'c', 11, { text: 'better' }) })
    await news({ type: 'messages_removed', ids: ['c2'] })
    answers[0]!(state)
    await settled()
    expect([store.messageById('c1')?.text, texts()]).toEqual(['better', ['c1', 'd1']])
  })
})

describe('without managing agents any more', () => {
  const access = (manage: boolean): Json => ({ type: 'agent_access', access: { service: 'available', manage } })

  beforeEach(async () => {
    state = {
      ...state,
      agents: [{ id: 'a', name: 'Ana', instructions: 'Be brief', ai: { provider: 'x' } }, { id: 't', name: 'Teo', instructions: 'Secret plan', testing: true }],
      conversations: [channel('c'), { id: 'dt', kind: 'dm', name: 't', owner: 'me' }, { id: 'da', kind: 'dm', name: 'a', owner: 'me' }],
      since: {},
      messages: [message('c1', 'c', 11), message('t1', 'dt', 12), message('a1', 'da', 13)],
      artifacts: [file('f1', 'dt', 't1')],
    }
    await store.reload()
  })

  test('agents in test go with their direct conversations, and the others lose their instructions', async () => {
    store.keepDraft('for Teo', 'dt', null)
    await news(access(false))
    expect(store.agents.map((a) => [a.id, a.raw.instructions, 'ai' in a.raw])).toEqual([['a', '', false]])
    expect(store.conversations.map((c) => c.id)).toEqual(['c', 'da'])
    expect([texts(), store.artifacts]).toEqual([['a1', 'c1'], []])
    expect(offline()?.agents.map((a) => a.id)).toEqual(['a'])
    expect(offline()?.conversations.map((c) => c.id)).toEqual(['c', 'da'])
    expect(written()).not.toMatch(/Teo|words of t1/)
  })

  test('what an agent in test asked goes at once, with what it counted, even while the server is still to say', async () => {
    const asks = (id: string, agentId: string, conversationId: string): Json => ({ id, agentId, conversationId, messageId: null, text: `question ${id}`, options: [], context: null, status: 'open', createdAt: 1 })
    state = { ...state, inbox: { approvals: [], questions: [asks('q1', 't', 'dt'), asks('q2', 'a', 'da')] } }
    await store.reload()
    await news({ type: 'conversation', conversation: { id: 'dt', kind: 'dm', name: 't', owner: 'me', unread: 3 } })
    expect([store.waitingCount, store.conversation('dt')?.unread]).toEqual([2, 3])
    const answers = held('inbox')
    await news(access(false))
    expect([store.waitingCount, store.conversation('dt')]).toEqual([0, null])
    answers[0]!({ approvals: [], questions: [asks('q2', 'a', 'da')] })
    await settled()
    expect(store.asked.map((q) => q.id)).toEqual(['q2'])
    expect(written()).not.toMatch(/Teo|words of t1|question q1/)
  })

  test('nothing goes while the permission is there', async () => {
    await news(access(true))
    expect(store.agents.map((a) => [a.id, a.raw.instructions])).toEqual([['a', 'Be brief'], ['t', 'Secret plan']])
    expect(texts()).toEqual(['a1', 'c1', 't1'])
  })

  test('a whole state from before does not bring them back', async () => {
    const answers = held('snapshot')
    void store.reload()
    await settled()
    await news(access(false))
    answers[0]!(state)
    await settled()
    expect([store.managesAgents, store.agents.map((a) => [a.id, a.raw.instructions]), texts()]).toEqual([false, [['a', '']], ['a1', 'c1']])
    expect(written()).not.toMatch(/Teo|words of t1/)
  })
})

describe('the inbox, with a channel that comes', () => {
  test('is read again when it is back or new, and not for one that was already here', async () => {
    const reads = async (conversation: Json): Promise<number> => {
      calls = []
      await news({ type: 'conversation', conversation })
      await settled()
      return asked('inbox').length
    }
    expect(await reads(channel('c', { unread: 2 }))).toBe(0)
    expect(await reads(channel('c', { archived: true }))).toBe(0)
    expect(await reads(channel('c'))).toBe(1)
    await news({ type: 'conversation_removed', id: 'c' })
    await settled()
    expect(await reads(channel('c'))).toBe(1)
    expect(await reads(channel('n'))).toBe(1)
    expect(await reads({ id: 'dm', kind: 'dm', name: 'a', owner: 'me' })).toBe(0)
  })
})

describe('what an agent proposed in a conversation this person lost', () => {
  const proposing = (id: string, conversationId: string, status = 'pending'): Json => ({
    id: `r${id}`, agentId: 'a', conversationId, requestId: 'm', status: 'done',
    proposal: { id, tool: 'remember', status, state: status, text: `words of ${id}`, createdAt: 1, expiresAt: 9 },
  })
  let replies: Record<string, Json[]>
  let decide: () => unknown
  const waits = (): (string | undefined)[] => store.proposals().map((r) => r.proposal?.id)
  const ended = (): (string | undefined)[] => [store.endedProposal('c', null), ...store.endedProposals()].flatMap((r) => (r === null ? [] : [r.proposal?.id]))
  const read = async (): Promise<void> => {
    store.opened('c')
    store.opened('d')
    await settled()
  }
  const lost = { type: 'conversation_removed', id: 'c' }

  beforeEach(async () => {
    replies = { c: [proposing('p1', 'c')], d: [proposing('p2', 'd')] }
    decide = () => null
    const postgres = state.postgres as { methods: string[] }
    state = { ...state, postgres: { ...postgres, methods: [...postgres.methods, 'decideApproval'] } }
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      return method === 'agentReplies' ? (replies[String(params.conversationId)] ?? []) : method === 'decideApproval' ? decide() : answer
    }
    await store.reload()
    await read()
    for (const id of ['p1', 'p2']) {
      store.writeOver(id, { text: 'Mine' })
      store.typeOver(id, { text: 'Half a' })
    }
    expect(waits().sort()).toEqual(['p1', 'p2'])
  })

  const onlyTheOther = (): void => {
    expect(waits()).toEqual(['p2'])
    expect([store.wordsOver('p1'), store.wordsTyped('p1')]).toEqual([null, null])
    expect([store.wordsOver('p2'), store.wordsTyped('p2')]).toEqual([{ text: 'Mine' }, { text: 'Half a' }])
  }

  test('goes with it, and so does what was being written over it', async () => {
    await news(lost)
    onlyTheOther()
  })

  test('goes too when it went while there was no line', async () => {
    state = { ...state, conversations: [channel('d')], messages: [], since: { d: 10 } }
    delete replies.c
    await store.reload()
    await settled()
    onlyTheOther()
  })

  test('is not brought back by a read from before, nor asked for again', async () => {
    const others = line.call
    const bring = held('agentReplies')
    await news({ type: 'agent_access', access: { service: 'available', manage: true } })
    await news(lost)
    bring[0]!([proposing('p1', 'c')])
    bring[1]!(replies.d!)
    await settled()
    onlyTheOther()
    line.call = others
    calls = []
    await news({ type: 'agent_replies', conversationId: 'c', replies: [proposing('p1', 'c')] })
    await news({ type: 'agent_access', access: { service: 'available', manage: true } })
    await settled()
    onlyTheOther()
    expect(asked('agentReplies')).toEqual([{ conversationId: 'd' }])
  })

  test('no longer says how it ended, not even once the conversation is back', async () => {
    replies.c = [proposing('p1', 'c', 'done')]
    await news({ type: 'agent_replies', conversationId: 'c', replies: replies.c })
    expect(ended()).toEqual(['p1', 'p1'])
    await news(lost)
    expect(ended()).toEqual([])
    await news({ type: 'conversation', conversation: channel('c') })
    await settled()
    expect(store.endedProposal('c', null)).toBeNull()
    expect(store.wordsOver('p1')).toBeNull()
  })

  test.each([['took', () => null], ['refused', () => { throw new Error('gone') }]])('says nothing of a decision that was on its way and the server %s', async (_, answer) => {
    let bring = (): void => {}
    decide = () => new Promise((done, fail) => { bring = () => { try { done(answer()) } catch (e) { fail(e) } } })
    const going = store.decideProposal(store.proposals().find((r) => r.proposal?.id === 'p1')!, true)
    await settled()
    await news(lost)
    bring()
    expect(await going).toBeNull()
    onlyTheOther()
  })
})

describe('an agent deleted for good', () => {
  test('is not brought back by news of it that comes late', async () => {
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana', archived: true, deleted: true } })
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana Maria' } })
    expect(store.agents.map((a) => [a.name, a.deleted])).toEqual([['Ana', true]])
    expect(store.team).toEqual([])
  })

  test('comes as an older server sends it, which keeps no such order', async () => {
    const { postgres: _, ...older } = state
    state = older
    await store.reload()
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana', archived: true, deleted: true } })
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana Maria' } })
    expect(store.agents.map((a) => a.name)).toEqual(['Ana Maria'])
  })
})

describe("a thread's summary from before people came in", () => {
  const summary = { text: 'Said before', until: 1, at: 9 }
  const said = (id: string): string | null | undefined => store.messageById(id)?.threadSummary

  test('does not show in a channel, whatever brings it, and does in a direct conversation', async () => {
    const dm = { id: 'dm', kind: 'dm', name: 'a', owner: 'me' }
    state = {
      ...state, conversations: [channel('c'), dm], since: { c: 5, dm: 5 },
      messages: [message('early', 'c', 6, { threadSummary: summary }), message('later', 'c', 30, { threadSummary: summary }), message('ours', 'dm', 6, { threadSummary: summary })],
      postgres: { ...(state.postgres as Fields), summaryFloor: 20 },
    }
    await store.reload()
    expect([said('early'), said('later'), said('ours')]).toEqual([null, 'Said before', 'Said before'])
    expect([store.hidesSummary('early'), store.hidesSummary('later'), store.hidesSummary('ours')]).toEqual([true, false, false])
    await news({ type: 'thread_summary', conversationId: 'c', rootId: 'early', summary: { text: 'Again', until: 1, at: 10 } })
    await news({ type: 'message_changed', message: message('early', 'c', 6, { threadSummary: summary }) })
    line.call = () => ({ messages: [message('older', 'c', 4, { threadSummary: summary })], since: 0 })
    await store.loadOlder('c')
    expect([said('early'), said('older')]).toEqual([null, null])
  })

  test('goes when the first person is invited', async () => {
    await news({ type: 'message', message: message('early', 'c', 6, { threadSummary: summary }) })
    await news({ type: 'invites' })
    expect(said('early')).toBe('Said before')
    await news({ type: 'invites', summaryFloor: 20 })
    expect(said('early')).toBeNull()
  })
})
