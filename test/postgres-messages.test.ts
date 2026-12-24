// Writing a message on PostgreSQL, a person's or an agent's, through the one path both take (PostgresChat.write,
// src/core/message-routing.ts and message-store.ts): who it is news to and who hears of it, a reply's thread,
// what each author's kind adds in the same transaction, and that a failure in the middle of that transaction
// leaves nothing. The rules run without a database; the rest starts real PostgreSQL servers in Docker, so it runs
// only with POSTGRES_PROOF=1, as the PostgreSQL proof workflow does. No AI service is involved: the hooks agents
// plug in through are the test's own.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool, PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { type AgentGate, type ChatAgents, type ChatDelivery, PostgresChat, type SentMessage } from '../src/core/postgres/chat'
import { addressees, type NewMessage, replyThread, threadOf, visibleAt } from '../src/core/message-routing'
import { PostgresPeople } from '../src/core/postgres/people'
import type { Conversation, Message, Person } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

describe('the rules of a new message', () => {
  const owner: Person = { id: 'o', name: 'Owner', role: 'owner', about: '' }
  const ana: Person = { id: 'a', name: 'Ana', role: 'member', about: '' }
  const bia: Person = { id: 'b', name: 'Bia', role: 'member', about: '' }
  const channel: Conversation = { id: 'c', kind: 'channel', name: 'general', members: [], createdAt: 0 }
  const dm: Conversation = { id: 'd', kind: 'dm', name: 'agent-1', members: [], createdAt: 0 }
  const LIMIT = 1_000
  const message = (author: NewMessage['author'], at: number, conversationId = channel.id): NewMessage => ({ id: 'm', conversationId, author, text: 'hi', at })
  const ids = (people: Person[]): string[] => people.map((q) => q.id)

  it('keeps a thread, otherwise uses the team rule or the chosen setting', () => {
    const prompt = { id: 'm' }
    expect(replyThread(channel, prompt, false)).toBeUndefined()
    expect(replyThread({ ...channel, threads: true }, prompt, false)).toBe('m')
    expect(replyThread(channel, prompt, true)).toBe('m')
    expect(replyThread(channel, prompt, true, true)).toBeUndefined()
    expect(replyThread({ ...channel, pair: true }, prompt, true)).toBeUndefined()
    expect(replyThread(dm, prompt, true)).toBeUndefined()
    expect(replyThread({ ...dm, threads: true }, prompt, true)).toBe('m')
    for (const conv of [dm, channel, { ...channel, pair: true }]) expect(replyThread(conv, { ...prompt, threadId: 'root' }, true)).toBe('root')
  })

  it('makes a person message news to the others who read it and are not looking at it', () => {
    const to = addressees(message({ kind: 'person', id: ana.id }, LIMIT + 1), channel, [owner, ana, bia], (id) => id === bia.id, LIMIT)
    expect(ids(to.shown)).toEqual(['o', 'a', 'b'])
    expect(to.unread).toEqual(['o'])
  })

  it('makes an agent message news to everyone who reads it and is not looking at it, whoever asked', () => {
    const to = addressees(message({ kind: 'agent', id: ana.id }, LIMIT + 1), channel, [owner, ana, bia], (id) => id === owner.id, LIMIT)
    expect(ids(to.shown)).toEqual(['o', 'a', 'b'])
    expect(to.unread).toEqual(['a', 'b'])
  })

  it('tells nothing, and counts nothing, to whoever may not see a channel message from before the history limit', () => {
    const to = addressees(message({ kind: 'agent', id: 'agent-1' }, LIMIT - 1), channel, [owner, ana], () => false, LIMIT)
    expect(ids(to.shown)).toEqual(['o'])
    expect(to.unread).toEqual(['o'])
    // Outside channels, and without a limit, everyone who reads it sees it.
    expect(ids(addressees(message({ kind: 'person', id: owner.id }, LIMIT - 1, dm.id), dm, [owner, ana], () => false, LIMIT).shown)).toEqual(['o', 'a'])
    expect(visibleAt(ana, channel, LIMIT - 1, 0)).toBe(true)
  })

  it('puts a reply in the thread of a message of the same conversation the person may see, and nowhere else', () => {
    expect(threadOf(ana, channel, 'root', { conversationId: channel.id, threadId: null, at: LIMIT }, LIMIT)).toBe('root')
    expect(threadOf(ana, channel, 'reply', { conversationId: channel.id, threadId: 'root', at: LIMIT }, LIMIT)).toBe('root')
    expect(threadOf(ana, channel, 'elsewhere', { conversationId: dm.id, threadId: null, at: LIMIT }, LIMIT)).toBeUndefined()
    expect(threadOf(ana, channel, 'before', { conversationId: channel.id, threadId: null, at: LIMIT - 1 }, LIMIT)).toBeUndefined()
    expect(threadOf(owner, channel, 'before', { conversationId: channel.id, threadId: null, at: LIMIT - 1 }, LIMIT)).toBe('before')
    expect(threadOf(ana, channel, 'gone', undefined, LIMIT)).toBeUndefined()
  })
})

