import { beforeEach, describe, expect, test, vi } from 'vitest'
import { InviteDesk } from '../../core/InviteDesk'
import { InviteDraft, InviteRights } from '../../core/Invites'
import { Conversation, type DecodableLike, type JSON as Json, decodeWith } from '../../core/Models'
import { Incoming } from '../../core/Wire'
import { MemoryShelf } from '../../core/AgentMemories'
import { askedState } from '../../core/Questions'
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
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
vi.mock('../Notifications', () => ({ Notifications: { liveServer: null, token: async () => null, watchToken: () => () => {}, leave: async () => {} } }))
vi.mock('../Offline', () => ({
  eraseOffline: () => {},
  Offline: class {
    pending = []
    chatPins = () => new Set<string>()
    favorites = () => []
    muted = () => []
    recent = () => null
    cache() {}
    conversations = () => new Set<string>()
    leave() {}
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

let server: { replies: Json; inbox: Json; methods: string[] | undefined; calls: [string, unknown][]; snapshot: Record<string, Json>; answers: Record<string, Json> }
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
    snapshot: {},
    answers: {},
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
        ...server.snapshot,
      }
    }
    if (method === 'agentReplies') return server.replies
    if (method === 'inbox') return server.inbox
    return server.answers[method] ?? null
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

  test("goes on when an earlier message of its agent is edited", async () => {
    await answer('So')
    await told(writing())
    await wrote('Good')
    server.calls = []
    await news({ type: 'message_changed', message: { id: 'm2', conversationId: 'c', author: { kind: 'agent', id: 'a' }, text: 'Good morning', at: 2 } })
    expect(store.messageById('m2')?.text).toBe('Good morning')
    expect([going(), words(), store.workingIn('c')]).toEqual([['r1'], 'Good', ['a']])
    expect(asked('agentReplies')).toEqual([])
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
/** The server refuses one method, until it's undone. */
function refusing(method: string): () => void {
  const others = line.call
  line.call = (name, params) => {
    const answer = others(name, params)
    if (name === method) throw new Refused('not now')
    return answer
  }
  return () => { line.call = others }
}

const channel: Record<string, Json> = { id: 'c', kind: 'channel', name: 'team', members: ['a'] }
const routine = (id: string, more: Record<string, Json> = {}): Record<string, Json> => ({
  id, name: id, agentId: 'a', conversationId: 'c', prompt: 'Do it', enabled: true, schedule: { kind: 'daily', at: '09:00' }, ...more,
})

describe('the routines', () => {
  const listed = (): string[] => store.routines.map((r) => r.id).sort()
  beforeEach(async () => {
    server.methods = [...server.methods!, 'listRoutines']
    server.snapshot = { routines: [routine('r1'), routine('r2', { agentId: 'b', conversationId: 'd' })] }
    server.answers.listRoutines = [routine('r3')]
    await store.reload()
    server.calls = []
  })

  test('are read again when the server says they changed', async () => {
    await news({ type: 'routines_changed' })
    await settled()
    expect(asked('listRoutines')).toEqual([{}])
    expect(listed()).toEqual(['r3'])
  })

  test('many changes are one read on its way and one more at the end, whose answer stands', async () => {
    const answers = held('listRoutines')
    for (let i = 0; i < 6; i++) await news({ type: 'routines_changed' })
    await settled()
    answers[0]!([routine('old')])
    await settled()
    expect(asked('listRoutines')).toHaveLength(2)
    answers[1]!([routine('new')])
    await settled()
    expect(listed()).toEqual(['new'])
    expect(asked('listRoutines')).toHaveLength(2)
  })

  test('leave with the access that showed them, before the read that brings what is left', async () => {
    const answers = held('listRoutines')
    await news({ type: 'conversation_removed', id: 'd' })
    expect(listed()).toEqual(['r1'])
    // Asked before the next change: whoever reads it now would see what was lost.
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }] })
    expect(listed()).toEqual([])
    answers[0]!([routine('r1')])
    await settled()
    expect(listed()).toEqual([])
    answers[1]!([routine('r3')])
    await settled()
    expect(listed()).toEqual(['r3'])
  })

  test('go with an agent put away, a channel that closed and an access to agents that changed', async () => {
    held('listRoutines')
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana', archived: true } })
    expect(listed()).toEqual(['r2'])
    await store.reload()
    expect(listed()).toEqual(['r1', 'r2'])
    await news({ type: 'conversation', conversation: { ...channel, people: [{ id: 'me', since: 1 }] } })
    expect(listed()).toEqual(['r2'])
    await news({ type: 'agent_access', access: { service: 'available', manage: false } })
    expect(listed()).toEqual([])
  })

  test('are not read for a message that was read or an agent that only changed its words', async () => {
    await news({ type: 'conversation', conversation: { ...channel, unread: 3, topic: 'new' } })
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana Maria' } })
    await settled()
    expect(asked('listRoutines')).toEqual([])
    expect(listed()).toEqual(['r1', 'r2'])
  })

  test('stay when the read fails, unless an access changed: then the whole state is asked for', async () => {
    const back = refusing('listRoutines')
    await news({ type: 'routines_changed' })
    await settled()
    expect(listed()).toEqual(['r1', 'r2'])
    expect(asked('snapshot')).toEqual([])

    server.snapshot = { routines: [routine('r1')] }
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }] })
    await settled()
    expect(asked('snapshot')).toHaveLength(1)
    expect(listed()).toEqual(['r1'])
    back()
  })

  test('a read from before signing out brings nothing to whoever signs in next', async () => {
    const answers = held('listRoutines')
    await news({ type: 'routines_changed' })
    await line.hear(Incoming.parse('message', JSON.stringify({ notify: { title: '', body: 'signed-out' } })))
    expect(store.phase).toBe('signedOut')
    server.snapshot = { routines: [] }
    await line.hear({ kind: 'hello', client: 'y' })
    answers[0]!([routine('r1')])
    await settled()
    expect(listed()).toEqual([])
  })

  test('news that comes while the whole state is on its way is read after it', async () => {
    const answers = held('snapshot')
    void store.reload()
    await settled()
    await news({ type: 'routines_changed' })
    await settled()
    expect(listed()).toEqual(['r3'])
    // From before the change.
    answers[0]!({ you: 'me', routines: [routine('r1')], postgres: { methods: server.methods! } })
    await settled()
    expect(listed()).toEqual(['r3'])
  })

  test('a whole state from before an access changed brings none back, and is asked for again when the read fails', async () => {
    const answers = held('snapshot')
    void store.reload()
    await settled()
    refusing('listRoutines')
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }] })
    const postgres = { methods: server.methods! }
    // From before the change.
    answers[0]!({ you: 'me', routines: [routine('r1')], postgres })
    await settled()
    expect(listed()).toEqual([])
    expect(answers).toHaveLength(2)
    answers[1]!({ you: 'me', routines: [routine('r2')], postgres })
    await settled()
    expect(listed()).toEqual(['r2'])
    // The read that fails doesn't ask for it for ever.
    expect(answers).toHaveLength(2)
  })

  test('an older server, which sends each one whole, is not asked', async () => {
    server.methods = undefined
    await store.reload()
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }] })
    await settled()
    expect(asked('listRoutines')).toEqual([])
    expect(listed()).toEqual(['r1', 'r2'])
  })
})

