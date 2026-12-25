import { expect, test, vi } from 'vitest'
import { resolveTarget } from '../Workflows'
import { Agent, Conversation, Snapshot } from '../Models'
import { Event } from '../Wire'
import { RoutineClock } from '../RoutineClock'
import { Offline } from '../../app/Offline'
import { Store } from '../../app/Store'
import type { Server } from '../../app/Servers'

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
vi.mock('../../app/Notifications', () => ({ Notifications: { token: async () => null } }))
vi.mock('../../app/Offline', () => ({
  eraseOffline: () => {},
  Offline: class {
    pending = []
    chatPins() {
      return new Set<string>()
    }
    saveChatPins() {}
    favorites() { return [] }
    saveFavorites() {}
    muted() {
      return []
    }
    recent() {
      return null
    }
    cache() {}
    reset() {}
  },
}))
vi.mock('../Link', () => ({
  Link: class {
    call = call
    static Failure = { Refused: class {}, SignedOut: class {} }
  },
}))

test('chat pins are saved before display and do not change notification settings', () => {
  const store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  const save = vi.spyOn(store.offline, 'saveChatPins')
  store.toggleChatPin('direct')
  store.toggleChatPin('channel')
  expect(save).toHaveBeenLastCalledWith(new Set(['direct', 'channel']))
  store.toggleChatPin('direct')
  expect(store.chatPins).toEqual(new Set(['channel']))
  save.mockImplementationOnce(() => { throw new Error('disk full') })
  store.toggleChatPin('channel')
  expect(store.chatPins).toEqual(new Set(['channel']))
  expect(store.problem).toBeTruthy()
  expect(store.muted).toEqual([])
})

test('favorites keep IDs only, newest first, and failed writes preserve the selection', () => {
  const store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  store.toggleFavorite('one', 'a')
  store.toggleFavorite('two', 'b')
  expect(store.favorites).toEqual([['two', 'b'], ['one', 'a']])
  expect(store.isFavorite('two', 'a')).toBe(false)
  store.toggleFavorite('two', 'b')
  vi.spyOn(store.offline, 'saveFavorites').mockImplementationOnce(() => { throw Error() })
  store.toggleFavorite('one', 'a')
  expect(store.favorites).toEqual([['one', 'a']])
})

test('an unknown, ambiguous or stale recipient cannot fall back to a team channel', () => {
  const agent = new Agent({ id: 'a', name: 'Vera', handle: 'vera' })
  const channel = new Conversation({ id: 'c', kind: 'channel', name: 'geral' })
  for (const text of ['@Vrea teste', ' @ teste', '@estranho: algo']) {
    expect(resolveTarget(text, '#c', [agent], [channel]).kind).toBe('invalid')
  }
  expect(resolveTarget('@vera', null, [agent, agent], [channel]).kind).toBe('invalid')
  expect(resolveTarget('oi', '@removed', [agent], [channel]).kind).toBe('invalid')
  expect(resolveTarget('oi', '@a', [agent], [channel])).toEqual({ kind: 'agent', agent })
  expect(resolveTarget('@VERA, oi', '#c', [agent], [channel])).toEqual({ kind: 'agent', agent })
})

test('reopening an old thread keeps the cursor at 101, with no holes or duplicates after reconnect', async () => {
  const store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  const rows = Array.from({ length: 200 }, (_, i) => ({ id: 'm' + (i + 1), conversationId: 'c', at: i + 1 }))
  const snapshot = Snapshot.decode({
    conversations: [{ id: 'c', kind: 'channel' }],
    since: { c: 101 },
    messages: [rows[0], ...rows.slice(100), { id: 'reply', conversationId: 'c', threadId: 'm1', at: 201 }],
    you: 'me',
    inbox: { documents: [{ doc: { id: 'd', version: 2, name: 'proposta' } }] },
  })
  let pages = 0
  call.mockImplementation(async (method, p) => {
    if (method === 'snapshot') return snapshot
    if (method === 'olderMessages') {
      pages++
      expect(p.before).toBe(101)
      return { messages: rows.slice(0, 100), since: 0 }
    }
    return null
  })
  await store.reload()
  expect(store.waitingCount).toBe(1)
  expect(store.timeline('c')).toHaveLength(101)
  expect(await store.loadOlder('c')).toBe(true)
  expect(store.timeline('c').map((m) => m.id)).toEqual(rows.map((m) => m.id))
  await store.reload()
  expect(store.timeline('c').map((m) => m.id)).toEqual(rows.map((m) => m.id))
  expect(store.thread('m1').map((m) => m.id)).toEqual(['reply'])
  expect(pages).toBe(1)
  expect(store.wholeHistory.has('c')).toBe(true)
})

test('a local schedule previews three future runs, or only the next single run', () => {
  const now = new Date(2026, 11, 12, 9, 0)
  const dates = RoutineClock.upcoming(new Set([6]), 540, false, now)
  expect(dates.map((date) => date.getDate())).toEqual([19, 26, 2])
  expect(RoutineClock.upcoming(new Set([6]), 541, true, now)).toEqual([new Date(2026, 11, 12, 9, 1)])
})