describe.skipIf(!PROOF)('writing a message on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool // the migration credentials, for looking from outside the application
  let pool: Pool
  let n = 0

  // One chat with hooks of the test's own: what `agents` saw of each person message, in and after its transaction.
  const server = (sent: (c: PoolClient, s: SentMessage) => Promise<void> = async () => undefined) => {
    const heard: ChatDelivery[] = []
    const seen: SentMessage[] = []
    const committed: Message[] = []
    const agents: ChatAgents = {
      service: () => 'unavailable',
      sent: async (c, s) => {
        seen.push(s)
        await sent(c, s)
      },
      committed: (m) => void committed.push(m)
    }
    const chat = new PostgresChat(pool, { revocations: revocationsOf(alpha), deliver: (out) => void heard.push(...out), agents })
    return { chat, heard, seen, committed }
  }

  const newcomer = async (): Promise<string> => {
    const { code } = await new PostgresAdministration(pool).createInvite(FIXTURE.owner, { role: 'member' })
    const out = await new PostgresPeople(pool).join(code, `Messages ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }

  // A closed channel of its own for each test, kept by the owner, with these people in it.
  const room = async (chat: PostgresChat, people: string[]): Promise<string> => {
    const id = `conversation-messages-${++n}`
    await sql.query(`INSERT INTO conversations (id, kind, name, created_by, created_at) VALUES ($1, 'channel', $1, $2, $3)`, [id, FIXTURE.owner, Date.now()])
    await chat.setChannelPeople({ id: FIXTURE.owner }, { id, people })
    await chat.idle()
    return id
  }

  const rows = async (conversationId: string): Promise<{ author_kind: string; author_id: string; text: string; thread_id: string | null }[]> =>
    (await sql.query('SELECT author_kind, author_id, text, thread_id FROM messages WHERE conversation_id = $1 ORDER BY seq', [conversationId])).rows
  const unreadOf = async (conversationId: string): Promise<string[]> =>
    (await sql.query<{ person_id: string }>('SELECT u.person_id FROM unread u JOIN messages m ON m.id = u.message_id WHERE m.conversation_id = $1 ORDER BY u.person_id', [conversationId])).rows.map((r) => r.person_id)
  const summary = (heard: ChatDelivery[], conversationId: string): string[] =>
    heard.flatMap((d) => {
      if (d.event.type === 'message' && d.event.message.conversationId === conversationId) return [`${d.to} message ${d.event.message.text}`]
      if (d.event.type === 'conversation' && d.event.conversation.id === conversationId) return [`${d.to} unread=${d.event.conversation.unread ?? 0}`]
      return []
    })
  const gate = (allowed: boolean, written: (c: PoolClient, m: Message) => Promise<void> = async () => undefined): AgentGate => ({ allowed: async () => allowed, written })

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(mkdtempSync(join(tmpdir(), 'pg-messages-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root, ['alpha']) as [ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
    pool = await startInstallation(alpha)
  }, 300_000)

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it("writes a person's message once, news to the others who read it but not to its writer or whoever is looking, and shows it to agents in its transaction", async () => {
    const { chat, heard, seen, committed } = server(async (c, s) => {
      // Inside the message's transaction: the message and its unread rows are already there.
      const own = await c.query('SELECT 1 FROM messages WHERE id = $1', [s.message.id])
      const news = await c.query('SELECT 1 FROM unread WHERE message_id = $1', [s.message.id])
      expect([own.rowCount, news.rowCount]).toEqual([1, 1])
      expect(committed).toEqual([])
    })
    const [ana, bia] = [await newcomer(), await newcomer()]
    const id = await room(chat, [ana, bia])
    expect(await chat.view({ id: bia }, id)).toBe(true)
    await chat.idle()
    heard.length = 0

    const message = await chat.sendMessage({ id: ana }, { conversationId: id, text: '  hello room  ' })
    await chat.idle()
    expect(message?.text).toBe('hello room')
    expect(await rows(id)).toEqual([{ author_kind: 'person', author_id: ana, text: 'hello room', thread_id: null }])
    expect(await unreadOf(id)).toEqual([FIXTURE.owner])
    expect(summary(heard, id).sort()).toEqual([`${FIXTURE.owner} message hello room`, `${FIXTURE.owner} unread=1`, `${ana} message hello room`, `${ana} unread=0`, `${bia} message hello room`, `${bia} unread=0`].sort())
    expect(seen.map((s) => [s.person.id, s.conversation.id, s.message.id, s.ownerId])).toEqual([[ana, id, message!.id, FIXTURE.owner]])
    expect(committed).toEqual([message])

    // Blank text writes nothing and tells no one, not even agents.
    heard.length = 0
    expect(await chat.sendMessage({ id: ana }, { conversationId: id, text: '   ' })).toBeUndefined()
    await chat.idle()
    expect(await rows(id)).toHaveLength(1)
    expect(heard).toEqual([])
    expect(seen).toHaveLength(1)
  })

  it("writes an agent's message as news to everyone who reads it, records it through its gate in the same transaction, and never shows it to agents", async () => {
    const { chat, heard, seen, committed } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    heard.length = 0
    const recorded: string[] = []
    const message = await chat.agentMessage(
      { conversationId: id, agentId: 'agent-1', text: 'an answer' },
      gate(true, async (c, m) => {
        // The gate records it in the message's transaction, after its unread rows.
        const news = await c.query<{ person_id: string }>('SELECT person_id FROM unread WHERE message_id = $1 ORDER BY person_id', [m.id])
        recorded.push(...news.rows.map((r) => r.person_id))
      })
    )
    await chat.idle()
    expect(await rows(id)).toEqual([{ author_kind: 'agent', author_id: 'agent-1', text: 'an answer', thread_id: null }])
    expect(recorded).toEqual([ana, FIXTURE.owner].sort())
    expect(await unreadOf(id)).toEqual([ana, FIXTURE.owner].sort())
    expect(summary(heard, id).sort()).toEqual([`${FIXTURE.owner} message an answer`, `${FIXTURE.owner} unread=1`, `${ana} message an answer`, `${ana} unread=1`].sort())
    expect(message?.author).toEqual({ kind: 'agent', id: 'agent-1' })
    expect(seen).toEqual([])
    expect(committed).toEqual([])
  })

  it('leaves no message, unread row or event when what a person message adds fails in the middle of its transaction, and the next one goes', async () => {
    let fail = true
    const { chat, heard, committed } = server(async () => {
      if (fail) throw new Error('simulated failure after the message was written')
    })
    const ana = await newcomer()
    const id = await room(chat, [ana])
    heard.length = 0
    await expect(chat.sendMessage({ id: ana }, { conversationId: id, text: 'never said' })).rejects.toThrow(/simulated failure/)
    await chat.idle()
    expect(await rows(id)).toEqual([])
    expect(await unreadOf(id)).toEqual([])
    expect(heard).toEqual([])
    expect(committed).toEqual([])

    fail = false
    await chat.sendMessage({ id: ana }, { conversationId: id, text: 'said once' })
    await chat.idle()
    expect((await rows(id)).map((r) => r.text)).toEqual(['said once'])
    expect(await unreadOf(id)).toEqual([FIXTURE.owner])
    expect(committed).toHaveLength(1)
  })

  it("leaves nothing when an agent's gate fails to record it, or no longer lets it go there", async () => {
    const { chat, heard } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    heard.length = 0
    const failing = gate(true, async () => {
      throw new Error('simulated failure while recording the answer')
    })
    await expect(chat.agentMessage({ conversationId: id, agentId: 'agent-1', text: 'never said' }, failing)).rejects.toThrow(/simulated failure/)
    expect(await chat.agentMessage({ conversationId: id, agentId: 'agent-1', text: 'not allowed' }, gate(false))).toBeUndefined()
    expect(await chat.agentMessage({ conversationId: 'conversation-that-is-not-there', agentId: 'agent-1', text: 'nowhere' }, gate(true))).toBeUndefined()
    await chat.idle()
    expect(await rows(id)).toEqual([])
    expect(await unreadOf(id)).toEqual([])
    expect(heard).toEqual([])
  })

  it('checks who reads the conversation again for each message, once its row is locked, for a person and an agent alike', async () => {
    const { chat, heard } = server()
    const [ana, bia] = [await newcomer(), await newcomer()]
    const id = await room(chat, [ana, bia])
    heard.length = 0
    // Bia is taken out while the messages wait for their turn: they reach only who reads it once they run.
    const out = chat.setChannelPeople({ id: FIXTURE.owner }, { id, people: [ana] })
    const theirs = chat.sendMessage({ id: ana }, { conversationId: id, text: 'after bia left' })
    const agents = chat.agentMessage({ conversationId: id, agentId: 'agent-1', text: 'an answer after bia left' }, gate(true))
    await Promise.all([out, theirs, agents])
    await chat.idle()
    expect(await unreadOf(id)).toEqual([ana, FIXTURE.owner, FIXTURE.owner].sort())
    expect(heard.filter((d) => d.to === bia).map((d) => d.event.type)).toEqual(['conversation_removed'])
    // And Bia can no longer write there.
    await expect(chat.sendMessage({ id: bia }, { conversationId: id, text: 'still here?' })).rejects.toThrow()
    // The counts follow the order the messages were written in: each includes the one before.
    expect(summary(heard, id).filter((s) => s.startsWith(FIXTURE.owner) && s.includes('unread'))).toEqual([`${FIXTURE.owner} unread=0`, `${FIXTURE.owner} unread=1`, `${FIXTURE.owner} unread=2`])
  })

  it('puts a reply in its thread, and a reply naming a message of another conversation outside any thread', async () => {
    const { chat } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    const first = await chat.sendMessage({ id: ana }, { conversationId: id, text: 'a question' })
    const reply = await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: id, text: 'an answer', threadId: first!.id })
    await chat.sendMessage({ id: ana }, { conversationId: id, text: 'a reply to the reply', threadId: reply!.id })
    await chat.sendMessage({ id: ana }, { conversationId: id, text: 'not a reply', threadId: FIXTURE.welcome })
    await chat.idle()
    expect((await rows(id)).map((r) => [r.text, r.thread_id])).toEqual([
      ['a question', null],
      ['an answer', first!.id],
      ['a reply to the reply', first!.id],
      ['not a reply', null]
    ])
  })

  it("keeps to the same rules for an agent's message: blank text writes nothing, and its thread is one of the conversation", async () => {
    const { chat, heard } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    const first = await chat.sendMessage({ id: ana }, { conversationId: id, text: 'a question' })
    const says = async (text: string, threadId?: string): Promise<string | undefined> => {
      const message = await chat.agentMessage({ conversationId: id, agentId: 'agent-1', text, ...(threadId === undefined ? {} : { threadId }) }, gate(true))
      return message?.id
    }
    await chat.idle()
    heard.length = 0
    await expect(says(' \n\t', first?.id)).resolves.toBeUndefined()
    await chat.idle()
    expect(heard).toStrictEqual([])

    const answer = await says('an answer', first?.id)
    await says('an answer to the answer', answer)
    await says('to another conversation', FIXTURE.welcome)
    await says('to a message that is not there', 'message-that-is-not-there')
    await chat.idle()
    const written = await rows(id)
    expect(written.map((r) => [r.text, r.thread_id])).toStrictEqual([
      ['a question', null],
      ['an answer', first?.id],
      ['an answer to the answer', first?.id],
      ['to another conversation', null],
      ['to a message that is not there', null]
    ])
  })
})
