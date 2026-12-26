import { beforeEach, expect, test, vi } from 'vitest'
import { speakAs } from '../../app/Account'
import { shareExport, writeExport } from '../../app/ExportFile'
import { Links } from '../../app/Links'
import { Offline, eraseOffline } from '../../app/Offline'
import { pickedSource } from '../../app/PickedFile'
import { Servers } from '../../app/Servers'
import { disk, provider, storage } from '../../app/__tests__/phone'
import { Snapshot } from '../Models'

vi.mock('@react-native-async-storage/async-storage', () => import('../../app/__tests__/phone'))
vi.mock('expo-crypto', () => import('../../app/__tests__/phone'))
vi.mock('expo-file-system', () => import('../../app/__tests__/phone'))
vi.mock('../../ui/L10n', () => ({ L10n: {}, t: (text: string) => text }))
vi.mock('expo-linking', () => ({}))
vi.mock('expo-device', () => ({}))
vi.mock('../../app/Help', () => ({ Help: {} }))
vi.mock('../../app/Secrets', () => ({ Secrets: {} }))

const media = { images: [], docs: [{ size: 3, mime: 'text/plain', name: 'nota.txt', data: 'YWJj', thumbnail: null }] }
const exported = () => [...disk.keys()].filter((p) => p.startsWith('cache/'))
beforeEach(() => {
  disk.clear()
  storage.clear()
})

test('restarting keeps a queued thread reply, but never automatically retries an interrupted request', () => {
  const box = new Offline('server')
  box.enqueue('chat', null, 'Alpha', media)
  box.setState(box.pending[0], 'sending')
  box.enqueue('chat', 'root', 'Beta', media)
  const reopened = new Offline('server')
  expect(reopened.pending.map((p) => [p.text, p.state, p.thread])).toEqual([
    ['Alpha', 'failed', null],
    ['Beta', 'queued', 'root'],
  ])
  expect(reopened.pending[0].docs).toEqual(media.docs)
  reopened.discard(reopened.pending[0])
  expect(new Offline('server').pending.map((p) => p.text)).toEqual(['Beta'])
})

test('a queued message keeps, over a restart, whether its files go to the agents and to which', () => {
  const box = new Offline('server')
  box.enqueue('chat', null, 'Read it', media, { any: true, to: ['lia'] })
  box.enqueue('chat', null, 'Only here', media)
  expect(new Offline('server').pending.map((p) => p.leave)).toEqual([{ any: true, to: ['lia'] }, undefined])
})

test('attachment drafts belong to one server and thread, and forgetting the server removes them', () => {
  const box = new Offline('one')
  box.saveDraft('chat', 'root', media)
  box.saveMuted(['chat'])
  expect(new Offline('one').draft('chat', 'root')).toEqual(media)
  expect(new Offline('one').draft('chat', null).docs).toEqual([])
  expect(new Offline('two').draft('chat', 'root').docs).toEqual([])
  eraseOffline('one')
  expect(new Offline('one').draft('chat', 'root').docs).toEqual([])
  expect(new Offline('one').muted()).toEqual([])
})

test('only the latest 300 messages are cached, without settings, run data or unrelated fields', () => {
  const box = new Offline('one')
  box.cache(
    Snapshot.decode({
      settings: { sensitive: 'settings-secret' },
      messages: Array.from({ length: 305 }, (_, i) => ({
        id: 'm' + i,
        text: 'note',
        at: i,
        conversationId: 'c',
        author: { kind: 'me' },
        run: { status: 'done', steps: [{ label: 'tool-secret' }] },
      })),
    }),
  )
  expect(box.recent()?.messages).toHaveLength(300)
  expect(box.recent()?.messages.find((m) => m.at === 1)).toBeUndefined()
  expect([...disk.values()].join('')).not.toContain('secret')
})

test('a message that failed is still one offline, and so is a question an agent asked', () => {
  const box = new Offline('one')
  box.cache(Snapshot.decode({ messages: [{ id: 'failed', text: 'note', at: 3, failed: true }, { id: 'asked', text: 'note', at: 2, asked: true }, { id: 'plain', text: 'note', at: 1 }] }))
  expect(box.recent()?.messages.map((m) => [m.id, m.failed, m.asked])).toEqual([
    ['failed', true, false],
    ['asked', false, true],
    ['plain', false, false],
  ])
})

test('a message that was taken back is still one offline', () => {
  const box = new Offline('one')
  box.cache(Snapshot.decode({ messages: [{ id: 'kept', text: 'note', at: 1 }, { id: 'taken', text: '', at: 2, deletedAt: 3 }] }))
  expect(box.recent()?.messages.map((m) => [m.id, m.deleted])).toEqual([['taken', true], ['kept', false]])
})

