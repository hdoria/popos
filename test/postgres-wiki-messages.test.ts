import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat } from '../src/core/postgres/chat'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresWikiMessages, sharedMessage } from '../src/core/postgres/wiki-messages'
import { PostgresWikiSources } from '../src/core/postgres/wiki-sources'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveWikiMessages, WIKI_MESSAGE_METHODS } from '../src/server/postgres-wiki-messages'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { L, setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member, general } = FIXTURE
const restricted = { mode: 'picked', sectors: [], agents: [], channels: [] } as const
const at = 1_800_000_000_000
const denied = 'You may not do that.'

describe('an explicit copy from chat to the team wiki', () => {
  const open = { id: general, kind: 'channel', archived: false, pair: false, closed: false } as const
  const requester = { role: 'owner', access: null } as const

  it('applies the member history boundary even to owners and never treats a private room as shared', () => {
    expect(sharedMessage(open, at, 0, [requester])).toBe(true)
    expect(sharedMessage(open, at, at, [requester])).toBe(true)
    expect(sharedMessage(open, at - 1, at, [requester])).toBe(false)
    expect(sharedMessage(open, at, at, [])).toBe(false)
    for (const change of [{ kind: 'dm' }, { closed: true }, { pair: true }, { archived: true }] as const) {
      expect(sharedMessage({ ...open, ...change }, at, at, [requester])).toBe(false)
    }
  })

  it('requires every member to see the open channel', () => {
    const reader = (channels: string[]) => ({ role: 'member' as const, access: { mode: 'picked' as const, sectors: [], agents: [], channels } })
    expect(sharedMessage(open, at, at, [requester, reader(['another'])])).toBe(false)
    expect(sharedMessage(open, at, at, [requester, reader([general])])).toBe(true)
    expect(sharedMessage(open, at, at, [requester], [reader(['another'])])).toBe(false)
    expect(sharedMessage(open, at, at, [requester], [reader([general])])).toBe(true)
    expect(sharedMessage(open, at, at, [], [reader([general])])).toBe(false)
  })

  it('accepts only a message id and rejects malformed calls before reading the database', async () => {
    const methods = new Map<Method, PostgresMethod>()
    const events: CoreEvent[] = []
    const pool = { connect: () => Promise.reject(new Error('unexpected connection')) }
    serveWikiMessages({ register: (m, fn) => void methods.set(m, fn), tell: (e) => void events.push(e) }, pool as never)
    expect([...methods.keys()]).toEqual([...WIKI_MESSAGE_METHODS])
    const person = { id: member, role: 'member', name: 'Reader', about: '' } as const
    for (const messageId of [null, 3, '', '  ', '\0', 'a'.repeat(201)]) {
      await expect(methods.get('wikiKeepMessage')!({ person, params: { messageId }, now: at })).rejects.toBeInstanceOf(Refusal)
    }
    expect(events).toEqual([])
  })
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('message publication on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let sql: Pool
  let admin: PostgresAdministration
  let chat: PostgresChat
  let sources: PostgresWikiSources
  let store: PostgresWikiMessages
  const methods = new Map<Method, PostgresMethod>()
  const events: CoreEvent[] = []
  const call = (id: string, messageId: string) => methods.get('wikiKeepMessage')!({
    person: { id, role: 'owner', name: 'Untrusted role', about: '' },
    params: { messageId, text: 'Forged', conversationId: general, authorId: owner }, now: at + 5
  })

  beforeAll(async () => {
    setLang('en')
    root = mkdtempSync(join(tmpdir(), 'pg-wiki-messages-'))
    await prepareProof(root)
    const [alpha] = loadProof(root)
    pool = await startInstallation(alpha!)
    sql = new pg.Pool(connection(alpha!, 'admin'))
    sql.on('error', () => undefined)
    chat = new PostgresChat(pool, { revocations: revocationsOf(alpha!), deliver: async () => {} })
    admin = new PostgresAdministration(pool)
    sources = new PostgresWikiSources(pool)
    store = serveWikiMessages({ register: (m, fn) => void methods.set(m, fn), tell: (e) => void events.push(e) }, pool)
    await admin.createInvite(owner, { role: 'member' }, at)
    await sql.query(`INSERT INTO conversations (id, kind, name, closed, pair, owner, created_by, created_at) VALUES
      ('dm', 'dm', 'agent', false, false, $1, $1, 1),
      ('pair', 'channel', 'pair', true, true, null, $1, 1)`, [owner])
    await sql.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES
      ('private', 'dm', 'person', $2, 'DM', $3, null),
      ('pair-text', 'pair', 'person', $2, 'Only two', $3, null),
      ('restricted', $4, 'person', $2, 'Closed', $3, null),
      ('blank', $1, 'person', $2, '   ', $3, null),
      ('start', $1, 'person', $2, 'Question', $3, null),
      ('answer', $1, 'agent', 'agent', 'Reply text', $3, 'start'),
      ('ask-again', $1, 'person', $2, 'Another request', $3, null),
      ('failure', $1, 'agent', 'agent', 'Failed to answer', $3, 'ask-again'),
      ('untracked', $1, 'agent', 'agent', 'Missing run', $3, null)`, [general, owner, at, FIXTURE.closed])
    await sql.query(`INSERT INTO agents (id, name, handle, created_at, updated_at)
      VALUES ('agent', 'Writer', 'writer', $1, $1)`, [at])
    await sql.query(`INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, thread_id, status, reason, answer_id, created_at, finished_at) VALUES
      ('reply', 'agent', $1, 'start', $2, 'start', 'done', null, 'answer', $3, $3),
      ('error', 'agent', $1, 'ask-again', $2, 'ask-again', 'failed', 'timeout', 'failure', $3, $3)`, [general, owner, at])
    await sql.query(`INSERT INTO message_attachments (id, message_id, ordinal, kind, name, mime, size, data, created_at)
      VALUES ('one', 'answer', 0, 'text', 'example.txt', 'text/plain', 5, $1, $2)`, [Buffer.from('bytes'), at])
  }, 300_000)

  beforeEach(async () => {
    events.length = 0
    await sql.query('DELETE FROM wiki_sources')
  })

  afterAll(async () => {
    await Promise.all([pool?.end(), sql?.end()])
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('copies just the selected text from the database as a team note, with zero automatic changes', async () => {
    expect(await call(member, 'answer')).toBe(0)
    expect(events).toEqual([{ type: 'wiki' }])
    const notes = await sources.list(owner)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ title: '#alpha-general', kind: 'note', addedBy: member, addedAt: at + 5, changes: 0, origin: {} })
    expect((await sources.source(member, notes[0]!.id))?.text).toBe('# #alpha-general\n\nReply text\n')
    expect(await sources.original(owner, notes[0]!.id)).toBeNull()
    expect(await sources.overview(owner)).toMatchObject({ pages: [], pending: 0, sources: 1 })
  })

  it('refuses failure notices and agent messages without a completed reply', async () => {
    for (const id of ['failure', 'untracked']) await expect(call(owner, id)).rejects.toThrow(denied)
    expect(await sources.list(owner)).toEqual([])
    expect(events).toEqual([])
  })

  it('includes unexpired pending invites in the audience and skips expired, used and revoked ones', async () => {
    const pending = await admin.createInvite(owner, { role: 'member' }, at + 1)
    await sql.query('UPDATE invites SET access = $2 WHERE hash = $1', [pending.id, restricted])
    try {
      await expect(call(owner, 'start')).rejects.toThrow(denied)
      expect(await sources.list(owner)).toEqual([])
      expect(events).toEqual([])
    } finally {
      await admin.revokeInvite(owner, pending.id, at + 4)
    }
    await sql.query(`INSERT INTO invites (hash, role, access, created_by, created_at, expires_at, used_at, used_by) VALUES
      ('expired', 'member', $1, $2, $3, $4, null, null),
      ('used', 'member', $1, $2, $3, $5, $3, $6)`, [restricted, owner, at + 1, at + 5, at + 1000, member])
    expect(await call(member, 'start')).toBe(0)
    expect(await sources.list(owner)).toHaveLength(1)
  })

  it('gives the same refusal for unknown and private messages, including history before the first invitation', async () => {
    for (const messageId of ['missing', 'private', 'pair-text', 'restricted', FIXTURE.welcome]) {
      await expect(call(owner, messageId)).rejects.toThrow(denied)
    }
    await expect(call(member, 'blank')).rejects.toThrow(L('core.postgresWiki.emptyMessage'))
    expect(await sources.list(owner)).toEqual([])
    expect(events).toEqual([])
  })

  it('checks the current post permission and the audience including people who are offline', async () => {
    await admin.setMemberPermissions(owner, [])
    try {
      await expect(call(member, 'start')).rejects.toThrow(denied)
    } finally {
      await admin.setMemberPermissions(owner, [...MEMBER_DEFAULTS])
    }
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [member, restricted])
    try {
      await expect(call(owner, 'start')).rejects.toThrow(denied)
      expect(events).toEqual([])
      await sql.query('UPDATE people SET access = $2 WHERE id = $1', [member, { ...restricted, channels: [general] }])
      expect(await call(member, 'start')).toBe(0)
    } finally {
      await sql.query('UPDATE people SET access = NULL WHERE id = $1', [member])
    }
  })

  it('refuses both a removed participant and the remaining owner after channel closure', async () => {
    const room = await new PostgresChannels(pool, chat).createChannel({ id: owner }, { name: 'shared-room' }, at + 10)
    const message = await chat.sendMessage({ id: owner }, { conversationId: room, text: 'Channel text' }, at + 11)
    await chat.setChannelPeople({ id: owner }, { id: room, people: [owner] }, at + 12)
    for (const who of [owner, member]) await expect(store.keepMessage(who, message!.id)).rejects.toThrow(denied)
    expect(await sources.list(owner)).toEqual([])
  })

  it('waits for an in-flight channel closure and refuses the copy after it commits', async () => {
    const room = await new PostgresChannels(pool, chat).createChannel({ id: owner }, { name: 'closing-room' }, at + 20)
    const message = await chat.sendMessage({ id: owner }, { conversationId: room, text: 'Closing now' }, at + 21)
    const hold = await sql.connect()
    const waiting = async () => (await sql.query(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE usename = 'chat_app' AND wait_event_type = 'Lock'"
    )).rows[0].n as number
    try {
      await hold.query('BEGIN')
      // Pause the real closure after it has locked the channel, before it can read its membership.
      await hold.query('LOCK TABLE conversation_people IN ACCESS EXCLUSIVE MODE')
      const closing = chat.setChannelPeople({ id: owner }, { id: room, people: [owner] }, at + 22)
      await expect.poll(waiting, { timeout: 5000 }).toBe(1)
      const copy = call(member, message!.id).catch((error: unknown) => error)
      await expect.poll(waiting, { timeout: 5000 }).toBe(2)
      await hold.query('COMMIT')
      await closing
      expect(await copy).toMatchObject({ name: 'Refusal', message: denied })
    } finally {
      await hold.query('ROLLBACK')
      hold.release()
    }
    expect(await sources.list(owner)).toEqual([])
    expect(events).toEqual([])
  }, 20_000)

  it('publishes no event if the source insert fails', async () => {
    await sql.query('ALTER TABLE wiki_sources ADD CONSTRAINT simulate_failure CHECK (false)')
    try {
      await expect(call(owner, 'start')).rejects.toThrow()
      expect(await sources.list(owner)).toEqual([])
      expect(events).toEqual([])
    } finally {
      await sql.query('ALTER TABLE wiki_sources DROP CONSTRAINT simulate_failure')
    }
  })
})