describe('the inbox, with an access that changed', () => {
  test('is read again with the documents, the people, the access to agents and a conversation that went', async () => {
    const events: Record<string, Json>[] = [
      { type: 'docs' }, { type: 'people', people: [{ id: 'me', name: 'Me' }] },
      { type: 'agent_access', access: { service: 'available', manage: false } }, { type: 'conversation_removed', id: 'x' },
    ]
    for (const event of events) {
      server.calls = []
      await news(event)
      await settled()
      expect(asked('inbox'), String(event.type)).toHaveLength(1)
    }
  })

  test('leaves at once, as on the page, and comes back with the read', async () => {
    const lost: Record<string, Json>[] = [
      { type: 'people', people: [{ id: 'me', name: 'Me' }] }, { type: 'agent_access', access: { service: 'available', manage: false } },
      { type: 'conversation_removed', id: 'x' },
    ]
    const answers = held('inbox')
    for (const event of lost) {
      expect([waiting(), store.inboxKnown], String(event.type)).toEqual([['q1'], true])
      await news(event)
      expect([waiting(), store.inboxKnown], String(event.type)).toEqual([[], false])
      answers.pop()!(inbox('q1'))
      await settled()
    }
    expect([waiting(), store.inboxKnown]).toEqual([['q1'], true])
  })

  test('is not known until an answer from after the last change', async () => {
    const answers = held('inbox')
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }] })
    await news({ type: 'conversation_removed', id: 'x' })
    answers[0]!(inbox('q1'))
    await settled()
    expect([waiting(), store.inboxKnown]).toEqual([[], false])
    answers[1]!(inbox('q2'))
    await settled()
    expect([waiting(), store.inboxKnown]).toEqual([['q2'], true])
  })

  test('stays empty when the read fails, until the whole state comes', async () => {
    const answers = held('snapshot')
    refusing('inbox')
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }] })
    await settled()
    expect([waiting(), store.inboxKnown]).toEqual([[], false])
    expect(answers).toHaveLength(1)
    answers[0]!({ you: 'me', inbox: inbox('q2'), postgres: { methods: server.methods! } })
    await settled()
    expect([waiting(), store.inboxKnown]).toEqual([['q2'], true])
  })

  test('is not brought back by a whole state from before the change', async () => {
    const states = held('snapshot')
    void store.reload()
    await settled()
    const answers = held('inbox')
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }] })
    states[0]!({ you: 'me', inbox: inbox('q1'), postgres: { methods: server.methods! } })
    await settled()
    expect([waiting(), store.inboxKnown]).toEqual([[], false])
    answers[0]!(inbox('q1'))
    await settled()
    answers[1]!(inbox())
    await settled()
    expect([waiting(), store.inboxKnown]).toEqual([[], true])
  })

  test('a question that is open waits, without its buttons, and closes only once it is known to be gone', async () => {
    const now = (): string => askedState(store.asked, 'q1', store.inboxKnown)
    const answers = held('inbox')
    expect(now()).toBe('open')
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }] })
    expect(now()).toBe('unknown')
    answers[0]!(inbox('q1'))
    await settled()
    expect(now()).toBe('open')
    await news({ type: 'conversation_removed', id: 'x' })
    expect(now()).toBe('unknown')
    answers[1]!(inbox('q2'))
    await settled()
    expect(now()).toBe('over')
  })

  test('a change to documents alone leaves it as it is until the read', async () => {
    held('inbox')
    await news({ type: 'docs' })
    expect([waiting(), store.inboxKnown]).toEqual([['q1'], true])
  })
})

