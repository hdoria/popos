import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Connection } from '../../core/Connections'
import { type DecodableLike, type JSON as Json, decodeWith } from '../../core/Models'
import { Incoming } from '../../core/Wire'
import type { Server } from '../Servers'
import { Store } from '../Store'

/**
 * The replies and the inbox between the Store and the server: what goes up (each call and its
 * parameters) and what the news that comes down changes. The Link is the only thing invented.
 */
const { line, Refused } = vi.hoisted(() => ({
  line: { call: (_method: string, _params: unknown): unknown => null, hear: (_: unknown): unknown => null },
  Refused: class {
    constructor(readonly why: string) {}
  },
}))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string, ...with_: unknown[]) => [x, ...with_].join('|'), L10n: { isEnglish: false } }))
vi.mock('../Notifications', () => ({ Notifications: { liveServer: null, token: async () => null, watchToken: () => () => {} } }))
vi.mock('../Offline', () => ({
  eraseOffline: () => {},
  Offline: class {
    pending = []
    chatPins = () => new Set<string>()
    favorites = () => []
    muted = () => []
    recent = () => null
    cache() {}
    reset() {}
  },
}))
vi.mock('../../core/Link', () => ({
  Link: class {
    static Failure = { Refused, SignedOut: class {} }
    incoming = (hear: (i: unknown) => unknown) => {
      line.hear = hear
      return () => {}
    }
    viewing = async () => true
    stop() {}
    finishSignIn = async (back: unknown) => line.call('GET connectors/callback', back)
    async call(method: string, a?: unknown, b?: DecodableLike<unknown>) {
      const typed = typeof a === 'function' || typeof (a as { decode?: unknown } | undefined)?.decode === 'function'
      const type = typed ? (a as DecodableLike<unknown>) : b
      const answer = (await line.call(method, typed ? {} : (a ?? {}))) as Json
      return type === undefined ? answer : decodeWith(answer, type)
    }
  },
}))

const reply = (id: string, status: string, more: Record<string, Json> = {}): Record<string, Json> => ({
  id, agentId: 'a', conversationId: 'c', requestId: 'm1', status, createdAt: 1, ...more,
})
const question = (id: string): Json => ({ id, conversationId: 'c', agentId: 'a', text: id, state: 'open', createdAt: 1 })
const inbox = (...ids: string[]): Json => ({ approvals: [], questions: ids.map(question) })

let server: { replies: Json; inbox: Json; methods: string[] | undefined; calls: [string, unknown][]; role?: string; connections?: Json }
let store: Store

const asked = (method: string): unknown[] => server.calls.filter(([name]) => name === method).map(([, params]) => params)
const news = async (event: Json): Promise<void> => {
  await line.hear(Incoming.parse('message', JSON.stringify({ event })))
}
const settled = (): Promise<void> => new Promise((done) => setTimeout(done))
const waiting = (): string[] => store.asked.map((q) => q.id)

async function live(): Promise<void> {
  store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  store.start()
  await line.hear({ kind: 'hello', client: 'x' })
  await settled()
  expect(store.phase).toBe('live')
}

beforeEach(async () => {
  server = {
    replies: [],
    inbox: inbox('q1'),
    methods: ['agentReplies', 'cancelAgentReply', 'cancelQuestion', 'continueAgentReply', 'inbox', 'retryAgentReply'],
    calls: [],
  }
  line.call = (method, params) => {
    server.calls.push([method, params])
    if (method === 'snapshot') {
      return {
        you: 'me',
        people: [{ id: 'me', name: 'Me', ...(server.role && { role: server.role }) }],
        agents: [{ id: 'a', name: 'Ana' }],
        conversations: [{ id: 'c', kind: 'channel', name: 'team', members: ['a'] }],
        inbox: server.inbox,
        postgres: { ...(server.methods && { methods: server.methods }), agents: { service: 'available', manage: false } },
      }
    }
    if (method === 'agentReplies') return server.replies
    if (method === 'inbox') return server.inbox
    if (method === 'connections') return server.connections ?? null
    return null
  }
  await live()
})

