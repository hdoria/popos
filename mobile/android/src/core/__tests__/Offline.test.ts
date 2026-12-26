import { beforeEach, expect, test, vi } from 'vitest'
import { Offline, eraseOffline } from '../../app/Offline'
import { disk } from '../../app/__tests__/phone'
import { Snapshot } from '../Models'

vi.mock('@react-native-async-storage/async-storage', () => import('../../app/__tests__/phone'))
vi.mock('expo-crypto', () => import('../../app/__tests__/phone'))
vi.mock('expo-file-system', () => import('../../app/__tests__/phone'))

const media = { images: [], docs: [{ size: 3, mime: 'text/plain', name: 'nota.txt', data: 'YWJj', thumbnail: null }] }
beforeEach(() => disk.clear())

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

test('a message that was taken back is still one offline', () => {
  const box = new Offline('one')
  box.cache(Snapshot.decode({ messages: [{ id: 'kept', text: 'note', at: 1 }, { id: 'taken', text: '', at: 2, deletedAt: 3 }] }))
  expect(box.recent()?.messages.map((m) => [m.id, m.deleted])).toEqual([['taken', true], ['kept', false]])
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