describe('the people and the pictures', () => {
  test("a person's picture comes and goes without the others", async () => {
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }, { id: 'p', name: 'Pat', picture: 'data:image/png;base64,AA' }] })
    await news({ type: 'person_picture', id: 'me', picture: 'data:image/png;base64,BB' })
    expect(store.people.map((p) => p.picture)).toEqual(['data:image/png;base64,BB', 'data:image/png;base64,AA'])
    await news({ type: 'person_picture', id: 'p', picture: null })
    expect(store.people.map((p) => p.picture)).toEqual(['data:image/png;base64,BB', null])
  })

  test("the company's comes and goes, and a person's own settings leave it alone", async () => {
    await news({ type: 'workspace_picture', picture: 'data:image/png;base64,CC' })
    await news({ type: 'settings', settings: { workspaceName: 'Acme', theme: 'dark' } })
    expect([store.settings.workspaceName, store.settings.workspacePicture]).toEqual(['Acme', 'data:image/png;base64,CC'])
    await news({ type: 'workspace_picture', picture: null })
    expect(store.settings.workspacePicture).toBeNull()
  })
})

describe('the messages', () => {
  const message = (id: string, more: Record<string, Json> = {}): Record<string, Json> => ({
    id, conversationId: 'c', author: { kind: 'person', id: 'me' }, text: id, at: 1, ...more,
  })

  test('one edited changes where it is, and one that is not here stays out', async () => {
    await news({ type: 'message', message: message('m1') })
    await news({ type: 'message_changed', message: message('m1', { text: 'better' }) })
    await news({ type: 'message_changed', message: message('m9') })
    expect([...store.messages.values()].map((m) => m.text)).toEqual(['better'])
  })

  test('one taken back says so, without its files, and what was asked on it is read again', async () => {
    server.snapshot = { messages: [message('m1')], artifacts: [{ id: 'f', messageId: 'm1', conversationId: 'c', name: 'a.pdf' }] }
    await store.reload()
    expect(store.artifactsOf('m1')).toHaveLength(1)
    server.calls = []
    await news({ type: 'message_changed', message: message('m1', { text: '', deletedAt: 5 }) })
    await settled()
    expect(store.messageById('m1')?.text).toBe('Mensagem apagada')
    expect(store.artifactsOf('m1')).toEqual([])
    expect(asked('inbox')).toHaveLength(1)
  })

  test("a thread's summary is replaced by a newer one only", async () => {
    await news({ type: 'message', message: message('m1', { threadSummary: { text: 'first', until: 1, at: 10 } }) })
    await news({ type: 'thread_summary', conversationId: 'c', rootId: 'm1', summary: { text: 'late', until: 1, at: 9 } })
    expect(store.messageById('m1')?.threadSummary).toBe('first')
    await news({ type: 'thread_summary', conversationId: 'c', rootId: 'm1', summary: { text: 'second', until: 2, at: 11 } })
    expect(store.messageById('m1')?.threadSummary).toBe('second')
  })
})

