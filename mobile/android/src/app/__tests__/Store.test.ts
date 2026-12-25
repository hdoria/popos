import { beforeEach, describe, expect, test, vi } from 'vitest'
import { InviteDesk } from '../../core/InviteDesk'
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
    constructor(readonly why: string) {}
  },
}))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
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

let server: { replies: Json; inbox: Json; methods: string[] | undefined; calls: [string, unknown][] }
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
        people: [{ id: 'me', name: 'Me' }],
        agents: [{ id: 'a', name: 'Ana' }],
        conversations: [{ id: 'c', kind: 'channel', name: 'team', members: ['a'] }],
        inbox: server.inbox,
        postgres: { ...(server.methods && { methods: server.methods }), agents: { service: 'available', manage: false } },
      }
    }
    if (method === 'agentReplies') return server.replies
    if (method === 'inbox') return server.inbox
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
    const make = () => desk.make(new InviteDraft(), rights, rights, { agents: [], channels: [] })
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