describe('the replies', () => {
  test('are read when their conversation opens, and again after each snapshot while it is on screen', async () => {
    expect(asked('agentReplies')).toEqual([])
    server.replies = [reply('r1', 'running')]
    store.opened('c')
    await settled()
    expect(asked('agentReplies')).toEqual([{ conversationId: 'c' }])
    expect(store.goingReplies('c', null).map((r) => r.id)).toEqual(['r1'])

    server.replies = [reply('r2', 'failed')]
    await store.reload()
    await settled()
    expect(asked('agentReplies')).toHaveLength(2)
    expect(store.goingReplies('c', null)).toEqual([])
    expect(store.replyAttempts('c', null).map((r) => r.id)).toEqual(['r2'])
  })

  test('change with the news that comes down', async () => {
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'running')] })
    expect(store.goingReplies('c', null).map((r) => r.id)).toEqual(['r1'])
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'cancelled')] })
    expect(store.goingReplies('c', null)).toEqual([])
    expect(store.replyAttempts('c', null).map((r) => r.id)).toEqual(['r1'])
  })

  test('are stopped, tried again and continued by their id, each by its own method', async () => {
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'running'), reply('r2', 'failed'), reply('r3', 'done', { truncated: true })] })
    const [failed, cut] = store.replyAttempts('c', null)
    await store.stopReply(store.goingReplies('c', null)[0]!)
    expect(asked('cancelAgentReply')).toEqual([{ id: 'r1' }])

    await store.attemptReply(failed!, '  shorter ')
    await store.attemptReply(failed!, ' \n')
    expect(asked('retryAgentReply')).toEqual([{ id: 'r2', note: 'shorter' }, { id: 'r2' }])
    expect(asked('continueAgentReply')).toEqual([])

    await store.attemptReply(cut!, 'not taken here')
    expect(asked('continueAgentReply')).toEqual([{ id: 'r3' }])
    expect(asked('retryAgentReply')).toHaveLength(2)
  })

  test('offer only what this server answers', async () => {
    const all = [reply('r1', 'running'), reply('r2', 'failed'), reply('r3', 'done', { truncated: true })]
    server.methods = ['agentReplies', 'retryAgentReply']
    await store.reload()
    await news({ type: 'agent_replies', conversationId: 'c', replies: all })
    expect(store.goingReplies('c', null)).toEqual([])
    expect(store.replyAttempts('c', null).map((r) => r.id)).toEqual(['r2'])

    server.methods = []
    await store.reload()
    store.opened('c')
    await settled()
    expect(asked('agentReplies')).toEqual([])
  })

  test('one repeated on another device is no longer this one to repeat', async () => {
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'failed')] })
    const [open] = store.replyAttempts('c', null)
    expect(store.attemptGone(open!)).toBe(false)
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r2', 'running')] })
    expect(store.attemptGone(open!)).toBe(true)
    // The line went: nothing says so yet, and what was being typed stays.
    await line.hear({ kind: 'down' })
    expect(store.attemptGone(open!)).toBe(false)
  })
})

describe('the inbox', () => {
  test('a question is dismissed by the message that asked it, and leaves with the news of its reply', async () => {
    expect(waiting()).toEqual(['q1'])
    await store.dismissQuestion(store.asked[0]!)
    expect(asked('cancelQuestion')).toEqual([{ messageId: 'q1' }])

    server.inbox = inbox()
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'done')] })
    await settled()
    expect(waiting()).toEqual([])
  })

  test('a new question arrives with the news of its reply', async () => {
    server.inbox = inbox('q1', 'q2')
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'done')] })
    await settled()
    expect(waiting().sort()).toEqual(['q1', 'q2'])
  })

  test('news of it without a body asks for another read, and never empties it', async () => {
    const others = line.call
    let bring = (_: Json): void => {}
    line.call = (method, params) => {
      others(method, params)
      return new Promise((answer) => { bring = answer })
    }
    await news({ type: 'inbox' })
    await settled()
    expect(waiting()).toEqual(['q1'])
    bring(inbox('q1', 'q2'))
    await settled()
    expect(asked('inbox')).toHaveLength(1)
    expect(waiting().sort()).toEqual(['q1', 'q2'])
  })

  test('news of it with a body is taken as it is', async () => {
    await news({ type: 'inbox', inbox: inbox('q3') })
    await settled()
    expect(waiting()).toEqual(['q3'])
    expect(asked('inbox')).toEqual([])
  })

  test('what a reply is reading or writing now is no reason to read it', async () => {
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'running')] })
    await settled()
    expect(asked('inbox')).toHaveLength(1)
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'running', { step: { kind: 'wiki' } })] })
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'running', { step: { kind: 'wiki' }, draft: 'So' })] })
    await settled()
    expect(asked('inbox')).toHaveLength(1)
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'done')] })
    await settled()
    expect(asked('inbox')).toHaveLength(2)
  })

  test('a burst of news is one read on its way and one more at the end, whose answer stands', async () => {
    const answers: ((body: Json) => void)[] = []
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      return method === 'inbox' ? new Promise((bring) => answers.push(bring)) : answer
    }
    for (let i = 0; i < 6; i++) await news({ type: 'agent_replies', conversationId: 'c', replies: [reply(`r${i}`, 'done')] })
    await settled()
    expect(asked('inbox')).toHaveLength(1)
    answers[0]!(inbox('q2'))
    await settled()
    expect(asked('inbox')).toHaveLength(2)
    answers[1]!(inbox('q3'))
    await settled()
    expect(waiting()).toEqual(['q3'])
    expect(asked('inbox')).toHaveLength(2)
  })

  test('a read that fails leaves what is here, and the next news reads again', async () => {
    const others = line.call
    line.call = (method, params) => {
      others(method, params)
      throw new Refused('not now')
    }
    await news({ type: 'inbox' })
    await settled()
    expect(waiting()).toEqual(['q1'])
    line.call = others
    server.inbox = inbox('q2')
    await news({ type: 'inbox' })
    await settled()
    expect(waiting()).toEqual(['q2'])
  })
})

