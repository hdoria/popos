import { describe, expect, test } from 'vitest'
import { MemoryShelf } from '../AgentMemories'
import type { JSON } from '../Models'

type Call = { method: string; params: Record<string, JSON>; answer: (json?: JSON) => void; refuse: (why: string) => void }

/** The server, answering each call only when the test says so. */
class Server {
  readonly you = 'me'
  readonly calls: Call[] = []
  request(method: string, params: Record<string, JSON> = {}): Promise<JSON | null> {
    return new Promise((resolve, reject) => {
      this.calls.push({ method, params, answer: (json = null) => resolve(json), refuse: (why) => reject(new Error(why)) })
    })
  }
  get names(): string[] {
    return this.calls.map((c) => c.method)
  }
}

const memory = (id: string, more: Record<string, JSON> = {}): JSON => ({
  id, agentId: 'a', conversationId: 'c', text: `words of ${id}`, keptBy: 'ana', keptAt: 1, used: true, canEdit: true, ...more,
})
const list = (...memories: JSON[]): JSON => ({ memories, more: false })
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
const texts = (shelf: MemoryShelf) => shelf.list?.memories.map((m) => m.text)
const ids = (shelf: MemoryShelf) => shelf.list?.memories.map((m) => m.id)

/** A shelf already read, with these on it. */
async function shelfWith(...memories: JSON[]) {
  const server = new Server()
  const shelf = new MemoryShelf(server)
  const read = shelf.load()
  server.calls[0].answer(list(...memories))
  await read
  server.calls.length = 0
  const one = (id: string) => shelf.list!.memories.find((m) => m.id === id)!
  return { server, shelf, one }
}

