// Use the server's registered RPCs and the chat's actual outbox. Only the model is a stand-in.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresAgents } from '../src/core/postgres/agents'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat } from '../src/core/postgres/chat'
import { Refusal } from '../src/core/postgres/refusal'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveKnowledge } from '../src/server/postgres-knowledge'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Message, ThreadSummary } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member, general, closed, welcome } = FIXTURE
const at = 1_800_000_000_000
const both = [member, owner]
type Root = Pick<Message, 'id' | 'conversationId'>
type Updated = Extract<CoreEvent, { type: 'thread_summary' }>

function rpc(chat: PostgresChat, pool: Pool) {
  const methods = new Map<Method, PostgresMethod>()
  serveKnowledge({
    chat, register: (m, fn) => void methods.set(m, fn),
    tell: () => { throw new Error('Thread summaries must go through the chat outbox') }
  }, pool, { model: 'fake', reply: async () => ({ ok: true, text: 'Generated recap', cut: false }) })
  return (id: string, method: 'editThreadSummary' | 'summarizeThreadNow', params: unknown) =>
    methods.get(method)!({ person: { id, role: 'owner', name: 'Untrusted role', about: '' }, params, now: at })
}

it('rejects malformed thread RPCs before opening a transaction', async () => {
  const pool = { connect: () => { throw new Error('Unexpected connection') } } as never
  const call = rpc(new PostgresChat(pool, { revocations: {} as never }), pool)
  await expect(call(owner, 'editThreadSummary', { rootId: welcome, text: 'No version' })).rejects.toBeInstanceOf(Refusal)
  await expect(call(owner, 'summarizeThreadNow', {})).rejects.toBeInstanceOf(Refusal)
  await expect(call(owner, 'editThreadSummary', { rootId: welcome, text: 'x', expectedAt: '0' })).rejects.toBeInstanceOf(Refusal)
  await expect(call(owner, 'editThreadSummary', { rootId: welcome, text: 'x'.repeat(20_001) })).rejects.toBeInstanceOf(Refusal)
})

async function site(installation: ProofInstallation) {
  const pool = await startInstallation(installation)
  const heard: { to: string; event: Updated; committed: boolean }[] = []
  const chat = new PostgresChat(pool, {
    revocations: revocationsOf(installation),
    deliver: async (out) => {
      for (const { to, event } of out) {
        if (event.type !== 'thread_summary') continue
        // A separate read at delivery must already see that exact version. Listener errors are swallowed by the chat.
        const { text, at, until } = event.summary
        const row = await pool.query(`SELECT 1 FROM messages WHERE id = $1 AND conversation_id = $2
          AND thread_summary = $3 AND thread_summary_at = $4 AND thread_summary_until = $5`, [event.rootId, event.conversationId, text, at, until])
        heard.push({ to, event, committed: row.rowCount === 1 })
      }
    }
  })
  const call = rpc(chat, pool)
  const edit = (id: string, root: Root, text: string, expectedAt = 0) => call(id, 'editThreadSummary', { rootId: root.id, text, expectedAt })
  const generate = (id: string, root: Root) => call(id, 'summarizeThreadNow', { rootId: root.id })
  async function delivered(root: Root, recipients: string[], text: string, until = 0, throughId?: string) {
    await chat.idle()
    const events = heard.splice(0)
    expect(events.map(d => d.to).sort()).toEqual([...recipients].sort())
    const summary = events[0]!.event.summary
    expect(summary).toEqual({ text, at: expect.any(Number), until, ...(throughId ? { coveredIds: [throughId] } : {}) })
    for (const d of events) {
      expect(d.committed).toBe(true)
      expect(d.event).toEqual({ type: 'thread_summary', conversationId: root.conversationId, rootId: root.id, summary })
    }
    return summary
  }
  return { pool, chat, heard, edit, generate, delivered }
}

async function projected(chat: PostgresChat, id: string, root: Root, expected?: ThreadSummary, replyId?: string) {
  const opening = await chat.snapshot({ id })
  const thread = await chat.threadMessages({ id }, { rootId: root.id })
  const page = await chat.olderMessages({ id }, { conversationId: root.conversationId, before: at + 1000, through: root.id })
  for (const messages of [opening.messages, thread, page.messages]) {
    const start = messages.find(m => m.id === root.id)
    expect(start).toBeDefined()
    expect(start!.threadSummary).toEqual(expected)
    if (replyId) expect(messages.find(m => m.id === replyId)?.threadId).toBe(root.id)
    for (const reply of messages.filter(m => m.threadId === root.id)) expect(reply).not.toHaveProperty('threadSummary')
  }
}

