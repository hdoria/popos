import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Connection } from '../../core/Connections'
import { InviteDesk } from '../../core/InviteDesk'
import { SignInDesk } from '../../core/SignInDesk'
import { InviteDraft, InviteRights } from '../../core/Invites'
import { type DecodableLike, type JSON as Json, decodeWith } from '../../core/Models'
import { Incoming } from '../../core/Wire'
import type { Server } from '../Servers'
import { Store } from '../Store'

/**
 * The replies, the inbox and the invites between the Store and the server: what goes up (each call and its
 * parameters) and what the news that comes down changes. The Link is the only thing invented.
 */
const { line, Refused } = vi.hoisted(() => ({
  line: { call: (_method: string, _params: unknown): unknown => null, hear: (_: unknown): unknown => null },
  Refused: class {
    constructor(readonly why: string, readonly code: string | null = null) {}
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

let server: { replies: Json; inbox: Json; methods: string[] | undefined; calls: [string, unknown][]; role?: string; connections?: Json; ai?: Json; mine?: Json }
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
    if (method === 'aiSettings') return server.ai ?? null
    if (method === 'myAiAccounts') return server.mine ?? null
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
      expect(await Promise.all([check, access, connect, end])).toEqual([false, false, null, undefined])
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
    const back = { origin: 'http://localhost', code: 'c', state: 's' }
    const ends: Json[] = [{ kind: 'connected', name: 'Linear' }, { kind: 'refused', why: 'Too late.' }, { kind: 'inDoubt' }]
    const others = line.call
    line.call = (method, params) => { const x = others(method, params); return method.startsWith('GET') ? ends.shift() : x }
    await store.finishSignIn(back)
    expect(asked('GET connectors/callback')).toEqual([back])
    expect(store.notice).toContain('Linear')
    expect(asked('connections')).toHaveLength(2)
    expect(store.refusedSignIn).toBeNull()
    await store.finishSignIn(back)
    expect(store.problem).toBe('Too late.')
    // By its state, for the sheet that waits for it.
    expect(store.refusedSignIn).toEqual({ state: 's', why: 'Too late.' })
    await store.finishSignIn(back)
    expect(store.problem).not.toBe('Too late.')
    await people('member')
    expect(store.refusedSignIn).toBeNull()
  })

  test('a sign-in that came back to a key that works no more is said as that, and not as a doubt', async () => {
    store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
    const others = line.call
    line.call = (method, params) => { const x = others(method, params); return method.startsWith('GET') ? { kind: 'signedOut' } : x }
    await store.finishSignIn({ origin: 'http://localhost', code: 'c', state: 's' })
    expect([store.phase, store.problem, store.notice]).toEqual(['signedOut', null, null])
  })
})