test("a routine's request whose run found nothing new still says so offline", () => {
  const box = new Offline('one')
  const author = { kind: 'routine', id: 'daily' }
  box.cache(Snapshot.decode({ messages: [{ id: 'quiet', text: 'Any news?', at: 1, author, noNews: true }, { id: 'waiting', text: 'Any news?', at: 2, author }] }))
  expect(box.recent()?.messages.map((m) => [m.id, m.noNews])).toEqual([['waiting', false], ['quiet', true]])
})

test('what the server answers is cached, so that offline the app offers what it did', () => {
  const box = new Offline('one')
  box.cache(Snapshot.decode({ postgres: { methods: ['send'] } }))
  expect(box.recent()?.served.all('send')).toBe(true)
  expect(box.recent()?.served.all('saveAgent')).toBe(false)
  box.cache(Snapshot.decode({}))
  expect(box.recent()?.served.all('saveAgent')).toBe(true)
})

test('an agent deleted for good stays so offline, not just archived', () => {
  const box = new Offline('one')
  box.cache(Snapshot.decode({ agents: [{ id: 'gone', archived: true, deleted: true }, { id: 'away', archived: true }] }))
  expect(box.recent()?.agents.map((a) => [a.id, a.archived, a.deleted])).toEqual([
    ['gone', true, true],
    ['away', true, false],
  ])
})

test('what agents keep, and what they propose to keep, never goes to the disk', () => {
  const box = new Offline('one')
  box.cache(
    Snapshot.decode({
      memories: [{ id: 'm', text: 'memory-secret', scope: 'person:p' }],
      messages: [{ id: 'a', text: 'hi', at: 1, conversationId: 'c', author: { kind: 'agent', id: 'x' }, proposal: { tool: 'remember', text: 'memory-secret' } }],
      agentMemories: [{ id: 'k', text: 'memory-secret' }],
    }),
  )
  expect(box.recent()?.messages).toHaveLength(1)
  expect([...disk.values()].join('')).not.toContain('memory-secret')
})

test('leaving a server takes the look of who was there, and not how dark this phone is', () => {
  Links.setBlack(true)
  Links.setAppearance('oled')
  eraseOffline('one')
  expect([Links.appearance, Links.black]).toEqual(['system', true])
})

test('leaving a server takes the language of who was there, and not the one of another server', async () => {
  const opensWith = (server: string) => new Promise((speak) => speakAs(server, undefined, speak))
  speakAs('one', 'en', () => {})
  speakAs('two', 'en', () => {})
  expect([await opensWith('one'), await opensWith('two')]).toEqual(['en', 'en'])
  eraseOffline('one')
  expect([await opensWith('one'), await opensWith('two')]).toEqual([null, 'en'])
})

test('a file of agents stays only while it is shared: gone when that ends, at the next one, and signed out', () => {
  const first = writeExport('agent-ana.json', 'um')
  expect(exported()).toEqual([expect.stringMatching(/^cache\/agent-export\/.+\/agent-ana\.json$/)])
  const second = writeExport('agents.json', 'dois')
  expect(exported()).toEqual([expect.stringMatching(/\/agents\.json$/)])
  // The first one's sharing ends late: it takes only its own.
  first.erase()
  expect(exported()).toHaveLength(1)
  second.erase()
  expect(exported()).toEqual([])
  writeExport('agents.json', 'três')
  eraseOffline('server')
  expect(exported()).toEqual([])
})

test('a file of agents left by an app the system closed goes when it opens again', async () => {
  writeExport('agents.json', 'senha')
  disk.set('doc/other', 'stays')
  await Servers.load()
  expect([...disk.keys()]).toEqual(['doc/other'])
})

test('the app that took the file has a minute to read it, also when the sharing fails', async () => {
  vi.useFakeTimers()
  try {
    for (const share of [async () => {}, async () => { throw new Error('no') }]) {
      const shared = shareExport('agents.json', 'um', share).catch(() => {})
      await shared
      vi.advanceTimersByTime(59_000)
      expect(exported()).toHaveLength(1)
      vi.advanceTimersByTime(1_000)
      expect(exported()).toEqual([])
    }
  } finally {
    vi.useRealTimers()
  }
})

test('the size of a file picked is what the phone says, or what the open file has, and never a guess', () => {
  const size = (said?: number) => pickedSource({ uri: 'content://files/1', size: said }).size
  provider.size = 9
  expect([size(5), size(), size(0)]).toEqual([5, 9, 9])
  // What comes through a pipe has none.
  provider.size = 0
  expect(size()).toBeNull()
  provider.size = null
  expect(size()).toBeNull()
  expect(provider.open).toBe(0)
  provider.closed = true
  expect(size()).toBeNull()
})