async function denied(chat: PostgresChat, id: string, root: Root) {
  expect(JSON.stringify(await chat.snapshot({ id }))).not.toContain(root.id)
  await expect(chat.threadMessages({ id }, { rootId: root.id })).rejects.toBeInstanceOf(Refusal)
  await expect(chat.olderMessages({ id }, { conversationId: root.conversationId, before: at + 1000 })).rejects.toBeInstanceOf(Refusal)
}

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('thread summary delivery on PostgreSQL', () => {
  let dir = ''
  let a: Awaited<ReturnType<typeof site>>
  let b: typeof a

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pg-thread-delivery-'))
    await prepareProof(dir)
    const [alpha, beta] = loadProof(dir)
    a = await site(alpha!)
    b = await site(beta!)
    await new PostgresAdministration(a.pool).createInvite(owner, { role: 'member' }, at)
  }, 300_000)

  afterAll(async () => {
    await Promise.all([a?.pool.end(), b?.pool.end()])
    if (dir && existsSync(join(dir, 'proof.json'))) await cleanProof(dir)
    if (dir) discardRevocations(defaultRevocations(dir))
  }, 120_000)

  it('delivers to readers at the first invite, denies member writes and keeps a version on deletion', async () => {
    const root = (await a.chat.sendMessage({ id: member }, { conversationId: general, text: 'Question' }, at))!
    const reply = await a.chat.sendMessage({ id: owner }, { conversationId: general, threadId: root.id, text: 'Decision' }, at + 1)
    await expect(a.edit(member, root, 'Forged')).rejects.toBeInstanceOf(Refusal)
    await expect(a.generate(member, root)).rejects.toBeInstanceOf(Refusal)
    await a.generate(owner, root)
    const first = await a.delivered(root, both, 'Generated recap', at + 1, reply!.id)
    await a.chat.sendMessage({ id: owner }, { conversationId: general, threadId: root.id, text: 'Later that millisecond' }, at + 1)
    await projected(a.chat, member, root, first, reply!.id)
    await a.edit(owner, root, '', first.at)
    const cleared = await a.delivered(root, both, '', first.until, reply!.id)
    expect(cleared.at).toBeGreaterThan(first.at)
    await expect(a.edit(owner, root, 'Stale draft', first.at)).rejects.toBeInstanceOf(Refusal)
    await a.chat.idle()
    expect(a.heard).toEqual([])
    for (const id of both) await projected(a.chat, id, root, cleared)
  })

  it('lets a member who created an open channel and the installation owner both edit it', async () => {
    const conversationId = await new PostgresChannels(a.pool, a.chat).createChannel({ id: member }, { name: 'updates' }, at)
    const root = (await a.chat.sendMessage({ id: owner }, { conversationId, text: 'Plans' }, at + 1))!
    await a.edit(member, root, 'Draft')
    const draft = await a.delivered(root, both, 'Draft')
    await a.edit(owner, root, 'Final', draft.at)
    const final = await a.delivered(root, both, 'Final')
    await projected(a.chat, member, root, final)
    await a.chat.setChannelPeople({ id: member }, { id: conversationId, people: [owner] }, at + 2)
    for (const id of both) await projected(a.chat, id, root, final)
    await a.edit(member, root, 'Still here', final.at)
    await a.delivered(root, both, 'Still here')
  })

  it('keeps a DM recap from the installation owner', async () => {
    const agents = new PostgresAgents(a.pool, a.chat)
    const agent = await agents.create(owner, { name: 'Lina', handle: 'lina' })
    const { id: conversationId } = await agents.openDm(member, agent.id)
    const root = (await a.chat.sendMessage({ id: member }, { conversationId, text: 'Private question' }, at + 1))!
    await expect(a.edit(owner, root, 'Mine')).rejects.toBeInstanceOf(Refusal)
    await expect(a.generate(owner, root)).rejects.toBeInstanceOf(Refusal)
    await a.generate(member, root)
    await projected(a.chat, member, root, await a.delivered(root, [member], 'Generated recap', at + 1, root.id))
    await denied(a.chat, owner, root)
  })

  it('isolates identical ids and hides a pre-invite recap even from the owner who wrote it', async () => {
    const root = { id: welcome, conversationId: general }
    await b.edit(owner, root, 'Beta only')
    await projected(b.chat, owner, root, await b.delivered(root, both, 'Beta only'))
    expect((await a.pool.query('SELECT thread_summary FROM messages WHERE id = $1', [welcome])).rows).toEqual([{ thread_summary: null }])
    await projected(a.chat, owner, root)
    expect(a.heard).toEqual([])
    const admin = new PostgresAdministration(b.pool)
    expect((await admin.createInvite(owner, { role: 'member' }, at)).summaryFloor).toBe(at)
    expect((await admin.createInvite(owner, { role: 'member' }, at + 1)).summaryFloor).toBeUndefined()
    await projected(b.chat, owner, root)
    await expect(b.edit(owner, root, 'Too late')).rejects.toBeInstanceOf(Refusal)
  })

  it('rechecks closed-channel membership and separates roots on either side of a same-millisecond rejoin', async () => {
    const join = at + 5
    const send = async (when: number) => (await a.chat.sendMessage({ id: owner }, { conversationId: closed, text: 'Discussion' }, when))!
    const people = (ids: string[]) => a.chat.setChannelPeople({ id: owner }, { id: closed, people: ids }, join)
    // Legacy membership, with no sequence to disambiguate ties.
    await a.pool.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, $3)', [closed, member, join - 1])
    const tied = await send(join - 1)
    await a.edit(owner, tied, 'Ambiguous')
    await a.delivered(tied, [owner], 'Ambiguous')
    await projected(a.chat, member, tied)
    const root = await send(join)
    await a.edit(owner, root, 'Before removal')
    const before = await a.delivered(root, both, 'Before removal')
    await projected(a.chat, member, root, before)
    await people([])
    await a.edit(owner, root, 'After removal', before.at)
    const removed = await a.delivered(root, [owner], 'After removal')
    await denied(a.chat, member, root)
    await people([member])
    await a.edit(owner, root, 'After rejoin', removed.at)
    await a.delivered(root, [owner], 'After rejoin')
    await projected(a.chat, member, root)
    const backdated = await send(join - 1)
    await a.edit(owner, backdated, 'Earlier timestamp')
    await a.delivered(backdated, [owner], 'Earlier timestamp')
    await projected(a.chat, member, backdated)
    const next = await send(join)
    await a.edit(owner, next, 'New thread')
    await projected(a.chat, member, next, await a.delivered(next, both, 'New thread'))
  })
})
