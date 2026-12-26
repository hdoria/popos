import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { FileLeave } from '../../core/AgentFiles'
import { type DecodableLike, type JSON as Json, decodeWith } from '../../core/Models'
import { Incoming } from '../../core/Wire'
import type { MediaDraft, PendingSend } from '../Offline'
import type { Server } from '../Servers'
import { Store } from '../Store'

/** A message with files on its way out: what goes up, once or again, and what stops it. The Link is the only thing invented. */
const { line, Refused, Offline, Gone } = vi.hoisted(() => ({
  line: {
    call: (_method: string, _params: unknown): unknown => null,
    hear: (_: unknown): unknown => null,
    quiet: 0,
    there: true,
    reconnect: (): void => {},
  },
  Refused: class {
    constructor(readonly why: string) {}
  },
  Offline: class {},
  Gone: class {},
}))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
vi.mock('../../core/L', async (original) => ({ ...(await original<object>()), delay: async () => {} }))
vi.mock('../Notifications', () => ({ Notifications: { liveServer: null, token: async () => null, watchToken: () => () => {} } }))
vi.mock('../Offline', () => ({
  eraseOffline: () => {},
  Offline: class {
    pending: PendingSend[] = []
    chatPins = () => new Set<string>()
    favorites = () => []
    muted = () => []
    recent = () => null
    cache() {}
    reset() {
      this.pending = []
    }
    enqueue(conversation: string, thread: string | null, text: string, media: MediaDraft, leave: FileLeave | null = null) {
      this.pending.push({ id: `send-${this.pending.length + 1}`, conversation, thread, text, ...media, ...(leave && { leave }), created: 1, state: 'queued' })
    }
    setState(item: PendingSend, state: PendingSend['state']) {
      item.state = state
    }
    discard(item: PendingSend) {
      this.pending = this.pending.filter((p) => p !== item)
    }
  },
}))
vi.mock('../../core/Link', () => ({
  Link: class {
    static Failure = { Refused, SignedOut: class {}, Offline, Gone }
    static stale = (away: number, quiet: number) => away > 5 || quiet > 25
    quiet = () => line.quiet
    reconnect = () => line.reconnect()
    incoming = (hear: (i: unknown) => unknown) => {
      line.hear = hear
      return () => {}
    }
    viewing = async () => line.there
    stop() {}
    async call(method: string, a?: unknown, b?: DecodableLike<unknown>) {
      const typed = typeof a === 'function' || typeof (a as { decode?: unknown } | undefined)?.decode === 'function'
      const type = typed ? (a as DecodableLike<unknown>) : b
      const answer = (await line.call(method, typed ? {} : (a ?? {}))) as Json
      return type === undefined ? answer : decodeWith(answer, type)
    }
  },
}))

const PDF = { name: 'a.pdf', mime: '', data: Buffer.from('%PDF-1.4').toString('base64'), size: 8, thumbnail: null }
const NOTES = { ...PDF, name: 'a.txt', data: Buffer.from('only notes, no more').toString('base64') }
const media = { images: [], docs: [PDF] }
const files = [{ name: 'a.pdf', data: PDF.data }]
const leave: FileLeave = { any: false, to: ['lia'] }

let agents: Json[]
let conversations: Json[]
let postgres: Record<string, Json>
let role: string
let computers: Json
let computing: Json
let answer: () => Json
let sent: Json[]
let store: Store

const settled = (): Promise<void> => new Promise((done) => setTimeout(done))
const news = async (event: Json): Promise<void> => {
  await line.hear(Incoming.parse('message', JSON.stringify({ event })))
}
beforeEach(async () => {
  agents = [{ id: 'lia', name: 'Lia', handle: 'lia' }, { id: 'bob', name: 'Bob', handle: 'bob' }]
  conversations = [{ id: 'c', kind: 'channel', name: 'team', members: ['lia'] }, { id: 'd', kind: 'dm', name: 'lia' }]
  postgres = { methods: ['agentsWithComputer', 'agentComputers'], agents: { service: 'available' } }
  role = 'member'
  computers = null
  computing = []
  answer = () => null
  sent = []
  line.quiet = 0
  line.there = true
  line.reconnect = vi.fn()
  line.call = (method, params) => {
    if (method === 'snapshot') return { you: 'me', people: [{ id: 'me', name: 'Me', role }], agents, conversations, postgres }
    if (method === 'agentsWithComputer') return computing
    if (method === 'agentComputers') return computers
    if (method === 'sendMessage') {
      sent.push(params as Json)
      return answer()
    }
    return null
  }
  store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  store.start()
  await line.hear({ kind: 'hello', client: 'x' })
  await settled()
  expect(store.phase).toBe('live')
})

