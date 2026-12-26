import { describe, expect, test } from 'vitest'
import { AgentAccess } from '../AgentAccess'
import { Conversation, type JSON, Message, Snapshot, decodeWith } from '../Models'
import { AgentReply, ReplyBook } from '../Replies'
import { Incoming } from '../Wire'

/** The replies this person asked for (src/shared/agents.ts AgentReplyView), and what the phone offers on each. */
describe('RepliesTests', () => {
  const none = () => false
  const reply = (id: string, status: string, more: Record<string, JSON> = {}): AgentReply =>
    AgentReply.decode({ id, agentId: 'a', conversationId: 'c', requestId: 'm1', status, createdAt: 1, ...more })
  const book = (...list: AgentReply[]): ReplyBook => {
    const b = new ReplyBook()
    b.open({ available: true, paused: false })
    b.heard('c', list)
    return b
  }
  const ids = (list: readonly AgentReply[]): string[] => list.map((r) => r.id)

  test('one waiting or being written can be stopped, the latest last; one that ended cannot', () => {
    const b = book(reply('r4', 'pending'), reply('r3', 'running'), reply('r2', 'done'), reply('r1', 'cancelled'))
    expect(ids(b.going('c', null))).toEqual(['r3', 'r4'])
    expect(b.going('other', null)).toEqual([])
  })

  test('a thread has its own; the conversation has them all', () => {
    const b = book(reply('r2', 'running', { threadId: 't' }), reply('r1', 'running'))
    expect(ids(b.going('c', null))).toEqual(['r1', 'r2'])
    expect(ids(b.going('c', 't'))).toEqual(['r2'])
    expect(b.going('c', 'u')).toEqual([])
    const ended = book(reply('r2', 'failed', { threadId: 't' }), reply('r1', 'cancelled'))
    expect(ids(ended.attempts('c', 't', none))).toEqual(['r2'])
    expect(ids(ended.attempts('c', null, none))).toEqual(['r2', 'r1'])
  })

  test('failed or stopped tries again, cut short goes on, anything else has nothing to do', () => {
    expect(reply('r', 'failed', { reason: 'timeout' }).attempt).toBe('retry')
    expect(reply('r', 'cancelled').attempt).toBe('retry')
    expect(reply('r', 'done', { truncated: true }).attempt).toBe('continue')
    expect(reply('r', 'done').attempt).toBeNull()
    expect(reply('r', 'refused', { reason: 'revoked' }).attempt).toBeNull()
    expect(reply('r', 'failed', { reason: 'revoked' }).attempt).toBeNull()
    expect(reply('r', 'running').attempt).toBeNull()
    expect(reply('r', 'something-new').attempt).toBeNull()
  })

  test('one the server would refuse to do again offers nothing', () => {
    expect(reply('r', 'failed', { attemptUnavailable: true }).attempt).toBeNull()
    expect(reply('r', 'done', { truncated: true, attemptUnavailable: true }).attempt).toBeNull()
  })

  test('only the latest request, with each agent it called', () => {
    const b = book(reply('r3', 'failed', { requestId: 'm2' }), reply('r2', 'cancelled', { requestId: 'm2' }), reply('r1', 'failed', { requestId: 'm1' }))
    expect(ids(b.attempts('c', null, none))).toEqual(['r3', 'r2'])
    expect(book(reply('r2', 'done', { requestId: 'm2' }), reply('r1', 'failed', { requestId: 'm1' })).attempts('c', null, none)).toEqual([])
  })

  test('a lead still reading a message nobody asked it for takes no place', () => {
    const b = book(reply('r2', 'running', { requestId: 'm2', picked: 'lead', reading: true }), reply('r1', 'failed'))
    expect(ids(b.attempts('c', null, none))).toEqual(['r1'])
    expect(ids(b.going('c', null))).toEqual(['r2'])
  })

  test('why a lead did not answer is not a reply of this person', () => {
    const b = book(reply('r1', 'failed', { leadOut: true }))
    expect(b.attempts('c', null, none)).toEqual([])
  })

  test('an archived agent is not asked again, unless the choice held it', () => {
    const b = book(reply('r2', 'failed', { picked: 'choosing' }), reply('r1', 'failed'))
    expect(ids(b.attempts('c', null, (id) => id === 'a'))).toEqual(['r2'])
  })

  test('nothing while agents are paused, without an AI service, or before the server says it has one', () => {
    const b = book(reply('r2', 'running'), reply('r1', 'failed'))
    b.paused(true)
    expect(b.going('c', null)).toEqual([])
    expect(b.attempts('c', null, none)).toEqual([])
    b.paused(false)
    b.available(false)
    expect(b.going('c', null)).toEqual([])
    b.available(true)
    expect(ids(b.going('c', null))).toEqual(['r2'])
    const silent = new ReplyBook()
    silent.heard('c', [reply('r1', 'running')])
    expect(silent.going('c', null)).toEqual([])
  })

  test('a read that started before the news is older than it', () => {
    const b = book()
    const early = b.reading()
    b.heard('c', [reply('r1', 'done')])
    expect(b.read('c', early, [reply('r1', 'running')])).toBe(false)
    expect(b.going('c', null)).toEqual([])
    expect(b.read('c', b.reading(), [reply('r2', 'running')])).toBe(true)
    expect(ids(b.going('c', null))).toEqual(['r2'])
    const late = b.reading()
    b.forget('c')
    expect(b.read('c', late, [reply('r3', 'running')])).toBe(false)
    const old = b.reading()
    b.open({ available: true, paused: false })
    expect(b.read('c', old, [reply('r4', 'running')])).toBe(false)
  })

  test('a new snapshot takes away the replies from before it', () => {
    const b = book(reply('r2', 'running'), reply('r1', 'failed'))
    b.open({ available: true, paused: false })
    expect(b.going('c', null)).toEqual([])
    expect(b.attempts('c', null, none)).toEqual([])
  })

  test('one without the message that asked for it is still read', () => {
    const bare = AgentReply.decode({ id: 'r', status: 'running' })
    expect(bare).toMatchObject({ id: 'r', requestId: '', status: 'running' })
    expect(ids(book(bare).going('c', null))).toEqual(['r'])
  })

  test('one the server cancelled is said, with nothing to try, unless nobody asked for it', () => {
    const b = book(reply('r2', 'refused', { requestId: 'm2', reason: 'revoked', threadId: 't' }), reply('r1', 'failed'))
    expect(b.over('c', null, none)?.id).toBe('r2')
    expect(b.over('c', 't', none)?.id).toBe('r2')
    expect(b.over('c', 'u', none)).toBeNull()
    expect(b.attempts('c', null, none)).toEqual([])
    expect(book(reply('r1', 'refused', { picked: 'lead' })).over('c', null, none)).toBeNull()
    expect(book(reply('r2', 'done'), reply('r1', 'refused')).over('c', null, none)).toBeNull()
    expect(book(reply('r2', 'running', { picked: 'lead', reading: true }), reply('r1', 'refused')).over('c', null, none)?.id).toBe('r1')
  })

  test('why the server cancelled one is said only when it gave a reason this app knows', () => {
    expect(reply('r', 'refused', { reason: 'interrupted' }).refusal).toBe('routine')
    expect(reply('r', 'refused', { reason: 'revoked' }).refusal).toBe('access')
    for (const reason of ['something-new', 'timeout', '', null]) expect(reply('r', 'refused', { reason }).refusal).toBe('unknown')
    // The server stopped halfway: no routine changed.
    expect(reply('r', 'failed', { reason: 'interrupted' }).refusal).toBeNull()
    expect(reply('r', 'cancelled').refusal).toBeNull()
  })

  test("another go that a change took away doesn't come back with a read from before it", () => {
    const open = [reply('r2', 'failed', { reason: 'timeout' }), reply('r1', 'done', { truncated: true })]
    const shut = [reply('r2', 'failed', { reason: 'timeout', attemptUnavailable: true }), reply('r1', 'done', { truncated: true, attemptUnavailable: true })]
    const b = book(...open)
    const before = b.reading()
    const after = b.reading()
    expect(b.read('c', after, shut)).toBe(true)
    expect(b.attempts('c', null, none)).toEqual([])
    expect(b.over('c', null, none)?.id).toBe('r2')
    expect(b.read('c', before, open)).toBe(false)
    expect(b.attempts('c', null, none)).toEqual([])
  })

  test('one that failed and takes no other go is still said: access changed, or its agent was archived', () => {
    const late = { reason: 'timeout' }
    const shut = book(reply('r1', 'failed', { ...late, attemptUnavailable: true }))
    expect(shut.attempts('c', null, none)).toEqual([])
    expect(shut.over('c', null, none)?.id).toBe('r1')
    const put = book(reply('r1', 'failed', late))
    expect(put.over('c', null, none)).toBeNull()
    expect(put.attempts('c', null, () => true)).toEqual([])
    expect(put.over('c', null, () => true)?.id).toBe('r1')
    // The choice held that agent, and there may be others to choose: it still has its go.
    expect(book(reply('r1', 'failed', { ...late, picked: 'choosing' })).over('c', null, () => true)).toBeNull()
    expect(book(reply('r1', 'failed', { reason: 'revoked' })).over('c', null, none)).toBeNull()
    expect(book(reply('r1', 'cancelled', { attemptUnavailable: true })).over('c', null, none)).toBeNull()
  })

  test('a failure someone has to see to is told from one that passes', () => {
    for (const reason of ['not-configured', 'rejected', 'provider-unavailable', 'signed-out', 'plan-limit', 'program-missing', 'account-managed', 'account-private', 'spending-limit']) {
      expect(reply('r', 'failed', { reason }).lasting).toBe(true)
    }
    for (const reason of ['timeout', 'empty', 'interrupted', 'something-new', null]) expect(reply('r', 'failed', { reason }).lasting).toBe(false)
  })

  test('one already repeated, or that takes no other go, is gone; before the replies are read, nothing says so', () => {
    const open = reply('r1', 'failed')
    const b = book(open)
    expect(b.gone(open)).toBe(false)
    b.heard('c', [reply('r1', 'failed', { attemptUnavailable: true })])
    expect(b.gone(open)).toBe(true)
    b.heard('c', [reply('r2', 'pending')])
    expect(b.gone(open)).toBe(true)
    b.open({ available: true, paused: false })
    expect(b.gone(open)).toBe(false)
  })

  test('news says whether more moved than what each one reads or writes now', () => {
    const b = new ReplyBook()
    const step = { kind: 'wiki' }
    expect(b.heard('c', [reply('r1', 'running')])).toBe(true)
    expect(b.heard('c', [reply('r1', 'running', { step })])).toBe(false)
    expect(b.heard('c', [reply('r1', 'running', { step, draft: 'So' })])).toBe(false)
    // The same again: what changed isn't in the replies.
    expect(b.heard('c', [reply('r1', 'running', { step, draft: 'So' })])).toBe(true)
    expect(b.heard('c', [reply('r1', 'done', { question: { state: 'open' } })])).toBe(true)
    expect(b.heard('c', [reply('r1', 'done', { question: { state: 'closed' } })])).toBe(true)
    expect(b.heard('d', [reply('r1', 'running', { step })])).toBe(true)
  })

  test('of two reads on their way, the one that went out last stands', () => {
    const b = book()
    const [first, second] = [b.reading(), b.reading()]
    expect(b.read('c', second, [reply('r2', 'running')])).toBe(true)
    expect(b.read('c', first, [reply('r1', 'running')])).toBe(false)
    expect(ids(b.going('c', null))).toEqual(['r2'])
  })

  test('who is in a conversation or answers there changed: its replies are read again; only what is unread did: they are not', () => {
    const chat = (more: Record<string, JSON> = {}) => Conversation.decode({ id: 'c', kind: 'channel', name: 'team', members: ['a', 'b'], answers: 'lead', lead: 'a', unread: 1, ...more })
    const before = chat()
    expect(before.answersLike(chat({ unread: 4, topic: 'Launch', summary: 'So far' }))).toBe(true)
    const changes: Record<string, JSON>[] = [{ members: ['a'] }, { answers: 'auto' }, { answers: null, lead: null }, { lead: 'b' }, { archived: true }]
    for (const change of changes) {
      expect(before.answersLike(chat(change))).toBe(false)
    }
  })

  test('the opening says whether agents answer here and whether they are paused', () => {
    const s = decodeWith({ settings: { paused: true }, postgres: { methods: [], agents: { service: 'available', manage: false } } }, Snapshot)
    expect(s.replies).toEqual({ available: true, paused: true })
    expect(decodeWith({ postgres: { methods: [], agents: { service: 'unavailable', manage: true } } }, Snapshot).replies).toEqual({ available: false, paused: false })
    expect(decodeWith({}, Snapshot).replies).toEqual({ available: false, paused: false })
  })

  test('their news comes down the stream', () => {
    const event = (data: JSON) => {
      const i = Incoming.parse('message', JSON.stringify({ event: data }))
      return i?.kind === 'event' ? i.event : null
    }
    const news = event({ type: 'agent_replies', conversationId: 'c', replies: [{ id: 'r', agentId: 'a', conversationId: 'c', requestId: 'm', status: 'running', threadId: 't', createdAt: 2 }] })
    if (news?.kind !== 'agentReplies') throw new Error('agent_replies')
    expect(news.conversationId).toBe('c')
    expect(news.replies[0]).toMatchObject({ id: 'r', agentId: 'a', requestId: 'm', threadId: 't', status: 'running' })
    expect(event({ type: 'inbox' })).toEqual({ kind: 'inbox', inbox: null })
    expect(event({ type: 'agent_access', access: { service: 'unavailable', manage: false } })).toEqual({ kind: 'agentAccess', access: new AgentAccess(false, false) })
    expect(event({ type: 'agents_paused', paused: true })).toEqual({ kind: 'agentsPaused', paused: true })
  })

  const agentMessage = (text: string, more: Record<string, JSON> = {}): Message =>
    Message.decode({ id: 'm9', conversationId: 'c', author: { kind: 'agent', id: 'a' }, text, at: 9, ...more })

  test('the words so far take the place of the ones before: a repeated or late piece never doubles them', () => {
    const b = book(reply('r1', 'running'))
    expect(b.words('c', 'r1')).toBe('')
    expect(b.wrote('c', 'r1', 'Bom')).toBe(true)
    expect(b.wrote('c', 'r1', 'Bom dia')).toBe(true)
    expect(b.wrote('c', 'r1', 'Bom dia')).toBe(true)
    expect(b.words('c', 'r1')).toBe('Bom dia')
    // The model was asked again, from the start.
    b.wrote('c', 'r1', '')
    expect(b.words('c', 'r1')).toBe('')
  })

  test('news of the replies keeps the last words heard, over the older ones it brings', () => {
    const b = book(reply('r1', 'running'))
    b.wrote('c', 'r1', 'Bom dia, Ana')
    b.heard('c', [reply('r1', 'running', { draft: 'Bom', step: { kind: 'web' } })])
    expect(b.words('c', 'r1')).toBe('Bom dia, Ana')
    // Read without words: they may not be this person's to read any more.
    b.heard('c', [reply('r1', 'running')])
    expect(b.words('c', 'r1')).toBe('')
  })

  test('words heard before their reply is known wait for the read that brings it', () => {
    const b = new ReplyBook()
    b.open({ available: true, paused: false })
    const since = b.reading()
    expect(b.wrote('c', 'r1', 'Bom dia, Ana')).toBe(false)
    expect(b.read('c', since, [reply('r1', 'running', { draft: 'Bom' })])).toBe(true)
    expect(b.words('c', 'r1')).toBe('Bom dia, Ana')
  })

  test('after a lost connection the words are the ones the server reads back, whole', () => {
    const b = book(reply('r1', 'running'))
    b.wrote('c', 'r1', 'Bom')
    b.open({ available: true, paused: false })
    expect(b.going('c', null)).toEqual([])
    expect(b.words('c', 'r1')).toBe('')
    b.read('c', b.reading(), [reply('r1', 'running', { draft: 'Bom dia, Ana. Tudo' })])
    expect(b.words('c', 'r1')).toBe('Bom dia, Ana. Tudo')
    b.wrote('c', 'r1', 'Bom dia, Ana. Tudo certo?')
    expect(b.words('c', 'r1')).toBe('Bom dia, Ana. Tudo certo?')
  })

  test('one that ended while the connection was down is at work nowhere', () => {
    const b = book(reply('r1', 'running'))
    b.wrote('c', 'r1', 'Bom')
    b.open({ available: true, paused: false }, [])
    expect(b.working).toEqual([])
    b.read('c', b.reading(), [reply('r1', 'done')])
    expect(b.wrote('c', 'r1', 'Bom dia')).toBe(false)
    expect(b.going('c', null)).toEqual([])
    expect(b.working).toEqual([])
  })

  test("the agent's message takes the place of the reply it ends, before the news of it", () => {
    const b = book(reply('r2', 'running'), reply('r1', 'running', { agentId: 'b' }))
    b.wrote('c', 'r2', 'Bom dia ')
    const early = b.reading()
    expect(b.answered(agentMessage('Bom dia, Ana.'))).toBe(true)
    expect(ids(b.going('c', null))).toEqual(['r1'])
    // What was asked before the message came would bring it back.
    expect(b.read('c', early, [reply('r2', 'running', { draft: 'Bom' })])).toBe(false)
    // Late words of it don't either.
    expect(b.wrote('c', 'r2', 'Bom dia, Ana')).toBe(false)
    expect(ids(b.going('c', null))).toEqual(['r1'])
  })

  test("a message that isn't its answer leaves the reply going", () => {
    const writing = () => {
      const b = book(reply('r1', 'running', { threadId: 't' }))
      b.wrote('c', 'r1', 'Bom dia')
      return b
    }
    expect(writing().answered(agentMessage('Outra coisa', { threadId: 't' }))).toBe(false)
    expect(writing().answered(agentMessage('Bom dia, Ana.'))).toBe(false)
    expect(writing().answered(agentMessage('Bom dia, Ana.', { threadId: 't', author: { kind: 'agent', id: 'b' } }))).toBe(false)
    expect(writing().answered(agentMessage('Bom dia, Ana.', { threadId: 't', author: { kind: 'person', id: 'a' } }))).toBe(false)
    expect(writing().answered(agentMessage('Bom dia, Ana.', { threadId: 't' }))).toBe(true)
    expect(book(reply('r1', 'running', { picked: 'choosing' })).answered(agentMessage('Oi'))).toBe(false)
    expect(new ReplyBook().answered(agentMessage('Oi'))).toBe(false)
  })

  test('with two at work, the message ends the one whose words it goes on from', () => {
    const b = book(reply('r3', 'running'), reply('r2', 'running'), reply('r1', 'pending'))
    b.wrote('c', 'r3', 'Bom')
    expect(b.answered(agentMessage('Bom dia'))).toBe(true)
    expect(ids(b.going('c', null))).toEqual(['r1', 'r2'])
    expect(b.answered(agentMessage('Já vi'))).toBe(true)
    expect(ids(b.going('c', null))).toEqual(['r1'])
  })

  test('the words that became a message are not shown again, even if their reply is still at work', () => {
    const b = book(reply('r1', 'running'))
    b.wrote('c', 'r1', 'Bom dia')
    expect(b.answered(agentMessage('Bom dia, Ana.'))).toBe(true)
    // It answered someone else: this one goes on.
    b.read('c', b.reading(), [reply('r1', 'running', { draft: 'Bom dia' })])
    expect(ids(b.going('c', null))).toEqual(['r1'])
    expect(b.words('c', 'r1')).toBe('')
  })

  test('the message ends a reply still said to be waiting', () => {
    const b = book(reply('r1', 'pending'))
    expect(b.answered(agentMessage('Bom dia, Ana.'))).toBe(true)
    expect(b.going('c', null)).toEqual([])
  })

  test('words of a conversation this person left are not kept for when they come back', () => {
    const b = book(reply('r1', 'running'))
    b.wrote('c', 'r1', 'De antes')
    b.forget('c')
    b.read('c', b.reading(), [reply('r1', 'running', { draft: 'De agora' })])
    expect(b.words('c', 'r1')).toBe('De agora')
  })

  test('who is at work, wherever it is: from the opening, then from the news', () => {
    const opening = decodeWith(
      {
        conversations: [{ id: 'dm', kind: 'dm', name: 'z' }, { id: 'dm2', kind: 'dm', name: 'y' }],
        postgres: {
          methods: [],
          agents: { service: 'available', manage: false },
          pendingDms: ['dm', 'dm2', 'gone'],
          boardReplies: [
            { conversationId: 'c', requestId: 'm1', agentId: 'a', status: 'running', threadId: 't' },
            { conversationId: 'c', requestId: 'm1', agentId: 'b', status: 'done' },
            { conversationId: 'c', requestId: 'm2', agentId: 'c', status: 'pending', picked: 'choosing' },
            { conversationId: 'dm2', requestId: 'm3', agentId: 'y', status: 'pending', threadId: null },
          ],
        },
      },
      Snapshot,
    )
    const b = new ReplyBook()
    b.open(opening.replies, opening.atWork)
    const at = () => b.working.map((w) => [w.conversationId, w.threadId, w.agentId])
    expect(at()).toEqual([['c', 't', 'a'], ['dm2', null, 'y'], ['dm', null, 'z']])
    b.heard('c', [reply('r2', 'running', { step: { kind: 'web' } }), reply('r1', 'done')])
    expect(at()).toEqual([['c', null, 'a'], ['dm2', null, 'y'], ['dm', null, 'z']])
    expect(b.working[0].searching).toBe(true)
    b.heard('c', [reply('r2', 'done')])
    b.heard('dm', [])
    b.forget('dm2')
    expect(b.working).toEqual([])
  })

  test('the pause is said over the field to who talks to an agent alone, and in a channel to who has a reply it stopped', () => {
    const b = new ReplyBook()
    const over = (thread: string | null = null, alone = false): boolean => b.pausedOver('c', thread, alone)
    b.open({ available: true, paused: false })
    b.heard('c', [reply('r1', 'cancelled', { threadId: 't' })])
    expect([over(), over(null, true)]).toEqual([false, false])
    b.paused(true)
    expect([over(), over('t'), over('other'), over(null, true)]).toEqual([true, true, false, true])
    b.heard('c', [reply('r2', 'done', { requestId: 'm2' }), reply('r1', 'cancelled')])
    expect([over(), over(null, true)]).toEqual([false, true])
    // Without an AI service it isn't the pause that stops a reply there.
    b.heard('c', [reply('r1', 'cancelled')])
    b.available(false)
    expect([over(), over(null, true)]).toEqual([false, true])
    b.paused(false)
    expect(over(null, true)).toBe(false)
  })

  test('one that may still say nothing is not at work, nor is any while agents are paused or out', () => {
    const b = book(reply('r3', 'running', { picked: 'choosing' }), reply('r2', 'running', { picked: 'lead', reading: true }), reply('r1', 'pending'))
    expect(b.working).toHaveLength(1)
    b.paused(true)
    expect(b.working).toEqual([])
    b.paused(false)
    b.available(false)
    expect(b.working).toEqual([])
  })

  test('the words come down the stream', () => {
    const i = Incoming.parse('message', JSON.stringify({ event: { type: 'agent_draft', conversationId: 'c', replyId: 'r', draft: 'Bom dia' } }))
    expect(i?.kind === 'event' ? i.event : null).toEqual({ kind: 'agentDraft', conversationId: 'c', replyId: 'r', draft: 'Bom dia' })
    const broken = Incoming.parse('message', JSON.stringify({ event: { type: 'agent_draft', conversationId: 'c', replyId: 'r' } }))
    expect(broken?.kind === 'event' ? broken.event : null).toBeNull()
  })

  test('a whole answer is not the note left in place of one, nor a question, nor one taken back', () => {
    expect(agentMessage('Pronto.').isAnswer).toBe(true)
    expect(agentMessage('Não consegui.', { failed: true }).isAnswer).toBe(false)
    expect(agentMessage('Qual prazo?', { asked: true }).isAnswer).toBe(false)
    expect(agentMessage('').isAnswer).toBe(false)
    expect(agentMessage('Pronto.', { deletedAt: 9 }).isAnswer).toBe(false)
    expect(agentMessage('Oi', { author: { kind: 'person', id: 'p' } }).isAnswer).toBe(false)
  })
})