describe('the connected services', () => {
  const row = (id: string, more: Record<string, Json> = {}): Json => ({ id, name: id, origin: 'https://x.example', auth: 'oauth', state: 'ready', checkedAt: 1, reads: 1, writes: 0, leftOut: 0, access: [], ...more })
  const list = (...ids: string[]): Json => ({ connections: ids.map((id) => row(id)), callback: 'https://x/connectors/callback', signedIn: [] })
  const ids = (): string[] | undefined => store.connections?.list.map((c) => c.id)
  const people = (role: string): Promise<void> => news({ type: 'people', people: [{ id: 'me', name: 'Me', role }] })
  /** Every answer of one method waits here to be brought. */
  const held = (name: string): { bring: (body: Json) => void; fail: (why: string) => void }[] => {
    const answers: { bring: (body: Json) => void; fail: (why: string) => void }[] = []
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      return method === name ? new Promise((bring, no) => answers.push({ bring, fail: (why) => no(new Refused(why)) })) : answer
    }
    return answers
  }
  const as = async (role: string, methods = ['connections', 'connectService', 'checkConnection', 'setConnectionAccess']): Promise<void> => {
    server = { ...server, role, methods, connections: list('c1'), calls: [] }
    await store.reload()
    await settled()
  }

  test('are read by an admin, and by nobody else', async () => {
    await as('member')
    expect(store.managesConnections).toBe(false)
    expect(asked('connections')).toEqual([])
    await as('admin', ['connectService'])
    expect(store.managesConnections).toBe(false)
    expect(asked('connections')).toEqual([])
    await as('admin')
    expect(store.managesConnections).toBe(true)
    expect(asked('connections')).toEqual([{}])
    expect(ids()).toEqual(['c1'])
  })

  test('nobody manages them before the app knows who is here', async () => {
    await as('admin')
    store.you = null
    expect(store.isAdmin).toBe(true)
    expect(store.managesConnections).toBe(false)
  })

  test('change with the news that they did, without a new line', async () => {
    await as('owner')
    server.connections = list('c1', 'c2')
    await news({ type: 'connections' })
    await settled()
    expect(ids()).toEqual(['c1', 'c2'])
    expect(asked('snapshot')).toHaveLength(1)
  })

  test('a burst of news is one read on its way and one more at the end, whose answer stands', async () => {
    await as('owner')
    const reads = held('connections')
    for (let i = 0; i < 5; i++) await news({ type: 'connections' })
    await settled()
    expect(reads).toHaveLength(1)
    reads[0]!.bring(list('old'))
    await settled()
    expect(reads).toHaveLength(2)
    reads[1]!.bring(list('new'))
    await settled()
    expect(ids()).toEqual(['new'])
    expect(reads).toHaveLength(2)
  })

  test('a read that fails, or that says nothing, leaves what is here', async () => {
    await as('owner')
    server.connections = null
    await news({ type: 'connections' })
    await settled()
    expect(ids()).toEqual(['c1'])
    expect(store.connectionsUnread).toBe(true)
    server.connections = list('c2')
    await store.readConnections()
    expect(ids()).toEqual(['c2'])
    expect(store.connectionsUnread).toBe(false)
  })

  test('leave with the right to see them, and come back with it', async () => {
    await as('admin')
    const reads = held('connections')
    await news({ type: 'connections' })
    await people('member')
    expect(store.connections).toBeNull()
    reads[0]!.bring(list('late'))
    await settled()
    expect(store.connections).toBeNull()
    await people('admin')
    await settled()
    reads[1]!.bring(list('c1'))
    await settled()
    expect(ids()).toEqual(['c1'])
  })

  test('one asked for before signing out never reaches who signs in next', async () => {
    await as('admin')
    const reads = held('connections')
    await news({ type: 'connections' })
    await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })
    expect(store.connections).toBeNull()
    await line.hear({ kind: 'hello', client: 'y' })
    await settled()
    expect(reads).toHaveLength(2)
    reads[1]!.bring(list('mine'))
    await settled()
    reads[0]!.bring(list('theirs'))
    await settled()
    expect(ids()).toEqual(['mine'])
  })

  const found = (id: string): Connection => store.connections!.find(id)!

  test('each action goes up with what the server asks for', async () => {
    await as('admin')
    const c = found('c1')
    expect(await store.checkConnection(c)).toBe(true)
    expect(asked('checkConnection')).toEqual([{ id: 'c1' }])
    expect(store.notice).toContain('c1')
    expect(await store.renameConnection(c, ' New ')).toBe(true)
    expect(asked('renameConnection')).toEqual([{ id: 'c1', name: 'New' }])
    expect(await store.setConnectionAccess(c, 'a', 'write')).toBe(true)
    expect(asked('setConnectionAccess')).toEqual([{ id: 'c1', agentId: 'a', level: 'write' }])
    expect(await store.removeConnection(c)).toBe(true)
    expect(asked('removeConnection')).toEqual([{ id: 'c1' }])
    server.calls = []
    line.call = (method, params) => { server.calls.push([method, params]); return [{ name: 'find', description: '', reads: true }] }
    expect(await store.connectionTools('c1')).toEqual([{ name: 'find', description: '', reads: true }])
    expect(server.calls).toEqual([['connectionTools', { id: 'c1' }]])
  })

  test('connecting goes up once, however many taps, and again after it fails', async () => {
    await as('admin')
    const answers = held('connectService')
    const target = { kind: 'address' } as const
    const typed = { url: 'https://x.example', name: 'X', auth: 'token', token: 'k' }
    const first = store.connect(target, typed)
    expect(await store.connect(target, typed)).toBeNull()
    expect(asked('connectService')).toEqual([{ url: 'https://x.example', name: 'X', auth: 'token', token: 'k' }])
    answers[0]!.fail('It said no.')
    await expect(first).rejects.toMatchObject({ why: 'It said no.' })
    const second = store.connect(target, typed)
    answers[1]!.bring({ page: 'https://x.example/in', signIn: 's1' })
    expect(await second).toEqual({ kind: 'page', page: 'https://x.example/in', signIn: 's1' })
  })

  test('connecting again goes by its own method', async () => {
    await as('admin')
    line.call = (method, params) => { server.calls.push([method, params]); return { id: 'c1' } }
    expect(await store.connect({ kind: 'again', connection: found('c1'), entry: null }, {})).toEqual({ kind: 'connected' })
    expect(asked('reconnectService')).toEqual([{ id: 'c1' }])
  })

  test("one agent's change holds back only that agent, and its failure frees only it", async () => {
    await as('admin')
    const answers = held('setConnectionAccess')
    const c = found('c1')
    const [a, b] = [store.setConnectionAccess(c, 'a', 'read'), store.setConnectionAccess(c, 'b', 'write')]
    expect(await store.setConnectionAccess(c, 'a', 'none')).toBe(false)
    expect(answers).toHaveLength(2)
    answers[0]!.fail('No.')
    expect(await a).toBe(false)
    expect(store.problem).toContain('No.')
    expect(store.changingConnection('c1', 'a')).toBe(false)
    expect(store.changingConnection('c1', 'b')).toBe(true)
    expect(await store.setConnectionAccess(c, 'b', 'none')).toBe(false)
    answers[1]!.bring(null)
    expect(await b).toBe(true)
  })

  test('a sign-in that came back by the browser is finished here, and says how it ended', async () => {
    await as('admin')
    const back = { origin: 'http://localhost', code: 'c', state: 's' }
    const ends: Json[] = [{ kind: 'connected', name: 'Linear' }, { kind: 'refused', why: 'Too late.' }, { kind: 'inDoubt' }]
    const others = line.call
    line.call = (method, params) => { const x = others(method, params); return method.startsWith('GET') ? ends.shift() : x }
    await store.finishSignIn(back)
    expect(asked('GET connectors/callback')).toEqual([back])
    expect(store.notice).toContain('Linear')
    expect(asked('connections')).toHaveLength(2)
    await store.finishSignIn(back)
    expect(store.problem).toBe('Too late.')
    await store.finishSignIn(back)
    expect(store.problem).not.toBe('Too late.')
  })
})