describe('what agents keep of the conversations', () => {
  test('all of them, or one agent\'s, as the server lists them', async () => {
    const server = new Server()
    const all = new MemoryShelf(server)
    const reading = all.load()
    void new MemoryShelf(server, 'vera').load()
    expect(server.calls.map((c) => [c.method, c.params])).toEqual([['agentMemories', { agentId: null }], ['agentMemories', { agentId: 'vera' }]])
    expect(all.list).toBeNull()
    server.calls[0].answer({ more: true, memories: [memory('m2', { editedBy: 'bia', editedAt: 9, used: false, canEdit: false }), memory('m1')] })
    await reading
    expect(all.list?.more).toBe(true)
    expect(all.list?.memories.map((m) => [m.id, m.edited, m.by, m.at, m.used, m.canEdit])).toEqual([
      ['m2', true, 'bia', 9, false, false],
      ['m1', false, 'ana', 1, true, true],
    ])
  })

  test('nobody is offered a change the server did not say they may make', async () => {
    const { shelf } = await shelfWith({ id: 'm', text: 'x' })
    expect(shelf.list?.memories[0].canEdit).toBe(false)
  })

  test('asked for again while a read is on its way, one more follows, and its answer stands for all', async () => {
    const server = new Server()
    const shelf = new MemoryShelf(server)
    let over = 0
    const asked = [shelf.load(), shelf.load(), shelf.load()].map((read) => read.then(() => { over++ }))
    server.calls[0].answer(list(memory('old')))
    await settle()
    expect(server.names).toEqual(['agentMemories', 'agentMemories'])
    expect(over).toBe(0)
    server.calls[1].answer(list(memory('new')))
    await Promise.all(asked)
    expect(ids(shelf)).toEqual(['new'])
    expect(server.calls).toHaveLength(2)
  })

  test('a read that fails says nothing while another one follows it', async () => {
    const server = new Server()
    const shelf = new MemoryShelf(server)
    void shelf.load()
    const newer = shelf.load()
    server.calls[0].refuse('offline')
    await settle()
    expect(shelf.failed).toBe(false)
    server.calls[1].answer(list(memory('new')))
    await newer
    expect([shelf.failed, ids(shelf)]).toEqual([false, ['new']])
  })

  test('a read that fails says so and keeps what was there; the next one clears it', async () => {
    const { server, shelf } = await shelfWith(memory('m'))
    const failing = shelf.load()
    server.calls[0].refuse('offline')
    await failing
    expect([shelf.failed, ids(shelf)]).toEqual([true, ['m']])
    const again = shelf.load()
    server.calls[1].answer(list())
    await again
    expect([shelf.failed, ids(shelf)]).toEqual([false, []])
  })

  test('deleting asks by the id and reads the list again', async () => {
    const { server, shelf, one } = await shelfWith(memory('m1'), memory('m2'))
    const removing = shelf.remove(one('m1'))
    expect(server.calls.map((c) => [c.method, c.params])).toEqual([['removeAgentMemory', { id: 'm1' }]])
    server.calls[0].answer()
    await settle()
    expect(ids(shelf)).toEqual(['m2'])
    expect(server.names).toEqual(['removeAgentMemory', 'agentMemories'])
    server.calls[1].answer(list(memory('m2'), memory('m3')))
    expect(await removing).toBe(true)
    expect(ids(shelf)).toEqual(['m2', 'm3'])
  })

  test('a read from before a change never brings the deleted one back', async () => {
    const { server, shelf, one } = await shelfWith(memory('m1'))
    const before = shelf.load()
    const removing = shelf.remove(one('m1'))
    server.calls[1].answer()
    await settle()
    server.calls[0].answer(list(memory('m1')))
    await settle()
    expect(ids(shelf)).toEqual([])
    server.calls[2].refuse('offline')
    await Promise.all([before, removing])
    expect(ids(shelf)).toEqual([])
  })

  test('new words go to the server, and show even when the list cannot be read again', async () => {
    const { server, shelf, one } = await shelfWith(memory('m1', { used: false }))
    const editing = shelf.edit(one('m1'), 'other words')
    expect([server.calls[0].method, server.calls[0].params]).toEqual(['editAgentMemory', { id: 'm1', text: 'other words' }])
    server.calls[0].answer()
    await settle()
    server.calls[1].refuse('offline')
    await editing
    expect(texts(shelf)).toEqual(['other words'])
    // As the server has it now: changed by this person, and in use again.
    const changed = one('m1')
    expect([changed.edited, changed.by, changed.used, changed.at > 1]).toEqual([true, 'me', true, true])
  })

  test('what the server refuses is said, and the list goes back to what it has', async () => {
    const { server, shelf, one } = await shelfWith(memory('m1'), memory('m2'))
    const removing = shelf.remove(one('m1'))
    server.calls[0].refuse('not yours')
    await settle()
    server.calls[1].answer(list(memory('m1', { canEdit: false })))
    await expect(removing).rejects.toThrow('not yours')
    expect(shelf.list?.memories.map((m) => [m.id, m.canEdit])).toEqual([['m1', false]])
    expect(shelf.busy('m1')).toBe(false)
  })

  test('two quick taps ask once, and one that fails lets go only of its own', async () => {
    const { server, shelf, one } = await shelfWith(memory('m1'), memory('m2'))
    const first = shelf.remove(one('m1'))
    const second = shelf.remove(one('m2'))
    expect(await shelf.remove(one('m1'))).toBe(false)
    expect(await shelf.edit(one('m1'), 'x')).toBe(false)
    expect(server.names).toEqual(['removeAgentMemory', 'removeAgentMemory'])
    server.calls[0].refuse('no')
    await settle()
    server.calls[2].answer(list(memory('m1'), memory('m2')))
    await expect(first).rejects.toThrow('no')
    expect([shelf.busy('m1'), shelf.busy('m2')]).toEqual([false, true])
    expect(await shelf.remove(one('m2'))).toBe(false)
    server.calls[1].answer()
    await settle()
    server.calls[3].answer(list(memory('m1')))
    expect(await second).toBe(true)
    expect(ids(shelf)).toEqual(['m1'])
  })

  test('signed out, nothing read stays, and what was on its way brings nothing back', async () => {
    const { server, shelf, one } = await shelfWith(memory('m1'), memory('m2'))
    shelf.editing = one('m1')
    const removing = shelf.remove(one('m2'))
    const reading = shelf.load()
    shelf.forget()
    expect([shelf.list, shelf.editing]).toEqual([null, null])
    server.calls[1].answer(list(memory('m1'), memory('m2')))
    server.calls[0].answer()
    await Promise.all([reading, removing])
    expect([shelf.list, shelf.failed]).toEqual([null, false])
    expect(server.calls).toHaveLength(2)
  })

  test('out of a conversation, its memories go at once, with the one being changed, and the rest is read again', async () => {
    const { server, shelf, one } = await shelfWith(memory('m1', { conversationId: 'closed' }), memory('m2'))
    const before = shelf.load()
    shelf.editing = one('m1')
    const leaving = shelf.left('closed')
    expect([ids(shelf), shelf.editing]).toEqual([['m2'], null])
    server.calls[0].answer(list(memory('m1', { conversationId: 'closed' }), memory('m2')))
    await settle()
    expect(ids(shelf)).toEqual(['m2'])
    server.calls[1].answer(list(memory('m2'), memory('m3')))
    await Promise.all([before, leaving])
    expect(ids(shelf)).toEqual(['m2', 'm3'])
  })

  test('out of another conversation, the one being changed stays open', async () => {
    const { shelf, one } = await shelfWith(memory('m1'))
    shelf.removing = one('m1')
    void shelf.left('closed')
    expect(shelf.removing?.id).toBe('m1')
  })

  test('whoever shows it hears each change', async () => {
    const { server, shelf, one } = await shelfWith(memory('m1'))
    const seen: boolean[] = []
    const stop = shelf.subscribe(() => seen.push(shelf.busy('m1')))
    const removing = shelf.remove(one('m1'))
    expect(seen).toEqual([true])
    server.calls[0].answer()
    await settle()
    server.calls[1].answer(list())
    await removing
    expect(seen.at(-1)).toBe(false)
    stop()
  })
})