describe('the AI accounts', () => {
  const account = (id: string, more: Record<string, Json> = {}): Json => ({ id, provider: 'anthropic', name: id, state: 'ready', mine: true, owner: 'Me', answers: 'owner', signingIn: false, signedInAt: 1, agents: 0, ...more })
  const all = (...ids: string[]): Json => ({ accounts: ids.map((id) => account(id)), connections: [{ provider: 'openai', source: 'settings', state: 'ready', agents: 0 }], default: null })
  const ids = (): string[] | undefined => store.ai?.accounts.map((a) => a.id)
  const people = (role: string): Promise<void> => news({ type: 'people', people: [{ id: 'me', name: 'Me', role }] })
  const held = (name: string): { bring: (body: Json) => void; fail: (why: string, code?: string) => void }[] => {
    const answers: { bring: (body: Json) => void; fail: (why: string, code?: string) => void }[] = []
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      return method === name ? new Promise((bring, no) => answers.push({ bring, fail: (why, code) => no(new Refused(why, code)) })) : answer
    }
    return answers
  }
  const as = async (role: string, methods = ['aiSettings', 'myAiAccounts']): Promise<void> => {
    server = { ...server, role, methods, ai: all('s1'), mine: [account('m1')], calls: [] }
    await store.reload()
    await settled()
  }

  test('are all there for who runs the installation, and only their own for everyone else', async () => {
    await as('admin')
    expect([store.aiReach, ids(), store.ai?.keys.length]).toEqual(['installation', ['s1'], 1])
    expect(asked('myAiAccounts')).toEqual([])
    await as('member')
    expect([store.aiReach, ids(), store.ai?.keys]).toEqual(['own', ['m1'], []])
    expect(asked('aiSettings')).toEqual([])
    await as('member', ['aiSettings'])
    expect([store.aiReach, store.ai]).toEqual([null, null])
  })

  test('nobody reaches them before the app knows who is here', async () => {
    await as('admin')
    store.you = null
    expect(store.isAdmin).toBe(true)
    expect(store.aiReach).toBeNull()
  })

  test('change with the news that they did, without a new line', async () => {
    await as('owner')
    const { aiRevision } = store
    server.ai = all('s1', 's2')
    await news({ type: 'ai' })
    await settled()
    expect(ids()).toEqual(['s1', 's2'])
    expect(store.aiRevision).toBe(aiRevision + 1)
    expect(asked('snapshot')).toHaveLength(1)
  })

  test('are read again when an agent picks another account, and not when only its name changed', async () => {
    await as('owner')
    const reads = asked('aiSettings').length
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana Maria' } })
    await settled()
    expect(asked('aiSettings')).toHaveLength(reads)
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana Maria', ai: { provider: 'anthropic', model: 'x', account: 's1' } } })
    await settled()
    expect(asked('aiSettings')).toHaveLength(reads + 1)
  })

  test('news of the people leaves alone what someone is changing in their own', async () => {
    await as('member')
    const removes = held('removeAiAccount')
    const removed = store.removeAiAccount(store.ai!.accounts[0]!)
    await people('member')
    expect(store.changingAi('m1')).toBe(true)
    removes[0]!.bring(null)
    expect(await removed).toBe(true)
    expect(store.changingAi('m1')).toBe(false)
  })

  test('what an older reach was changing holds nothing back, and its end leaves the newer alone', async () => {
    await as('admin')
    const removes = held('removeAiAccount')
    const old = store.removeAiAccount(store.ai!.accounts[0]!)
    await people('member')
    await people('admin')
    await settled()
    const now = store.removeAiAccount(store.ai!.accounts[0]!)
    expect(removes).toHaveLength(2)
    removes[0]!.bring(null)
    expect(await old).toBe(false)
    expect(store.changingAi('s1')).toBe(true)
    removes[1]!.bring(null)
    expect(await now).toBe(true)
  })

  test('two readings end with the newer, and one that fails leaves what is here', async () => {
    await as('owner')
    const reads = held('aiSettings')
    for (let i = 0; i < 4; i++) await news({ type: 'ai' })
    reads[0]!.bring(all('old'))
    await settled()
    reads[1]!.bring(all('new'))
    await settled()
    expect([ids(), reads.length]).toEqual([['new'], 2])
    await news({ type: 'ai' })
    reads[2]!.bring(null)
    await settled()
    expect([ids(), store.aiUnread]).toEqual([['new'], true])
  })

  test('a reading that is refused takes away what it showed', async () => {
    await as('admin')
    const reads = held('aiSettings')
    await news({ type: 'ai' })
    reads[0]!.fail('Só quem administra.')
    await settled()
    expect([store.ai, store.aiUnread]).toEqual([null, true])
  })

  test('a role that changed takes away what it showed, and what was on its way', async () => {
    await as('admin')
    const reads = held('aiSettings')
    await news({ type: 'ai' })
    await people('member')
    await settled()
    expect([store.aiReach, ids(), store.ai?.keys]).toEqual(['own', ['m1'], []])
    reads[0]!.bring(all('late'))
    await settled()
    expect(ids()).toEqual(['m1'])
  })

  test('one asked for before signing out never reaches who signs in next', async () => {
    await as('admin')
    const reads = held('aiSettings')
    await news({ type: 'ai' })
    await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })
    expect(store.ai).toBeNull()
    await line.hear({ kind: 'hello', client: 'y' })
    await settled()
    reads[1]!.bring(all('mine'))
    await settled()
    reads[0]!.bring(all('theirs'))
    await settled()
    expect(ids()).toEqual(['mine'])
  })

  test('each action goes up with what the server asks for', async () => {
    await as('admin')
    const a = store.ai!.find('s1')!
    expect(await store.renameAiAccount(a, ' Novo ')).toBe(true)
    expect(asked('renameAiAccount')).toEqual([{ id: 's1', name: 'Novo' }])
    expect(await store.setAiAudience(a, 'everyone')).toBe(true)
    expect(asked('setAiAccountAudience')).toEqual([{ id: 's1', audience: 'everyone' }])
    expect(await store.removeAiAccount(a)).toBe(true)
    expect(asked('removeAiAccount')).toEqual([{ id: 's1' }])
    expect(await store.checkAiKey('openai', 'OpenAI')).toBe(true)
    expect(asked('checkAiProvider')).toEqual([{ provider: 'openai' }])
    expect(store.notice).toContain('OpenAI')
    expect(await store.removeAiKey('openai')).toBe(true)
    expect(asked('removeAiProvider')).toEqual([{ provider: 'openai' }])
    expect(await store.setAiDefault({ provider: 'openai', model: 'm' })).toBe(true)
    expect(await store.setAiDefault(null)).toBe(true)
    expect(asked('setAiDefault')).toEqual([{ choice: { provider: 'openai', model: 'm' } }, { choice: null }])
  })

  test('a key goes up once, however many taps, and stays nowhere', async () => {
    await as('admin')
    const answers = held('connectAiProvider')
    const key = 'chave-de-mentira'
    const first = store.connectAiKey('gemini', ` ${key} `)
    expect(await store.connectAiKey('gemini', key)).toBe(false)
    expect(asked('connectAiProvider')).toEqual([{ provider: 'gemini', key }])
    answers[0]!.fail('Não aceitou.')
    await expect(first).rejects.toMatchObject({ why: 'Não aceitou.', offline: false })
    expect([store.problem, store.notice].join()).not.toContain(key)
    expect(JSON.stringify(store['s'], (_k, v: unknown) => (v instanceof Set ? [...v] : v))).not.toContain(key)
    const second = store.connectAiKey('gemini', key)
    answers[1]!.bring(null)
    expect(await second).toBe(true)
  })

  test("one account's change holds back only that account, and its failure frees only it", async () => {
    await as('admin')
    server.ai = all('s1', 's2')
    await store.readAi()
    const answers = held('removeAiAccount')
    const [one, two] = store.ai!.accounts
    const [a, b] = [store.removeAiAccount(one!), store.removeAiAccount(two!)]
    expect(await store.renameAiAccount(one!, 'x')).toBe(false)
    expect(asked('renameAiAccount')).toEqual([])
    answers[0]!.fail('No.')
    expect(await a).toBe(false)
    expect(store.problem).toContain('No.')
    expect([store.changingAi('s1'), store.changingAi('s2')]).toEqual([false, true])
    answers[1]!.bring(null)
    expect(await b).toBe(true)
  })

  test.each([
    ['signing out', () => line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })],
    ['losing the right to it', () => people('member')],
  ])('the answer to an action says nothing after %s', async (_, leaves) => {
    await as('admin')
    const [renames, checks, keys] = [held('renameAiAccount'), held('checkAiProvider'), held('connectAiProvider')]
    const a = store.ai!.find('s1')!
    const going = [store.renameAiAccount(a, 'x'), store.checkAiKey('openai', 'OpenAI'), store.connectAiKey('gemini', 'k')]
    await leaves()
    await settled()
    renames[0]!.fail('No.')
    checks[0]!.bring(null)
    keys[0]!.fail('No.')
    expect(await Promise.all(going)).toEqual([false, false, false])
    expect([store.problem, store.notice]).toEqual([null, null])
    expect(store.changingAi('s1')).toBe(false)
  })

  test('a sign-in goes through the Store, which says which refusal it was', async () => {
    await as('admin')
    const answers = held('connectAiAccount')
    const desk = new SignInDesk(store)
    void desk.connect('anthropic', 'Claude de Me')
    await settled()
    answers[0]!.fail('Já existe.', 'name-taken')
    await settled()
    answers[1]!.fail('Só quem administra.', 'other')
    await settled()
    expect(asked('connectAiAccount')).toEqual([{ provider: 'anthropic', name: 'Claude de Me' }, { provider: 'anthropic', name: 'Claude de Me 2' }])
    expect(desk.step).toEqual({ kind: 'refused', why: 'Só quem administra.' })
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