describe('a message with files', () => {
  test('says nothing of a leave the person didn’t give', async () => {
    store.enqueue('d', null, 'read', media)
    await settled()
    expect(sent).toEqual([{ conversationId: 'd', text: 'read', files, clientId: 'send-1' }])
  })

  test('carries the leave as it was given, in a thread too, and is gone from the queue', async () => {
    store.enqueue('d', null, 'read', media, leave)
    await settled()
    store.enqueue('c', 'root', '@lia read', media, { any: true, to: ['lia'] })
    await settled()
    expect(sent).toEqual([
      { conversationId: 'd', text: 'read', files, clientId: 'send-1', shareFiles: true },
      { conversationId: 'c', threadId: 'root', text: '@lia read', files, clientId: 'send-1', shareFiles: true, shareAnyFile: true },
    ])
    expect(store.offline.pending).toEqual([])
  })

  test('is tried again just as it was, with the same id', async () => {
    answer = () => { throw new Offline() }
    store.enqueue('d', null, 'read', media, leave)
    await settled()
    expect(store.offline.pending.map((p) => p.state)).toEqual(['failed'])
    answer = () => null
    store.retryPending(store.offline.pending[0]!)
    await settled()
    expect(sent).toHaveLength(2)
    expect(sent[1]).toEqual(sent[0])
    expect(sent[0]).toMatchObject({ clientId: 'send-1', shareFiles: true })
    expect(store.offline.pending).toEqual([])
  })

  test('waits for the line with its leave', async () => {
    await line.hear({ kind: 'down' })
    expect(store.phase).toBe('offline')
    store.enqueue('c', null, 'read', media, leave)
    await settled()
    expect(sent).toEqual([])
    await line.hear({ kind: 'hello', client: 'y' })
    await settled()
    expect(sent).toMatchObject([{ text: 'read', shareFiles: true }])
  })

  test('that would now reach another agent doesn’t go, and says why', async () => {
    await line.hear({ kind: 'down' })
    store.enqueue('c', null, 'read', media, leave)
    conversations = [{ id: 'c', kind: 'channel', name: 'team', members: ['bob'] }]
    await line.hear({ kind: 'hello', client: 'y' })
    await settled()
    expect(sent).toEqual([])
    expect(store.offline.pending).toMatchObject([{ text: 'read', docs: [PDF], state: 'failed' }])
    expect(store.problem).toBe('A mensagem agora chama outros agentes. Confira se ela já está na conversa. Se não estiver, edite-a para escolher de novo se eles recebem os arquivos.')
    // One without a leave takes no files to anyone, and goes.
    store.enqueue('c', null, 'hi', media)
    await settled()
    expect(sent).toMatchObject([{ text: 'hi' }])
  })

  describe('goes only to whom the person allowed', () => {
    const others = (): void => { conversations = [{ id: 'd', kind: 'dm', name: 'lia' }, { id: 'c', kind: 'channel', name: 'team', members: ['bob'] }] }
    const kept = (): void => {
      expect(sent).toEqual([])
      expect(store.offline.pending).toMatchObject([{ text: 'read', docs: [PDF], state: 'failed' }])
      expect(store.problem).toContain('A mensagem agora chama outros agentes.')
    }
    afterEach(() => { vi.useRealTimers() })

    test('back after an hour, with the state as it is then', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      store.pause()
      vi.setSystemTime(Date.now() + 3_600_000)
      others()
      store.resume()
      expect(line.reconnect).toHaveBeenCalledTimes(1)
      store.enqueue('c', null, 'read', media, leave)
      await settled()
      expect(sent).toEqual([])
      expect(store.offline.pending).toMatchObject([{ state: 'queued' }])
      await line.hear({ kind: 'hello', client: 'y' })
      await settled()
      kept()
    })

    test('back after a moment, when the server no longer has the line', async () => {
      store.pause()
      line.there = false
      others()
      store.resume()
      await settled()
      expect(line.reconnect).toHaveBeenCalledTimes(1)
      store.enqueue('c', null, 'read', media, leave)
      await settled()
      expect(sent).toEqual([])
      await line.hear({ kind: 'hello', client: 'y' })
      await settled()
      kept()
    })

    test('back with no connection, until there is one', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      store.pause()
      vi.setSystemTime(Date.now() + 3_600_000)
      others()
      store.resume()
      await line.hear({ kind: 'down' })
      store.enqueue('c', null, 'read', media, leave)
      await settled()
      expect(sent).toEqual([])
      await line.hear({ kind: 'hello', client: 'y' })
      await settled()
      kept()
    })

    test('when the line went as it was sent: checked again before it goes', async () => {
      const seen: Json[] = []
      answer = () => {
        seen.push(sent.pop()!)
        others()
        throw new Gone()
      }
      store.enqueue('c', null, 'read', media, leave)
      await settled()
      expect(seen).toHaveLength(1)
      kept()
    })

    test('and does go, with the same id, when nothing changed', async () => {
      let lines = 0
      answer = () => {
        if (lines++ === 0) throw new Gone()
        return null
      }
      store.enqueue('c', null, 'read', media, leave)
      await settled()
      expect(sent).toHaveLength(2)
      expect(sent[1]).toEqual(sent[0])
      expect(store.offline.pending).toEqual([])
    })

    test('and is not tried for ever', async () => {
      answer = () => { throw new Gone() }
      store.enqueue('c', null, 'read', media, leave)
      await settled()
      expect(sent).toHaveLength(2)
      expect(store.offline.pending).toMatchObject([{ state: 'failed' }])
      expect(store.problem).toBe('Não consegui enviar a mensagem.')
    })

    test('with no line, not before the state of the next one', async () => {
      line.quiet = Infinity
      others()
      store.enqueue('c', null, 'read', media, leave)
      await settled()
      kept()
    })
  })

  test('that the server refuses says why, and keeps its words and its files', async () => {
    answer = () => { throw new Refused('No PDFs.') }
    store.enqueue('d', null, 'read', media, leave)
    await settled()
    expect(store.problem).toBe('Não consegui enviar a mensagem. No PDFs.')
    expect(store.offline.pending).toMatchObject([{ text: 'read', docs: [PDF], state: 'failed' }])
  })
})