describe('a deleted agent', () => {
  test('leaves its channels, which nothing else says', async () => {
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana', archived: true, deleted: true } })
    expect(store.conversation('c')?.members).toEqual([])
  })
})

/**
 * What each action sends, name and parameters. The server's side of them was run on PostgreSQL when this was written: a
 * change here has to be one it takes (src/shared/rpc.ts, src/core/postgres).
 */
describe('what goes up', () => {
  /** The calls since the store was live, without the reads that the news asks for. */
  const sent = (): [string, unknown][] => server.calls.filter(([name]) => name !== 'snapshot')

  test('a routine turned on or off goes with its schedule, and without what this server has no place for', async () => {
    server.snapshot = { routines: [routine('r1', { scope: 'channel', nextAt: 5 })] }
    await store.reload()
    const r = store.routines[0]!
    await store.setEnabled(r, false)
    await store.run(r)
    await store.watch(r, true)
    await store.removeRoutine(r.id)
    expect(sent()).toEqual([
      ['saveRoutine', { routine: { id: 'r1', name: 'r1', agentId: 'a', conversationId: 'c', prompt: 'Do it', enabled: false, schedule: { kind: 'daily', at: '09:00' } } }],
      ['runRoutine', { id: 'r1' }],
      ['watchRoutine', { id: 'r1', on: true }],
      ['removeRoutine', { id: 'r1' }],
    ])
    server.calls = []
    await store.saveRoutine({ name: 'New' })
    expect(sent()).toEqual([['saveRoutine', { routine: { name: 'New' } }]])
  })

  test('a channel is made, renamed, given a topic and agents, and deleted', async () => {
    server.calls = []
    server.answers.createChannel = 'new'
    expect(await store.createChannel('sales')).toBe('new')
    await store.renameChannel('c', 'deals')
    await store.setTopic('c', 'This week')
    await store.setMembers('c', ['a', 'b'])
    await store.deleteConversation('c')
    server.answers.openDm = 'dm'
    expect(await store.dm(store.agent('a')!)).toBe('dm')
    expect(sent()).toEqual([
      ['createChannel', { name: 'sales' }],
      ['renameChannel', { id: 'c', name: 'deals' }],
      ['setTopic', { id: 'c', topic: 'This week' }],
      ['setChannelMembers', { id: 'c', agentIds: ['a', 'b'] }],
      ['deleteConversation', { id: 'c' }],
      ['openDm', { agentId: 'a' }],
    ])
  })

  test("a channel's summary is read as it is now, and changed with the time it was read at", async () => {
    server.methods = [...server.methods!, 'channelSummary']
    server.answers.channelSummary = { text: 'So far', updatedAt: 7, until: 3, canEdit: true }
    await store.reload()
    server.calls = []
    const open = await store.openSummary('c', null)
    expect([open.text, open.canEdit]).toEqual(['So far', true])
    await store.saveSummary(open, 'Better')
    await store.redoSummary(open)
    expect(sent()).toEqual([
      ['channelSummary', { conversationId: 'c' }],
      ['editSummary', { conversationId: 'c', text: 'Better', expectedAt: 7 }],
      ['summarizeNow', { conversationId: 'c', expectedAt: 7 }],
    ])

    server.answers.channelSummary = { text: '', updatedAt: null, until: null, canEdit: true }
    server.calls = []
    await store.saveSummary(await store.openSummary('c', null), 'First')
    expect(asked('editSummary')).toEqual([{ conversationId: 'c', text: 'First', expectedAt: 0 }])
  })

  test("a thread's goes with its own time, and a direct conversation's with none", async () => {
    const root = { id: 'm1', conversationId: 'c', author: { kind: 'person', id: 'me' }, text: 'Hi', at: 1 }
    await news({ type: 'message', message: root })
    server.calls = []
    const none = await store.openSummary('c', store.messageById('m1'))
    await store.saveSummary(none, 'First')
    await news({ type: 'thread_summary', conversationId: 'c', rootId: 'm1', summary: { text: 'Said', until: 1, at: 9 } })
    const open = await store.openSummary('c', store.messageById('m1'))
    expect(open.text).toBe('Said')
    await store.saveSummary(open, 'Better')
    await store.redoSummary(open)
    await news({ type: 'conversation', conversation: { id: 'dm', kind: 'dm', name: 'a', owner: 'me', summary: 'Ours' } })
    const direct = await store.openSummary('dm', null)
    await store.saveSummary(direct, `${direct.text}, both`)
    await store.redoSummary(direct)
    expect(sent()).toEqual([
      ['editThreadSummary', { rootId: 'm1', text: 'First', expectedAt: 0 }],
      ['editThreadSummary', { rootId: 'm1', text: 'Better', expectedAt: 9 }],
      ['summarizeThreadNow', { rootId: 'm1' }],
      ['editSummary', { conversationId: 'dm', text: 'Ours, both' }],
      ['summarizeNow', { conversationId: 'dm' }],
    ])
  })

  test('a message, an answer to a question and to its decisions, and that a conversation was read', async () => {
    server.snapshot = { conversations: [{ ...channel, unread: 2 }] }
    await store.reload()
    server.calls = []
    store.markRead('c')
    store.markRead('c')
    await store.send('Hi', 'c')
    await store.send('There', 'c', 'm1', [{ name: 'a.png', mime: 'image/png', data: 'AA' }], [{ name: 'a.pdf', data: 'BB' }])
    await store.answer(store.asked[0]!, 'Tomorrow')
    await store.answerDecision('m1', 1, null)
    await store.submitDecisions('m1')
    expect(sent()).toEqual([
      ['markRead', { conversationId: 'c' }],
      ['sendMessage', { conversationId: 'c', text: 'Hi' }],
      ['sendMessage', { conversationId: 'c', text: 'There', threadId: 'm1', images: [{ name: 'a.png', mime: 'image/png', data: 'AA' }], files: [{ name: 'a.pdf', data: 'BB' }] }],
      ['answerQuestion', { id: 'q1', text: 'Tomorrow' }],
      ['answerDecision', { messageId: 'm1', index: 1, answer: null }],
      ['submitDecisions', { messageId: 'm1' }],
    ])
  })

  test('an approval, with a reason or for always, and a document at the version that was seen', async () => {
    server.inbox = {
      approvals: [{ id: 'ap', agentId: 'a', conversationId: 'c', messageId: 'm1', state: 'pending' }], questions: [],
      documents: [{ doc: { id: 'd1', name: 'Plan', kind: 'markdown', version: 4 }, folderPath: ['Team'] }],
    }
    await store.reload()
    server.calls = []
    const approval = store.pendingApprovals[0]!
    await store.decide(approval, true, null, true)
    await store.decide(approval, false, 'Not today')
    await store.decideDocument(store.waitingDocuments[0]!, false, 'Shorter')
    expect(sent()).toEqual([
      ['decideApproval', { id: 'ap', decision: 'approved', always: true }],
      ['decideApproval', { id: 'ap', decision: 'refused', reason: 'Not today' }],
      ['docDecide', { id: 'd1', ok: false, version: 4, note: 'Shorter' }],
    ])
  })

  test("a page of the wiki goes with the hash it was read at, and a change is decided by its id", async () => {
    server.calls = []
    server.answers.wikiSave = { title: 'Prices', body: '' }
    server.answers.wikiApplyChange = { id: 'w1' }
    await store.saveWikiPage('Prices', 'New', 'fact', 'h1')
    await store.saveWikiPage('Prices', 'New', null, null)
    await store.applyWikiChange('w1')
    await store.refuseWikiChange('w2')
    expect(sent()).toEqual([
      ['wikiSave', { title: 'Prices', body: 'New', kind: 'fact', expectedHash: 'h1' }],
      ['wikiSave', { title: 'Prices', body: 'New' }],
      ['wikiApplyChange', { id: 'w1' }],
      ['wikiRefuseChange', { id: 'w2' }],
    ])
  })

  test('what the wiki is made from, its pages and its review', async () => {
    server.calls = []
    server.answers.wikiKeepMessage = 2
    await store.addWikiNote('Closed on Mondays', '')
    await store.addWikiNote('Closed on Mondays', 'Hours')
    await store.addWikiLink('https://example.com')
    await store.addWikiFile('a.txt', 'AA')
    await store.ingestAgain('s1')
    expect(await store.keepInWiki('m1')).toBe('2')
    await store.removeWikiPage('Prices')
    await store.restoreWikiPage(3)
    await store.saveWikiSchema('One page for each client')
    await store.undoWikiChange('w1')
    await store.redoWikiChange('w1')
    await store.runWikiReview()
    await store.dismissFinding('f1')
    expect(sent()).toEqual([
      ['wikiAddNote', { text: 'Closed on Mondays' }],
      ['wikiAddNote', { text: 'Closed on Mondays', title: 'Hours' }],
      ['wikiAddLink', { url: 'https://example.com' }],
      ['wikiAddFile', { name: 'a.txt', data: 'AA' }],
      ['wikiIngestAgain', { id: 's1' }],
      ['wikiKeepMessage', { messageId: 'm1' }],
      ['wikiRemove', { title: 'Prices' }],
      ['wikiRestore', { id: 3 }],
      ['wikiSaveSchema', { text: 'One page for each client' }],
      ['wikiUndoChange', { id: 'w1' }],
      ['wikiRedoChange', { id: 'w1' }],
      ['wikiRunReview', {}],
      ['wikiDismissFinding', { id: 'f1' }],
    ])
  })

  test('my name, taking someone out, and leaving', async () => {
    server.calls = []
    await store.setMyName('Mia', 'Sales')
    await store.removePerson('p')
    await store.leave()
    expect(sent()).toEqual([['setMyName', { name: 'Mia', about: 'Sales' }], ['removePerson', { id: 'p' }], ['leave', {}]])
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

  test('of a conversation that went while there was no line go with it, even when they cannot be read again', async () => {
    const others = line.call
    line.call = (method, params) => {
      if (method === 'agentMemories') throw new Error('no answer')
      return others(method, params)
    }
    store.conversations = [...store.conversations, new Conversation({ id: 'closed', kind: 'channel', name: 'closed' })]
    await store.reload()
    await settled()
    expect([shown(), shelf.editing]).toEqual([['m1'], null])
  })

  test('of a conversation this person lost do not come back with a read from before', async () => {
    const others = line.call
    const bring: ((list: Json) => void)[] = []
    line.call = (method, params) => (method === 'agentMemories' ? new Promise((done) => bring.push(done)) : others(method, params))
    void shelf.load()
    await news({ type: 'conversation_removed', id: 'closed' })
    await settled()
    bring[0]!({ memories, more: false })
    await settled()
    expect(shown()).toEqual(['m1'])
    bring[1]!({ memories: [memory('m1', 'c')], more: false })
    await settled()
    expect([shown(), bring.length]).toEqual([['m1'], 2])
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
