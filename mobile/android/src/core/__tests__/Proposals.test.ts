import { describe, expect, test } from 'vitest'
import type { JSON } from '../Models'
import { allInView } from '../Proposals'
import { AgentReply, ReplyBook } from '../Replies'

const proposing = (id: string, status = 'pending', more: Record<string, JSON> = {}, proposal: Record<string, JSON> = {}): Record<string, JSON> => ({
  id: 'r' + id, agentId: 'a', conversationId: 'c', requestId: 'm1', status: 'done', createdAt: 1, ...more,
  proposal: { id, tool: 'remember', status, state: status, text: `words of ${id}`, createdAt: 1, expiresAt: 9, ...proposal },
})
const ids = (list: readonly AgentReply[]) => list.map((r) => r.proposal?.id)

describe('a memory an agent proposes', () => {
  const book = (...list: Record<string, JSON>[]) => {
    const b = new ReplyBook()
    b.open({ available: true, paused: false })
    b.heard('c', list.map((r) => AgentReply.decode(r)))
    return b
  }

  test('waits with its words, the oldest first, until it is decided', () => {
    const b = book(proposing('p3', 'pending', {}, { createdAt: 3 }), proposing('p2', 'done'), proposing('p1'), proposing('p0', 'expired'))
    expect(ids(b.proposed())).toEqual(['p1', 'p3'])
    expect(b.proposed()[0].proposal?.text).toBe('words of p1')
  })

  test('only a memory: this phone has no card for the other tools', () => {
    expect(book(proposing('p', 'pending', {}, { tool: 'create_task' })).proposed()).toEqual([])
  })

  test('shows in its conversation, and in a thread only when it is from there', () => {
    const b = book(proposing('p2', 'pending', { threadId: 't' }), proposing('p1'))
    expect(ids(b.proposed('c'))).toEqual(['p1', 'p2'])
    expect(ids(b.proposed('c', 't'))).toEqual(['p2'])
    expect(b.proposed('other')).toEqual([])
  })

  test('can still be refused while agents are paused', () => {
    const b = book(proposing('p'))
    b.paused(true)
    expect(ids(b.proposed())).toEqual(['p'])
  })

  test('a read from before a decision never brings it back', () => {
    const b = book(proposing('p'))
    const since = b.reading()
    b.decided('c')
    expect(b.read('c', since, [AgentReply.decode(proposing('p'))])).toBe(false)
    expect(b.read('c', b.reading(), [AgentReply.decode(proposing('p', 'done'))])).toBe(true)
    expect(b.proposed()).toEqual([])
  })

  test('may be approved only once all its words were in view', () => {
    expect([allInView(null, 150), allInView(151, 150)]).toEqual([false, false])
    expect([allInView(150, 150), allInView(null, undefined)]).toEqual([true, true])
  })
})
