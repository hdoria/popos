// What both channel editors (the Tucano's settings window and Leve's group settings) share: where agents answer is a
// choice only for whoever edits a channel alone here, and a save sends only what changed, a name or label with the
// rest in one renameChannel, topic and threads together in one too, either alone in its own call.
import { beforeAll, expect, it } from 'vitest'
import type { Conversation } from '../src/shared/types'

type Store = typeof import('../src/renderer/src/store')
let store: Store
const asked: { method: string; params: unknown }[] = []

beforeAll(async () => {
  let listener: ((e: unknown) => void) | null = null
  const port = {
    onmessage: null as ((m: { data: unknown }) => void) | null,
    postMessage(req: { id: number; method: string; params: unknown }) {
      if (req.method !== 'snapshot') asked.push({ method: req.method, params: req.params })
      const result =
        req.method === 'snapshot'
          ? { settings: { workspaceName: 'Edu', language: 'pt', engines: {} }, agents: [], conversations: [], messages: [], since: {}, connectors: [], approvals: [], memories: [], artifacts: [], computers: [], browsers: [], routines: [], skills: [], platform: 'mac', packaged: false, isolatedComputers: true, people: [], you: '' }
          : undefined
      queueMicrotask(() => port.onmessage!({ data: { id: req.id, result } }))
    }
  }
  const win: Record<string, unknown> = {
    addEventListener: (_: string, l: (e: unknown) => void) => (listener = l),
    removeEventListener: () => {},
    tucano: { onNavigate: () => {}, viewing: () => {}, connect: () => queueMicrotask(() => listener!({ source: win, data: 'core:port', ports: [port] })) }
  }
  ;(globalThis as Record<string, unknown>).window = win
  store = await import('../src/renderer/src/store')
  await store.start()
})

const ana = { id: 'ana', name: 'Ana', role: 'owner' as const, about: '' }
const bia = { id: 'bia', name: 'Bia', role: 'member' as const, about: '' }
const alone = { people: [ana], you: 'ana' }
const team = { people: [ana, bia], you: 'ana' }
const asBia = { people: [ana, bia], you: 'bia' }
const channel = { id: 'ch', kind: 'channel', name: 'vendas', label: 'Vendas', members: [], createdBy: 'ana', topic: 'Metas', threads: false, createdAt: 1 } satisfies Conversation

it('offers the choice to whoever edits a channel alone, a hint with a team, nothing to anyone else', () => {
  expect(store.threadsChoice(alone, channel)).toBe('pick')
  expect(store.threadsChoice(alone)).toBe('pick')
  expect(store.threadsChoice(team, channel)).toBe('hint')
  expect(store.threadsChoice(team)).toBe('hint')
  expect(store.threadsChoice(asBia, channel)).toBe('none')
})

it('lets a DM participant choose even on a team, and leaves a pair alone', () => {
  expect(store.threadsChoice(asBia, { kind: 'dm' })).toBe('pick')
  expect(store.threadsChoice(alone, { ...channel, pair: true, people: [{ id: 'ana', since: 0 }] })).toBe('none')
})

const sent = async (next: Parameters<Store['saveChannel']>[1]): Promise<{ method: string; params: unknown }[]> => {
  asked.length = 0
  await store.saveChannel(channel, next)
  return [...asked]
}

it('sends nothing when nothing changed', async () => {
  expect(await sent({ name: 'vendas', topic: 'Metas', threads: false })).toEqual([])
  expect(await sent({ label: 'Vendas', topic: 'Metas' })).toEqual([])
})

it('sends the threads alone with setThreads and the topic alone with setTopic', async () => {
  expect(await sent({ name: 'vendas', topic: 'Metas', threads: true })).toEqual([{ method: 'setThreads', params: { conversationId: 'ch', on: true } }])
  expect(await sent({ label: 'Vendas', topic: 'Novas metas', threads: false })).toEqual([{ method: 'setTopic', params: { id: 'ch', topic: 'Novas metas' } }])
})

it('commits topic and threads together in one renameChannel under the current name', async () => {
  expect(await sent({ name: 'vendas', topic: 'Novas metas', threads: true })).toEqual([{ method: 'renameChannel', params: { id: 'ch', name: 'vendas', topic: 'Novas metas', threads: true } }])
  expect(await sent({ label: 'Vendas', topic: '', threads: true })).toEqual([{ method: 'renameChannel', params: { id: 'ch', name: 'vendas', topic: '', threads: true } }])
})

it('commits a new name or label with only what else changed', async () => {
  expect(await sent({ name: 'vendas-sul', topic: 'Metas', threads: true })).toEqual([{ method: 'renameChannel', params: { id: 'ch', name: 'vendas-sul', threads: true } }])
  expect(await sent({ name: 'vendas-sul', topic: 'Metas', threads: false })).toEqual([{ method: 'renameChannel', params: { id: 'ch', name: 'vendas-sul' } }])
  expect(await sent({ label: 'Vendas Sul', topic: 'Sul' })).toEqual([{ method: 'renameChannel', params: { id: 'ch', name: '', label: 'Vendas Sul', topic: 'Sul' } }])
})