test('a snapshot that fails is asked for again at the next beat, also with one from before', async () => {
  const store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  const inside = store as unknown as { handle(i: unknown): Promise<void>; link: { viewing(): Promise<boolean> } }
  const handle = (kind: 'hello' | 'ping') => inside.handle({ kind })
  const said = (id: string) => Snapshot.decode({ conversations: [{ id: 'c', kind: 'channel' }], messages: [{ id, conversationId: 'c', at: 1 }], you: 'me' })
  inside.link.viewing = async () => true
  call.mockImplementation(async () => said('before'))
  await handle('hello')
  expect(store.phase).toBe('live')

  // The line opened again and its snapshot didn't come: what is on screen is from before.
  call.mockImplementation(async () => { throw new Error('timeout') })
  await handle('hello')
  expect(store.phase).toBe('offline')
  call.mockImplementation(async () => said('meanwhile'))
  await handle('ping')
  expect(store.phase).toBe('live')
  expect(store.messages.has('meanwhile')).toBe(true)
})

test('one snapshot at a time: a line coming back takes the one on its way, a refresh asks after it', async () => {
  const store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  const inside = store as unknown as { handle(i: unknown): Promise<void>; link: { viewing(): Promise<boolean> } }
  inside.link.viewing = async () => true
  const asked: { bring(id: string): void; fail(): void }[] = []
  call.mockReset()
  call.mockImplementation((method: string) => method !== 'snapshot' ? Promise.resolve(null) : new Promise((resolve, reject) => asked.push({
    bring: (id) => resolve(Snapshot.decode({ conversations: [{ id: 'c', kind: 'channel' }], messages: [{ id, conversationId: 'c', at: 1 }], you: 'me' })),
    fail: () => reject(new Error('replaced')),
  })))
  await inside.handle({ kind: 'down' })
  expect(store.phase).toBe('offline')

  // Back to the app without a line, and the server's beat right after.
  store.resume()
  const beat = inside.handle({ kind: 'ping' })
  await vi.waitFor(() => expect(asked).toHaveLength(1))
  asked[0]!.bring('one')
  await beat
  expect(store.phase).toBe('live')
  expect(asked).toHaveLength(1)

  // The next one is a new one, also after a failure.
  const failed = store.reload()
  await vi.waitFor(() => expect(asked).toHaveLength(2))
  asked[1]!.fail()
  await failed
  expect(store.phase).toBe('offline')
  const again = store.reload()
  await vi.waitFor(() => expect(asked).toHaveLength(3))
  asked[2]!.bring('two')
  await again
  expect(store.phase).toBe('live')
  expect(store.messages.has('two')).toBe(true)

  // A refresh while one is on its way: that one may be from before, so another after it.
  await inside.handle({ kind: 'down' })
  store.resume()
  const refresh = store.reload()
  await vi.waitFor(() => expect(asked).toHaveLength(4))
  asked[3]!.bring('three')
  await vi.waitFor(() => expect(asked).toHaveLength(5))
  asked[4]!.bring('four')
  await refresh
  expect(store.messages.has('four')).toBe(true)

  // A line opens as the one asked without it gives up: it asks its own.
  await inside.handle({ kind: 'down' })
  store.resume()
  await vi.waitFor(() => expect(asked).toHaveLength(6))
  const hello = inside.handle({ kind: 'hello' })
  asked[5]!.fail()
  await vi.waitFor(() => expect(asked).toHaveLength(7))
  asked[6]!.bring('five')
  await hello
  expect(store.phase).toBe('live')

  // And takes it when it comes.
  await inside.handle({ kind: 'down' })
  store.resume()
  await vi.waitFor(() => expect(asked).toHaveLength(8))
  const joined = inside.handle({ kind: 'hello' })
  asked[7]!.bring('six')
  await joined
  expect(store.phase).toBe('live')
  expect(asked).toHaveLength(8)
})

test('what the server answers comes from the cache, and then from each snapshot', async () => {
  const answering = (...methods: string[]) => Snapshot.decode({ postgres: { methods } })
  vi.spyOn(Offline.prototype, 'recent').mockReturnValueOnce(answering('cached'))
  const store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  expect(store.serves('cached')).toBe(true)
  expect(store.serves('fresh')).toBe(false)

  call.mockReset()
  call.mockImplementation(async (method: string) => (method === 'snapshot' ? answering('fresh') : null))
  await store.reload()
  expect(store.serves('fresh')).toBe(true)
  expect(store.serves('cached')).toBe(false)
})

test('the open invites and the rights to them are read again when the server says so, and only live', async () => {
  call.mockReset()
  call.mockImplementation(async (method: string) => (method === 'snapshot' ? Snapshot.decode({ you: 'p1', people: [{ id: 'p1', name: 'Ana', role: 'owner' }] }) : null))
  const store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  const hears = (type: string, more: object = {}) => (store as unknown as { apply(e: unknown): void }).apply(Event.decode({ type, ...more }))
  expect(store.loaded).toBe(false)
  await store.reload()
  expect(store.loaded).toBe(true)
  const { invitesRevision, people } = store
  hears('invites')
  expect(store.invitesRevision).toBe(invitesRevision + 1)
  // The same people again: a permission changed, by a role.
  hears('people', { people: [{ id: 'p1', name: 'Ana', role: 'owner' }] })
  expect(store.people).not.toBe(people)
  await store.reload()
  expect(store.invitesRevision).toBe(invitesRevision + 2)
  store.phase = 'signedOut'
  expect(store.loaded).toBe(false)
})
