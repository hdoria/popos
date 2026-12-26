import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Connection } from '../../core/Connections'
import { InviteDesk } from '../../core/InviteDesk'
import { InviteDraft, InviteRights } from '../../core/Invites'
import { type DecodableLike, type JSON as Json, decodeWith } from '../../core/Models'
import { Incoming } from '../../core/Wire'
import { MemoryShelf } from '../../core/AgentMemories'
import type { Server } from '../Servers'
import { Store } from '../Store'

/**
 * The replies, the proposals, the inbox and the invites between the Store and the server: what goes up (each call and its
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
    static Failure = { Refused, SignedOut: class {}, Offline: class {} }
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
    // It is at work all the same: only its Stop goes (Replies.tsx).
    expect(store.goingReplies('c', null).map((r) => r.id)).toEqual(['r1'])
    expect(store.serves('cancelAgentReply')).toBe(false)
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

test('what was asked for before signing out does not reach the next session', async () => {
  const late: Record<string, (body: Json) => void> = {}
  const others = line.call
  line.call = (method, params) => {
    const answer = others(method, params)
    return method === 'agentReplies' || method === 'inbox' ? new Promise((bring) => { late[method] = bring }) : answer
  }
  store.opened('c')
  await news({ type: 'inbox' })
  expect(Object.keys(late).sort()).toEqual(['agentReplies', 'inbox'])
  const old = { ...late }

  await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })
  expect(store.phase).toBe('signedOut')
  line.call = others
  server.replies = [reply('new', 'running')]
  server.inbox = inbox('q-new')
  await line.hear({ kind: 'hello', client: 'y' })
  await settled()
  old.agentReplies!([reply('old', 'running')])
  old.inbox!(inbox('q-old'))
  await settled()
  expect(store.goingReplies('c', null).map((r) => r.id)).toEqual(['new'])
  expect(waiting()).toEqual(['q-new'])
})

describe('a reply while it is written', () => {
  const writing = (draft?: string): Json => reply('r1', 'running', draft === undefined ? {} : { draft })
  const told = (...replies: Json[]): Promise<void> => news({ type: 'agent_replies', conversationId: 'c', replies })
  const wrote = (draft: string, replyId = 'r1'): Promise<void> => news({ type: 'agent_draft', conversationId: 'c', replyId, draft })
  const answer = (text: string): Promise<void> =>
    news({ type: 'message', message: { id: 'm2', conversationId: 'c', author: { kind: 'agent', id: 'a' }, text, at: 2 } })
  const words = (): string => store.live(store.goingReplies('c', null)[0]!).text
  const going = (): string[] => store.goingReplies('c', null).map((r) => r.id)

  test('each draft takes the place of the one before, and only the row that shows it redraws', async () => {
    await told(writing())
    await settled()
    const live = store.live(store.goingReplies('c', null)[0]!)
    let screens = 0
    const shown: string[] = []
    const stops = [store.subscribe(() => { screens++ }), live.subscribe(() => { shown.push(live.text) })]
    await wrote('Good')
    await wrote('Good morning')
    // Asked again from the start.
    await wrote('')
    await wrote('Hello')
    await settled()
    for (const stop of stops) stop()
    expect(shown).toEqual(['Good', 'Good morning', '', 'Hello'])
    expect(screens).toBe(0)
    expect(asked('inbox')).toHaveLength(1)
  })

  test('its agent is at work, there and nowhere else, until it ends', async () => {
    await told(writing())
    expect(store.workingIn('c')).toEqual(['a'])
    expect(store.workingIn('other')).toEqual([])
    expect(store.isWorking('a')).toBe(true)
    await told(reply('r1', 'done'))
    expect(store.working).toEqual([])
    expect(store.isWorking('a')).toBe(false)
  })

  test("goes as its message comes, and what was asked before the message doesn't bring it back", async () => {
    await told(writing())
    await wrote('Good')
    const answers: ((body: Json) => void)[] = []
    const others = line.call
    line.call = (method, params) => {
      const now = others(method, params)
      return method === 'agentReplies' ? new Promise((bring) => answers.push(bring)) : now
    }
    // This read goes out while it is written, and its answer comes after the message.
    store.opened('c')
    await settled()
    await answer('Good morning')
    expect(store.timeline('c').map((m) => m.text)).toEqual(['Good morning'])
    expect(going()).toEqual([])
    expect(store.working).toEqual([])

    // The message may answer someone else, so the server is asked again.
    expect(answers).toHaveLength(2)
    answers[1]!([reply('r1', 'done')])
    answers[0]!([writing('Good')])
    await settled()
    await wrote('Good morn')
    expect(going()).toEqual([])
    await told(reply('r1', 'done'))
    expect(going()).toEqual([])
  })

  test('comes back when the message was the answer to someone else', async () => {
    await told(writing())
    server.replies = [writing()]
    await answer('For another person')
    await settled()
    expect(going()).toEqual(['r1'])
  })

  test('after the line drops, shows its words once and whole', async () => {
    store.opened('c')
    await told(writing())
    await wrote('Good')
    await line.hear({ kind: 'down' })
    expect(going()).toEqual([])
    expect(store.working).toEqual([])

    server.replies = [writing('Good morning, all')]
    await line.hear({ kind: 'hello', client: 'y' })
    await settled()
    expect(words()).toBe('Good morning, all')
    await wrote('Good morning, all of you')
    expect(words()).toBe('Good morning, all of you')
  })

  test('that ended while the line was down is at work no more', async () => {
    await told(writing())
    await wrote('Good')
    await line.hear({ kind: 'down' })
    await line.hear({ kind: 'hello', client: 'y' })
    await settled()
    expect(store.phase).toBe('live')
    expect(going()).toEqual([])
    expect(store.isWorking('a')).toBe(false)
  })

  test('news that comes behind a snapshot waits for it to be in place', async () => {
    let bring = (_: Json): void => {}
    const others = line.call
    line.call = (method, params) => {
      const now = others(method, params) as Json
      return method === 'snapshot' ? new Promise((done) => { bring = () => done(now) }) : now
    }
    const reload = store.reload()
    await settled()
    const synced = line.hear({ kind: 'synced' }) as Promise<void>
    const behind = synced.then(() => told(writing('New')))
    bring(null)
    await Promise.all([reload, behind])
    expect(going()).toEqual(['r1'])
    expect(words()).toBe('New')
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

  test('leave when the server refuses to say them again, before any news of the right', async () => {
    await as('admin')
    const reads = held('connections')
    const again = store.readConnections()
    reads[0]!.fail('Not yours.')
    await again
    expect(store.connections).toBeNull()
    expect(store.connectionsUnread).toBe(true)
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

  test('what was asked for before the right was lost, or before signing out, says nothing when it ends', async () => {
    const losses = [() => people('member'), async () => { await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null }) }]
    for (const lose of losses) {
      await as('admin')
      const c = found('c1')
      const checks = held('checkConnection')
      const accesses = held('setConnectionAccess')
      const connects = held('connectService')
      const ends = held('GET connectors/callback')
      const check = store.checkConnection(c)
      const access = store.setConnectionAccess(c, 'a', 'read')
      const connect = store.connect({ kind: 'address' }, {})
      const end = store.finishSignIn({ origin: 'http://localhost', code: 'c', state: 's' })
      store.notice = null
      store.problem = null
      await lose()
      await line.hear({ kind: 'hello', client: 'z' })
      await settled()
      expect(store.phase).toBe('live')
      checks[0]!.bring(null)
      accesses[0]!.fail('No.')
      connects[0]!.fail('No.')
      ends[0]!.bring({ kind: 'connected', name: 'Linear' })
      expect(await Promise.all([check, access, connect, end])).toEqual([false, false, null, { kind: 'connected', name: 'Linear' }])
      expect([store.notice, store.problem]).toEqual([null, null])
      expect(store.changingConnection('c1')).toBe(false)
    }
  })

  test('what was under way before the right was lost, or before signing out, holds nothing back after', async () => {
    const losses = [() => people('member'), async () => { await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null }) }]
    for (const lose of losses) {
      await as('admin')
      const checks = held('checkConnection')
      const old = store.checkConnection(found('c1'))
      await lose()
      expect(store.changingConnection('c1')).toBe(false)
      await people('admin')
      await line.hear({ kind: 'hello', client: 'z' })
      await settled()
      const now = store.checkConnection(found('c1'))
      expect(checks).toHaveLength(2)
      // The old one ends, and the new one is still under way.
      checks[0]!.bring(null)
      expect(await old).toBe(false)
      expect(store.changingConnection('c1')).toBe(true)
      expect(await store.checkConnection(found('c1'))).toBe(false)
      checks[1]!.bring(null)
      expect(await now).toBe(true)
      expect(store.changingConnection('c1')).toBe(false)
    }
  })

  test('a link that comes back to someone who never managed them still gets its answer', async () => {
    await as('member')
    const ends = held('GET connectors/callback')
    const end = store.finishSignIn({ origin: 'http://localhost', code: 'c', state: 's' })
    await people('member')
    ends[0]!.bring({ kind: 'refused', why: 'Not yours.' })
    await end
    expect(store.problem).toBe('Not yours.')
  })

  test('a sign-in that came back by the browser is finished here, and says how it ended', async () => {
    await as('admin')
    const back = { origin: 'http://localhost', code: 'the-code', state: 's' }
    const ends: Json[] = [{ kind: 'connected', name: 'Linear' }, { kind: 'refused', why: 'Too late.' }, { kind: 'inDoubt' }]
    const others = line.call
    line.call = (method, params) => { const x = others(method, params); return method.startsWith('GET') ? ends.shift() : x }
    expect(await store.finishSignIn(back)).toMatchObject({ kind: 'connected' })
    expect(asked('GET connectors/callback')).toEqual([back])
    expect(store.notice).toContain('Linear')
    expect(asked('connections')).toHaveLength(2)
    expect(store.refusedSignIn).toBeNull()
    expect(await store.finishSignIn(back)).toMatchObject({ kind: 'refused' })
    expect(store.problem).toBe('Too late.')
    // By its state, for the sheet that waits for it.
    expect(store.refusedSignIn).toEqual({ state: 's', why: 'Too late.' })
    expect(await store.finishSignIn(back)).toEqual({ kind: 'inDoubt' })
    expect(store.problem).not.toBe('Too late.')
    expect(store.problem).not.toContain('the-code')
    await people('member')
    expect(store.refusedSignIn).toBeNull()
  })

  test('a sign-in that came back to a key that works no more is said as that, and not as a doubt', async () => {
    store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
    const others = line.call
    line.call = (method, params) => { const x = others(method, params); return method.startsWith('GET') ? { kind: 'signedOut' } : x }
    expect(await store.finishSignIn({ origin: 'http://localhost', code: 'c', state: 's' })).toEqual({ kind: 'signedOut' })
    expect([store.phase, store.problem, store.notice]).toEqual(['signedOut', null, null])
  })
})

describe('what an agent proposes', () => {
  type Decision = { id: string; decision: string; texts?: Record<string, string> }
  const proposing = (id: string, status = 'pending', more: Record<string, Json> = {}): Json =>
    reply(`r${id}`, 'done', { proposal: { id, tool: 'remember', status, state: status, text: `words of ${id}`, createdAt: 1, expiresAt: 9, ...more } })
  const waits = (): (string | undefined)[] => store.proposals().map((r) => r.proposal?.id)
  let decide: (d: Decision) => Json | Promise<Json>

  beforeEach(async () => {
    let list = [proposing('p2'), proposing('p1')]
    decide = ({ id, decision }) => {
      list = list.map((r) => ((r as { id: string }).id === `r${id}` ? proposing(id, decision === 'approved' ? 'done' : 'refused') : r))
      server.replies = list
      return null
    }
    server.replies = list
    server.methods = [...server.methods!, 'decideApproval']
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      if (method === 'decideApproval') return decide(params as Decision)
      if (method !== 'snapshot') return answer
      const { postgres, ...opening } = answer as { postgres: Record<string, Json> }
      const asking = (conversationId: string, approvalUntil: number | null): Json => ({ conversationId, requestId: 'm1', agentId: 'a', status: 'done', approvalUntil })
      return { ...opening, postgres: { ...postgres, timeZone: 'America/Maceio', boardReplies: [asking('c', 9), asking('d', null)] } }
    }
    server.calls = []
    await live()
  })

  test('is found when the app opens, without opening its conversation', () => {
    expect(asked('agentReplies')).toEqual([{ conversationId: 'c' }])
    expect(waits()).toEqual(['p1', 'p2'])
    expect(store.waitingCount).toBe(3) // …and the question of the inbox
    expect(store.serverZone).toBe('America/Maceio')
  })

  test('is decided as any other approval, and says how it ended', async () => {
    const [p1, p2] = store.proposals()
    expect(await store.decideProposal(p1!, true)).toMatchObject({ status: 'done' })
    expect(await store.decideProposal(p2!, false)).toMatchObject({ status: 'refused' })
    expect(asked('decideApproval')).toEqual([{ id: 'p1', decision: 'approved' }, { id: 'p2', decision: 'refused' }])
    expect(waits()).toEqual([])
  })

  test("that the server decided but whose outcome can't be read says so, and doesn't come back", async () => {
    const [p1] = store.proposals()
    const others = line.call
    line.call = (method, params) => {
      if (method === 'agentReplies') throw new Refused('not now')
      return others(method, params)
    }
    expect(await store.decideProposal(p1!, true)).toBe('unconfirmed')
    expect(waits()).toEqual(['p2'])
  })

  test('two quick taps decide it once, and one refused lets go only of its own', async () => {
    const [p1, p2] = store.proposals()
    const refusals: (() => void)[] = []
    decide = () => new Promise((_, refuse) => refusals.push(() => refuse(new Refused('no'))))
    const first = store.decideProposal(p1!, true)
    const second = store.decideProposal(p2!, true)
    expect(await store.decideProposal(p1!, false)).toBeNull()
    expect(asked('decideApproval')).toHaveLength(2)

    refusals[0]!()
    await expect(first).rejects.toThrow('no')
    expect([store.isDeciding(p1!), store.isDeciding(p2!)]).toEqual([false, true])
    expect(await store.decideProposal(p2!, true)).toBeNull()
    expect(asked('decideApproval')).toHaveLength(2)
    expect(waits()).toEqual(['p1', 'p2'])

    refusals[1]!()
    await expect(second).rejects.toThrow('no')
  })

  test('takes own words with an approval only, and only when there are any', async () => {
    const [p1, p2] = store.proposals()
    store.writeOver('p1', { title: 'Mine' })
    expect(store.wordsOver('p1')).toEqual({ title: 'Mine' })
    await store.decideProposal(p1!, true, { title: 'Mine' })
    expect(store.wordsOver('p1')).toBeNull()
    await store.decideProposal(p2!, false, { title: 'Mine' })
    expect(asked('decideApproval')).toEqual([{ id: 'p1', decision: 'approved', texts: { title: 'Mine' } }, { id: 'p2', decision: 'refused' }])
  })

  test('with no words of their own, an approval names none', async () => {
    await store.decideProposal(store.proposals()[0]!, true, {})
    expect(asked('decideApproval')).toEqual([{ id: 'p1', decision: 'approved' }])
  })

  describe('whose answer was lost', () => {
    const lost = (): never => {
      throw new Error('the line fell')
    }

    test('but that the server took says how it ended', async () => {
      const [p1] = store.proposals()
      store.writeOver('p1', { title: 'Mine' })
      decide = () => {
        server.replies = [proposing('p2'), proposing('p1', 'done')]
        return lost()
      }
      expect(await store.decideProposal(p1!, true)).toMatchObject({ id: 'p1', status: 'done' })
      expect(waits()).toEqual(['p2'])
      expect(store.wordsOver('p1')).toBeNull()
    })

    test('and that still waits was not decided: it says there was no connection', async () => {
      const [p1] = store.proposals()
      decide = lost
      await expect(store.decideProposal(p1!, true)).rejects.toMatchObject({ offline: true })
      expect(waits()).toEqual(['p1', 'p2'])
    })

    test('with nothing to tell which, it is not said to have been refused or not sent', async () => {
      const [p1] = store.proposals()
      store.writeOver('p1', { title: 'Mine' })
      const others = line.call
      line.call = (method, params) => (method === 'agentReplies' || method === 'decideApproval' ? lost() : others(method, params))
      expect(await store.decideProposal(p1!, true)).toBe('unconfirmed')
      expect(store.wordsOver('p1')).toEqual({ title: 'Mine' })
    })
  })

  test('keeps what was being typed while the line is down, and nothing of it for the next person', async () => {
    store.typeOver('p1', { title: 'Half a' })
    store.writeOver('p2', { title: 'Mine' })
    store.phase = 'offline'
    expect(waits()).toEqual([])
    store.phase = 'live'
    await store.reload()
    await settled()
    expect(waits()).toEqual(['p1', 'p2'])
    expect([store.wordsTyped('p1'), store.wordsOver('p2')]).toEqual([{ title: 'Half a' }, { title: 'Mine' }])
    store.phase = 'signedOut'
    expect([store.wordsTyped('p1'), store.wordsOver('p2')]).toEqual([null, null])
  })

  test('that the server no longer takes says why, keeps the own words and is read again', async () => {
    const [p1] = store.proposals()
    store.writeOver('p1', { title: 'Mine' })
    decide = () => {
      server.replies = [proposing('p2'), proposing('p1', 'revoked')]
      throw new Refused('That proposal was already decided.')
    }
    await expect(store.decideProposal(p1!, true, { title: 'Mine' })).rejects.toThrow('already decided')
    expect(store.wordsOver('p1')).toEqual({ title: 'Mine' })
    expect(waits()).toEqual(['p2'])
    expect(store.endedProposals().map((r) => r.proposal?.ending)).toEqual(['revokedKept'])
  })

  test('changes with the news when it ends on another device', async () => {
    await news({ type: 'agent_replies', conversationId: 'c', replies: [proposing('p2', 'expired'), proposing('p1', 'done')] })
    expect(waits()).toEqual([])
    expect(store.waitingCount).toBe(1)
    expect(store.endedProposals().map((r) => r.proposal?.ending).sort()).toEqual(['expiredKept', 'memoryDone'])
    expect(asked('decideApproval')).toEqual([])
  })

  test("that this phone can't show whole is listed, and never sent", async () => {
    await news({ type: 'agent_replies', conversationId: 'c', replies: [proposing('p1', 'pending', { alsoTells: 'everyone' })] })
    const [p1] = store.proposals()
    expect(p1!.proposal?.decidable).toBe(false)
    expect(await store.decideProposal(p1!, true)).toBeNull()
    expect(await store.decideProposal(p1!, false)).toBeNull()
    expect(asked('decideApproval')).toEqual([])
  })

  test('decided before signing out says nothing afterwards', async () => {
    const [p1] = store.proposals()
    let answer = (): void => {}
    decide = () => new Promise((resolve) => { answer = () => resolve(null) })
    const going = store.decideProposal(p1!, true)
    store.phase = 'signedOut'
    answer()
    expect(await going).toBeNull()
    expect(asked('agentReplies')).toHaveLength(1)
  })

  test('decided says nothing to who signed out while its end was read back', async () => {
    const [p1] = store.proposals()
    let readBack = (): void => {}
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      return method === 'agentReplies' ? new Promise((resolve) => { readBack = () => resolve(answer) }) : answer
    }
    const going = store.decideProposal(p1!, true)
    await settled()
    store.phase = 'signedOut'
    readBack()
    expect(await going).toBeNull()
  })

  test('waits for nobody on a server that takes no decision', async () => {
    server.methods = ['agentReplies']
    await live()
    expect(waits()).toEqual([])
  })
})

describe('the invites', () => {
  test('and the rights to them are read again when the server says so, and only live', async () => {
    const { invitesRevision, people } = store
    expect(store.loaded).toBe(true)
    await news({ type: 'invites' })
    expect(store.invitesRevision).toBe(invitesRevision + 1)
    // The same people again: a permission changed, by a role.
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }] })
    expect(store.people).not.toBe(people)
    await store.reload()
    expect(store.invitesRevision).toBe(invitesRevision + 2)
    await line.hear({ kind: 'notify', body: 'signed-out' })
    expect(store.loaded).toBe(false)
  })

  test("the server's no is a no, and an answer that never came is a doubt, looked up in the list", async () => {
    const others = line.call
    const rights = new InviteRights({ role: 'owner', permissions: ['invite_members'] })
    const desk = new InviteDesk(store, 'https://ana.example.com')
    const make = () => desk.make(new InviteDraft(), rights, rights, { agents: [], channels: [], teams: [] })
    let failure: unknown = new Refused('not you')
    line.call = (method, params) => {
      others(method, params)
      if (method === 'openInvites') return []
      throw failure
    }
    await expect(make()).rejects.toThrow('not you')
    expect([desk.unsure, asked('openInvites')]).toEqual([false, []])
    failure = new Error('the line went')
    expect(await make()).toBeNull()
    expect([desk.unsure, asked('openInvites')]).toEqual([true, [{}]])
    const sent = { role: 'member', access: { mode: 'picked', sectors: [], agents: [], channels: [] } }
    expect(asked('invitePerson')).toEqual([sent, sent])
  })
})

describe('the memories a screen shows', () => {
  const memory = (id: string, conversationId: string): Json => ({ id, agentId: 'a', conversationId, text: `words of ${id}`, keptBy: 'me', keptAt: 1, canEdit: true })
  const shown = (): string[] | undefined => shelf.list?.memories.map((m) => m.id)
  let memories: Json[]
  let shelf: MemoryShelf
  let hide: () => void

  beforeEach(async () => {
    memories = [memory('m1', 'c'), memory('m2', 'closed')]
    server.methods = [...server.methods!, 'agentMemories']
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      return method === 'agentMemories' ? { memories, more: false } : answer
    }
    await store.reload()
    shelf = new MemoryShelf(store)
    hide = store.shows(shelf)
    await shelf.load()
    shelf.editing = shelf.list!.memories[1]!
    server.calls = []
  })

  test('go when this phone is signed out, and what was being changed closes', async () => {
    expect(shown()).toEqual(['m1', 'm2'])
    await line.hear({ kind: 'notify', body: 'signed-out' })
    expect(store.phase).toBe('signedOut')
    expect([shelf.list, shelf.editing]).toEqual([null, null])
    expect(asked('agentMemories')).toEqual([])
  })

  test('of a conversation this person was taken out of go with it, and are read again', async () => {
    memories = [memory('m1', 'c'), memory('m3', 'c')]
    const told = news({ type: 'conversation_removed', id: 'closed' })
    expect([shown(), shelf.editing]).toEqual([['m1'], null])
    await told
    await settled()
    expect(asked('agentMemories')).toEqual([{ agentId: null }])
    expect(shown()).toEqual(['m1', 'm3'])
  })

  test('are left alone once their screen is gone', async () => {
    hide()
    await news({ type: 'conversation_removed', id: 'closed' })
    await settled()
    expect(asked('agentMemories')).toEqual([])
  })
})

describe("the agents' computers", () => {
  const view = (...agents: string[]): Json => ({ agents, reaches: true, runners: [{ connected: true, id: 'r', name: 'Main', ready: 1, refused: 0, silent: 0 }], server: 'http://localhost' })
  const is = (now: string): Promise<void> => {
    role = now
    return news({ type: 'people', people: [{ id: 'me', name: 'Me', role }], former: [] })
  }
  let role: string
  let said: () => Json
  let change: () => Json

  beforeEach(async () => {
    server.methods = ['agentComputers', 'agentsWithComputer', 'setComputerAccess']
    role = 'admin'
    said = () => view('a')
    change = () => null
    const before = line.call
    line.call = (method, params) => {
      const answer = before(method, params) as Record<string, Json> | null
      if (method === 'snapshot') return { ...answer, people: [{ id: 'me', name: 'Me', role }] }
      if (method === 'agentComputers') return said()
      if (method === 'agentsWithComputer') return ['a']
      if (method === 'setComputerAccess') return change()
      return answer
    }
    await store.reload()
    await store.computers.read()
  })

  test('are read again when the server only says that they changed, and after each snapshot', async () => {
    expect([store.managesComputers, store.computers.allows('a')]).toEqual([true, true])
    said = () => view()
    await news({ type: 'agent_computers' })
    await settled()
    expect(store.computers.allows('a')).toBe(false)
    const before = asked('agentComputers').length
    await store.reload()
    await settled()
    expect(asked('agentComputers')).toHaveLength(before + 1)
  })

  test('a change says the agent and what, both ways, and a refusal goes to the banner', async () => {
    expect(await store.allowComputer('a', false)).toBe(true)
    expect(await store.allowComputer('a', true)).toBe(true)
    expect(asked('setComputerAccess')).toEqual([{ agentId: 'a', allowed: false }, { agentId: 'a', allowed: true }])
    change = () => { throw new Refused('No.') }
    expect(await store.allowComputer('a', false)).toBe(false)
    expect(store.problem).toBe('Não consegui mudar o acesso. No.')
    expect(store.computers.allows('a')).toBe(true)
  })

  test('whoever is no longer an administrator sees no more than the agents they may have use one', async () => {
    await is('member')
    expect([store.managesComputers, store.computers.view]).toEqual([false, null])
    await settled()
    expect(store.computers.standing(store.agent('a')!)).toBe('ready')
    expect(asked('agentsWithComputer')).toEqual([{}])
    expect(await store.allowComputer('a', false)).toBe(false)
    expect(asked('setComputerAccess')).toEqual([])
  })

  test('pausing the agents is asked about again', async () => {
    const before = asked('agentComputers').length
    await news({ type: 'agents_paused', paused: true })
    await settled()
    expect(asked('agentComputers')).toHaveLength(before + 1)
  })

  test('signing out leaves nothing, and a refusal that comes later is told to no one', async () => {
    let refuse = (_: Error): void => {}
    change = () => new Promise((_, fail) => { refuse = fail }) as unknown as Json
    const going = store.allowComputer('a', false)
    await settled()
    store.phase = 'signedOut'
    expect([store.computers.view, store.computers.holds('a')]).toEqual([null, false])
    refuse(new Refused('No.') as unknown as Error)
    expect(await going).toBe(false)
    expect(store.problem).toBeNull()
  })

  test('a server without them offers nothing and is not asked', async () => {
    server.methods = []
    await store.reload()
    server.calls = []
    await store.computers.read()
    expect([store.managesComputers, store.computers.view, asked('agentComputers')]).toEqual([false, null, []])
  })
})
