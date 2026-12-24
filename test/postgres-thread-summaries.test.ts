import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresChat } from '../src/core/postgres/chat'
import type { AgentService, ReplyRequest } from '../src/core/postgres/openai-responses'
import { Refusal } from '../src/core/postgres/refusal'
import { ThreadSummaries, threadInput } from '../src/core/postgres/thread-summaries'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { AGENT_LIMITS } from '../src/shared/agents'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member, general, closed, welcome } = FIXTURE
const at = 1_800_000_000_000
const answer = { ok: true as const, text: '  Agreed  ', cut: false }

describe('text sent for one thread', () => {
  const root = { kind: 'person', text: 'Start', at: 1 }
  const replies = Array.from({ length: 20 }, (_, i) => ({ kind: 'agent', text: String(21 - i), at: 21 - i }))

  it('reserves space for the root and orders the newest replies by when they were sent', () => {
    const { input, until } = threadInput(root, replies)
    expect(input).toHaveLength(AGENT_LIMITS.contextMessages)
    expect(input[0]).toEqual({ role: 'user', text: 'Start' })
    expect(input.slice(1)).toEqual(replies.slice(0, input.length - 1).reverse().map(r => ({ role: 'assistant', text: r.text })))
    expect(until).toBe(21)
  })

  it('omits empty and system entries and bounds individual turns and the whole input', () => {
    expect(threadInput({ ...root, text: '  ' }, [{ ...root, kind: 'system' }])).toEqual({ input: [], until: 0 })
    const { input } = threadInput(root, replies.map(r => ({ ...r, text: 'x'.repeat(20_000) })))
    expect(input[1]!.text).toHaveLength(AGENT_LIMITS.input)
    expect(input.reduce((n, m) => n + m.text.length, 0)).toBeLessThanOrEqual(AGENT_LIMITS.context)
  })

  it('refuses an offline generation and invalid edits before opening a transaction', async () => {
    const offline = new ThreadSummaries({ connect: () => { throw new Error('unexpected connection') } } as never)
    await expect(offline.summarize(owner, 'start')).rejects.toBeInstanceOf(Refusal)
    for (const text of ['x'.repeat(20_001), 'x\0']) await expect(offline.edit(owner, 'start', text, 0)).rejects.toBeInstanceOf(Refusal)
    for (const version of [undefined, -1, 1.1, NaN]) {
      await expect(offline.edit(owner, 'start', 'Draft', version as number)).rejects.toBeInstanceOf(Refusal)
    }
  })
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('thread summaries on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let chat: PostgresChat
  const savedTexts: string[] = []
  const read = async (rootId: string) => (await pool.query<{ text: string | null; at: string; until: string }>(
    'SELECT thread_summary AS text, thread_summary_at AS at, thread_summary_until AS until FROM messages WHERE id = $1', [rootId]
  )).rows[0]!
  const changed = async (id: string, rootId: string) => {
    const saved = await read(rootId)
    savedTexts.push([id, rootId, saved.text].join('/'))
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'thread-summaries-'))
    await prepareProof(root)
    const [alpha] = loadProof(root)
    pool = await startInstallation(alpha!)
    chat = new PostgresChat(pool, { revocations: revocationsOf(alpha!), deliver: () => {} })
    await new PostgresAdministration(pool).createInvite(owner, { role: 'member' }, at)
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('agent', 'Iris', 'iris', 1, 1)`)
    await pool.query(`INSERT INTO conversations (id, kind, name, closed, pair, archived, owner, created_by, created_at) VALUES
      ('dm', 'dm', 'agent', false, false, false, $2, $2, 1),
      ('pair', 'channel', 'pair', true, true, false, null, $1, 1),
      ('archive', 'channel', 'archive', true, false, true, null, $1, 1),
      ('room', 'channel', 'room', true, false, false, null, $1, 1)`, [owner, member])
    await pool.query(`INSERT INTO conversation_people (conversation_id, person_id, joined_at)
      VALUES ('pair', $1, 1), ('pair', $2, 1), ('archive', $1, 1), ('room', $1, 1)`, [owner, member])
    await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, text, at, thread_id) VALUES
      ('start', $1, 'person', 'Root', $3, null),
      ('reply', $1, 'agent', 'Reply', $4, 'start'),
      ('early', $1, 'person', 'Old history', 1, 'start'),
      ('other', $1, 'person', 'Other topic', $3, null),
      ('stray', $2, 'person', 'Wrong channel', $4, 'start'),
      ('dm-root', 'dm', 'person', 'DM root', $3, null),
      ('dm-secret', 'dm', 'person', 'Elsewhere in DM', $4, null),
      ('pair-root', 'pair', 'person', 'Private', $3, null),
      ('archived', 'archive', 'person', 'Archived', $3, null),
      ('inside', 'room', 'person', 'Closed', $3, null),
      ('race', $2, 'person', 'Original', $3, null),
      ('second', $2, 'person', 'Independent', $3, null)`, [general, closed, at, at + 1])
    await pool.query(`INSERT INTO message_attachments (id, message_id, ordinal, kind, name, mime, size, data, created_at)
      VALUES ('file', 'start', 0, 'text', 'private.txt', 'text/plain', 4, 'file', 1)`)
    await pool.query(`UPDATE conversations SET summary = 'Private background', summary_at = 1 WHERE id = 'dm'`)
    await pool.query(`INSERT INTO personal_memories (id, owner, body, created_at, confirmed_at) VALUES ('note', $1, 'My note', 1, 1)`, [member])
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('sends only the root and its own visible replies, commits before notifying and preserves coverage on edits', async () => {
    const calls: ReplyRequest[] = []
    const store = new ThreadSummaries(pool, { model: 'fake', reply: async r => { calls.push(r); return answer } }, changed)
    await store.summarize(owner, 'start')
    expect(calls[0]?.waits).toBeTypeOf('function')
    expect(calls.map(({ still: _still, waits: _waits, ...sent }) => sent)).toEqual([{ instructions: expect.any(String), maxOutputTokens: AGENT_LIMITS.outputTokens, input: [
      { role: 'user', text: 'Root' }, { role: 'assistant', text: 'Reply' }
    ] }])
    const saved = await read('start')
    expect(saved).toEqual({ text: 'Agreed', until: String(at + 1), at: expect.any(String) })
    expect(savedTexts).toContain(`${general}/start/Agreed`)
    await store.edit(owner, 'start', '  Updated  ', Number(saved.at))
    await expect(store.edit(owner, 'start', 'stale', Number(saved.at))).rejects.toBeInstanceOf(Refusal)
    const edited = await read('start')
    expect(edited).toMatchObject({ text: 'Updated', until: String(at + 1) })
    expect(Number(edited.at)).toBeGreaterThan(Number(saved.at))
    await store.edit(owner, 'start', '', Number(edited.at))
    await expect(store.edit(owner, 'start', 'stale', 0)).rejects.toBeInstanceOf(Refusal)
    expect(await read('start')).toMatchObject({ text: '', until: String(at + 1) })
    expect(savedTexts.filter(t => t.includes('/start/'))).toEqual(['Agreed', 'Updated', ''].map(t => `${general}/start/${t}`))
  })

  it('refuses hidden, unmanageable, archived and private pair conversations, old roots and nested replies before dispatch', async () => {
    const calls: ReplyRequest[] = []
    const store = new ThreadSummaries(pool, { model: 'fake', reply: async r => { calls.push(r); return answer } })
    for (const [id, rootId] of [[member, 'other'], [member, 'race'], [owner, 'pair-root'], [owner, 'archived'], [owner, 'dm-root'],
      [owner, welcome], [owner, 'missing'], [owner, 'reply'], ['removed', 'start']] as const) {
      await expect(store.edit(id, rootId, 'no', 0)).rejects.toBeInstanceOf(Refusal)
      await expect(store.summarize(id, rootId)).rejects.toBeInstanceOf(Refusal)
    }
    expect(calls).toEqual([])
    await expect(pool.query(`UPDATE messages SET thread_summary = 'wrong', thread_summary_at = 1, thread_summary_until = 1 WHERE id = 'reply'`))
      .rejects.toMatchObject({ constraint: 'messages_thread_summary' })
  })

  it('keeps a DM private, excludes personal background and checks invocation rights again after a response', async () => {
    const admin = new PostgresAdministration(pool)
    const calls: ReplyRequest[] = []
    const store = new ThreadSummaries(pool, { model: 'fake', reply: async r => {
      calls.push(r)
      await admin.setMemberPermissions(owner, ['post'])
      return answer
    } }, changed)
    try {
      await expect(store.summarize(member, 'dm-root')).rejects.toBeInstanceOf(Refusal)
      await expect(store.summarize(member, 'dm-root')).rejects.toBeInstanceOf(Refusal)
      expect(calls.map(r => r.input)).toEqual([[{ role: 'user', text: 'DM root' }]])
      expect((await read('dm-root')).text).toBeNull()
      await store.edit(member, 'dm-root', 'Private summary', 0)
      expect(savedTexts.filter(t => t.includes('/dm-root/'))).toEqual(['dm/dm-root/Private summary'])
    } finally {
      await admin.setMemberPermissions(owner, [...MEMBER_DEFAULTS])
    }
  })

  it('lets other roots proceed while waiting, rejects duplicate calls and gives newer edits precedence', async () => {
    let store: ThreadSummaries
    const service: AgentService = { model: 'fake', reply: async r => {
      if (r.input[0]?.text === 'Original') {
        await expect(store.summarize(owner, 'race')).rejects.toBeInstanceOf(Refusal)
        await store.summarize(owner, 'second')
        await store.edit(owner, 'race', 'Keep this', 0)
      }
      return answer
    } }
    store = new ThreadSummaries(pool, service)
    await expect(store.summarize(owner, 'race')).rejects.toBeInstanceOf(Refusal)
    expect(await read('race')).toMatchObject({ text: 'Keep this', until: '0' })
    expect(await read('second')).toMatchObject({ text: 'Agreed', until: String(at) })
  })

  it('discards tool calls, incomplete responses and results for changed source text without publishing', async () => {
    const outcomes = [
      { ...answer, calls: [{ name: 'create_channel', arguments: '{}' }] },
      { ...answer, cut: true },
      { ...answer, text: '  ' }
    ]
    const store = new ThreadSummaries(pool, { model: 'fake', reply: async () => {
      const next = outcomes.shift()
      if (next) return next
      await pool.query(`UPDATE messages SET text = 'Changed source' WHERE id = 'other'`)
      return answer
    } }, changed)
    for (let i = 0; i < 4; i++) await expect(store.summarize(owner, 'other')).rejects.toBeInstanceOf(Refusal)
    expect((await pool.query(`SELECT text, thread_summary FROM messages WHERE id = 'other'`)).rows)
      .toEqual([{ text: 'Changed source', thread_summary: null }])
    expect(savedTexts.some(t => t.includes('/other/'))).toBe(false)
  })

  it('drops a late result on a membership change and refuses a new keeper who joined after the root in the same millisecond', async () => {
    const store = new ThreadSummaries(pool, { model: 'fake', reply: async () => {
      await chat.setChannelPeople({ id: owner }, { id: 'room', people: [owner, member] }, at)
      return answer
    } }, changed)
    await expect(store.summarize(owner, 'inside')).rejects.toBeInstanceOf(Refusal)
    expect((await read('inside')).text).toBeNull()
    await store.edit(owner, 'inside', 'For earlier readers', 0)
    expect(savedTexts.filter(t => t.includes('/inside/'))).toEqual(['room/inside/For earlier readers'])
    await pool.query(`UPDATE conversations SET created_by = $1 WHERE id = 'room'`, [member])
    await expect(store.edit(member, 'inside', 'override', Number((await read('inside')).at))).rejects.toBeInstanceOf(Refusal)
    await expect(store.summarize(member, 'inside')).rejects.toBeInstanceOf(Refusal)
  })

  it('keeps a continuing reader’s access when closing an open channel, still bounded by the first invitation', async () => {
    await pool.query(`INSERT INTO conversations (id, kind, name, created_by, created_at) VALUES ('closing', 'channel', 'closing', $1, 1)`, [owner])
    await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, text, at) VALUES
      ('prior', 'closing', 'person', 'Private history', 1), ('kept', 'closing', 'person', 'Shared', $1)`, [at])
    await chat.setChannelPeople({ id: owner }, { id: 'closing', people: [owner, member] }, at + 1)
    const calls: ReplyRequest[] = []
    const store = new ThreadSummaries(pool, { model: 'fake', reply: async r => { calls.push(r); return answer } })
    await expect(store.edit(owner, 'prior', 'Private', 0)).rejects.toBeInstanceOf(Refusal)
    await expect(store.summarize(owner, 'prior')).rejects.toBeInstanceOf(Refusal)
    await store.edit(owner, 'kept', 'Draft', 0)
    await store.summarize(owner, 'kept')
    expect(calls.map(r => r.input)).toEqual([[{ role: 'user', text: 'Shared' }]])
    expect(await read('kept')).toMatchObject({ text: 'Agreed', until: String(at) })
  })

  it('skips blank replies before the limit, allows new replies and rejects edits to the original input', async () => {
    const send = (text: string, now: number, threadId?: string) => chat.sendMessage({ id: owner }, { conversationId: general, text, threadId }, now)
    const { id } = (await send('First', at))!
    const reply = (await send('Selected', at + 1, id))!
    await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, text, at, thread_id)
      SELECT 'blank-' || n, $1, 'person', E' \\t\\n ', $2, $3 FROM generate_series(1, $4::int) n`,
      [general, at + 2, id, AGENT_LIMITS.contextMessages])
    const calls: string[][] = []
    const store = new ThreadSummaries(pool, { model: 'fake', reply: async r => {
      calls.push(r.input.map(m => m.text))
      if (calls.length === 1) await send('Later', at + 3, id)
      else await pool.query(`UPDATE messages SET text = 'Corrected' WHERE id = $1`, [reply.id])
      return answer
    } })
    await store.summarize(owner, id)
    const saved = await read(id)
    expect(saved).toMatchObject({ text: 'Agreed', until: String(at + 1) })
    await expect(store.summarize(owner, id)).rejects.toBeInstanceOf(Refusal)
    expect(calls).toEqual([['First', 'Selected'], ['First', 'Selected', 'Later']])
    expect(await read(id)).toEqual(saved)
  })

  it('reports a successful save even if the post-commit callback fails', async () => {
    const { id } = (await chat.sendMessage({ id: owner }, { conversationId: general, text: 'Delivery' }, at))!
    const fail = () => { throw new Error('notification failed') }
    await new ThreadSummaries(pool, undefined, fail).edit(owner, id, 'Saved', 0)
    const first = await read(id)
    expect(first.text).toBe('Saved')
    await new ThreadSummaries(pool, undefined, async () => fail()).edit(owner, id, 'Saved again', Number(first.at))
    expect((await read(id)).text).toBe('Saved again')
  })

  it('handles a late provider rejection after the dispatch transaction fails to commit', async () => {
    const failing = { connect: async () => {
      const client = await pool.connect()
      return {
        query(...args: unknown[]) {
          if (args[0] === 'COMMIT') throw new Error('commit failed')
          return Reflect.apply(client.query, client, args)
        },
        release: client.release.bind(client)
      }
    } }
    let fail!: () => void
    const store = new ThreadSummaries(failing as never, { model: 'fake', reply: () => new Promise((_, reject) => {
      fail = () => reject(new Error('provider failed'))
    }) })
    await expect(store.summarize(owner, 'other')).rejects.toThrow('commit failed')
    fail()
    await new Promise(resolve => setImmediate(resolve))
    expect((await read('other')).text).toBeNull()
  })
})
