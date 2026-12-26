import { describe, expect, test } from 'vitest'
import type { JSON } from '../Models'
import { AgentReply, ReplyBook } from '../Replies'

const proposing = (id: string, status = 'pending', more: Record<string, JSON> = {}, proposal: Record<string, JSON> = {}): Record<string, JSON> => ({
  id: 'r' + id, agentId: 'a', conversationId: 'c', requestId: 'm1', status: 'done', createdAt: 1, ...more,
  proposal: { id, tool: 'remember', status, state: status, text: `words of ${id}`, createdAt: 1, expiresAt: 9, ...proposal },
})
const ids = (list: readonly AgentReply[]) => list.map((r) => r.proposal?.id)

describe('a proposal waiting', () => {
  const book = (...list: Record<string, JSON>[]) => {
    const b = new ReplyBook()
    b.open({ available: true, paused: false })
    b.heard('c', list.map((r) => AgentReply.decode(r)))
    return b
  }

  test('waits with its words, the oldest first, until it is decided', () => {
    const b = book(proposing('p3', 'pending', {}, { createdAt: 3 }), proposing('p2', 'done'), proposing('p1'), proposing('p0', 'expired'))
    expect(ids(b.proposed())).toEqual(['p1', 'p3'])
    expect(b.proposed()[0].proposal?.what).toEqual({ tool: 'remember', text: 'words of p1' })
  })

  test('shows in its conversation, and in a thread only when it is from there', () => {
    const b = book(proposing('p2', 'pending', { threadId: 't' }), proposing('p1'))
    expect(ids(b.proposed('c'))).toEqual(['p1', 'p2'])
    expect(ids(b.proposed('c', 't'))).toEqual(['p2'])
    expect(b.proposed('other')).toEqual([])
  })

  test('that ended is told in its own conversation and thread, and in no other', () => {
    const b = book(proposing('p', 'pending', { threadId: 't' }))
    b.heard('d', [AgentReply.decode(proposing('q', 'pending', { conversationId: 'd' }))])
    b.heard('c', [AgentReply.decode(proposing('p', 'done', { threadId: 't' }))])
    expect([b.ended('c'), b.ended('c', 't')].map((r) => r?.proposal?.id)).toEqual(['p', 'p'])
    expect([b.ended('d'), b.ended('other'), b.ended('c', 'u')]).toEqual([null, null, null])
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

  test('the message it came with waits as long as its card does, and no other', () => {
    const b = book(proposing('p', 'pending', { answerId: 'm2' }), proposing('q', 'pending'))
    expect([b.waitsOver('m2'), b.waitsOver('m1'), b.waitsOver('rp')]).toEqual([true, false, false])
    for (const status of ['done', 'refused', 'expired']) expect(book(proposing('p', status, { answerId: 'm2' })).waitsOver('m2')).toBe(false)
    b.decided('c', 'rp')
    expect(b.waitsOver('m2')).toBe(false)
  })
})
