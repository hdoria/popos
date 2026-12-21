import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { lockAdministration } from '../src/core/postgres/administration'
import { transaction } from '../src/core/postgres/transaction'
import { WhatsAppInbound } from '../src/core/postgres/whatsapp-inbound'
import { WHATSAPP_RETENTION_MS, WhatsAppStore } from '../src/core/postgres/whatsapp-store'
import type { LinkChange, LinkContent, LinkMessage } from '../src/core/whatsapp/link'
import { placeholder } from '../src/core/whatsapp/wire'
import { ALL_CHATS, CHAT_ID_MAX, defaultSettings, type WhatsAppAccess } from '../src/shared/whatsapp'
import { cleanProof, defaultRevocations, discardRevocations, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const id = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const chat = '101@lid'
const other = '202@s.whatsapp.net'
const at = Date.now() - 60_000
const grant: WhatsAppAccess = { agentId: 'one', chat, level: 'read', send: 'ask' }
const anotherReader = { ...grant, agentId: 'two' }
const otherChat = { ...grant, chat: other }
const incoming: LinkMessage = {
  event: 'message', id: 'message-123456', chat, pushName: 'Profile', fromMe: false, ours: false, at, live: true,
  content: { type: 'text', text: 'Hello' }
}
const edit: LinkChange = { event: 'change', kind: 'edit', chat, target: incoming.id, fromMe: false, at: at + 1, content: { type: 'text', text: 'Correction' } }

it('ignores connection events, history counters, invalid chats and echoes before opening a transaction', async () => {
  const wa = new WhatsAppInbound({} as Pool)
  expect(await wa.receive(id, { event: 'qr', code: 'sample', timeoutMs: 1 })).toBe(false)
  expect(await wa.receive(id, { event: 'connected', phone: '101' })).toBe(false)
  expect(await wa.receive(id, { event: 'history', type: 'RECENT', messages: 2, chats: 1 })).toBe(false)
  expect(await wa.receive(id, { ...incoming, ours: true, fromMe: true })).toBe(false)
  expect(await wa.receive(id, { ...incoming, id: '' })).toBe(false)
  expect(await wa.receive(id, { ...edit, kind: 'reaction' })).toBe(false)
  for (const invalid of ['1@g.us', 'status@broadcast', '1@newsletter', ALL_CHATS, 'x'.repeat(CHAT_ID_MAX) + '@lid']) {
    expect(await wa.receive(id, { ...incoming, chat: invalid })).toBe(false)
    expect(await wa.receive(id, { ...edit, chat: invalid })).toBe(false)
    expect(await wa.receive(id, { event: 'contact', chat: invalid })).toBe(false)
  }
})

it('never substitutes the current time for invalid history timestamps', async () => {
  const wa = new WhatsAppInbound({} as Pool)
  for (const invalid of [0, -1, NaN, Infinity, 1.5]) {
    expect(await wa.receive(id, { ...incoming, at: invalid, live: false })).toBe(false)
  }
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('WhatsApp arrivals on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let wa: WhatsAppInbound
  const run = <T>(fn: (s: WhatsAppStore) => Promise<T>) => transaction(pool, c => fn(new WhatsAppStore(c)))

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-whatsapp-inbound-'))
    await prepareProof(root)
    pool = await startInstallation(loadProof(root)[0]!)
    wa = new WhatsAppInbound(pool)
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES
      ('one', 'One', 'one', 1, 1), ('two', 'Two', 'two', 1, 1)`)
  }, 300_000)

  beforeEach(async () => {
    await pool.query('DELETE FROM whatsapp_numbers')
    await pool.query('UPDATE agents SET archived_at = NULL')
    for (const numberId of [id, second]) {
      await run(s => s.addNumber({ id: numberId, kind: 'qr', name: 'Support', description: '', settings: defaultSettings(), createdAt: at }))
    }
  })

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('keeps contact metadata and the oldest anchor without reading any unauthorized content', async () => {
    expect(await wa.receive(id, { event: 'contact', chat, name: ' Saved ', phone: '101' })).toBe(true)
    const hidden = { ...incoming, get content(): LinkContent { throw new Error('content read') } }
    await wa.receive(id, hidden)
    await wa.receive(id, { ...incoming, live: false, at: at - 1, id: 'older' })
    await wa.receive(id, { ...incoming, id: 'sent', fromMe: true, at: at + 1 })
    expect(await run(s => s.chat(id, chat))).toEqual({ id: chat, name: 'Saved', phone: '101', lastAt: at + 1, inboundAt: at })
    expect(await run(s => s.anchor(id, chat))).toEqual({ id: 'older', at: at - 1, fromMe: false })
    expect(await run(s => s.messages(id, chat, 10))).toEqual([])
    await run(s => s.removeNumber(id))
    expect(await wa.receive(id, incoming)).toBe(false)
    expect(await run(s => s.chats(id))).toEqual([])
  })

  it('checks active grants for this number and chat for both live and historical messages', async () => {
    await run(s => s.setAccess(id, [grant]))
    const race = await Promise.all([wa.receive(id, incoming), wa.receive(id, incoming)])
    expect(race.sort()).toEqual([false, true])
    await wa.receive(id, { ...incoming, id: 'older', live: false, at: at - 1 })
    await wa.receive(id, { ...incoming, chat: other })
    await wa.receive(second, incoming)
    expect((await run(s => s.messages(id, chat, 10))).map(m => m.id)).toEqual(['older', incoming.id])
    expect(await run(s => s.messages(id, other, 10))).toEqual([])
    expect(await run(s => s.messages(second, chat, 10))).toEqual([])
    await run(s => s.setAccess(second, [{ ...grant, chat: ALL_CHATS }, { ...grant, chat: other, level: 'reply' }]))
    await wa.receive(second, { ...incoming, chat: other })
    await wa.receive(second, incoming)
    expect(await run(s => s.messages(second, other, 10))).toEqual([])
    expect(await run(s => s.messages(second, chat, 10))).toEqual([])
    await run(s => s.setAccess(second, [{ ...grant, chat: other }, grant]))
    await wa.receive(second, { ...incoming, chat: other, fromMe: true })
    expect(await run(s => s.chat(second, other))).toEqual({ id: other, name: 'Profile', phone: '202', lastAt: at, inboundAt: at })
    expect(await run(s => s.lastHuman(second, 0))).toEqual(new Map([[other, at]]))
    await pool.query("UPDATE agents SET archived_at = 1 WHERE id = 'one'")
    await wa.receive(second, { ...incoming, live: false })
    expect(await run(s => s.messages(second, chat, 10))).toEqual([])
  })

  it('keeps the oldest history anchor but never reads expired text or quotes, including on live replay', async () => {
    const now = Date.now()
    const cutoff = now - WHATSAPP_RETENTION_MS
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      await run(s => s.setAccess(id, [grant]))
      for (const live of [false, true]) {
        await wa.receive(id, {
          ...incoming, live, id: 'old', at: cutoff - 1,
          get content(): LinkContent { throw new Error('expired text read') },
          get quoted(): LinkMessage['quoted'] { throw new Error('expired quote read') }
        })
      }
      await wa.receive(id, { ...incoming, live: false, id: 'edge', at: cutoff })
      expect(await run(s => s.anchor(id, chat))).toEqual({ id: 'old', fromMe: false, at: cutoff - 1 })
      expect(await run(s => s.messages(id, chat, 10))).toEqual([{ id: 'edge', chat, fromMe: false, at: cutoff, text: 'Hello' }])

      // Between daily sweeps an expired original can still exist in the database.
      clock.mockReturnValue(now + 1)
      expect(await wa.receive(id, { ...edit, target: 'edge' })).toBe(false)
      await wa.receive(id, { ...incoming, quoted: { id: 'edge', fromMe: false, content: incoming.content } })
      expect(await run(s => s.message(id, chat, incoming.id))).toMatchObject({ quoted: { id: 'edge', text: '' } })
    } finally {
      clock.mockRestore()
    }
  })

  it('caps future contact, chat, anchor and message times at receipt', async () => {
    const now = Date.now()
    const future = now + WHATSAPP_RETENTION_MS
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    try {
      await run(s => s.setAccess(id, [grant]))
      await wa.receive(id, { event: 'contact', chat: other, lastAt: future })
      await wa.receive(id, { ...incoming, at: future })
      expect(await run(s => s.chat(id, other))).toMatchObject({ lastAt: now })
      expect(await run(s => s.chat(id, chat))).toMatchObject({ lastAt: now, inboundAt: now })
      expect(await run(s => s.anchor(id, chat))).toEqual({ id: incoming.id, fromMe: false, at: now })
      expect(await run(s => s.message(id, chat, incoming.id))).toMatchObject({ at: now })
    } finally {
      clock.mockRestore()
    }
  })

  it('bounds text and quotes and strips file details from messages, quotes and edits', async () => {
    await run(s => s.setAccess(id, [grant]))
    const file: LinkContent = { type: 'document', media: { kind: 'document', fileName: 'private-name.pdf', mime: 'private-mime', ref: 'private-ref' } }
    await wa.receive(id, { ...incoming, id: 'previous', fromMe: true, content: file })
    expect(await wa.receive(id, { ...incoming, content: file, quoted: { id: 'previous', fromMe: true, content: file } })).toBe(true)
    expect(await run(s => s.message(id, chat, incoming.id))).toEqual({
      id: incoming.id, chat, at, fromMe: false, text: placeholder('document'), quoted: { id: 'previous', text: placeholder('document') }
    })
    expect(JSON.stringify((await pool.query('SELECT * FROM whatsapp_messages')).rows)).not.toContain('private-')
    expect(await wa.receive(id, { ...edit, content: file })).toBe(true)
    expect(JSON.stringify((await pool.query('SELECT * FROM whatsapp_messages')).rows)).not.toContain('private-')
    const long: LinkContent = { type: 'text', text: 'x'.repeat(9_000) }
    await wa.receive(id, { ...incoming, id: 'quote', fromMe: true, content: long })
    await wa.receive(id, { ...incoming, id: 'long', content: long, quoted: { id: 'quote', fromMe: true, content: incoming.content } })
    expect(await run(s => s.message(id, chat, 'long'))).toMatchObject({ text: 'x'.repeat(8_000), quoted: { id: 'quote', text: 'x'.repeat(200) } })
    await wa.receive(id, { ...incoming, id: 'orphan', quoted: { id: 'unknown', fromMe: false, content: incoming.content } })
    expect(await run(s => s.message(id, chat, 'orphan'))).toMatchObject({ quoted: { id: 'unknown', text: '' } })
  })

  it('rolls back metadata and hides query parameters when the message write fails', async () => {
    await run(s => s.setAccess(id, [grant]))
    // PostgreSQL cannot represent a null character in a text column.
    const broken = { ...incoming, content: { type: 'text' as const, text: 'sensitive\0words' } }
    await expect(wa.receive(id, broken)).rejects.toThrow(/^Could not save the WhatsApp event$/)
    expect(await run(s => s.chats(id))).toEqual([])
    expect(await run(s => s.messages(id, chat, 10))).toEqual([])
  })

  it('requires an exact target, its author and current access, and never revives a deleted message', async () => {
    await run(s => s.setAccess(id, [grant]))
    await wa.receive(id, incoming)
    const remove: LinkChange = { ...edit, kind: 'delete', content: undefined }
    for (const change of [edit, remove]) {
      expect(await wa.receive(id, { ...change, fromMe: true })).toBe(false)
      expect(await wa.receive(id, { ...change, target: '123456' })).toBe(false)
    }
    expect(await wa.receive(id, edit)).toBe(true)
    await wa.receive(id, { ...incoming, id: 'reply', quoted: { id: incoming.id, fromMe: false, content: edit.content } })
    await pool.query("UPDATE agents SET archived_at = 1 WHERE id = 'one'")
    expect(await wa.receive(id, { ...edit, content: incoming.content })).toBe(false)
    expect(await wa.receive(id, remove)).toBe(false)
    expect(await run(s => s.message(id, chat, incoming.id))).toMatchObject({ edited: true, text: 'Correction' })
    await pool.query("UPDATE agents SET archived_at = NULL WHERE id = 'one'")
    expect(await wa.receive(id, remove)).toBe(true)
    expect(await wa.receive(id, edit)).toBe(false)
    expect(await wa.receive(id, incoming)).toBe(false)
    expect(await run(s => s.message(id, chat, incoming.id))).toMatchObject({ deleted: true, text: '' })
    expect(await run(s => s.message(id, chat, 'reply'))).toMatchObject({ quoted: { id: incoming.id, text: '' } })
  })

  it('erases messages and quotes only when the last explicit read grant for the chat is revoked', async () => {
    await run(s => s.setAccess(id, [grant, anotherReader, otherChat]))
    await run(s => s.setAccess(second, [grant]))
    await wa.receive(id, incoming)
    await wa.receive(id, { ...incoming, id: 'reply', quoted: { id: incoming.id, fromMe: false, content: incoming.content } })
    await wa.receive(id, { ...incoming, chat: other })
    await wa.receive(second, incoming)

    await run(s => s.setAccess(id, [anotherReader, otherChat]))
    expect(await run(s => s.messages(id, chat, 10))).toHaveLength(2)
    await run(async s => {
      await s.setAccess(id, [])
      expect(await s.messages(id, chat, 10)).toEqual([])
      return 'refused'
    })
    expect(await run(s => s.messages(id, chat, 10))).toHaveLength(2)
    await run(s => s.setAccess(id, [otherChat, { ...grant, chat: ALL_CHATS }, { ...anotherReader, level: 'reply' }]))
    expect(await run(s => s.messages(id, chat, 10))).toEqual([])
    expect(await run(s => s.chat(id, chat))).toEqual({ id: chat, name: 'Profile', lastAt: at, inboundAt: at })
    expect(await run(s => s.anchor(id, chat))).toEqual({ id: incoming.id, fromMe: false, at })
    expect(await run(s => s.message(id, other, incoming.id))).toMatchObject({ text: 'Hello' })
    expect(await run(s => s.message(second, chat, incoming.id))).toMatchObject({ text: 'Hello' })
    await run(s => s.setAccess(id, [grant, otherChat]))
    expect(await run(s => s.messages(id, chat, 10))).toEqual([])
  })

  it('archiving a reader clears only the chats left without another active reader across numbers', async () => {
    await run(s => s.setAccess(id, [grant, anotherReader, otherChat]))
    await run(s => s.setAccess(second, [grant]))
    await wa.receive(id, incoming)
    await wa.receive(id, { ...incoming, chat: other })
    await wa.receive(second, incoming)
    await transaction(pool, async c => {
      await lockAdministration(c)
      await c.query("UPDATE agents SET archived_at = 1 WHERE id = 'one'")
      await new WhatsAppStore(c).dropAgent('one')
    })
    expect(await run(s => s.access(id))).toEqual([anotherReader])
    expect(await run(s => s.message(id, chat, incoming.id))).toMatchObject({ text: 'Hello' })
    expect(await run(s => s.messages(id, other, 10))).toEqual([])
    expect(await run(s => s.messages(second, chat, 10))).toEqual([])
    expect(await run(s => s.chat(id, other))).toMatchObject({ id: other, phone: '202', lastAt: at })
    expect(await run(s => s.anchor(second, chat))).toEqual({ id: incoming.id, fromMe: false, at })
  })

  it.each(['revoke', 'archive'])('checks permission again after a pending %s commits', async action => {
    await run(s => s.setAccess(id, [grant]))
    const writer = await pool.connect()
    try {
      await writer.query('BEGIN')
      if (action === 'archive') {
        await lockAdministration(writer)
        await writer.query("UPDATE agents SET archived_at = 1 WHERE id = 'one'")
      } else await new WhatsAppStore(writer).setAccess(id, [])
      const { pid } = (await writer.query('SELECT pg_backend_pid() AS pid')).rows[0]
      const receipt = wa.receive(id, incoming)
      await expect.poll(async () => (await pool.query(
        'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid]
      )).rowCount, { timeout: 5000 }).toBe(1)
      await writer.query('COMMIT')
      expect(await receipt).toBe(true)
      expect(await run(s => s.chat(id, chat))).toMatchObject({ id: chat, name: 'Profile' })
      expect(await run(s => s.messages(id, chat, 10))).toEqual([])
    } finally {
      await writer.query('ROLLBACK')
      writer.release()
    }
  }, 15_000)
})
