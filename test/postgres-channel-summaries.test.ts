import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { ChannelSummaries } from '../src/core/postgres/channel-summaries'
import { PostgresChannels } from '../src/core/postgres/channels'
import { type ChatDelivery, PostgresChat } from '../src/core/postgres/chat'
import type { AgentService, ReplyRequest } from '../src/core/postgres/openai-responses'
import { Refusal } from '../src/core/postgres/refusal'
import { EVERYTHING } from '../src/shared/access'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { AGENT_LIMITS } from '../src/shared/agents'
import { L } from '../src/shared/lang'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member, general, closed } = FIXTURE
const at = 1_800_000_000_000
const answer = { ok: true as const, text: '  Agreed  ', cut: false }
const empty = { text: '', updatedAt: null, until: null, canEdit: false }

function fake(reply: AgentService['reply'] = async () => answer) {
  const calls: ReplyRequest[] = []
  const service: AgentService = { model: 'fake', reply: (r, signal) => { calls.push(r); return reply(r, signal) } }
  return { service, calls }
}

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('channel summaries on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let chat: PostgresChat
  const notifications: ChatDelivery[] = []
  let channels: PostgresChannels
  let admin: PostgresAdministration
  let beforeInvite: number
  const create = (name: string, people?: string[], id: string = owner) => channels.createChannel({ id }, { name, people }, at)
  const send = (conversationId: string, text: string, now = at) => chat.sendMessage({ id: owner }, { conversationId, text }, now)

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'channel-summaries-'))
    await prepareProof(root)
    const [alpha] = loadProof(root)
    pool = await startInstallation(alpha!)
    chat = new PostgresChat(pool, { revocations: revocationsOf(alpha!), deliver: out => {
      notifications.push(...out.filter(d => d.event.type === 'channel_summary_changed'))
    } })
    channels = new PostgresChannels(pool, chat)
    admin = new PostgresAdministration(pool)
    const saved = await new ChannelSummaries(pool, fake().service).generate(owner, general, null)
    beforeInvite = saved.updatedAt!
    await admin.createInvite(owner, { role: 'member' }, at)
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('agent', 'Iris', 'iris', 1, 1)`)
    await pool.query(`INSERT INTO conversations (id, kind, name, closed, pair, archived, owner, created_by, created_at) VALUES
      ('dm', 'dm', 'agent', false, false, false, $1, $1, 1),
      ('pair', 'channel', 'pair', true, true, false, null, $1, 1),
      ('archive', 'channel', 'archive', true, false, true, null, $1, 1)`, [owner])
    await pool.query(`INSERT INTO conversation_people (conversation_id, person_id, joined_at)
      VALUES ('pair', $1, 1), ('pair', $2, 1), ('archive', $1, 1)`, [owner, member])
    await pool.query(`INSERT INTO people (id, name, role, created_at, removed_at) VALUES ('gone', 'Gone', 'admin', 1, 2)`)
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('hides the old history at the first invitation even from the owner, retaining a version for a fresh start', async () => {
    const { service, calls } = fake()
    const store = new ChannelSummaries(pool, service)
    expect(await store.read(owner, general)).toEqual({ ...empty, updatedAt: beforeInvite, canEdit: true })
    expect(await store.read(member, general)).toEqual(empty)
    await expect(store.edit(owner, general, 'blind', null)).rejects.toBeInstanceOf(Refusal)
    await expect(store.generate(owner, general, beforeInvite)).rejects.toBeInstanceOf(Refusal)
    expect(calls).toEqual([])
    const fresh = await store.edit(owner, general, 'Shared', beforeInvite)
    expect(fresh.updatedAt).toBeGreaterThan(beforeInvite)
    expect(await store.read(member, general)).toEqual({ ...fresh, canEdit: false, text: 'Shared', until: null })
  })

  it('keeps DMs, pairs and hidden channels out and refuses changes from non-keepers and in archived channels', async () => {
    const { service, calls } = fake()
    const store = new ChannelSummaries(pool, service)
    const privateId = await create('private', [], member)
    for (const [actor, id] of [[owner, 'dm'], [owner, 'pair'], [owner, 'missing'], [owner, privateId], [member, closed], ['gone', general]] as const) {
      await expect(store.read(actor, id)).rejects.toBeInstanceOf(Refusal)
      await expect(store.edit(actor, id, 'hidden', null)).rejects.toBeInstanceOf(Refusal)
      await expect(store.generate(actor, id, null)).rejects.toBeInstanceOf(Refusal)
    }
    const open = await create('readonly')
    for (const [actor, id] of [[owner, 'archive'], [member, open]] as const) {
      expect(await store.read(actor, id)).toEqual(empty)
      await expect(store.edit(actor, id, 'change', null)).rejects.toBeInstanceOf(Refusal)
      await expect(store.generate(actor, id, null)).rejects.toBeInstanceOf(Refusal)
    }
    expect(calls).toEqual([])
  })

  it('notifies only current readers and sends just the channel id', async () => {
    const id = await create('notify', [])
    await chat.refreshChannelSummary(id)
    await chat.idle()
    expect(notifications).toEqual([{ to: owner, event: { type: 'channel_summary_changed', conversationId: id } }])
  })

  it('sends only eligible top-level text, preserves coverage on edits and notifies with just the id after commit', async () => {
    const id = await create('source')
    await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES
      ('early', $1, 'person', $2, 'Before invite', 1, null),
      ('start', $1, 'person', $2, 'Question', $3, null),
      ('reply', $1, 'person', $2, 'Thread', $3, 'start'),
      ('robot', $1, 'routine', 'daily', 'Routine prompt', $3, null),
      ('notice', $1, 'system', null, 'System notice', $3, null),
      ('success', $1, 'agent', 'agent', 'Answer', $4, null),
      ('error', $1, 'agent', 'agent', 'Failure', $5, null),
      ('orphan', $1, 'agent', 'agent', 'Unverified', $5, null),
      ('proposal', $1, 'agent', 'agent', 'Tool request', $5, null),
      ('private', 'dm', 'person', $2, 'Private', $5, null),
      ('outside', 'pair', 'person', $2, 'Private pair', $5, null)`, [id, owner, at, at + 1, at + 2])
    await pool.query(`INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, status, reason, answer_id, created_at) VALUES
      ('ok', 'agent', $1, 'start', $2, 'done', null, 'success', 1),
      ('fail', 'agent', $1, 'robot', $2, 'failed', 'timeout', 'error', 1),
      ('tool', 'agent', $1, 'early', $2, 'done', null, 'proposal', 1)`, [id, owner])
    await pool.query(`INSERT INTO tool_approvals (id, reply_id, agent_id, conversation_id, requested_by, tool, args, created_at, expires_at)
      VALUES ('approve', 'tool', 'agent', $1, $2, 'create_channel', '{}', 1, 2),
        ('keep', 'ok', 'agent', $1, $2, 'remember', '{"text": "Only on the card"}', 1, 2)`, [id, owner])
    await pool.query(`INSERT INTO message_attachments (id, message_id, ordinal, kind, name, mime, size, data, created_at)
      VALUES ('file', 'start', 0, 'text', 'private.txt', 'text/plain', 4, 'file', 1)`)
    const { service, calls } = fake()
    const observed: unknown[] = []
    const manual = new ChannelSummaries(pool, undefined)
    const initial = await manual.edit(owner, id, 'Initial draft', null)
    const store = new ChannelSummaries(pool, service, async (...args) => {
      observed.push([args, await manual.read(owner, id)])
      throw new Error('notification failed')
    })
    await expect(store.generate(owner, id, null)).rejects.toBeInstanceOf(Refusal)
    const saved = await store.generate(owner, id, initial.updatedAt)
    expect(calls[0]?.waits).toBeTypeOf('function')
    expect(calls.map(({ still: _still, waits: _waits, ...sent }) => sent)).toEqual([{ instructions: expect.any(String), maxOutputTokens: AGENT_LIMITS.outputTokens,
      input: [{ role: 'user', text: 'Question' }, { role: 'assistant', text: 'Answer' }] }])
    expect(saved).toEqual({ text: 'Agreed', updatedAt: expect.any(Number), until: at + 1, coveredIds: ['success'], canEdit: true })
    const edited = await store.edit(owner, id, '  Revision ', saved.updatedAt)
    expect(edited).toMatchObject({ text: 'Revision', until: at + 1, coveredIds: ['success'] })
    expect(edited.updatedAt).toBeGreaterThan(saved.updatedAt!)
    await expect(store.generate(owner, id, edited.updatedAt)).rejects.toThrow(new Refusal(L('core.dmSummary.noNewMessages')))
    expect(await store.read(owner, id)).toEqual(edited)
    expect(calls).toHaveLength(1)
    await expect(store.edit(owner, id, 'stale', saved.updatedAt)).rejects.toBeInstanceOf(Refusal)
    const cleared = await store.edit(owner, id, '', edited.updatedAt)
    expect(cleared.updatedAt).toBeGreaterThan(edited.updatedAt!)
    expect(observed).toEqual([saved, edited, cleared].map(view => [[id], view]))
    expect(await store.read(member, id)).toEqual({ ...cleared, text: '', canEdit: false })
    expect((await store.generate(owner, id, cleared.updatedAt)).text).toBe('Agreed')
    expect(calls).toHaveLength(2)
  })

  it('skips blanks before limiting the input and applies both character limits newest first', async () => {
    const id = await create('bounds')
    const { service, calls } = fake()
    const store = new ChannelSummaries(pool, service)
    await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, text, at)
      SELECT 'short-' || n, $1, 'person', CASE WHEN n > 20 THEN E' \\n\\t' ELSE n::text END, $2 FROM generate_series(1, 40) n`, [id, at])
    const first = await store.generate(owner, id, null)
    expect(calls[0]!.input.map(m => m.text)).toEqual(Array.from({ length: 12 }, (_, i) => String(i + 9)))
    await pool.query(`INSERT INTO messages (id, conversation_id, author_kind, text, at)
      SELECT 'long-' || n, $1, 'person', repeat(n::text, 8000), $2 FROM generate_series(1, 5) n`, [id, at])
    await store.generate(owner, id, first.updatedAt)
    expect(calls[1]!.input.map(m => m.text)).toEqual(['3', '4', '5'].map(x => x.repeat(4000)))
  })

  it('bounds reads by the earliest included sequence, lets a new keeper restart and respects re-entry', async () => {
    const id = await create('handover', [])
    const { service, calls } = fake()
    const store = new ChannelSummaries(pool, service)
    await send(id, 'Before entry')
    await chat.setChannelPeople({ id: owner }, { id, people: [member] }, at)
    await send(id, 'After entry')
    const generated = await store.generate(owner, id, null)
    const edited = await store.edit(owner, id, 'Still includes earlier context', generated.updatedAt)
    expect(await store.read(member, id)).toEqual(empty)
    await channels.passChannel({ id: owner }, { id, to: member }, at)
    const hidden = await store.read(member, id)
    expect(hidden).toEqual({ ...empty, updatedAt: edited.updatedAt, canEdit: true })
    await expect(store.generate(member, id, null)).rejects.toBeInstanceOf(Refusal)
    await expect(store.edit(member, id, 'blind', generated.updatedAt)).rejects.toBeInstanceOf(Refusal)
    const fresh = await store.generate(member, id, hidden.updatedAt)
    expect(calls.map(r => r.input.map(m => m.text))).toEqual([['Before entry', 'After entry'], ['After entry']])
    expect(await store.read(member, id)).toEqual(fresh)
    await chat.setChannelPeople({ id: member }, { id, people: [] }, at)
    await expect(store.read(owner, id)).rejects.toBeInstanceOf(Refusal)
    await chat.setChannelPeople({ id: member }, { id, people: [owner] }, at)
    expect(await store.read(owner, id)).toEqual(empty)
  })

  it('keeps earlier access on closure but never shares a manual draft with a later member of an empty channel', async () => {
    const { service, calls } = fake()
    const store = new ChannelSummaries(pool, service)
    const id = await create('closing')
    await send(id, 'Already shared')
    await chat.setChannelPeople({ id: owner }, { id, people: [member] }, at + 1)
    const summary = await store.generate(owner, id, null)
    expect(calls[0]!.input).toEqual([{ role: 'user', text: 'Already shared' }])
    expect(await store.read(member, id)).toEqual({ ...summary, canEdit: false })

    const room = await create('empty', [])
    const manual = await store.edit(owner, room, 'Early', null)
    await chat.setChannelPeople({ id: owner }, { id: room, people: [member] }, at)
    expect(await store.read(owner, room)).toEqual(manual)
    expect(await store.read(member, room)).toEqual(empty)
    await channels.passChannel({ id: owner }, { id: room, to: member }, at)
    const replacement = await store.edit(member, room, 'New', manual.updatedAt)
    expect(await store.read(owner, room)).toEqual({ ...replacement, text: 'New', canEdit: false })
  })

  it('checks posting and invocation separately, including after dispatch', async () => {
    const id = await create('permissions', undefined, member)
    await send(id, 'Source')
    const { service, calls } = fake(async () => {
      await admin.setMemberPermissions(owner, ['post'])
      return answer
    })
    const store = new ChannelSummaries(pool, service)
    try {
      await expect(store.generate(member, id, null)).rejects.toThrow(new Refusal(L('core.postgresTasks.notAllowed')))
      await expect(store.generate(member, id, null)).rejects.toBeInstanceOf(Refusal)
      expect(calls).toHaveLength(1)
      const manual = await store.edit(member, id, 'Allowed', null)
      await admin.setMemberPermissions(owner, [])
      expect(await store.read(member, id)).toEqual({ ...manual, canEdit: false })
      await expect(store.edit(member, id, 'Not allowed', manual.updatedAt)).rejects.toBeInstanceOf(Refusal)
    } finally {
      await admin.setMemberPermissions(owner, [...MEMBER_DEFAULTS])
    }
  })

  it('drops the answer if the audience changes in an open or closed channel', async () => {
    const open = await create('access')
    const room = await create('members', [])
    await send(open, 'Open')
    await send(room, 'Closed')
    const { service, calls } = fake(async r => {
      if (r.input[0]?.text === 'Open') await admin.setPersonAccess(owner, member, { ...EVERYTHING, mode: 'picked' })
      else await chat.setChannelPeople({ id: owner }, { id: room, people: [member] }, at)
      return answer
    })
    const store = new ChannelSummaries(pool, service)
    try {
      await expect(store.generate(owner, open, null)).rejects.toBeInstanceOf(Refusal)
      await expect(store.read(member, open)).rejects.toBeInstanceOf(Refusal)
      await expect(store.generate(owner, room, null)).rejects.toBeInstanceOf(Refusal)
      expect(calls).toHaveLength(2)
      for (const id of [open, room]) expect((await store.read(owner, id)).updatedAt).toBeNull()
    } finally {
      await admin.setPersonAccess(owner, member, EVERYTHING)
    }
  })

  it('releases the connection while waiting, refuses duplicate dispatch and keeps the concurrent edit', async () => {
    const id = await create('race')
    await send(id, 'First')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const { service, calls } = fake(async () => { await gate; return answer })
    const store = new ChannelSummaries(pool, service)
    const pending = Promise.allSettled([store.generate(owner, id, null)])
    try {
      await expect.poll(() => calls.length).toBe(1)
      await expect.poll(() => pool.totalCount - pool.idleCount).toBe(0)
      await expect(store.generate(owner, id, null)).rejects.toBeInstanceOf(Refusal)
      await store.edit(owner, id, 'Keep this', null)
      expect(calls).toHaveLength(1)
    } finally {
      release()
      await pending
    }
    expect((await pending)[0]).toMatchObject({ status: 'rejected', reason: expect.any(Refusal) })
    expect((await store.read(owner, id)).text).toBe('Keep this')
  })

  it('allows newer messages with the same timestamp but refuses an edit to a source line', async () => {
    const id = await create('later')
    const start = (await send(id, 'First'))!
    const { service, calls } = fake(async r => {
      if (r.input.length === 1) await send(id, 'Second')
      else await pool.query(`UPDATE messages SET text = 'Changed' WHERE id = $1`, [start.id])
      return answer
    })
    const store = new ChannelSummaries(pool, service)
    const saved = await store.generate(owner, id, null)
    expect(saved.coveredIds).toEqual([start.id])
    await expect(store.generate(owner, id, saved.updatedAt)).rejects.toThrow(new Refusal(L('core.dmSummary.sourceChanged')))
    expect(calls.map(r => r.input.map(m => m.text))).toEqual([['First'], ['First', 'Second']])
    expect(await store.read(owner, id)).toEqual(saved)
  })

  it('refuses invalid writes, an offline provider, tool calls and incomplete or failed answers without publishing', async () => {
    const id = await create('failures')
    await send(id, 'Source')
    const outcomes = [{ ...answer, cut: true }, { ...answer, text: '  ' }, { ...answer, calls: [{ name: 'create_channel', arguments: '{}' }] }]
    const { service, calls } = fake(async () => {
      const next = outcomes.shift()
      if (!next) throw new Error('service detail')
      return next
    })
    const changes: string[] = []
    const store = new ChannelSummaries(pool, service, channel => { changes.push(channel) })
    await expect(new ChannelSummaries(pool, undefined).generate(owner, id, null)).rejects.toBeInstanceOf(Refusal)
    for (const version of [-1, 0, 1.2, NaN]) await expect(store.generate(owner, id, version)).rejects.toBeInstanceOf(Refusal)
    for (const text of ['x'.repeat(20_001), 'x\0']) await expect(store.edit(owner, id, text, null)).rejects.toBeInstanceOf(Refusal)
    for (let i = 0; i < 4; i++) await expect(store.generate(owner, id, null)).rejects.toBeInstanceOf(Refusal)
    expect(calls).toHaveLength(4)
    expect(changes).toEqual([])
    expect(await store.read(owner, id)).toEqual({ ...empty, canEdit: true })
  })
})
