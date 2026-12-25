import { beforeEach, describe, expect, test, vi } from 'vitest'
import { Store } from '../../app/Store'
import type { Server } from '../../app/Servers'
import { type JSON, Snapshot } from '../Models'
import { AgentReply, ReplyBook } from '../Replies'

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
vi.mock('../../app/Notifications', () => ({ Notifications: { token: async () => null } }))
vi.mock('../../app/Offline', () => ({
  eraseOffline: () => {},
  Offline: class {
    pending = []
    chatPins() { return new Set<string>() }
    favorites() { return [] }
    muted() { return [] }
    recent() { return null }
    cache() {}
    reset() {}
  },
}))
vi.mock('../Link', () => ({
  Link: class {
    call = call
    static Failure = { Refused: class { constructor(readonly why: string) {} }, SignedOut: class {} }
  },
}))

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
})

describe('deciding it from the phone', () => {
  let replies: Record<string, JSON>[]
  let decide: (p: Record<string, JSON>) => Promise<null>
  const store = async () => {
    const s = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
    await s.reload()
    await vi.waitFor(() => expect(call.mock.calls.filter(([m]) => m === 'agentReplies')).toHaveLength(1))
    await Promise.resolve()
    return s
  }
  const decisions = () => call.mock.calls.filter(([m]) => m === 'decideApproval').map(([, p]) => p)

  beforeEach(() => {
    replies = [proposing('p2'), proposing('p1')]
    decide = async (p) => {
      replies = replies.map((r) => ((r.proposal as Record<string, JSON>).id === p.id ? proposing(p.id as string, p.decision === 'approved' ? 'done' : 'refused') : r))
      return null
    }
    call.mockReset()
    call.mockImplementation(async (method, p, type) => {
      if (method === 'snapshot') {
        return Snapshot.decode({
          you: 'me',
          conversations: [{ id: 'c', kind: 'dm', name: 'a' }, { id: 'd', kind: 'dm', name: 'b' }],
          postgres: {
            methods: ['decideApproval'], agents: { service: 'available', manage: false },
            boardReplies: [{ conversationId: 'c', requestId: 'm1', agentId: 'a', status: 'done', approvalUntil: 9 }, { conversationId: 'd', requestId: 'm2', agentId: 'b', status: 'done', approvalUntil: null }],
          },
        })
      }
      if (method === 'agentReplies') return type(replies)
      if (method === 'decideApproval') return decide(p)
      return null
    })
  })

  test('one waiting when the app opens is found, without opening its conversation', async () => {
    const s = await store()
    expect(call.mock.calls.filter(([m]) => m === 'agentReplies').map(([, p]) => p)).toEqual([{ conversationId: 'c' }])
    expect(ids(s.proposals())).toEqual(['p1', 'p2'])
    expect(s.waitingCount).toBe(2)
  })

  test('goes through decideApproval, and says how it ended', async () => {
    const s = await store()
    const [p1, p2] = s.proposals()
    expect(await s.decideProposal(p1, true)).toMatchObject({ status: 'done' })
    expect(await s.decideProposal(p2, false)).toMatchObject({ status: 'refused' })
    expect(decisions()).toEqual([{ id: 'p1', decision: 'approved' }, { id: 'p2', decision: 'refused' }])
    expect(s.waitingCount).toBe(0)
  })

  test('one taken by the server whose outcome cannot be read says so, and does not come back', async () => {
    const s = await store()
    const [p1] = s.proposals()
    const answers = call.getMockImplementation()!
    call.mockImplementation(async (method, ...rest) => {
      if (method === 'agentReplies') throw new Error('offline')
      return answers(method, ...rest)
    })
    expect(await s.decideProposal(p1, true)).toBe('unconfirmed')
    expect(ids(s.proposals())).toEqual(['p2'])
  })

  test('two quick taps decide once, and one that is refused lets go only of its own', async () => {
    const s = await store()
    const [p1, p2] = s.proposals()
    const waiting: { refuse: () => void }[] = []
    decide = () => new Promise((_, reject) => waiting.push({ refuse: () => reject(new Error('no')) }))
    const first = s.decideProposal(p1, true)
    const second = s.decideProposal(p2, true)
    expect(await s.decideProposal(p1, false)).toBeNull()
    expect(decisions()).toHaveLength(2)
    waiting[0].refuse()
    await expect(first).rejects.toThrow()
    expect([s.isDeciding(p1), s.isDeciding(p2)]).toEqual([false, true])
    expect(await s.decideProposal(p2, true)).toBeNull()
    expect(decisions()).toHaveLength(2)
    expect(ids(s.proposals())).toEqual(['p1', 'p2'])
    waiting[1].refuse()
    await expect(second).rejects.toThrow()
  })

  test('own words go with an approval only, and only when there are any', async () => {
    const s = await store()
    const [p1, p2] = s.proposals()
    s.writeOver('p1', { title: 'Mine' })
    expect(s.wordsOver('p1')).toEqual({ title: 'Mine' })
    await s.decideProposal(p1, true, { title: 'Mine' })
    expect(s.wordsOver('p1')).toBeNull()
    await s.decideProposal(p2, false, { title: 'Mine' })
    expect(decisions()).toEqual([{ id: 'p1', decision: 'approved', texts: { title: 'Mine' } }, { id: 'p2', decision: 'refused' }])
  })

  test('one the server no longer takes says why, keeps the words and is read again', async () => {
    const s = await store()
    const [p1] = s.proposals()
    s.writeOver('p1', { title: 'Mine' })
    decide = async () => {
      replies = [proposing('p2'), proposing('p1', 'revoked')]
      throw new Error('That proposal was already decided.')
    }
    await expect(s.decideProposal(p1, true, { title: 'Mine' })).rejects.toThrow()
    expect(ids(s.proposals())).toEqual(['p2'])
    expect(s.endedProposals().map((r) => r.proposal?.ending)).toEqual(['revokedKept'])
  })

  test('one this phone cannot show whole is never sent', async () => {
    replies = [proposing('p1', 'pending', {}, { alsoTells: 'everyone' })]
    const s = await store()
    const [p1] = s.proposals()
    expect(await s.decideProposal(p1, true)).toBeNull()
    expect(decisions()).toEqual([])
  })

  test('a decision from before signing out says nothing afterwards', async () => {
    const s = await store()
    const [p1] = s.proposals()
    let answer = () => {}
    decide = () => new Promise((resolve) => { answer = () => resolve(null) })
    const going = s.decideProposal(p1, true)
    s.phase = 'signedOut'
    answer()
    expect(await going).toBeNull()
    expect(call.mock.calls.filter(([m]) => m === 'agentReplies')).toHaveLength(1)
  })

  test('on a server that takes no decision, nothing waits', async () => {
    const answers = call.getMockImplementation()!
    call.mockImplementation(async (method, ...rest) => {
      if (method !== 'snapshot') return answers(method, ...rest)
      return Snapshot.decode({ you: 'me', postgres: { methods: ['agentReplies'], timeZone: 'America/Maceio', agents: { service: 'available' }, boardReplies: [{ conversationId: 'c', approvalUntil: 9 }] } })
    })
    const s = await store()
    expect(s.proposals()).toEqual([])
    expect(s.serverZone).toBe('America/Maceio')
  })
})
