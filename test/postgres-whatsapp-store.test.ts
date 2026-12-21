import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { transaction } from '../src/core/postgres/transaction'
import { WhatsAppStore } from '../src/core/postgres/whatsapp-store'
import { shortId, type NumberRow, type StoredMessage } from '../src/core/whatsapp/store-types'
import { ALL_CHATS, defaultSettings, type WhatsAppAccess } from '../src/shared/whatsapp'
import { cleanProof, defaultRevocations, discardRevocations, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const a = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const b = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const chat = '101@lid'
const other = '202@s.whatsapp.net'
const time = 1_800_000_000_000
const day = 86_400_000
const number = (id: string): NumberRow => ({ id, name: 'Support', description: '', kind: 'qr', settings: defaultSettings(), createdAt: time })
const reply: WhatsAppAccess = { agentId: 'one', chat, level: 'reply', send: 'ask' }
const msg = (id: string, patch: Partial<StoredMessage> = {}): StoredMessage => ({ id, chat, fromMe: false, text: 'Hello', at: time, ...patch })

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('WhatsApp on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  const run = <T>(fn: (s: WhatsAppStore) => Promise<T>) => transaction(pool, c => fn(new WhatsAppStore(c)))

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-whatsapp-'))
    await prepareProof(root)
    pool = await startInstallation(loadProof(root)[0]!)
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES
      ('one', 'One', 'one', 1, 1), ('two', 'Two', 'two', 1, 1)`)
  }, 300_000)

  beforeEach(async () => {
    await pool.query('DELETE FROM whatsapp_numbers')
    await pool.query('UPDATE agents SET archived_at = NULL')
    await run(async s => {
      await s.addNumber(number(a))
      await s.addNumber(number(b))
    })
  })

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('keeps only QR metadata, clamps the settings and rejects invalid numbers', async () => {
    const settings = { ...defaultSettings(), dailyLimit: 2, newChatsLimit: 50, ignored: 'discard this' }
    await run(async s => {
      await s.updateNumber(a, { name: 'Bookings', settings })
      await s.updateNumber(a, { description: 'Help' })
      expect(await s.numbers()).toEqual([
        { ...number(a), name: 'Bookings', description: 'Help', settings: { ...defaultSettings(), dailyLimit: 2, newChatsLimit: 2 } },
        number(b)
      ])
    })
    await expect(run(s => s.addNumber(number(a.toUpperCase())))).rejects.toThrow()
    await expect(run(s => s.addNumber({ ...number('cccccccc-cccc-4ccc-8ccc-cccccccccccc'), kind: 'cloud' }))).rejects.toThrow()
    expect(JSON.stringify((await pool.query('SELECT * FROM whatsapp_numbers')).rows)).not.toContain('discard this')
  })

  it('merges concurrent contact updates, keeps the earliest anchor, and excludes groups and broadcasts', async () => {
    await Promise.all([
      run(s => s.upsertChat(a, { id: chat, name: 'Saved', lastAt: time })),
      run(s => s.upsertChat(a, { id: chat, softName: 'Profile', lastAt: time - 1, inboundAt: time - 1 }))
    ])
    await run(async s => {
      await s.setAnchor(a, chat, { id: 'first', fromMe: true, at: 1 })
      await s.setAnchor(a, chat, { id: 'later', fromMe: false, at: 2 })
      await s.upsertChat(a, { id: chat, softName: 'Another', inboundAt: time - 2 })
      for (const id of ['123@g.us', 'status@broadcast', ALL_CHATS]) {
        await s.upsertChat(a, { id })
        await s.setAnchor(a, id, { id: 'ignored', fromMe: true, at: 1 })
        expect(await s.addMessage(a, msg('ignored', { chat: id }))).toBe(false)
      }
      expect(await s.chats(a, [])).toEqual([])
      expect(await s.chats(a, ['other@s.whatsapp.net'])).toEqual([])
      expect(await s.chats(a, [chat])).toEqual(await s.chats(a))
      expect(await s.chats(a)).toEqual([{ id: chat, name: 'Saved', lastAt: time, inboundAt: time - 1 }])
      expect(await s.anchor(a, chat)).toEqual({ id: 'first', fromMe: true, at: 1 })
      expect(await s.chat(b, chat)).toBeUndefined()
    })
  })

  it('replaces grants, ignores archived agents and revokes every grant of a removed agent', async () => {
    await run(async s => {
      await s.setAccess(a, [reply])
      await s.setAccess(b, [{ ...reply, chat: ALL_CHATS, level: 'read' }])
      await s.setSend(a, reply.agentId, chat, 'auto')
      await s.setSend(b, reply.agentId, ALL_CHATS, 'auto')
      expect(await s.access(a)).toEqual([{ ...reply, send: 'auto' }])
      expect(await s.access(b)).toEqual([{ ...reply, chat: ALL_CHATS, level: 'read' }])
      expect(await s.readable(a, other)).toBe(false)
      expect(await s.readable(b, other)).toBe(true)
      expect(await s.readable(b, '123@g.us')).toBe(false)
      expect(await s.hasAgent('one')).toBe(true)
    })
    await pool.query("UPDATE agents SET archived_at = 1 WHERE id = 'one'")
    await expect(run(s => s.setAccess(b, [reply]))).rejects.toThrow()
    await run(async s => {
      expect(await s.access(a)).toEqual([])
      expect(await s.hasAgent('one')).toBe(false)
      expect(await s.readable(b, chat)).toBe(false)
      await s.dropAgent('one')
    })
    await pool.query('UPDATE agents SET archived_at = NULL')
    expect(await run(s => s.hasAgent('one'))).toBe(false)
  })

  it('serializes complete replacements and checks the daily limit under the number lock', async () => {
    const another = { ...reply, agentId: 'two', chat: other }
    await Promise.all([run(s => s.setAccess(a, [reply])), run(s => s.setAccess(a, [another]))])
    expect([[reply], [another]]).toContainEqual(await run(s => s.access(a)))
    await run(s => s.updateNumber(a, { settings: { ...defaultSettings(), dailyLimit: 1 } }))
    const send = (id: string) => run(async s => {
      const n = await s.lockNumber(a)
      if (!n || await s.sentToday(a, time) >= n.settings.dailyLimit) return false
      return s.addMessage(a, msg(id, { agentId: 'one', fromMe: true }))
    })
    expect((await Promise.all([send('first'), send('second')])).sort()).toEqual([false, true])
    expect(await run(s => s.sentToday(a, time))).toBe(1)
  })

  it('rolls back a failed grant replacement and a refusal in the calling transaction', async () => {
    await run(s => s.setAccess(a, [reply]))
    for (const rows of [[{ ...reply, agentId: 'missing' }], [reply, { ...reply, agentId: 'two' }], [{ ...reply, chat: '123@g.us' }]]) {
      await expect(run(s => s.setAccess(a, rows))).rejects.toThrow()
      expect(await run(s => s.access(a))).toEqual([reply])
    }
    await run(async s => {
      await s.setAccess(a, [])
      await s.addMessage(a, msg('gone'))
      await s.addEvent(a, 'edit', time)
      await s.removeNumber(b)
      return 'refused'
    })
    await run(async s => {
      expect(await s.access(a)).toEqual([reply])
      expect(await s.chats(a)).toEqual([])
      expect(await s.sentToday(a, time)).toBe(0)
      expect(await s.number(b)).toEqual(number(b))
    })
  })

  it('deduplicates concurrent delivery per number and chat, and deletes only one number and its dependents', async () => {
    const incoming = msg('same')
    const race = await Promise.all([run(s => s.addMessage(a, incoming)), run(s => s.addMessage(a, incoming))])
    expect(race.sort()).toEqual([false, true])
    await run(async s => {
      expect(await s.addMessage(a, { ...incoming, chat: other })).toBe(true)
      expect(await s.addMessage(b, incoming)).toBe(true)
      for (const id of [a, b]) {
        await s.setAccess(id, [reply])
        await s.addEvent(id, 'reaction', time)
      }
      await s.removeNumber(a)
      expect(await s.number(a)).toBeUndefined()
      expect(await s.access(a)).toEqual([])
      expect(await s.chats(a)).toEqual([])
      expect(await s.messages(a, chat, 10)).toEqual([])
      expect(await s.reactionsToday(a, time)).toBe(0)
      expect(await s.access(b)).toEqual([reply])
      expect(await s.messages(b, chat, 10)).toEqual([incoming])
      expect(await s.reactionsToday(b, time)).toBe(1)
    })
  })

  it('keeps text and media kind without file data, names, or paths', async () => {
    const incoming = msg('attachment', { media: 'document' })
    await run(async s => {
      await s.addMessage(a, { ...incoming, file: 'private/path', fileName: 'document.pdf', mime: 'application/pdf', size: 42 })
      expect(await s.messageById(a, incoming.id)).toEqual(incoming)
      expect(await s.messageById(b, incoming.id)).toBeUndefined()
      expect(await s.messages(a, chat, 1)).toEqual([incoming])
    })
    const { rows } = await pool.query('SELECT * FROM whatsapp_messages')
    expect(rows).toHaveLength(1)
    for (const key of ['file', 'file_name', 'mime', 'size']) expect(rows[0]).not.toHaveProperty(key)
  })

  it('orders ties by arrival, resolves only unique short IDs, and erases revoked words and reactions', async () => {
    await run(async s => {
      const id = 'abc123-end456'
      await s.addMessage(a, msg(id))
      await s.addMessage(a, msg('reply', { quoted: { id, text: 'Hello' } }))
      await s.addMessage(a, msg('rx:' + id + ':1'))
      expect((await s.messages(a, chat, 2)).map(m => m.id)).toEqual(['reply', 'rx:' + id + ':1'])
      expect((await s.message(a, chat, '(#' + shortId(id) + ')'))?.id).toBe(id)
      expect((await s.message(a, chat, 'ABC123'))?.id).toBe(id)
      await s.addMessage(a, msg('another-end456'))
      expect(await s.message(a, chat, 'end456')).toBeUndefined()
      expect(await s.setText(a, chat, id, 'Edited', true)).toBe(true)
      expect(await s.message(a, chat, id)).toMatchObject({ edited: true, text: 'Edited' })
      await s.addMessage(a, msg(id, { chat: other }))
      await s.addMessage(b, msg(id))
      expect(await s.setDeleted(a, chat, id)).toEqual({ found: true })
      expect(await s.setDeleted(a, chat, 'unknown')).toEqual({ found: false })
      expect(await s.message(a, other, id)).toEqual(msg(id, { chat: other }))
      expect(await s.message(b, chat, id)).toEqual(msg(id))
      await s.addMessage(a, msg('late', { quoted: { id, text: 'Hello' } }))
      expect((await s.message(a, chat, 'late'))?.quoted).toEqual({ id, text: '' })
      expect(await s.addMessage(a, msg('rx:' + id + ':2', { quoted: { id, text: 'Hello' } }))).toBe(false)
      expect(await s.setText(a, chat, id, 'Late', true)).toBe(false)
      expect(await s.message(a, chat, id)).toMatchObject({ deleted: true, text: '' })
      expect((await s.message(a, chat, 'reply'))?.quoted).toEqual({ id, text: '' })
      expect(await s.message(a, chat, 'rx:' + id + ':1')).toBeUndefined()
    })
  })

  it('reads quotes only from a retained message of that chat and never keeps a second copy', async () => {
    await run(async s => {
      const now = Date.now()
      const id = 'original'
      const quoted = { id, text: 'Unverified words from a phone' }
      await s.addMessage(b, msg(id, { text: 'Different account', at: now }))
      await s.addMessage(a, msg(id, { chat: other, text: 'Different chat', at: now }))
      await s.addMessage(a, msg('response', { quoted, at: now }))
      expect((await s.message(a, chat, 'response'))?.quoted).toEqual({ id, text: '' })
      await s.addMessage(a, msg(id, { at: now - day, text: 'Read   locally' }))
      expect((await s.messageById(a, 'response'))?.quoted).toEqual({ id, text: 'Read locally' })
      await s.setText(a, chat, id, 'Edited text', true)
      expect((await s.messages(a, chat, 1))[0]?.quoted).toEqual({ id, text: 'Edited text' })
      await s.prune(now + 90 * day)
      expect((await s.message(a, chat, 'response'))?.quoted).toEqual({ id, text: '' })
    })
  })

  it('keeps independent counts across replies, edits, reactions, human handoffs and retention cutoffs', async () => {
    const sent = { agentId: 'one', first: true, fromMe: true }
    await run(async s => {
      await s.addMessage(a, msg('old', { at: time - 90 * day - 1 }))
      await s.addMessage(a, msg('edge', { at: time - 90 * day }))
      await s.addMessage(a, msg('opened', sent))
      await s.addMessage(a, msg('follow-up', sent))
      await s.addMessage(a, msg('incoming'))
      await s.addMessage(a, msg('human', { fromMe: true, at: time + 1 }))
      await s.addMessage(a, msg('rx:incoming:1', { fromMe: true, at: time + 2 }))
      await s.addEvent(a, 'edit', time)
      for (const at of [time - 7 * day - 1, time - 7 * day, time]) await s.addEvent(a, 'reaction', at)
      await s.prune(time)
      expect((await s.messages(a, chat, 20)).map(m => m.id)).toEqual(['edge', 'opened', 'follow-up', 'incoming', 'human', 'rx:incoming:1'])
      expect(await s.sentToday(a, time)).toBe(3)
      expect(await s.sentToday(a, time + 1)).toBe(0)
      expect(await s.newToday(a, time)).toBe(1)
      expect(await s.contactedToday(a, chat, time)).toBe(true)
      expect(await s.contactedToday(a, other, time)).toBe(false)
      expect(await s.reactionsToday(a, 0)).toBe(2)
      expect(await s.reactionsToday(a, time)).toBe(1)
      expect(await s.lastHuman(a, time)).toEqual(new Map([[chat, time + 1]]))
      expect(await s.lastInbound(a, chat)).toBe('incoming')
    })
  })
})
