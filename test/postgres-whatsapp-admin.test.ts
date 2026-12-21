import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { lockAdministration } from '../src/core/postgres/administration'
import { PostgresAgents } from '../src/core/postgres/agents'
import { PostgresChat } from '../src/core/postgres/chat'
import { Refusal } from '../src/core/postgres/refusal'
import { transaction } from '../src/core/postgres/transaction'
import { WhatsAppAdmin } from '../src/core/postgres/whatsapp-admin'
import { WhatsAppStore } from '../src/core/postgres/whatsapp-store'
import { L } from '../src/shared/lang'
import { ACCESS_MAX, ALL_CHATS, defaultSettings, DESCRIPTION_MAX, NAME_MAX, type WhatsAppAccess, type WhatsAppNumberInput } from '../src/shared/whatsapp'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const input = { name: '  Support ', description: '  Help desk  ' }
const chat = '101@lid'
const read: WhatsAppAccess = { agentId: 'one', chat, level: 'read', send: 'ask' }
const second = { ...read, agentId: 'two' }

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('WhatsApp administration on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let sql: Pool
  let wa: WhatsAppAdmin
  const changed = vi.fn()
  const run = <T>(fn: (store: WhatsAppStore) => Promise<T>) => transaction(pool, c => fn(new WhatsAppStore(c)))

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-whatsapp-admin-'))
    await prepareProof(root)
    const alpha = loadProof(root)[0]!
    pool = await startInstallation(alpha)
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
    wa = new WhatsAppAdmin(pool, [id, other], changed)
    await pool.query(`INSERT INTO people (id, name, role, created_at, removed_at) VALUES
      ('admin', 'Administrator', 'admin', 1, NULL), ('gone', 'Former administrator', 'admin', 1, 2)`)
    await pool.query("UPDATE member_permissions SET permissions = '{manage_agents}'")
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES
      ('one', 'One', 'one', 1, 1), ('two', 'Two', 'two', 1, 1)`)
  }, 300_000)

  beforeEach(async () => {
    await pool.query('DELETE FROM whatsapp_numbers')
    await pool.query('UPDATE agents SET archived_at = NULL')
    await pool.query("UPDATE people SET role = 'admin' WHERE id = 'admin'")
    changed.mockClear()
  })

  afterAll(async () => {
    await pool?.end()
    await sql?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('allows only current owners and admins, even when members can manage agents', async () => {
    const n = await wa.add('admin', input)
    for (const actor of [member, 'gone', 'unknown', '']) {
      await expect(wa.authorize(actor, id)).rejects.toBeInstanceOf(Refusal)
      await expect(wa.state(actor)).rejects.toBeInstanceOf(Refusal)
      await expect(wa.add(actor, input)).rejects.toBeInstanceOf(Refusal)
      await expect(wa.update(actor, { id, name: 'New' })).rejects.toBeInstanceOf(Refusal)
      await expect(wa.chats(actor, { id })).rejects.toBeInstanceOf(Refusal)
      await expect(wa.setAccess(actor, { id, access: [] })).rejects.toBeInstanceOf(Refusal)
      await expect(wa.remove(actor, id)).rejects.toBeInstanceOf(Refusal)
    }
    expect(await wa.state(owner)).toEqual({ numbers: [n] })
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('rechecks the role after waiting for a concurrent demotion, including on removal', async () => {
    const n = await wa.add(owner, input)
    expect(await wa.authorize('admin', id)).toMatchObject({ id, name: n.name })
    const writer = await pool.connect()
    try {
      await writer.query('BEGIN')
      await lockAdministration(writer)
      await writer.query("UPDATE people SET role = 'member' WHERE id = 'admin'")
      const { pid } = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0]
      const pending = Promise.allSettled([wa.authorize('admin', id), wa.remove('admin', id)])
      await expect.poll(async () => (await pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]
      )).rowCount, { timeout: 5000 }).toBe(2)
      await writer.query('COMMIT')
      for (const result of await pending) expect(result).toMatchObject({ status: 'rejected', reason: expect.any(Refusal) })
    } finally {
      await writer.query('ROLLBACK')
      writer.release()
    }
    expect(await wa.state(owner)).toEqual({ numbers: [n] })
    expect(changed).toHaveBeenCalledTimes(1)
  }, 15_000)

  it('reserves only provisioned QR slots, serializes concurrent allocations and reuses a freed slot', async () => {
    await expect(new WhatsAppAdmin(pool, []).add(owner, input)).rejects.toThrow(L('shared.whatsapp.noQrSlot'))
    const concurrent = await Promise.all([wa.add(owner, input), wa.add('admin', input)])
    expect(concurrent.map(n => n.id).sort()).toEqual([id, other])
    await expect(wa.add(owner, input)).rejects.toThrow(L('shared.whatsapp.noQrSlot'))
    expect(await wa.remove(owner, id)).toEqual({})
    await expect(wa.authorize(owner, id)).rejects.toThrow(L('core.whatsapp.index.thatWhatsappNumberNoLonger'))
    expect(await wa.add('admin', { ...input, kind: 'qr' })).toEqual({
      id, revision: expect.any(String), name: 'Support', description: 'Help desk', kind: 'qr', status: 'disconnected', settings: defaultSettings(),
      access: [], chats: [], sentToday: 0, newToday: 0, createdAt: expect.any(Number)
    })
    expect(changed).toHaveBeenCalledTimes(4)
  })

  it('validates fields, excludes cloud credentials and preserves concurrent partial settings changes', async () => {
    for (const patch of [
      { name: ' ' }, { name: 'x'.repeat(NAME_MAX + 1) }, { description: 'x'.repeat(DESCRIPTION_MAX + 1) },
      { name: 'a\0b' }, { description: 42 }, { kind: 'cloud' }, { kind: 'unknown' }, { cloud: {} }
    ]) await expect(wa.add(owner, { ...input, ...patch } as WhatsAppNumberInput)).rejects.toBeInstanceOf(Refusal)
    expect(changed).not.toHaveBeenCalled()
    await wa.add(owner, input)
    await expect(wa.update(owner, { id, name: '  ' })).rejects.toBeInstanceOf(Refusal)
    await Promise.all([
      wa.update(owner, { id, name: ' Desk ', settings: { dailyLimit: 2 } }),
      wa.update('admin', { id, description: '', settings: { newChatsLimit: 99, markRead: true } })
    ])
    expect(await wa.authorize(owner, id)).toMatchObject({
      name: 'Desk', description: '', settings: { ...defaultSettings(), dailyLimit: 2, newChatsLimit: 2, markRead: true }
    })
    expect(changed).toHaveBeenCalledTimes(3)
  })

  it('allows only individual chats of this number and read access for active agents', async () => {
    await wa.add(owner, input)
    await wa.add(owner, input)
    await run(s => s.upsertChat(id, { id: chat }))
    await run(s => s.upsertChat(other, { id: '202@lid' }))
    const assigned = await wa.setAccess(owner, { id, access: [{ ...read, send: 'auto' }, read] })
    expect(assigned.access).toEqual([read])
    expect(assigned.chats).toEqual([{ id: chat, name: '101' }])
    const events = new PostgresChat(pool, { revocations: revocationsOf(loadProof(root)[0]!), deliver: () => {} })
    const agents = new PostgresAgents(pool, events)
    const both = await wa.setAccess(owner, { id, access: [read, second] })
    await agents.archive(owner, 'two', true)
    for (const access of [
      [second], [{ ...read, agentId: 'missing' }], [{ ...read, level: 'reply' }], Array(ACCESS_MAX + 1).fill(read),
      ...[ALL_CHATS, '202@lid', 'unknown@lid', '123@g.us', 'status@broadcast'].map(chat => [{ ...read, chat }])
    ]) {
      await expect(wa.setAccess(owner, { id, access })).rejects.toBeInstanceOf(Refusal)
    }
    const remaining = (await wa.state('admin')).numbers.find(n => n.id === id)
    expect(remaining).toEqual({ ...assigned, revision: expect.any(String) })
    expect(remaining?.revision).not.toBe(both.revision)
    await expect(wa.authorize(owner, id, both.revision)).rejects.toThrow(L('shared.whatsapp.changed'))
    await agents.archive(owner, 'two', false)
    await events.idle()
    expect(await run(s => s.access(id))).toEqual([read])
    expect(changed).toHaveBeenCalledTimes(4)
    expect((await wa.setAccess(owner, { id, access: [] })).access).toEqual([])
  })

  it('shows only named grants in state, filters the picker and restores daily counts and human pauses', async () => {
    await wa.add(owner, input)
    const at = Date.now()
    await run(async store => {
      await store.upsertChat(id, { id: chat, name: 'Café', phone: '5550123', lastAt: at })
      await store.upsertChat(id, { id: '202@lid', name: 'Other', lastAt: at - 1 })
      await store.addMessage(id, { id: 'sent', chat, text: 'Reply', fromMe: true, agentId: 'one', first: true, at })
      await store.addMessage(id, { id: 'human', chat, text: 'Hello', fromMe: true, at })
    })
    const n = await wa.setAccess(owner, { id, access: [read, second] })
    expect(n).toMatchObject({ sentToday: 1, newToday: 1, chats: [{ id: chat, name: 'Café', pausedUntil: at + 30 * 60_000 }] })
    expect(await wa.chats(owner, { id, q: ' CAFE ' })).toEqual(n.chats)
    expect(await wa.chats('admin', { id, q: '0-12' })).toEqual(n.chats)
    expect((await wa.chats(owner, { id })).map(c => c.id)).toEqual([chat, '202@lid'])
    expect(await new WhatsAppAdmin(pool, [id]).state(owner)).toEqual({ numbers: [n] })
  })

  it('still clears old text when no slots are configured, without resuming a link', async () => {
    const now = Date.now()
    await wa.add(owner, input)
    await wa.paired(id, '10000000001')
    await run(async s => {
      await s.addMessage(id, { id: 'old', chat, text: 'Old', fromMe: false, at: now - 91 * 86_400_000 })
      await s.addMessage(id, { id: 'new', chat, text: 'New', fromMe: false, at: now })
    })
    expect(await new WhatsAppAdmin(pool, []).resume()).toEqual([])
    expect((await run(s => s.messages(id, chat, 5))).map(m => m.id)).toEqual(['new'])
    expect(await wa.resume()).toMatchObject([{ id, phone: '10000000001' }])
  })

  it('refuses another phone until logout and invalidates the previous pairing on reuse', async () => {
    const { revision } = await wa.add(owner, input)
    await wa.paired(id, '10000000001')
    await expect(wa.authorize(owner, id, revision)).rejects.toThrow(L('shared.whatsapp.changed'))
    const first = (await wa.state(owner)).numbers[0]!
    await expect(wa.paired(id, '10000000002')).rejects.toBeInstanceOf(Refusal)
    expect((await wa.state(owner)).numbers).toEqual([first])
    await wa.loggedOut(id)
    await wa.paired(id, '10000000002')
    await expect(wa.authorize(owner, id, first.revision)).rejects.toThrow(L('shared.whatsapp.changed'))
    expect((await wa.state(owner)).numbers[0]?.phone).toBe('10000000002')
  })

  it('rejects a concurrent replacement without invalidating a selection for contact changes', async () => {
    const { revision } = await wa.add(owner, input)
    await run(s => s.upsertChat(id, { id: chat }))
    const writes = await Promise.allSettled([
      wa.setAccess(owner, { id, revision, access: [read] }),
      wa.setAccess('admin', { id, revision, access: [second] })
    ])
    expect(writes.filter(w => w.status === 'fulfilled')).toHaveLength(1)
    expect(writes.find(w => w.status === 'rejected')?.reason.message).toBe(L('shared.whatsapp.changed'))
    await expect(wa.update(owner, { id, revision, name: 'Old' })).rejects.toThrow(L('shared.whatsapp.changed'))
    expect(await run(s => s.access(id))).toHaveLength(1)
  })

  it.each(['loggedOut', 'remove'] as const)('clears only the old account on %s, including after restart', async action => {
    const first = await wa.add(owner, input)
    await wa.add(owner, input)
    for (const numberId of [id, other]) {
      await run(async s => {
        await s.updateNumber(numberId, { phone: '5550123' })
        await s.addMessage(numberId, { id: 'old', chat, text: 'Old', fromMe: false, at: Date.now() })
        await s.addEvent(numberId, 'edit')
      })
      await wa.setAccess(owner, { id: numberId, access: [read] })
    }
    if (action === 'loggedOut') await wa.loggedOut(id)
    else {
      await wa.remove(owner, id)
      await wa.loggedOut(id)
      await wa.add(owner, input)
    }
    const restarted = new WhatsAppAdmin(pool, [id, other])
    const { numbers } = await restarted.state(owner)
    expect(numbers.find(n => n.id === id)).toEqual({ ...first, revision: expect.any(String), createdAt: action === 'remove' ? expect.any(Number) : first.createdAt })
    await expect(restarted.authorize(owner, id, first.revision)).rejects.toThrow(L('shared.whatsapp.changed'))
    expect(numbers.find(n => n.id === other)).toMatchObject({ phone: '5550123', access: [read], sentToday: 1 })
    expect(await restarted.chats(owner, { id })).toEqual([])
    expect(await run(s => s.messages(id, chat, 1))).toEqual([])
    expect(await run(s => s.messages(other, chat, 1))).toHaveLength(1)
    await expect(restarted.setAccess(owner, { id, access: [read] })).rejects.toBeInstanceOf(Refusal)
  })

  it('keeps the previous grants and publishes nothing when commit fails', async () => {
    await wa.add(owner, input)
    await run(s => s.upsertChat(id, { id: chat }))
    const n = await wa.setAccess(owner, { id, access: [read] })
    await sql.query(`
      CREATE FUNCTION fail_wa_grant() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test failure'; END $$;
      CREATE CONSTRAINT TRIGGER fail_wa_grant AFTER INSERT ON whatsapp_access DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fail_wa_grant()`)
    try {
      await expect(wa.setAccess('admin', { id, access: [second] })).rejects.toThrow('test failure')
      expect(await wa.state(owner)).toEqual({ numbers: [n] })
      expect(changed).toHaveBeenCalledTimes(2)
    } finally {
      await sql.query('DROP TRIGGER fail_wa_grant ON whatsapp_access; DROP FUNCTION fail_wa_grant()')
    }
  })
})