describe('the option to send the files', () => {
  const offered = (text = 'read', chat = 'd', all = [PDF]) => store.fileOffer(text, chat, all)?.leave ?? null

  test('is there while agents answer', async () => {
    expect(offered()).toEqual(leave)
    expect(offered('@bob read', 'c')).toEqual({ any: false, to: ['bob'] })
    await news({ type: 'agents_paused', paused: true })
    expect(offered()).toBeNull()
    await news({ type: 'agents_paused', paused: false })
    expect(offered()).toEqual(leave)
    await news({ type: 'agent_access', access: { service: 'unavailable' } })
    expect(offered()).toBeNull()
  })

  test('is not there where the server has no agents, or before it says so', async () => {
    const early = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
    expect(early.fileOffer('read', 'd', [PDF])).toBeNull()
    postgres = { methods: [] }
    await store.reload()
    expect(offered()).toBeNull()
  })

  test('is not there for an ordinary message where there are other people', async () => {
    expect(offered('read', 'c')).toEqual(leave)
    await news({ type: 'people', people: [{ id: 'me', name: 'Me' }, { id: 'eva', name: 'Eva' }], former: [] })
    expect(offered('read', 'c')).toBeNull()
    expect(offered('@lia read', 'c')).toEqual(leave)
  })

  test('is for any file only while the server says the agent has a computer', async () => {
    expect(offered('read', 'd', [NOTES])).toBeNull()
    computing = ['lia']
    await store.computers.read()
    expect(offered('read', 'd', [NOTES])).toEqual({ any: true, to: ['lia'] })
    expect(offered('@lia @bob read', 'c')).toEqual({ any: false, to: ['lia', 'bob'] })
    computing = null
    await news({ type: 'agent_computers' })
    await settled()
    expect(store.computers.lost).toBe(true)
    expect(offered('read', 'd', [NOTES])).toBeNull()
  })

  test('is not for any file with a computer that is off, or not isolated', async () => {
    role = 'admin'
    await store.reload()
    const runner = { id: 'r', name: 'Main', connected: true, ready: 1, refused: 0, silent: 0 }
    const having = async (...runners: Json[]) => {
      computers = { agents: ['lia'], reaches: true, runners, server: 'https://example.test' }
      await store.computers.read()
      return offered('read', 'd', [NOTES])
    }
    expect(await having(runner)).toEqual({ any: true, to: ['lia'] })
    expect(await having({ ...runner, connected: false })).toBeNull()
    expect(await having({ ...runner, ready: 0, silent: 1 })).toBeNull()
    expect(await having()).toBeNull()
  })
})
