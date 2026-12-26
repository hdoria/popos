// A person's message sent again on PostgreSQL (src/core/postgres/message-receipts.ts, PostgresChat.sendMessage): a
// page that lost the answer to a send asks again with the same clientId and the server writes it once, through the
// page's call (answerRpc) as through the chat. The same id with other content (text, thread, mode, attachments) is
// refused; two asks at once, in one server or in two, write once; a send that failed in its transaction leaves no
// receipt; a retry needs the access the person has now; the receipt keeps a digest, never the text; a send without an
// id writes each time, as before. The rules run without a database; the rest starts real PostgreSQL servers in
// Docker, so it runs only with POSTGRES_PROOF=1. No AI service is involved: the agents' hooks are the test's own.
import { readAttachments } from '../src/core/postgres/attachments'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool, PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { MockInstance } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { type ChatAgents, type ChatDelivery, PostgresChat, type SentMessage } from '../src/core/postgres/chat'
import { contentHash, isClientId, RECEIPT_RETENTION_MS, resend } from '../src/core/postgres/message-receipts'
import { pruneReceipts } from '../src/core/postgres/message-store'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { answerRpc } from '../src/core/postgres/server-messages'
import { PostgresChatPages } from '../src/server/postgres-chat'
import { setLang } from '../src/shared/lang'
import { limitError, paramsError } from '../src/shared/rpc-shapes'
import type { Message } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

describe('the rule of a message sent again', () => {
  const upload = (name: string, data = 'AAAA') => ({ name, data })
  const files = (...uploads: ReturnType<typeof upload>[]) => readAttachments([], uploads)
  const base = { text: 'Reunião às 10h' }

  it('matches the same content however its line breaks, Unicode form and ends came', () => {
    expect(contentHash({ text: '  linha um\r\nlinha dois  ' })).toBe(contentHash({ text: 'linha um\nlinha dois' }))
    expect(contentHash({ text: 'Reunia\u0303o' })).toBe(contentHash({ text: 'Reunião' }))
    expect(contentHash(base)).toMatch(/^[0-9a-f]{64}$/)
    expect(contentHash({ ...base, attachments: files(upload('a.txt')) })).toBe(contentHash({ ...base, attachments: files({ data: 'AAAA', name: 'a.txt' }) }))
  })

  it('tells apart the text, the thread, the mode, its target and each attachment', () => {
    const all = [
      base,
      { text: 'Reunião às 11h' },
      { ...base, threadId: 'root-1' },
      { ...base, threadId: 'root-2' },
      { ...base, mode: 'steer' },
      { ...base, mode: 'steer', steerTo: 'reply-1' },
      { ...base, attachments: files(upload('a.txt')) },
      { ...base, attachments: files(upload('a.txt', 'AAAB')) },
      { ...base, attachments: files(upload('b.txt')) },
      { ...base, attachments: files(upload('a.txt'), upload('b.txt')) },
      { ...base, attachments: files(upload('b.txt'), upload('a.txt')) }
    ]
    expect(new Set(all.map(contentHash)).size).toBe(all.length)
  })

  it('writes a send with no receipt, answers one with the same content and refuses other content', () => {
    const hash = contentHash(base)
    expect(resend(undefined, hash)).toEqual({ kind: 'write' })
    expect(resend({ messageId: 'm1', contentHash: hash }, hash)).toEqual({ kind: 'sent', messageId: 'm1' })
    expect(resend({ messageId: null, contentHash: hash }, hash)).toEqual({ kind: 'sent', messageId: null })
    expect(resend({ messageId: 'm1', contentHash: hash }, contentHash({ text: 'outra' }))).toEqual({ kind: 'conflict' })
    // Its author edited or deleted it since: nothing says what was sent, and the send still writes nothing.
    expect(resend({ messageId: 'm1', contentHash: null }, hash)).toStrictEqual({ kind: 'sent', messageId: 'm1' })
  })

  it('takes an id of 1 to 100 visible characters, and refuses at the door one too long or of another type', () => {
    expect(isClientId('9b3c6a52-6a1e-4f4b-9d9e-2f1c1a0b7e11')).toBe(true)
    for (const id of ['', ' ', 'com espaço', 'x'.repeat(101), 'linha\n', 'acentuação', 7]) expect(isClientId(id), String(id)).toBe(false)
    expect(paramsError('sendMessage', { conversationId: 'c', text: 'oi', clientId: 7 })).toMatch(/clientId/)
    expect(paramsError('sendMessage', { conversationId: 'c', text: 'oi', clientId: 'ok-1' })).toBeUndefined()
    expect(paramsError('sendMessage', { conversationId: 'c', text: 'oi' })).toBeUndefined()
    expect(limitError('sendMessage', { conversationId: 'c', text: 'oi', clientId: 'x'.repeat(101) })).toMatch(/clientId/)
  })
})

