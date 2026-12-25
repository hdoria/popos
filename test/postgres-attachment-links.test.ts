import { afterEach, expect, it, vi } from 'vitest'
import type { CoreEvent } from '../src/shared/rpc'
import type { Artifact } from '../src/shared/types'

afterEach(() => { vi.unstubAllGlobals() })

let emit: (e: CoreEvent) => void
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: async (method: string) => {
    if (method === 'snapshot') return {
      you: 'me', people: [{ id: 'me', role: 'member', name: 'A', about: '' }],
      settings: { language: 'en', theme: 'system' }, agents: [], messages: [],
      conversations: ['a', 'b'].map(id => ({ id, name: id, members: [], kind: 'channel' })),
      connectors: [], approvals: [], memories: [], artifacts: [], computers: [], browsers: [], routines: [], skills: [],
      postgres: { methods: ['docs', 'docSaveArtifact', 'docByArtifact'] }
    }
  }
}))

it('forgets the lost channel attachments and invalidates links on a replacement snapshot', async () => {
  vi.stubGlobal('window', { addEventListener() {}, tucano: { onNavigate() {}, viewing() {} } })
  const store = await import('../src/renderer/src/store')
  await store.start()
  for (const conversationId of ['a', 'b']) {
    const file = { id: 'file-' + conversationId, conversationId } as Artifact
    emit({ type: 'message', message: { id: 'm-' + conversationId, conversationId, author: { kind: 'person', id: 'me' }, at: 100, text: '', attachments: [file] } })
  }
  const before = store.getState().docsRev
  expect(store.getState().artifacts).toHaveLength(2)
  emit({ type: 'conversation_removed', id: 'a' })
  expect(store.getState().artifacts.map(a => a.id)).toEqual(['file-b'])
  expect(store.getState().docsRev).toBe(before + 1)
  await store.start()
  expect(store.getState().docsRev).toBeGreaterThan(before + 1)
  expect(store.getState().artifacts).toEqual([])
})
