import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { type Connection, Connections } from '../../core/Connections'
import { InviteDesk } from '../../core/InviteDesk'
import { InviteDraft, InviteRights } from '../../core/Invites'
import { Conversation, type DecodableLike, type JSON as Json, Routine, WikiPage, WikiVersion, decodeWith } from '../../core/Models'
import { Incoming } from '../../core/Wire'
import { MemoryShelf } from '../../core/AgentMemories'
import { SourcesShelf } from '../../core/RoutineSources'
import { SignInDesk } from '../../core/SignInDesk'
import { askedState } from '../../core/Questions'
import type { Look } from '../../core/Preferences'
import { ImportDesk } from '../../core/AgentTransfer'
import type { Server } from '../Servers'
import { Store } from '../Store'

/**
 * The replies, the proposals, the inbox and the invites between the Store and the server: what goes up (each call and its
 * parameters) and what the news that comes down changes. The Link is the only thing invented.
 */
const { erased, line, Refused, Timeout } = vi.hoisted(() => ({
  erased: [] as string[],
  line: { call: (_method: string, _params: unknown): unknown => null, hear: (_: unknown): unknown => null },
  Refused: class {
    constructor(readonly why: string, readonly code: string | null = null) {}
  },
  Timeout: class {},
}))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string, ...with_: unknown[]) => [x, ...with_].join('|'), L10n: { isEnglish: false } }))
vi.mock('../Notifications', () => ({ Notifications: { liveServer: null, token: async () => null, watchToken: () => () => {}, leave: async () => {} } }))
vi.mock('../Offline', () => ({
  eraseOffline: (id: string) => erased.push(id),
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
    static Failure = { Refused, SignedOut: class {}, Offline: class {}, Timeout }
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

let server: { agents: Json; replies: Json; inbox: Json; methods: string[] | undefined; calls: [string, unknown][]; role?: string; settings: Record<string, Json>; postgres: Record<string, Json>; snapshot: Record<string, Json>; answers: Record<string, Json> }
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
    agents: [{ id: 'a', name: 'Ana' }],
    replies: [],
    inbox: inbox('q1'),
    methods: ['agentReplies', 'cancelAgentReply', 'cancelQuestion', 'continueAgentReply', 'inbox', 'retryAgentReply'],
    calls: [],
    snapshot: {},
    answers: {},
    settings: { workspaceName: 'Me', theme: 'light', language: 'pt', paused: false, workspacePicture: 'data:image/png;base64,CC' },
    postgres: {},
  }
  line.call = (method, params) => {
    server.calls.push([method, params])
    if (method === 'snapshot') {
      return {
        you: 'me',
        people: [{ id: 'me', name: 'Me', ...(server.role && { role: server.role }) }],
        agents: server.agents,
        conversations: [{ id: 'c', kind: 'channel', name: 'team', members: ['a'] }],
        inbox: server.inbox,
        settings: { ...server.settings },
        postgres: { ...server.postgres, ...(server.methods && { methods: server.methods }), agents: { service: 'available', manage: false } },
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

describe('another go at a run, when its routine is changed, turned off or deleted', () => {
  const ended = (more: Record<string, Json> = {}): Json => [
    reply('r2', 'failed', { reason: 'timeout', ...more }), reply('r1', 'done', { truncated: true, agentId: 'b', ...more }),
  ]
  const offered = (): string[] => store.replyAttempts('c', null).map((r) => r.id)

  test('goes at once from the conversation on screen, with nobody asking for it', async () => {
    server.replies = ended()
    store.opened('c')
    await settled()
    expect(offered()).toEqual(['r2', 'r1'])
    const open = store.replyAttempts('c', null)[0]!

    server.replies = ended({ attemptUnavailable: true })
    await news({ type: 'routines_changed' })
    await settled()
    expect(offered()).toEqual([])
    expect(store.replyOver('c', null)?.id).toBe('r2')
    // The sheet that was already open says so too.
    expect(store.attemptGone(open)).toBe(true)
    expect(asked('retryAgentReply')).toEqual([])
    expect(asked('continueAgentReply')).toEqual([])
  })

  test('stays when the change was to another routine, and nothing is read for a conversation that is not on screen', async () => {
    server.replies = ended()
    await news({ type: 'routines_changed' })
    await settled()
    expect(asked('agentReplies')).toEqual([])
    store.opened('c')
    await settled()
    await news({ type: 'routines_changed' })
    await settled()
    expect(asked('agentReplies')).toHaveLength(2)
    expect(offered()).toEqual(['r2', 'r1'])
  })

  test('goes also when the news comes while the replies are being read, in whatever order the answers come', async () => {
    const answers = held('agentReplies')
    store.opened('c')
    await settled()
    await news({ type: 'routines_changed' })
    await settled()
    expect(answers).toHaveLength(2)
    answers[1]!(ended({ attemptUnavailable: true }))
    await settled()
    answers[0]!(ended())
    await settled()
    expect(offered()).toEqual([])
    expect(store.replyOver('c', null)?.id).toBe('r2')
  })

  test('goes also when the news comes while the whole state is on its way', async () => {
    server.replies = ended()
    store.opened('c')
    await settled()
    const answers = held('snapshot')
    void store.reload()
    await settled()
    server.replies = ended({ attemptUnavailable: true })
    await news({ type: 'routines_changed' })
    await settled()
    answers[0]!({ you: 'me', postgres: { methods: server.methods!, agents: { service: 'available' } }, conversations: [{ id: 'c', kind: 'channel', name: 'team', members: ['a'] }] })
    await settled()
    expect(offered()).toEqual([])
  })
})

describe("a routine's run that found nothing new", () => {
  const request = (more: Record<string, Json> = {}): Json => ({ id: 'm1', conversationId: 'c', author: { kind: 'routine', id: 'daily' }, text: 'Any news?', at: 1, ...more })

  test('marks its request as soon as the server says so, and no other', async () => {
    const before = store.revision
    await news({ type: 'message', message: request() })
    await news({ type: 'message', message: request({ id: 'm2', at: 2 }) })
    expect(store.messageById('m1')?.noNews).toBe(false)
    await vi.waitFor(() => expect(store.revision).toBeGreaterThan(before))
    const seen = store.revision
    await news({ type: 'message_changed', message: request({ noNews: true }) })
    // The screen redraws with it, as with any change to a message.
    await vi.waitFor(() => expect(store.revision).toBeGreaterThan(seen))
    expect(store.timeline('c').map((m) => [m.id, m.noNews, m.text])).toEqual([['m1', true, 'Any news?'], ['m2', false, 'Any news?']])
  })

  test('comes marked with the whole state, also one from before the run ended', async () => {
    server.snapshot = { messages: [request({ noNews: true })] }
    await store.reload()
    expect(store.messageById('m1')?.noNews).toBe(true)

    server.snapshot = {}
    const answers = held('snapshot')
    void store.reload()
    await settled()
    await news({ type: 'message_changed', message: request({ noNews: true }) })
    answers[0]!({ you: 'me', conversations: [{ id: 'c', kind: 'channel', name: 'team' }], messages: [request()] })
    await settled()
    expect(store.messageById('m1')?.noNews).toBe(true)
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

  test('leaves the screen with its message, before the server is asked again', async () => {
    await told(writing())
    // The messages redraw the screens at most ten times a second: this one takes the turn of the next.
    await news({ type: 'message', message: { id: 'm3', conversationId: 'c', author: { kind: 'human', id: 'me' }, text: 'Hurry', at: 2 } })
    const others = line.call
    line.call = (method, params) => (method === 'agentReplies' ? new Promise(() => {}) : others(method, params))
    const screens: string[][] = []
    const stop = store.subscribe(() => { screens.push(going()) })
    await answer('Good morning')
    await settled()
    stop()
    expect(screens[0]).toEqual([])
  })

  test('shows the words a read brings, in its row and on the screens', async () => {
    await told(writing('Good'))
    await settled()
    const live = store.live(store.goingReplies('c', null)[0]!)
    const shown: string[] = []
    let screens = 0
    const stops = [live.subscribe(() => { shown.push(live.text) }), store.subscribe(() => { screens++ })]
    server.replies = [writing('Good morning'), reply('r2', 'pending')]
    store.opened('c')
    await settled()
    for (const stop of stops) stop()
    expect(shown).toEqual(['Good morning'])
    expect(screens).toBeGreaterThan(0)
    expect(going()).toEqual(['r2', 'r1'])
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

test('a conversation silenced shows as one only while the server sends notices to silence', async () => {
  store.muted = ['c']
  expect(store.silenced('c')).toBe(false)
  server.methods = [...server.methods!, 'setPush']
  await store.reload()
  expect([store.silenced('c'), store.silenced('other')]).toEqual([true, false])
  expect(store.muted).toEqual(['c'])
})

describe('the inbox, when a read fails or a time is over', () => {
  /** What the server sends, with this long left for each question. */
  const timed = (left: Record<string, number>): Json => ({
    approvals: [],
    questions: Object.entries(left).map(([id, ms]) => ({ ...(question(id) as object), deadlineAt: 5_000_000 + ms })),
    refreshInMs: Math.min(...Object.values(left)),
  })
  const after = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms)
  const reads = (): number => asked('inbox').length

  beforeEach(() => { vi.useFakeTimers() })
  afterEach(() => {
    store.close()
    vi.useRealTimers()
  })

  test('a question dismissed leaves, also with the reads that follow failing, and they are tried again', async () => {
    const serves = refusing('inbox')
    const dismissing = store.dismissQuestion(store.asked[0]!)
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'done')] })
    await dismissing
    await after(0)
    expect([waiting(), reads()]).toEqual([[], 1])
    await after(1_999)
    expect(reads()).toBe(1)
    await after(1)
    expect(reads()).toBe(2)
    await after(3_999)
    expect(reads()).toBe(2)
    serves()
    server.inbox = inbox('q2')
    await after(1)
    expect([waiting(), reads()]).toEqual([['q2'], 3])
    await after(600_000)
    expect(reads()).toBe(3)
  })

  test('a read from before it was dismissed does not bring it back', async () => {
    const answers = held('inbox')
    await news({ type: 'inbox' })
    await store.dismissQuestion(store.asked[0]!)
    answers[0]!(inbox('q1', 'q2'))
    await after(0)
    expect(waiting()).toEqual(['q2'])
  })

  test('one the server refuses to dismiss stays', async () => {
    refusing('cancelQuestion')
    await expect(store.dismissQuestion(store.asked[0]!)).rejects.toMatchObject({ why: 'not now' })
    expect(waiting()).toEqual(['q1'])
  })

  test('two taps dismiss once, each question on its own, and both hear how it ended', async () => {
    await news({ type: 'inbox', inbox: inbox('q1', 'q2') })
    const [q1, q2] = ['q1', 'q2'].map((id) => store.asked.find((q) => q.id === id)!)
    const answers = held('cancelQuestion')
    const taps = [store.dismissQuestion(q1!), store.dismissQuestion(q1!), store.dismissQuestion(q2!)]
    expect(asked('cancelQuestion')).toEqual([{ messageId: 'q1' }, { messageId: 'q2' }])
    answers[1]!(null)
    await taps[2]
    expect(waiting()).toEqual(['q1'])
    void store.dismissQuestion(q1!)
    expect(asked('cancelQuestion')).toHaveLength(2)
    answers[0]!(null)
    await Promise.all(taps)
    expect(waiting()).toEqual([])
  })

  test('nothing is tried while the line is out, and the next one brings the whole state', async () => {
    refusing('inbox')
    await news({ type: 'inbox' })
    await after(0)
    expect(reads()).toBe(1)
    await line.hear({ kind: 'down' })
    await after(600_000)
    expect(reads()).toBe(1)
    server.inbox = inbox('q5')
    await line.hear({ kind: 'hello', client: 'y' })
    await after(600_000)
    expect([waiting(), reads()]).toEqual([['q5'], 1])
  })

  test('a question whose time is over leaves by itself, whatever the phone’s date says', async () => {
    await news({ type: 'inbox', inbox: timed({ q1: 5_000, q2: 60_000 }) })
    const redraws = vi.fn()
    store.subscribe(redraws)
    vi.setSystemTime(Date.now() + 999_999_999)
    await after(4_999)
    expect(waiting().sort()).toEqual(['q1', 'q2'])
    expect(redraws).not.toHaveBeenCalled()
    server.inbox = timed({ q2: 55_000 })
    await after(2)
    expect([waiting(), reads()]).toEqual([['q2'], 1])
    expect(redraws).toHaveBeenCalled()
  })

  test('it leaves without the line too, and as the app comes back from a sleep', async () => {
    await news({ type: 'inbox', inbox: timed({ q1: 5_000, q2: 60_000, q3: 900_000 }) })
    await line.hear({ kind: 'down' })
    await after(5_001)
    expect(waiting().sort()).toEqual(['q2', 'q3'])
    refusing('snapshot')
    store.pause()
    vi.setSystemTime(Date.now() + 120_000)
    store.resume()
    expect(waiting()).toEqual(['q3'])
    await after(0)
    expect([waiting(), reads()]).toEqual([['q3'], 0])
  })

  test.each([['signing out', () => line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })], ['leaving this Tucano', () => store.stop()]])(
    'after %s, nothing that was waiting for its turn goes', async (_what, leave) => {
      await news({ type: 'inbox', inbox: timed({ q1: 5_000 }) })
      refusing('inbox')
      await news({ type: 'inbox' })
      await after(0)
      expect([reads(), vi.getTimerCount()]).toEqual([1, 1])
      await leave()
      expect(vi.getTimerCount()).toBe(0)
      await after(600_000)
      expect(reads()).toBe(1)
    })

  test('a read that fails after signing out leaves nothing to try in the next session', async () => {
    const answers = held('inbox')
    await news({ type: 'inbox' })
    await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })
    server.inbox = inbox('new')
    await line.hear({ kind: 'hello', client: 'y' })
    answers[0]!('not an inbox')
    await after(600_000)
    expect([waiting(), reads()]).toEqual([['new'], 1])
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
    await store.addWikiNote('Closed on Mondays', '')
    await store.addWikiNote('Closed on Mondays', 'Hours')
    await store.addWikiLink('https://example.com')
    await store.addWikiFile('a.txt', 'AA')
    await store.ingestAgain('s1')
    await store.wikiDesk.remove(WikiPage.decode({ title: 'Prices', hash: 'h1' }))
    await store.wikiDesk.restore('Prices', WikiVersion.decode({ id: 3, at: 1 }), WikiPage.decode({ title: 'Prices', hash: 'h2' }))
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
      ['wikiRemove', { title: 'Prices', expectedHash: 'h1' }],
      ['wikiRestore', { id: 3, expectedHash: 'h2' }],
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
    server = { ...server, role, methods, answers: { ...server.answers, connections: list('c1') }, calls: [] }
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
    server.answers.connections = list('c1', 'c2')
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
    server.answers.connections = null
    await news({ type: 'connections' })
    await settled()
    expect(ids()).toEqual(['c1'])
    expect(store.connectionsUnread).toBe(true)
    server.answers.connections = list('c2')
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

  /** The line falls (or `failure`) before the answer to one method; what the server has by then is `has` (undefined: the line stays down). */
  const lost = (name: string, has?: Json, failure: unknown = new Error('the line fell')): void => {
    const others = line.call
    line.call = (method, params) => {
      if (method === 'connections' && has === undefined) throw new Error('no line')
      const answer = others(method, params)
      if (method !== name) return answer
      server.answers.connections = has ?? null
      throw failure
    }
  }
  const one = (more: Record<string, Json>): Json => ({ connections: [row('c1', more)], callback: '', signedIn: [] })
  const DOUBT = 'A resposta do servidor não chegou, e não deu para saber se deu certo. Veja como está o conector antes de tentar de novo.'
  const NOT_KNOWN = 'Não sei se o serviço foi conectado. Confira a lista antes de tentar de novo.'
  const actions: { name: string; act: () => Promise<boolean>; done: Json; undone?: Json; failed: string }[] = [
    { name: 'checkConnection', act: () => store.checkConnection(found('c1')), done: one({ checkedAt: 2 }), undone: list(), failed: 'Não consegui conferir.' },
    { name: 'renameConnection', act: () => store.renameConnection(found('c1'), ' New '), done: one({ name: 'New' }), undone: list(), failed: 'Não consegui mudar o nome.' },
    { name: 'removeConnection', act: () => store.removeConnection(found('c1')), done: list(), failed: 'Não consegui remover.' },
    { name: 'setConnectionAccess', act: () => store.setConnectionAccess(found('c1'), 'a', 'write'), done: one({ access: [{ agentId: 'a', level: 'write' }] }), undone: list(), failed: 'Não consegui mudar o acesso.' },
  ]
  test.each(actions)('$name, with its answer lost, is told by what the server has', async ({ name, act, done, undone, failed }) => {
    const others = line.call
    await as('admin')
    lost(name, done)
    expect(await act()).toBe(true)
    expect(store.problem).toBeNull()
    expect(store.connections).toEqual(Connections.decode(done))

    // The service is gone: there is nothing left to change.
    if (undone !== undefined) {
      line.call = others
      await as('admin')
      lost(name, undone)
      expect(await act()).toBe(false)
      expect(store.problem).toContain(failed)
      expect(store.connections).toEqual(Connections.decode(undone))
    }

    // As it was before, the server may still be at it; and with no way to read it, nobody knows. Neither is a no.
    for (const has of [one({}), undefined]) {
      line.call = others
      await as('admin')
      store.problem = null
      lost(name, has)
      expect(await act()).toBe(false)
      expect(store.problem).toBe(DOUBT)
      expect(ids()).toEqual(['c1'])
      expect(store.changingConnection('c1')).toBe(false)
    }

    // The server's own no is said as one, and asks nothing more.
    line.call = others
    await as('admin')
    const answers = held(name)
    const no = act()
    answers[0]!.fail('Not that.')
    expect(await no).toBe(false)
    expect(store.problem).toContain('Not that.')
    expect(asked('connections')).toHaveLength(1)
  })

  test('a service whose answer was lost is connected if it is new there, and else nobody knows', async () => {
    const others = line.call
    const typed = { url: 'https://x.example/mcp', name: 'X', auth: 'none' }
    await as('admin')
    lost('connectService', list('c1', 'c2'))
    expect(await store.connect({ kind: 'address' }, typed)).toEqual({ kind: 'connected' })
    expect(ids()).toEqual(['c1', 'c2'])
    for (const has of [list('c1'), undefined]) {
      line.call = others
      await as('admin')
      lost('connectService', has)
      await expect(store.connect({ kind: 'address' }, typed)).rejects.toMatchObject({ why: NOT_KNOWN })
      expect(store.changingConnection('')).toBe(false)
    }
  })

  test('a service that takes too long to connect is looked for in the list, as when the line falls', async () => {
    const others = line.call
    const typed = { url: 'https://x.example/mcp', name: 'X', auth: 'none' }
    await as('admin')
    lost('connectService', list('c1', 'c2'), new Timeout())
    expect(await store.connect({ kind: 'address' }, typed)).toEqual({ kind: 'connected' })
    expect(ids()).toEqual(['c1', 'c2'])
    line.call = others
    await as('admin')
    lost('connectService', list('c1'), new Timeout())
    await expect(store.connect({ kind: 'address' }, typed)).rejects.toMatchObject({ why: NOT_KNOWN })

    const again = { kind: 'again', connection: found('c1'), entry: null } as const
    line.call = others
    await as('admin')
    lost('reconnectService', one({ checkedAt: 2 }), new Timeout())
    expect(await store.connect(again, {})).toEqual({ kind: 'connected' })
    expect(found('c1').checkedAt).toBe(2)
    line.call = others
    await as('admin')
    lost('reconnectService', one({}), new Timeout())
    await expect(store.connect(again, {})).rejects.toMatchObject({ why: NOT_KNOWN })
  })

  test('with its answer lost, a change is held until it is known, and says nothing to who lost the right meanwhile', async () => {
    await as('admin')
    lost('removeConnection', list())
    const reads = held('connections')
    const removed = store.removeConnection(found('c1'))
    await settled()
    expect(store.changingConnection('c1')).toBe(true)
    expect(await store.removeConnection(found('c1'))).toBe(false)
    await people('member')
    reads[0]!.bring(list('c1'))
    expect(await removed).toBe(false)
    expect([store.connections, store.problem, store.notice]).toEqual([null, null, null])
  })

  test('with its answer lost and the list refused, a change says nothing: whoever asked no longer manages them', async () => {
    await as('admin')
    lost('renameConnection', list('c1'))
    const reads = held('connections')
    const renamed = store.renameConnection(found('c1'), 'New')
    await settled()
    reads[0]!.fail('Not yours.')
    expect(await renamed).toBe(false)
    expect([store.connections, store.problem]).toEqual([null, null])
  })

  test('of two reads at once, the older never takes the place of the newer', async () => {
    await as('admin')
    lost('removeConnection', list())
    const reads = held('connections')
    void store.readConnections()
    const removed = store.removeConnection(found('c1'))
    await settled()
    reads[1]!.bring(list())
    expect(await removed).toBe(true)
    reads[0]!.bring(list('c1'))
    await settled()
    expect(ids()).toEqual([])
  })

  test('the same link delivered twice at once is finished once, and the first no stays the reason', async () => {
    await as('admin')
    const back = { origin: 'http://localhost', code: 'c', state: 's' }
    const ends = held('GET connectors/callback')
    const first = store.finishSignIn(back)
    expect(await store.finishSignIn(back)).toEqual({ kind: 'inDoubt' })
    expect(store.problem).toBeNull()
    expect(ends).toHaveLength(1)
    ends[0]!.bring({ kind: 'refused', why: 'It said no.' })
    await first
    const again = store.finishSignIn(back)
    ends[1]!.bring({ kind: 'refused', why: 'Unknown or used.' })
    await again
    expect(store.problem).toBe('It said no.')
    expect(store.refusedSignIn).toEqual({ state: 's', why: 'It said no.' })
  })

  test('how a sign-in ended is not for who managed them meanwhile and lost the right', async () => {
    await as('member')
    const ends = held('GET connectors/callback')
    // The app was just opened by the link: it doesn't know yet that this person manages them.
    const end = store.finishSignIn({ origin: 'http://localhost', code: 'c', state: 's' })
    await people('admin')
    await settled()
    await people('member')
    ends[0]!.bring({ kind: 'connected', name: 'Linear' })
    expect(await end).toEqual({ kind: 'connected', name: 'Linear' })
    expect([store.notice, store.problem]).toEqual([null, null])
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
    server = { ...server, role, methods, answers: { aiSettings: all('s1'), myAiAccounts: [account('m1')] }, calls: [] }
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
    server.answers.aiSettings = all('s1', 's2')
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
    server.answers.aiSettings = all('s1', 's2')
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

  /** Each call of `method` waits for the test: `bring` answers with what the server has by then. */
  const held = (method: string): { bring: () => void }[] => {
    const calls: { bring: () => void }[] = []
    const others = line.call
    line.call = (name, params) => (name === method ? new Promise((resolve) => calls.push({ bring: () => resolve(others(name, params)) })) : others(name, params))
    return calls
  }

  test('two decided at once each say how they ended, whichever read comes first', async () => {
    const [p1, p2] = store.proposals()
    const [decisions, reads] = [held('decideApproval'), held('agentReplies')]
    const [first, second] = [store.decideProposal(p1!, true), store.decideProposal(p2!, false)]
    decisions[0]!.bring()
    await settled()
    decisions[1]!.bring()
    await settled()
    // The read of the first went out before the second was decided: it says nothing here.
    for (let i = 0; i < reads.length; i++) {
      reads[i]!.bring()
      await settled()
    }
    expect(await first).toMatchObject({ id: 'p1', status: 'done' })
    expect(await second).toMatchObject({ id: 'p2', status: 'refused' })
    expect(waits()).toEqual([])
    expect([store.notice, store.problem]).toEqual([null, null])
  })

  test('many decided at once are all read back', async () => {
    const names = Array.from({ length: 24 }, (_, i) => `p${i}`)
    let list = names.map((id) => proposing(id))
    // One after another, and each read takes as long as two decisions: all but the last ones are overtaken.
    let turn = Promise.resolve()
    const read = line.call
    line.call = async (method, params) => {
      const answer = read(method, params)
      if (method === 'agentReplies') for (let i = 0; i < 2; i++) await settled()
      return answer
    }
    decide = async ({ id }) => {
      turn = turn.then(settled)
      await turn
      list = list.map((r) => ((r as { id: string }).id === `r${id}` ? proposing(id, 'done') : r))
      server.replies = list
      return null
    }
    await news({ type: 'agent_replies', conversationId: 'c', replies: list })
    const ended = await Promise.all(store.proposals().map((r) => store.decideProposal(r, true)))
    expect(ended.map((p) => (p === 'unconfirmed' || p === null ? p : p.status))).toEqual(names.map(() => 'done'))
  })

  test('news from before a decision, come after it, is not how it ended', async () => {
    const [p1] = store.proposals()
    const reads = held('agentReplies')
    const going = store.decideProposal(p1!, true)
    await settled()
    await news({ type: 'agent_replies', conversationId: 'c', replies: [proposing('p2'), proposing('p1')] })
    reads[0]!.bring()
    await settled()
    reads[1]?.bring()
    expect(await going).toMatchObject({ id: 'p1', status: 'done' })
  })

  test('a server that never says how it ended is asked a few times, and no more', async () => {
    const [p1] = store.proposals()
    decide = () => null
    server.calls = []
    expect(await store.decideProposal(p1!, true)).toBe('unconfirmed')
    expect(asked('agentReplies')).toHaveLength(3)
  })

  describe('whose end could not be read', () => {
    const back = async (): Promise<void> => {
      await line.hear({ kind: 'hello', client: 'y' })
      await settled()
    }
    /** The server takes it, and the line falls before its answer. */
    const cutOff = async (status: string): Promise<unknown> => {
      const [p1] = store.proposals()
      decide = async () => {
        server.replies = [proposing('p2'), proposing('p1', status)]
        await line.hear({ kind: 'down' })
        throw new Error('the line fell')
      }
      // The opening of a conversation with nothing else waiting names it no more.
      const others = line.call
      line.call = (method, params) => {
        const answer = others(method, params)
        return method === 'snapshot' ? { ...(answer as object), postgres: { methods: server.methods!, agents: { service: 'available' } } } : answer
      }
      return store.decideProposal(p1!, status !== 'refused')
    }

    test('is told once the line is back, and only once', async () => {
      store.writeOver('p1', { text: 'Mine' })
      expect(await cutOff('done')).toBe('unconfirmed')
      expect(store.notice).toBeNull()
      await back()
      expect(store.notice).toBe('Guardado. Você pode mudar ou apagar na página Memória.')
      expect(store.wordsOver('p1')).toBeNull()
      store.notice = null
      await store.reload()
      await settled()
      expect(store.notice).toBeNull()
    })

    test('and that ended badly is told as a problem', async () => {
      await cutOff('failed')
      await back()
      expect(store.notice).toBeNull()
      expect(store.problem).toMatch(/^Nada foi guardado: este agente já guarda/)
    })

    test('still waiting says nothing yet, and says how it ends', async () => {
      const [p1] = store.proposals()
      decide = () => { throw new Error('the line fell') }
      await expect(store.decideProposal(p1!, true)).rejects.toMatchObject({ offline: true })
      await news({ type: 'agent_replies', conversationId: 'c', replies: [proposing('p2'), proposing('p1')] })
      expect(store.notice).toBeNull()
      await news({ type: 'agent_replies', conversationId: 'c', replies: [proposing('p2'), proposing('p1', 'done')] })
      expect(store.notice).toBe('Guardado. Você pode mudar ou apagar na página Memória.')
    })

    test('decided again, says how it ended and not that it was decided already', async () => {
      const [p1] = store.proposals()
      decide = () => { throw new Error('the line fell') }
      await expect(store.decideProposal(p1!, true)).rejects.toMatchObject({ offline: true })
      decide = () => {
        server.replies = [proposing('p2'), proposing('p1', 'done')]
        throw new Refused('That proposal was already decided.')
      }
      expect(await store.decideProposal(p1!, true)).toMatchObject({ id: 'p1', status: 'done' })
      expect(store.notice).toBeNull()
    })

    test('is still told when the next decision, which brought it, says its own', async () => {
      const [p1, p2] = store.proposals()
      const others = line.call
      decide = () => {
        server.replies = [proposing('p2'), proposing('p1', 'done')]
        throw new Error('the line fell')
      }
      line.call = (method, params) => {
        if (method === 'agentReplies') throw new Error('the line fell')
        return others(method, params)
      }
      expect(await store.decideProposal(p1!, true)).toBe('unconfirmed')
      line.call = others
      decide = () => {
        server.replies = [proposing('p2', 'refused'), proposing('p1', 'done')]
        return null
      }
      expect(await store.decideProposal(p2!, false)).toMatchObject({ status: 'refused' })
      const lost = store.notice
      expect(lost).toMatch(/^Guardado/)
      store.tell('Recusado.', true) // as the card does
      expect(store.notice).toBe(`${lost} Recusado.`)
    })

    test('is told to nobody else', async () => {
      await cutOff('done')
      await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })
      await back()
      store.opened('c')
      await settled()
      expect([store.notice, store.problem]).toEqual([null, null])
    })
  })

  test('is found and decided with the AI service out', async () => {
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      if (method !== 'snapshot') return answer
      const { postgres, ...opening } = answer as { postgres: Record<string, Json> }
      return { ...opening, postgres: { ...postgres, agents: { service: 'unavailable', manage: false } } }
    }
    await live()
    expect(waits()).toEqual(['p1', 'p2'])
    expect(await store.decideProposal(store.proposals()[0]!, true)).toMatchObject({ id: 'p1', status: 'done' })
    // It comes back: what waited goes on waiting.
    await news({ type: 'agent_access', access: { service: 'available', manage: false } })
    await settled()
    expect(waits()).toEqual(['p2'])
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

describe('a message kept in the wiki', () => {
  const said = (more: Record<string, Json> = {}): Promise<void> =>
    news({ type: 'message', message: { id: 'm2', conversationId: 'c', author: { kind: 'person', id: 'me' }, text: 'We open at nine', at: 2, ...more } })

  test('is offered only where the server takes it', async () => {
    await said()
    expect(store.keepsInWiki(store.messageById('m2')!)).toBe(false)
    server.methods = [...server.methods!, 'wikiKeepMessage']
    await store.reload()
    await said()
    expect(store.keepsInWiki(store.messageById('m2')!)).toBe(true)
    await news({ type: 'conversation', conversation: { id: 'c', kind: 'channel', name: 'team', members: ['a'], people: [{ id: 'me', since: 1 }] } })
    expect(store.keepsInWiki(store.messageById('m2')!)).toBe(false)
  })

  test('goes once for two quick taps, and says it was kept', async () => {
    await said()
    const others = line.call
    line.call = (method, params) => (others(method, params), method === 'wikiKeepMessage' ? 0 : null)
    const m = store.messageById('m2')!
    expect(await Promise.all([store.keepInWiki(m), store.keepInWiki(m)])).toEqual([true, false])
    expect(asked('wikiKeepMessage')).toEqual([{ messageId: 'm2' }])
    expect(store.notice).toBe('Mensagem guardada na wiki')
  })

  test('that the server refuses says why, and not that it was kept', async () => {
    await said()
    line.call = () => { throw new Refused('Not yours.') }
    await expect(store.keepInWiki(store.messageById('m2')!)).rejects.toThrow('Not yours.')
    expect(store.notice).toBeNull()
  })

  test('says nothing to who signed out meanwhile', async () => {
    await said()
    let answer = (): void => {}
    line.call = () => new Promise((resolve) => { answer = () => resolve(0) })
    const going = store.keepInWiki(store.messageById('m2')!)
    store.phase = 'signedOut'
    answer()
    await going
    expect(store.notice).toBeNull()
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

/** The answers of one method, each given when the test says; `null` refuses. */
function writing(method: string): ((accepted: boolean) => Promise<void>)[] {
  const answers: ((accepted: boolean) => Promise<void>)[] = []
  const others = line.call
  line.call = (name, params) => {
    const answer = others(name, params)
    if (name !== method) return answer
    return new Promise((done, fail) => answers.push(async (accepted) => {
      if (accepted) done(null)
      else fail(new Refused('no'))
      await settled()
    }))
  }
  return answers
}

/** For a look picked where how dark this phone is doesn't matter. */
const darkness = (): void => {}

describe('the preferences', () => {
  /** A person's own settings, as the server sends them: without the installation's. */
  const told = (more: Record<string, Json>): Promise<void> => news({ type: 'settings', settings: { workspaceName: 'Me', theme: 'light', language: 'pt', ...more } })

  test('go up each by its own method, with nothing of the others', async () => {
    await store.setLook('dark', darkness)
    await store.setLanguage('en')
    await store.setPaused(true)
    await store.setMyPicture('data:image/jpeg;base64,AA')
    await store.setMyPicture(null)
    expect(server.calls.filter(([name]) => /^(set|pause|update)/.test(name))).toEqual([
      ['setMyTheme', { theme: 'dark' }],
      ['setMyLanguage', { language: 'en' }],
      ['pauseAgents', { paused: true }],
      ['setMyPicture', { picture: 'data:image/jpeg;base64,AA' }],
      ['setMyPicture', { picture: null }],
    ])
    expect([store.theme, store.language, store.paused]).toEqual(['dark', 'en', true])
    expect(store.problem).toBeNull()
  })

  test('changed on another device show here, and keep the ones that did not come', async () => {
    await told({ theme: 'dark', language: 'en' })
    expect([store.theme, store.language]).toEqual(['dark', 'en'])
    expect(store.settings.raw.workspacePicture).toBe('data:image/png;base64,CC')
    await news({ type: 'agents_paused', paused: true })
    expect(store.paused).toBe(true)
    await told({ theme: 'system' })
    expect([store.theme, store.paused]).toEqual(['system', true])
  })

  test('refused go back to what was there, and say so', async () => {
    const answers = writing('setMyTheme')
    void store.setLook('dark', darkness)
    expect(store.theme).toBe('dark')
    await answers[0]!(false)
    expect(store.theme).toBe('light')
    expect(store.problem).toContain('no')
  })

  test('picked twice in a row end in the last one, one write at a time', async () => {
    const answers = writing('setMyTheme')
    void store.setLook('dark', darkness)
    void store.setLook('system', darkness)
    expect(asked('setMyTheme')).toEqual([{ theme: 'dark' }])
    await told({ theme: 'dark' })
    await answers[0]!(true)
    expect(asked('setMyTheme')).toEqual([{ theme: 'dark' }, { theme: 'system' }])
    expect(store.theme).toBe('system')
    await answers[1]!(false)
    expect(store.theme).toBe('dark')
  })

  test('one refused leaves the other on its way', async () => {
    const themes = writing('setMyTheme')
    const languages = writing('setMyLanguage')
    void store.setLook('dark', darkness)
    void store.setLanguage('en')
    await languages[0]!(false)
    expect([store.theme, store.language]).toEqual(['dark', 'pt'])
    await themes[0]!(true)
    expect(store.theme).toBe('dark')
  })

  test('accepted while an older state was on its way stay', async () => {
    let bring = (): void => {}
    const others = line.call
    line.call = (name, params) => {
      const answer = others(name, params)
      return name === 'snapshot' ? new Promise((done) => { bring = () => done(answer) }) : answer
    }
    const reading = store.reload()
    await settled()
    const picking = store.setLook('dark', darkness)
    await told({ theme: 'dark' })
    server.settings.theme = 'dark'
    bring()
    await reading
    await settled()
    bring()
    await picking
    expect(store.theme).toBe('dark')
  })

  test('the app speaks the language the server confirmed, not the one being asked for', async () => {
    const answers = writing('setMyLanguage')
    void store.setLanguage('en')
    expect([store.language, store.settings.raw.language]).toEqual(['en', 'pt'])
    await answers[0]!(true)
    expect(store.settings.raw.language).toBe('en')
  })

  test('overtaken by another device end in the last one the server says', async () => {
    const answers = writing('setMyTheme')
    void store.setLook('dark', darkness)
    await told({ theme: 'system' })
    await answers[0]!(true)
    expect(store.theme).toBe('system')
  })

  test('overtaken by a change that only a new state brings end in that one', async () => {
    const answers = writing('setMyTheme')
    const picking = store.setLook('dark', darkness)
    server.settings.theme = 'system' // changed elsewhere after this one landed, while the line was down
    await store.reload()
    await answers[0]!(true)
    await picking
    expect(store.theme).toBe('system')
  })

  test('paused, here or elsewhere, nobody shows at work', async () => {
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'running')] })
    const going = (): string[] => store.goingReplies('c', null).map((r) => r.id)
    expect(going()).toEqual(['r1'])
    await news({ type: 'agents_paused', paused: true })
    expect(going()).toEqual([])
    await news({ type: 'agents_paused', paused: false })
    expect(going()).toEqual(['r1'])
    await store.setPaused(true)
    expect(going()).toEqual([])
  })

  test('the owner and the admins look after the installation, and a member does not', async () => {
    const as = (role: string): Promise<void> => news({ type: 'people', people: [{ id: 'me', name: 'Me', role }], former: [] })
    const admins: boolean[] = []
    for (const role of ['owner', 'admin', 'member']) {
      await as(role)
      admins.push(store.isAdmin)
    }
    expect(admins).toEqual([true, true, false])
  })

  test('leave the screen with the access, and an answer from before changes nothing', async () => {
    server.postgres = { firstSetup: { later: false }, arrival: { agentIds: ['a'], byId: 'p' } }
    await store.reload()
    expect([store.firstSetup, store.arrival]).not.toContain(null)
    const answers = writing('setMyTheme')
    void store.setLook('dark', darkness)
    erased.length = 0
    await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })
    expect(erased).toEqual(['s'])
    expect([store.theme, store.language, store.settings.workspaceName, store.arrival, store.firstSetup]).toEqual(['system', null, '', null, null])
    await answers[0]!(false)
    expect([store.theme, store.problem]).toEqual(['system', null])
  })

  test('a name goes without the about when only it changed', async () => {
    await store.setMyName('Mia')
    await store.setMyName('Mia', '')
    expect(asked('setMyName')).toEqual([{ name: 'Mia' }, { name: 'Mia', about: '' }])
  })

  test('a picture put on or taken off, by anyone, shows', async () => {
    await news({ type: 'person_picture', id: 'me', picture: 'data:image/png;base64,AA' })
    expect(store.me?.picture).toBe('data:image/png;base64,AA')
    await news({ type: 'person_picture', id: 'me', picture: null })
    expect(store.me?.picture).toBeNull()
  })
})

const REFUSED = 'Não consegui salvar a configuração.'
const UNSURE = 'A resposta do servidor não chegou, e não deu para saber se a configuração foi salva. Confira quando a conexão voltar.'
const PROFILE_UNSURE = 'A resposta do servidor não chegou, e não deu para saber se o perfil foi salvo. Confira quando a conexão voltar.'

describe('a change whose answer never came', () => {
  let taken: boolean
  let reaches: boolean
  let me: Record<string, Json>

  const lacking = { firstSetup: { later: false }, arrival: { agentIds: ['a'], byId: 'p' } }

  beforeEach(async () => {
    server.agents = []
    server.postgres = { ...lacking }
    taken = true
    reaches = true
    me = { id: 'me', name: 'Me', about: '', picture: null }
    const others = line.call
    line.call = (name, params) => {
      if (name === 'snapshot') {
        if (!reaches) throw new Error('no line')
        return { ...(others(name, params) as object), people: [me] }
      }
      const answer = others(name, params)
      const sent = params as Record<string, Json>
      if (name === 'pauseAgents') {
        if (taken && sent.paused === true) server.settings.paused = true
        else if (taken) delete server.settings.paused
      } else if (name === 'setMyLanguage') {
        if (taken) server.settings.language = sent.language!
      } else if (name === 'setMyName' || name === 'setMyPicture') {
        if (taken) me = { ...me, ...sent }
      } else if (name === 'putOffFirstSetup') {
        if (taken) server.postgres = { ...server.postgres, firstSetup: { later: sent.later! } }
      } else if (name === 'endArrival') {
        if (taken) server.postgres = { firstSetup: server.postgres.firstSetup! }
      } else return answer
      throw new Error('the line went')
    }
    await store.reload()
  })

  test('that the server has when it is read again says nothing', async () => {
    await store.setPaused(true)
    await store.setLanguage('en')
    await store.setMyName('Ana', 'Sales')
    await store.setMyPicture('data:x')
    expect([store.paused, store.language, store.me?.name, store.me?.about, store.me?.picture]).toEqual([true, 'en', 'Ana', 'Sales', 'data:x'])
    await store.tellAbout('Ana', 'Support')
    await store.setMyPicture(null)
    await store.setPaused(false)
    expect([store.paused, store.me?.about, store.me?.picture, store.problem]).toEqual([false, 'Support', null, null])
  })

  test('is not said refused while nobody knows, and what the server has shows once it is read', async () => {
    reaches = false
    await store.setPaused(true)
    expect([store.paused, store.problem]).toEqual([true, UNSURE])
    await expect(store.setMyName('Ana')).rejects.toMatchObject({ why: PROFILE_UNSURE, offline: true })
    await expect(store.setMyPicture('data:x')).rejects.toMatchObject({ why: PROFILE_UNSURE })
    await store.tellAbout('Ana', 'Sales')
    expect(store.problem).toBe(PROFILE_UNSURE)
    reaches = true
    await store.reload()
    expect([store.paused, store.me?.name, store.me?.about, store.me?.picture]).toEqual([true, 'Ana', 'Sales', 'data:x'])
  })

  test('that the server never took goes back once it is read', async () => {
    taken = false
    await store.setPaused(true)
    expect([store.paused, store.problem]).toEqual([false, UNSURE])
    await expect(store.setMyName('Ana')).rejects.toMatchObject({ why: PROFILE_UNSURE })
    // The same as it was before, with no state read since: it proves nothing.
    reaches = false
    await expect(store.setMyName('Me')).rejects.toMatchObject({ why: PROFILE_UNSURE })
  })

  test('of a step of the opening is told as any other: only when nobody knows', async () => {
    await store.leftStep('firstAgent', true)
    await store.leftStep('team')
    expect([store.firstSetup, store.arrival, store.problem]).toEqual([{ agentId: null, later: true }, null, null])

    for (const [step, later] of [['firstAgent', true], ['team', false]] as const) {
      server.postgres = { ...lacking }
      reaches = true
      await store.reload()
      store.problem = null
      reaches = false
      await store.leftStep(step, later)
      expect(store.problem).toBe(UNSURE)
      // The line is back: what the server took shows.
      reaches = true
      await store.reload()
      expect(step === 'team' ? store.arrival : store.firstSetup).toEqual(step === 'team' ? null : { agentId: null, later: true })

      server.postgres = { ...lacking }
      taken = false
      await store.reload()
      store.problem = null
      await store.leftStep(step, later)
      expect([store.problem, store.firstSetup, store.arrival]).toEqual([UNSURE, { agentId: null, later: false }, { agentIds: ['a'], byId: 'p' }])
      taken = true
    }
  })

  test.each([['firstAgent', true, 'putOffFirstSetup'], ['team', false, 'endArrival']] as const)('of the step %s, refused, says why, and says nothing to who comes next', async (step, later, method) => {
    const others = line.call
    let end = (_: unknown): void => {}
    line.call = (name, params) => (name === method ? new Promise((_, fail) => { end = fail }) : others(name, params))
    const refused = store.leftStep(step, later)
    end(new Refused('Agora não.'))
    await refused
    expect(store.problem).toBe(`${REFUSED} Agora não.`)

    store.problem = null
    const left = store.leftStep(step, later)
    await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })
    end(new Error('the line went'))
    await left
    expect([store.problem, store.firstSetup, store.arrival]).toEqual([null, null, null])
  })

  test('says nothing of who was here to who comes next', async () => {
    const others = line.call
    let lose = (): void => {}
    line.call = (name, params) => (name === 'setMyName' || name === 'pauseAgents' ? new Promise((_, fail) => { const before = lose; lose = () => { before(); fail(new Error('the line went')) } }) : others(name, params))
    const telling = store.tellAbout('Ana', 'Sales')
    const pausing = store.setPaused(true)
    await settled()
    await line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null })
    lose()
    await Promise.all([telling, pausing])
    expect([store.problem, store.paused]).toEqual([null, false])
  })

  test('refused by the server is still a refusal', async () => {
    const others = line.call
    line.call = (name, params) => { if (name === 'setMyName') throw new Refused('Nome repetido.'); return others(name, params) }
    await expect(store.setMyName('Ana')).rejects.toMatchObject({ why: 'Nome repetido.', offline: false })
    await store.tellAbout('Ana', 'Sales')
    expect(store.problem).toBe('Não consegui salvar o que você faz. Nome repetido.')
  })
})

describe('the pause, for who is not an administrator', () => {
  const alone = { id: 'd', kind: 'dm', name: 'a', members: [] }
  beforeEach(async () => {
    const others = line.call
    line.call = (name, params) => {
      const answer = others(name, params)
      if (name !== 'snapshot') return answer
      return { ...(answer as object), people: [{ id: 'me', name: 'Me', role: 'member' }], conversations: [{ id: 'c', kind: 'channel', name: 'team', members: ['a'] }, alone, { id: 'p', kind: 'dm', name: 'Bia', members: [] }] }
    }
    await store.reload()
  })
  const said = (): boolean[] => [store.paused, ...['d', 'c', 'p'].map((id) => store.pausedOver(id, null))]

  test('shows as it opens and as it changes, and goes with it', async () => {
    expect([store.isAdmin, ...said()]).toEqual([false, false, false, false, false])
    await news({ type: 'agents_paused', paused: true })
    expect(said()).toEqual([true, true, false, false])
    await news({ type: 'agent_replies', conversationId: 'c', replies: [reply('r1', 'cancelled')] })
    expect(said()).toEqual([true, true, true, false])
    await news({ type: 'agents_paused', paused: false })
    expect(said()).toEqual([false, false, false, false])
    server.settings.paused = true
    await store.reload()
    expect(said()).toEqual([true, true, false, false])
    delete server.settings.paused
    await store.reload()
    expect(said()).toEqual([false, false, false, false])
  })

  test('is why no agent answers only while an AI service is here', async () => {
    await news({ type: 'agent_access', access: { service: 'available', manage: false } })
    expect(store.saysPaused).toBe(false)
    await news({ type: 'agents_paused', paused: true })
    expect(store.saysPaused).toBe(true)
    await news({ type: 'agent_access', access: { service: 'unavailable', manage: false } })
    expect(store.saysPaused).toBe(false)
    await news({ type: 'agent_access', access: { service: 'available', manage: false } })
    expect(store.saysPaused).toBe(true)
    await news({ type: 'agents_paused', paused: false })
    expect(store.saysPaused).toBe(false)
  })
})

interface LookCase { name: string; theme: string; black: boolean; steps: string[]; look: string; blackAfter: boolean; sent: string[]; refused: boolean; unsure?: boolean }
// The same table runs on the iPhone's Core (PreferencesTests.swift).
const LOOKS: LookCase[] = JSON.parse(readFileSync(join(import.meta.dirname, '../../../../look-cases.json'), 'utf8'))

describe('the look, picked while something else happens', () => {
  test.each(LOOKS)('$name', async (look) => {
    server.settings.theme = look.theme
    await store.reload()
    let black = look.black
    let answer = (_no?: Error | InstanceType<typeof Refused>): void => {}
    let bring: (() => void) | null = null
    let held = false
    let down = false
    const others = line.call
    line.call = (name, params) => {
      if (name === 'snapshot' && down) throw new Error('no line')
      const known = others(name, params)
      if (name === 'setMyTheme') return new Promise((done, fail) => { answer = (no) => (no === undefined ? done(null) : fail(no)) })
      if (name !== 'snapshot' || !held) return known
      held = false
      return new Promise((done) => { bring = () => done(known) })
    }
    const take = (): void => { server.settings.theme = (asked('setMyTheme').at(-1) as { theme: string }).theme }
    const steps: Record<string, (what: string) => unknown> = {
      pick: (what) => void store.setLook(what as Look, (dark) => { black = dark }),
      take,
      answer: () => answer(),
      accept: () => { take(); answer() },
      refuse: () => answer(new Refused('no')),
      lose: () => answer(new Error('the line went')),
      elsewhere: (theme) => { server.settings.theme = theme },
      told: () => news({ type: 'settings', settings: { workspaceName: 'Me', theme: server.settings.theme!, language: 'pt' } }),
      reload: () => store.reload(),
      ask: () => { held = true; void store.reload() },
      bring: () => bring?.(),
      down: () => { down = true },
      up: () => { down = false; return store.reload() },
      shows: (what) => expect(store.look(black)).toBe(what),
      leave: () => line.hear({ kind: 'notify', title: '', body: 'signed-out', conversationId: null }),
    }
    for (const step of look.steps) {
      const [name, what] = step.split(' ')
      await steps[name!]!(what ?? '')
      if (name === 'pick') expect(store.look(black)).toBe(what)
      await settled()
    }
    expect({ look: store.look(black), black, sent: asked('setMyTheme').map((p) => (p as { theme: string }).theme), refused: store.problem?.startsWith(REFUSED) ?? false, unsure: store.problem === UNSURE })
      .toEqual({ look: look.look, black: look.blackAfter, sent: look.sent, refused: look.refused, unsure: look.unsure ?? false })
    // Nothing is left on its way: what the server says next is what shows.
    if (!look.steps.includes('leave')) {
      await steps.elsewhere!('light')
      await steps.told!('')
      expect(store.look(black)).toBe('light')
    }
  })
})

describe('the first opening', () => {
  test('comes from the server, for the owner and for who was invited', async () => {
    expect([store.firstSetup, store.arrival]).toEqual([null, null])
    server.postgres = { firstSetup: { later: false }, arrival: { agentIds: ['a'], byId: 'p' } }
    await store.reload()
    expect(store.firstSetup).toEqual({ agentId: null, later: false })
    expect(store.arrival).toEqual({ agentIds: ['a'], byId: 'p' })
  })

  test('is put off, and closed, by its own methods', async () => {
    await store.putOffFirstSetup()
    await store.endArrival()
    expect(asked('putOffFirstSetup')).toEqual([{ later: true }])
    expect(asked('endArrival')).toEqual([{}])
  })

  test('tells the server of each step left, and of no agent put off once there is one', async () => {
    server.agents = []
    server.postgres = { firstSetup: { later: false }, arrival: { agentIds: [], byId: 'p' } }
    await store.reload()
    await store.leftStep('deal')
    await store.leftStep('firstAgent')
    expect([asked('putOffFirstSetup'), asked('endArrival')]).toEqual([[], []])
    await store.leftStep('firstAgent', true)
    await store.leftStep('team')
    expect([asked('putOffFirstSetup'), asked('endArrival')]).toEqual([[{ later: true }], [{}]])

    // Made on the owner's other phone, while this one was asking.
    expect(store.lacksFirstAgent).toBe(true)
    await news({ type: 'agent', agent: { id: 'b', name: 'Bia' } })
    expect(store.lacksFirstAgent).toBe(false)
    await store.leftStep('firstAgent', true)
    expect(asked('putOffFirstSetup')).toHaveLength(1)
  })

  test('that could not be put off says so, and goes on', async () => {
    const answers = writing('putOffFirstSetup')
    const putting = store.putOffFirstSetup()
    await answers[0]!(false)
    await expect(putting).resolves.toBeUndefined()
    expect(store.problem).toContain('no')
  })

  test('asks for the first agent as the first, and any other as any other', async () => {
    const others = line.call
    line.call = (name, params) => (others(name, params), name === 'createAgent' ? { id: 'a', name: 'Ana' } : others(name, params))
    const { newAgent } = await import('../../core/AgentForm')
    await store.createAgent({ ...newAgent, name: 'Ana' }, false, true)
    await store.createAgent({ ...newAgent, name: 'Bia' }, false)
    expect(asked('createAgent').map((p) => (p as { first?: boolean }).first)).toEqual([true, undefined])
  })

  test.each([
    ['taken', null, true],
    ['taken, though a channel was not', { method: 'setChannelMembers', lost: false }, true],
    ['whose answer never came', { method: 'updateAgent', lost: true }, true],
    ['refused', { method: 'updateAgent', lost: false }, false],
  ])('the change of an agent may be saved, or surely is not: one %s', async (_, fails, saved) => {
    const { agentFields } = await import('../../core/AgentForm')
    const others = line.call
    line.call = (name, params) => {
      if (name === fails?.method) throw fails.lost ? new Error('the line fell') : new Refused('no')
      return others(name, params)
    }
    const a = store.agent('a')!
    const was = agentFields(a, store.conversations)
    const mayBeSaved = vi.fn()
    const saving = store.updateAgent(a, was, { ...was, role: 'Meu', channels: new Set() }, mayBeSaved)
    await (fails === null ? saving : expect(saving).rejects.toMatchObject({ offline: fails.lost }))
    expect(mayBeSaved).toHaveBeenCalledTimes(saved ? 1 : 0)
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

describe('what the routine on screen can look up', () => {
  const sources = (): unknown[] => asked('routineSources')
  let answer: () => Json | Promise<Json>
  let shelf: SourcesShelf
  let hide: () => void

  beforeEach(async () => {
    answer = () => ({ kinds: ['wiki'] })
    server.methods = [...server.methods!, 'routineSources']
    const others = line.call
    line.call = (method, params) => {
      const other = others(method, params)
      return method === 'routineSources' ? answer() : other
    }
    await store.reload()
    server.calls = []
    shelf = new SourcesShelf(store, Routine.decode({ id: 'weekly', agentId: 'a', conversationId: 'c', scope: 'channel' }))
    hide = store.showsSources(shelf)
    await settled()
  })

  test('is read as it opens, by the method and the id the server takes', () => {
    expect(sources()).toEqual([{ id: 'weekly' }])
    expect(shelf.sources?.kinds).toEqual(['wiki'])
  })

  test.each(['routines_changed', 'connections', 'docs', 'skills_changed'])('is read again when the server says %s', async (type) => {
    await news({ type })
    await settled()
    expect(sources()).toHaveLength(2)
  })

  test('is not asked of a server that lists nothing, though it answers whatever else', async () => {
    expect(store.servesSources).toBe(true)
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      if (method !== 'snapshot') return answer
      const { postgres: _, ...older } = answer as Record<string, Json>
      return older
    }
    server.calls = []
    await store.reload()
    await settled()
    expect([store.serves('routineSources'), store.servesSources]).toEqual([false, false])
    expect(sources()).toEqual([])
  })

  test('is read again when the line comes back', async () => {
    await store.reload()
    await settled()
    expect(sources()).toHaveLength(2)
  })

  test('stays through what changes nothing of who reads its channel, and goes with a change of it', async () => {
    const c = { id: 'c', kind: 'channel', name: 'team', members: ['a'] }
    await news({ type: 'conversation', conversation: { ...c, unread: 4 } })
    await settled()
    expect(sources()).toHaveLength(1)
    answer = () => new Promise<Json>(() => {})
    await news({ type: 'conversation', conversation: { ...c, members: ['a', 'other'] } })
    expect([shelf.sources, shelf.failed]).toEqual([null, false])
    expect(sources()).toHaveLength(2)
  })

  test('goes when this phone is signed out, and an answer still on its way brings nothing', async () => {
    let late: (json: Json) => void = () => {}
    answer = () => new Promise<Json>((resolve) => { late = resolve })
    await news({ type: 'routines_changed' })
    expect(shelf.sources?.kinds).toEqual(['wiki'])
    await line.hear({ kind: 'notify', body: 'signed-out' })
    expect(store.phase).toBe('signedOut')
    expect(shelf.sources).toBeNull()
    late({ kinds: ['documents'] })
    await settled()
    expect([shelf.sources, shelf.failed]).toEqual([null, false])
  })

  test('goes by the routine as it is read again: whose it is, its agent and its channel', async () => {
    server.methods = [...server.methods!, 'listRoutines']
    const others = line.call
    line.call = (method, params) => {
      const other = others(method, params)
      return method === 'listRoutines' ? [{ id: 'weekly', agentId: 'b', conversationId: 'd', scope: 'me' }] : other
    }
    await store.reload()
    expect(shelf.shared).toBe(true)
    await news({ type: 'routines_changed' })
    await settled()
    expect(shelf.shared).toBe(false)
    const before = sources().length
    await news({ type: 'conversation_removed', id: 'c' })
    await news({ type: 'agent', agent: { id: 'a', name: 'Ana Lia' } })
    expect(sources()).toHaveLength(before)
    await news({ type: 'conversation_removed', id: 'd' })
    expect([shelf.sources, sources().length]).toEqual([null, before + 1])
  })

  test('is left alone once its screen is gone', async () => {
    hide()
    await news({ type: 'routines_changed' })
    await settled()
    expect(sources()).toHaveLength(1)
  })
})

describe('agents in a file', () => {
  const allowed = async (manage: boolean, methods: string[]): Promise<boolean[]> => {
    server.methods = methods
    const { call } = line
    line.call = async (method, params) => {
      const answer = await call(method, params)
      return method === 'snapshot' ? { ...(answer as object), postgres: { methods, agents: { service: 'available', manage } } } : answer
    }
    await store.reload()
    line.call = call
    return [store.exportsAgents, store.importsAgents]
  }

  test('go out and come in for who manages agents, on a server that answers it', async () => {
    const all = ['exportAgents', 'previewAgentFile', 'importAgentFile']
    expect(await allowed(true, all)).toEqual([true, true])
    expect(await allowed(false, all)).toEqual([false, false])
    expect(await allowed(true, ['exportAgents', 'previewAgentFile'])).toEqual([true, false])
    await allowed(true, all)
    await news({ type: 'agent_access', access: { service: 'available', manage: false } })
    expect([store.exportsAgents, store.importsAgents]).toEqual([false, false])
  })

  test("an import whose answer never came looks for them in the team, and the server's no is a no", async () => {
    const base = line.call
    const file = { size: 2, bytes: async () => new TextEncoder().encode('{}') }
    let lost: Error | InstanceType<typeof Refused> = new Refused('nome repetido')
    let team: Json[] = [{ id: 'a', name: 'Ana' }]
    line.call = async (method, params) => {
      if (method === 'previewAgentFile') return { agents: [{ effort: 'low', handle: 'faro', instructions: '', look: {}, name: 'Faro', role: '', skills: [] }], left: [], skills: [] }
      if (method === 'importAgentFile') throw lost
      const answer = await base(method, params)
      return method === 'snapshot' ? { ...(answer as object), agents: team } : answer
    }
    const desk = new ImportDesk(store)
    await desk.pick(file)
    await expect(desk.confirm()).rejects.toMatchObject({ why: 'nome repetido', offline: false })
    expect(desk.unsure).toBe(false)
    lost = new Error('timeout')
    await desk.confirm()
    expect([desk.unsure, desk.done]).toEqual([true, null])
    team = [...team, { id: 'n1', name: 'Faro', handle: 'faro' }]
    await store.reload()
    desk.look()
    expect(desk.done).toEqual([{ id: 'n1', name: 'Faro' }])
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

  test('are read again when the server only says that they changed, after each snapshot and after a pause', async () => {
    expect([store.managesComputers, store.computers.allows('a')]).toEqual([true, true])
    said = () => view()
    await news({ type: 'agent_computers' })
    await settled()
    expect(store.computers.allows('a')).toBe(false)
    const before = asked('agentComputers').length
    await store.reload()
    await settled()
    expect(asked('agentComputers')).toHaveLength(before + 1)
    await news({ type: 'agents_paused', paused: true })
    await settled()
    expect(asked('agentComputers')).toHaveLength(before + 2)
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

describe('the areas a server may not have', () => {
  const areas = ['memory', 'routines', 'skills', 'wiki'] as const
  const there = (): string[] => areas.filter((area) => store.has(area))
  const routine: Json = { id: 'r', agentId: 'a', conversationId: 'c', name: 'Weekly', enabled: true, nextAt: 5 }

  beforeEach(async () => {
    server.snapshot = { routines: [routine] }
    server.answers = { listRoutines: [routine], wikiSearch: [{ title: 'Home', snippet: 'hi' }] }
    server.methods = ['addMemory', 'listRoutines', 'saveSkill', 'wiki', 'wikiSearch', 'pauseAgents']
    await store.reload()
    await settled()
  })

  test('are there while it answers them', async () => {
    expect(there()).toEqual([...areas])
    expect(store.upcomingRoutines.map((r) => r.id)).toEqual(['r'])
    expect((await store.wikiSearch('h')).map((hit) => hit.title)).toEqual(['Home'])
  })

  test('go from the screen already open when the list changes, and nothing leads to them or asks for them', async () => {
    server.methods = ['agentReplies']
    await store.reload()
    await settled()
    server.calls = []
    expect([there(), store.serves('pauseAgents'), store.upcomingRoutines]).toEqual([[], false, []])
    expect([await store.wikiSearch('h'), asked('wikiSearch')]).toEqual([[], []])
  })

  test('are all there on a Tucano that lists nothing, without what only PostgreSQL has', async () => {
    const others = line.call
    line.call = (method, params) => {
      const answer = others(method, params)
      if (method !== 'snapshot') return answer
      const { postgres: _, ...older } = answer as Record<string, Json>
      return older
    }
    await store.reload()
    await settled()
    expect([there(), store.upcomingRoutines.length]).toEqual([[...areas], 1])
    expect([store.serves('wikiSearch', 'postMessage'), store.serves('pauseAgents'), store.serves('setMyLanguage')]).toEqual([true, false, false])
  })
})