describe.skipIf(!PROOF)('a message sent again on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool // migration credentials, for looking from outside the application
  let pool: Pool
  const pools: Pool[] = []
  let n = 0

  // A chat with agents' hooks of the test's own: every message they were shown, in and after its transaction.
  const server = (on: Pool = pool, sent: (c: PoolClient, s: SentMessage) => Promise<void> = async () => undefined) => {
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
    return { chat: new PostgresChat(on, { revocations: revocationsOf(alpha), deliver: (out) => void heard.push(...out), agents }), heard, seen, committed }
  }

  const newcomer = async (): Promise<string> => {
    const { code } = await new PostgresAdministration(pool).createInvite(FIXTURE.owner, { role: 'member' })
    const out = await new PostgresPeople(pool).join(code, `Receipts ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }

  // A closed channel of its own for each test, kept by the owner, with these people in it.
  const room = async (chat: PostgresChat, people: string[]): Promise<string> => {
    const id = `conversation-receipts-${++n}`
    await sql.query(`INSERT INTO conversations (id, kind, name, created_by, created_at) VALUES ($1, 'channel', $1, $2, $3)`, [id, FIXTURE.owner, Date.now()])
    await chat.setChannelPeople({ id: FIXTURE.owner }, { id, people })
    await chat.idle()
    return id
  }

  const count = async (query: string, values: unknown[]): Promise<number> => (await sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${query}`, values)).rows[0]!.n
  const messagesIn = (conversationId: string): Promise<number> => count('messages WHERE conversation_id = $1', [conversationId])
  const receiptsIn = (conversationId: string): Promise<number> => count('message_receipts WHERE conversation_id = $1', [conversationId])
  const unreadIn = (conversationId: string): Promise<number> => count('unread u JOIN messages m ON m.id = u.message_id WHERE m.conversation_id = $1', [conversationId])
  const told = (heard: ChatDelivery[], conversationId: string): number => heard.filter((d) => d.event.type === 'message' && d.event.message.conversationId === conversationId).length
  const why = async (p: Promise<unknown>): Promise<string> => {
    try {
      await p
      return 'ok'
    } catch (error) {
      return `${error instanceof Refusal ? 'refusal' : 'failure'}: ${(error as Error).message}`
    }
  }

  // A pool whose connections answer the next COMMIT as lost: the database commits, the server hears a failure.
  const losingCommits = (base: Pool): { pool: Pool; loseNext: () => void } => {
    let lose = false
    const wrap = (client: PoolClient): PoolClient =>
      new Proxy(client, {
        get(target, key) {
          if (key === 'query')
            return async (...args: Parameters<PoolClient['query']>) => {
              const out = await (target.query as (...a: unknown[]) => Promise<unknown>)(...args)
              if (args[0] === 'COMMIT' && lose) {
                lose = false
                throw new Error('Connection terminated unexpectedly')
              }
              return out
            }
          const value = Reflect.get(target, key)
          return typeof value === 'function' ? value.bind(target) : value
        }
      })
    const wrapped = new Proxy(base, {
      get(target, key) {
        if (key === 'connect') return async () => wrap(await target.connect())
        const value = Reflect.get(target, key)
        return typeof value === 'function' ? value.bind(target) : value
      }
    })
    return { pool: wrapped, loseNext: () => void (lose = true) }
  }

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-receipts-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root, ['alpha']) as [ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
    pool = await startInstallation(alpha)
    pools.push(pool)
  }, 300_000)

  afterAll(async () => {
    for (const p of pools.splice(0)) await p.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('writes a send once through the page call when it is asked again with the same id: one message, one unread row each, one event, one look by agents', async () => {
    const { chat, heard, seen, committed } = server()
    const [ana, bia] = [await newcomer(), await newcomer()]
    const id = await room(chat, [ana, bia])
    heard.length = 0
    const params = { conversationId: id, text: 'Orçamento aprovado', clientId: 'page-send-1' }
    expect(await answerRpc(chat, { id: ana }, 'sendMessage', params)).toBeUndefined()
    await chat.idle()
    expect(await answerRpc(chat, { id: ana }, 'sendMessage', { ...params, text: '  Orçamento aprovado\r\n' })).toBeUndefined()
    await chat.idle()
    expect(await messagesIn(id)).toBe(1)
    expect(await receiptsIn(id)).toBe(1)
    expect(await unreadIn(id)).toBe(2) // the owner and Bia; never twice
    expect(told(heard, id)).toBe(3) // owner, Ana and Bia, once each
    expect(seen).toHaveLength(1)
    expect(committed).toHaveLength(1)
    // The chat answers the retry with the message the first send wrote.
    const again = await chat.sendMessage({ id: ana }, params)
    expect(again).toEqual(committed[0])

    // The receipt keeps who, where, the id and a digest: never the text.
    const receipt = (await sql.query('SELECT * FROM message_receipts WHERE conversation_id = $1', [id])).rows[0]
    expect(Object.keys(receipt).sort()).toEqual(['at', 'client_id', 'content_hash', 'conversation_id', 'message_id', 'person_id'])
    expect(receipt).toMatchObject({ person_id: ana, conversation_id: id, client_id: 'page-send-1', message_id: committed[0]!.id })
    expect(receipt.content_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(JSON.stringify(receipt)).not.toContain('Orçamento')
  })

  it('refuses the same id with other text, thread, mode or attachments, and writes nothing for it', async () => {
    const { chat, heard } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    const first = (await chat.sendMessage({ id: ana }, { conversationId: id, text: 'primeira', clientId: 'page-send-2' }))!
    await chat.idle()
    heard.length = 0
    const same = { conversationId: id, text: 'primeira', clientId: 'page-send-2' }
    for (const other of [{ ...same, text: 'outra coisa' }, { ...same, threadId: first.id }, { ...same, mode: 'steer' }, { ...same, files: [{ name: 'a.txt', data: 'AAAA' }] }]) {
      expect(await why(answerRpc(chat, { id: ana }, 'sendMessage', other)), JSON.stringify(other)).toBe('refusal: Another message already uses this ID. Send this draft as a new message.')
    }
    await chat.idle()
    expect(await messagesIn(id)).toBe(1)
    expect(heard).toEqual([])
    expect(await why(answerRpc(chat, { id: ana }, 'sendMessage', { ...same, clientId: 'com espaço' }))).toMatch(/^refusal: .*clientId/)
    expect(await why(answerRpc(chat, { id: ana }, 'sendMessage', { ...same, clientId: 'x'.repeat(101) }))).toMatch(/^refusal: .*clientId/)
    expect(await messagesIn(id)).toBe(1)
  })

  it('writes each send without an id, and each send with a new id, even with the same words', async () => {
    const { chat } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    await answerRpc(chat, { id: ana }, 'sendMessage', { conversationId: id, text: 'ok' })
    await answerRpc(chat, { id: ana }, 'sendMessage', { conversationId: id, text: 'ok' })
    await answerRpc(chat, { id: ana }, 'sendMessage', { conversationId: id, text: 'ok', clientId: 'page-a' })
    await answerRpc(chat, { id: ana }, 'sendMessage', { conversationId: id, text: 'ok', clientId: 'page-b' })
    await chat.idle()
    expect(await messagesIn(id)).toBe(4)
    expect(await receiptsIn(id)).toBe(2)
  })

  it('scopes an id to its person and conversation: someone else, or another conversation, writes its own message', async () => {
    const { chat } = server()
    const [ana, bia] = [await newcomer(), await newcomer()]
    const [one, two] = [await room(chat, [ana, bia]), await room(chat, [ana])]
    for (const [who, where] of [[ana, one], [bia, one], [ana, two]] as const) await chat.sendMessage({ id: who }, { conversationId: where, text: 'mesmo id', clientId: 'shared-id' })
    await chat.idle()
    expect([await messagesIn(one), await messagesIn(two)]).toEqual([2, 1])
  })

  it('writes once when the same send arrives twice at once, in one server or in two', async () => {
    const one = server()
    const ana = await newcomer()
    const id = await room(one.chat, [ana])
    const params = { conversationId: id, text: 'ao mesmo tempo', clientId: 'page-race-1' }
    const together = await Promise.all([one.chat.sendMessage({ id: ana }, params), one.chat.sendMessage({ id: ana }, params)])
    expect(together[0]!.id).toBe(together[1]!.id)

    // Two processes on the same installation: the conversation's row decides the turn, and the receipt answers the second.
    const other = await startInstallation(alpha)
    pools.push(other)
    const two = server(other)
    const racing = { ...params, clientId: 'page-race-2' }
    const apart = await Promise.all([one.chat.sendMessage({ id: ana }, racing), two.chat.sendMessage({ id: ana }, racing), one.chat.sendMessage({ id: ana }, racing), two.chat.sendMessage({ id: ana }, racing)])
    await Promise.all([one.chat.idle(), two.chat.idle()])
    expect(new Set(apart.map((m) => m!.id)).size).toBe(1)
    expect(await messagesIn(id)).toBe(2)
    expect(await receiptsIn(id)).toBe(2)
    expect(one.seen.length + two.seen.length).toBe(2)
  })

  it('writes once when the answer to a committed send is lost on its way back, and the page asks again', async () => {
    const lossy = losingCommits(pool)
    const { chat, heard, committed } = server(lossy.pool)
    const ana = await newcomer()
    const id = await room(chat, [ana])
    heard.length = 0
    const params = { conversationId: id, text: 'depois do commit', clientId: 'page-lost-1' }
    lossy.loseNext()
    expect(await why(answerRpc(chat, { id: ana }, 'sendMessage', params))).toBe('failure: Connection terminated unexpectedly')
    await chat.idle()
    // Written, though the server heard a failure: no one was told and no agent was asked after it.
    expect(await messagesIn(id)).toBe(1)
    expect(committed).toEqual([])
    expect(await answerRpc(chat, { id: ana }, 'sendMessage', params)).toBeUndefined()
    await chat.idle()
    expect(await messagesIn(id)).toBe(1)
    expect(await receiptsIn(id)).toBe(1)
    expect(committed).toEqual([])
    expect(heard).toEqual([])
  })

  it('leaves no receipt when the send failed in its transaction, so asking again writes it once', async () => {
    let fail = true
    const { chat, committed } = server(pool, async () => {
      if (fail) throw new Error('simulated failure after the message was written')
    })
    const ana = await newcomer()
    const id = await room(chat, [ana])
    const params = { conversationId: id, text: 'na segunda vez', clientId: 'page-rollback-1' }
    expect(await why(chat.sendMessage({ id: ana }, params))).toBe('failure: simulated failure after the message was written')
    expect([await messagesIn(id), await receiptsIn(id), await unreadIn(id)]).toEqual([0, 0, 0])
    fail = false
    await chat.sendMessage({ id: ana }, params)
    await chat.sendMessage({ id: ana }, params)
    await chat.idle()
    expect([await messagesIn(id), await receiptsIn(id)]).toEqual([1, 1])
    expect(committed).toHaveLength(1)
  })

  it('asks for the access the person has now before answering with what was sent: out of the channel, or out of the installation, it is refused', async () => {
    const { chat } = server()
    const [ana, bia] = [await newcomer(), await newcomer()]
    const id = await room(chat, [ana, bia])
    const params = { conversationId: id, text: 'antes de sair', clientId: 'page-access-1' }
    await chat.sendMessage({ id: bia }, params)
    await chat.setChannelPeople({ id: FIXTURE.owner }, { id, people: [ana] })
    await chat.idle()
    expect(await why(answerRpc(chat, { id: bia }, 'sendMessage', params))).toBe("refusal: That conversation belongs to someone else.")
    await sql.query('UPDATE people SET removed_at = $2 WHERE id = $1', [ana, Date.now()])
    await chat.sendMessage({ id: FIXTURE.owner }, { ...params, clientId: 'page-access-2' })
    expect(await why(chat.sendMessage({ id: ana }, { ...params, clientId: 'page-access-2' }))).toBe('refusal: That person is no longer here.')
    expect(await messagesIn(id)).toBe(2)
  })

  it('writes nothing when the message a send wrote was deleted since: it was sent', async () => {
    const { chat } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    const params = { conversationId: id, text: 'apagada depois', clientId: 'page-deleted-1' }
    const sent = (await chat.sendMessage({ id: ana }, params))!
    await sql.query('DELETE FROM messages WHERE id = $1', [sent.id])
    expect(await chat.sendMessage({ id: ana }, params)).toBeUndefined()
    expect(await messagesIn(id)).toBe(0)
    expect((await sql.query('SELECT message_id FROM message_receipts WHERE client_id = $1', [params.clientId])).rows).toEqual([{ message_id: null }])
  })

  it('recognizes a send for its whole window, forgets it afterwards, and never forgets where a to-do went', async () => {
    const { chat } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    const now = Date.now()
    const send = async (clientId: string, at: number): Promise<Message | undefined> => await chat.sendMessage({ id: ana }, { clientId, conversationId: id, text: clientId }, at)
    const late = await send('page-late', now - RECEIPT_RETENTION_MS - 1)
    const last = await send('page-last-moment', now - RECEIPT_RETENTION_MS)
    const board = await send('page-board', now - RECEIPT_RETENTION_MS * 10)
    await sql.query("UPDATE message_receipts SET client_id = 'task board-1' WHERE message_id = $1", [board?.id])

    await pruneReceipts(pool, now)

    const left = await sql.query<{ client_id: string }>('SELECT client_id FROM message_receipts WHERE conversation_id = $1 ORDER BY client_id', [id])
    expect(left.rows).toStrictEqual([{ client_id: 'page-last-moment' }, { client_id: 'task board-1' }])
    // The messages stay. Within the window asking again answers with the first; past it, it is a new send.
    const [again, anew] = [await send('page-last-moment', now), await send('page-late', now)]
    expect(again?.id).toBe(last?.id)
    expect(anew?.id).not.toBe(late?.id)
    await chat.idle()
    await expect(messagesIn(id)).resolves.toBe(4)
  })

  it('forgets old sends when the server starts and once a day after', async () => {
    const { chat } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    const old = Date.now() - RECEIPT_RETENTION_MS - 1
    const send = async (clientId: string): Promise<Message | undefined> => await chat.sendMessage({ id: ana }, { clientId, conversationId: id, text: clientId }, old)
    const pages = new PostgresChatPages(pool, revocationsOf(alpha), { installation: { name: alpha.identity.name } })
    let asked: MockInstance<Pool['query']> | undefined
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      await send('page-before-start')
      await pages.start()
      await expect(receiptsIn(id)).resolves.toBe(0)
      await send('page-while-running')
      await expect(receiptsIn(id)).resolves.toBe(1)
      // A day at once would ask for 1,440 of the sweeps a server does a minute apart, all before this cleanup. On a slow
      // machine it then gets no connection in the pool's 5 s and fails, to be tried again only the next day.
      // oxlint-disable-next-line typescript/dot-notation -- private to the server, and the types still know its name
      clearInterval(pages['sweep'])
      asked = vi.spyOn(pool, 'query')
      vi.advanceTimersByTime(24 * 60 * 60_000)
      await Promise.all(asked.mock.results.map(async (r) => {
        await r.value
      }))
      await expect(receiptsIn(id)).resolves.toBe(0)
    } finally {
      asked?.mockRestore()
      await pages.stop()
      vi.useRealTimers()
    }
  }, 60_000)
})
