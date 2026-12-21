import { mkdtempSync, readdirSync, rmSync, utimesSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { parse, variablesOf } from '../src/core/whatsapp/cloud'
import { WhatsAppMedia } from '../src/core/whatsapp/media'
import { PACE } from '../src/core/whatsapp/qr'
import { shortId } from '../src/core/whatsapp/store-types'
import { lineOf, listOf, pollOf } from '../src/core/whatsapp/tools'
import { contactPatchOf, describe as describeContent, quotedOf } from '../src/core/whatsapp/wire'
import { whatsappRequest } from '../src/server/whatsapp-http'
import { L } from '../src/shared/lang'
import {
  accessFor,
  ALL_CHATS,
  answererOf,
  clampSettings,
  cleanAccess,
  defaultSettings,
  judgeSend,
  LIMITS,
  MAX_TEXT,
  oneAnswerer,
  phoneDigits,
  replyHolder,
  type SendQuestion,
  type WhatsAppAccess,
  type WhatsAppTemplate
} from '../src/shared/whatsapp'

const NOW = 1_800_000_000_000
const reply: WhatsAppAccess = { agentId: 'a1', chat: 'c1', level: 'reply', send: 'auto' }

// A question every rule says yes to, which each test bends one way.
const question = (over: Partial<SendQuestion> = {}): SendQuestion => ({
  settings: defaultSettings(),
  access: reply,
  sentToday: 0,
  newToday: 0,
  text: 'Oi!',
  chat: { inboundAt: NOW - 60_000, contactedToday: false },
  now: NOW,
  ...over
})

describe('judgeSend', () => {
  it('lets an answer to someone who wrote go alone when the conversation says so', () => {
    expect(judgeSend(question())).toEqual({ ok: true, ask: false, firstContact: false })
  })

  it('asks first when the conversation is set to ask', () => {
    expect(judgeSend(question({ access: { ...reply, send: 'ask' } }))).toEqual({ ok: true, ask: true, firstContact: false })
  })

  it('refuses without access, and with read-only access', () => {
    expect(judgeSend(question({ access: undefined }))).toEqual({ ok: false, why: 'no_access' })
    expect(judgeSend(question({ access: { ...reply, level: 'read' } }))).toEqual({ ok: false, why: 'read_only' })
  })

  it('refuses an empty message and one that is too long', () => {
    expect(judgeSend(question({ text: '   ' }))).toEqual({ ok: false, why: 'empty' })
    expect(judgeSend(question({ text: 'x'.repeat(MAX_TEXT + 1) }))).toEqual({ ok: false, why: 'too_long' })
    expect(judgeSend(question({ text: 'x'.repeat(MAX_TEXT) })).ok).toBe(true)
  })

  it('stops at the day limit', () => {
    const settings = { ...defaultSettings(), dailyLimit: 5 }
    expect(judgeSend(question({ settings, sentToday: 4 })).ok).toBe(true)
    expect(judgeSend(question({ settings, sentToday: 5 }))).toEqual({ ok: false, why: 'daily_limit' })
  })

  it('follows the conversation\'s rule for someone who never wrote, and limits how many new conversations a day', () => {
    const first = question({ chat: { contactedToday: false } })
    // "Sends on its own" means on its own, a first contact included; "asks me first" still asks.
    expect(judgeSend(first)).toEqual({ ok: true, ask: false, firstContact: true })
    expect(judgeSend({ ...first, access: { ...reply, send: 'ask' } })).toEqual({ ok: true, ask: true, firstContact: true })
    // On the official API, the template that opens a conversation still asks.
    expect(judgeSend({ ...first, cloud: { template: true } })).toEqual({ ok: true, ask: true, firstContact: true })
    expect(judgeSend({ ...first, newToday: defaultSettings().newChatsLimit })).toEqual({ ok: false, why: 'new_chats_limit' })
    // A conversation already started today does not count as a new one again.
    expect(judgeSend({ ...first, newToday: defaultSettings().newChatsLimit, chat: { contactedToday: true } }).ok).toBe(true)
  })

  it('leaves a conversation a person took over (answered from the phone) to a person', () => {
    expect(judgeSend(question({ chat: { inboundAt: NOW - 1000, pausedUntil: NOW + 60_000, contactedToday: false } }))).toEqual({ ok: true, ask: true, firstContact: false })
    expect(judgeSend(question({ chat: { inboundAt: NOW - 1000, pausedUntil: NOW - 1, contactedToday: false } }))).toEqual({ ok: true, ask: false, firstContact: false })
  })
})

describe('settings and access', () => {
  it('brings any number inside what is allowed', () => {
    const s = clampSettings({ dailyLimit: 99_999, newChatsLimit: 500, pauseOnHumanMin: -4 })
    expect(s.dailyLimit).toBe(LIMITS.dailyMax)
    expect(s.newChatsLimit).toBe(LIMITS.newChatsMax)
    expect(s.pauseOnHumanMin).toBe(0)
  })

  it('falls back to the defaults for what is missing or not a number', () => {
    expect(clampSettings(undefined)).toEqual(defaultSettings())
    expect(clampSettings({ dailyLimit: Number.NaN, inbound: 'nonsense' as never }).dailyLimit).toBe(LIMITS.daily)
  })

  it('never lets new conversations exceed the day limit', () => {
    expect(clampSettings({ dailyLimit: 3, newChatsLimit: 20 }).newChatsLimit).toBe(3)
  })

  it('uses the conversation row first, then the "every conversation" row', () => {
    const rows: WhatsAppAccess[] = [
      { agentId: 'a1', chat: ALL_CHATS, level: 'read', send: 'ask' },
      { agentId: 'a1', chat: 'c1', level: 'reply', send: 'auto' },
      { agentId: 'a2', chat: 'c1', level: 'read', send: 'ask' }
    ]
    expect(accessFor(rows, 'a1', 'c1')?.level).toBe('reply')
    expect(accessFor(rows, 'a1', 'c9')?.level).toBe('read')
    expect(accessFor(rows, 'a2', 'c9')).toBeUndefined()
    expect(accessFor(rows, 'a3', 'c1')).toBeUndefined()
  })

  it('keeps only rows of agents that exist, once each, with known values', () => {
    const rows = [
      { agentId: 'a1', chat: 'c1', level: 'reply', send: 'auto' },
      { agentId: 'a1', chat: 'c1', level: 'read', send: 'ask' },
      { agentId: 'gone', chat: 'c1', level: 'reply', send: 'auto' },
      { agentId: 'a1', chat: '', level: 'reply', send: 'auto' },
      { agentId: 'a1', chat: 'c2', level: 'read', send: 'auto' },
      { agentId: 'a1', chat: 'c3', level: 'weird', send: 'weird' },
      { agentId: 'a1', chat: '120363000000000001@g.us', level: 'reply', send: 'auto' }, // a group is never a conversation here
      null
    ] as unknown as WhatsAppAccess[]
    expect(cleanAccess(rows, new Set(['a1']))).toEqual([
      { agentId: 'a1', chat: 'c1', level: 'reply', send: 'auto' },
      { agentId: 'a1', chat: 'c2', level: 'read', send: 'ask' }, // "send" only means something when answering
      { agentId: 'a1', chat: 'c3', level: 'read', send: 'ask' }
    ])
  })

  it('keeps "mark as read" a yes or a no, off unless asked', () => {
    expect(defaultSettings()).toMatchObject({ markRead: false })
    expect(clampSettings({ markRead: true }).markRead).toBe(true)
    expect(clampSettings({ markRead: 'yes' as never }).markRead).toBe(false)
  })

  it('reads a phone number from how people write it', () => {
    expect(phoneDigits('+55 (11) 90000-0142')).toBe('5511900000142')
    expect(phoneDigits('123')).toBeUndefined()
    expect(phoneDigits('abc')).toBeUndefined()
  })
})

describe('one agent answers a conversation', () => {
  const row = (agentId: string, chat: string, level: 'read' | 'reply' = 'reply'): WhatsAppAccess => ({ agentId, chat, level, send: level === 'reply' ? 'auto' : 'ask' })

  it('lets a conversation given to an agent beat another agent that answers every conversation', () => {
    const rows = [row('a1', ALL_CHATS), row('a2', 'c1'), row('a3', 'c1', 'read')]
    expect(answererOf(rows, 'c1')).toBe('a2')
    expect(answererOf(rows, 'c2')).toBe('a1')
    // The one that answers everything only reads where someone else answers.
    expect(accessFor(rows, 'a1', 'c1')).toEqual({ agentId: 'a1', chat: ALL_CHATS, level: 'read', send: 'ask' })
    expect(accessFor(rows, 'a1', 'c2')?.level).toBe('reply')
    expect(accessFor(rows, 'a2', 'c1')?.level).toBe('reply')
    expect(accessFor(rows, 'a3', 'c1')?.level).toBe('read')
    expect(replyHolder(rows, 'a3', 'c1')).toBe('a2')
    expect(replyHolder(rows, 'a3', 'c2')).toBeUndefined() // answering every conversation doesn't hold one given to someone else
    expect(replyHolder(rows, 'a3', ALL_CHATS)).toBe('a1')
  })

  it('leaves a conversation unanswered when the one that answers everything only reads it', () => {
    const rows = [row('a1', ALL_CHATS), row('a1', 'c1', 'read')]
    expect(answererOf(rows, 'c1')).toBeUndefined()
    expect(answererOf(rows, 'c2')).toBe('a1')
  })

  it('makes a second answer in the same conversation, or in every conversation, read only', () => {
    const asked = [row('a1', 'c1'), row('a2', 'c1'), row('a1', ALL_CHATS), row('a2', ALL_CHATS), row('a3', 'c1', 'read')]
    const { rows, clashes } = oneAnswerer(asked)
    expect(rows.filter((r) => r.level === 'reply').map((r) => `${r.agentId} ${r.chat}`)).toEqual(['a1 c1', `a1 ${ALL_CHATS}`])
    expect(rows.find((r) => r.agentId === 'a2' && r.chat === 'c1')).toEqual({ agentId: 'a2', chat: 'c1', level: 'read', send: 'ask' })
    expect(clashes).toEqual([
      { chat: 'c1', agentId: 'a2', holder: 'a1' },
      { chat: ALL_CHATS, agentId: 'a2', holder: 'a1' }
    ])
  })

  it('keeps the agent that already answered over one asked for now, wherever it is in the list', () => {
    const { rows, clashes } = oneAnswerer([row('a1', 'c1'), row('a2', 'c1')], [row('a2', 'c1')])
    expect(rows.map((r) => r.level)).toEqual(['read', 'reply'])
    expect(clashes).toEqual([{ chat: 'c1', agentId: 'a1', holder: 'a2' }])
  })
})

describe('short ids', () => {
  it('shows the last six characters in upper case', () => {
    expect(shortId('3EB0a1b2c3d4e5f6')).toBe('D4E5F6')
    expect(shortId('ab')).toBe('AB')
  })
})

describe('wire: what the link program says, read into what is kept', () => {
  it('labels what has no words, keeps a caption, and never a path for a name', () => {
    expect(describeContent({ type: 'text', text: 'oi' })).toBe('oi')
    expect(describeContent({ type: 'text', text: '   ' })).toBeUndefined()
    expect(describeContent({ type: 'image', text: 'foto', media: { kind: 'image', mime: 'image/png', ref: 'r' } })).toBe(`${L('core.whatsapp.wire.image')} foto`)
    expect(describeContent({ type: 'audio', media: { kind: 'audio', mime: 'audio/ogg', voice: true } })).toBe(L('core.whatsapp.wire.audio'))
    expect(describeContent({ type: 'document', media: { kind: 'document', mime: 'application/pdf', fileName: '../../etc/passwd' } })).toBe(`${L('core.whatsapp.wire.document')} passwd`)
    expect(describeContent({ type: 'poll', poll: { name: 'Que dia?', options: ['Seg', 'Ter'], selectableCount: 1 } })).toBe(`${L('core.whatsapp.wire.poll')} Que dia? — Seg / Ter`)
    expect(describeContent(undefined)).toBeUndefined()
  })

  it('reads the message that one answers', () => {
    expect(quotedOf({ id: 'Q1', content: { type: 'text', text: 'vamos?' } })).toEqual({ id: 'Q1', text: 'vamos?' })
    expect(quotedOf({ id: 'Q2' })).toEqual({ id: 'Q2', text: '' })
    expect(quotedOf(undefined)).toBeUndefined()
  })

  it('keeps the name saved on the phone over the one a person chose, and a phone only from a phone id', () => {
    expect(contactPatchOf({ chat: '5511900000001@s.whatsapp.net', name: 'Ana Souza', pushName: 'Aninha', lastAt: 5 })).toEqual({ id: '5511900000001@s.whatsapp.net', name: 'Ana Souza', softName: 'Aninha', phone: '5511900000001', lastAt: 5 })
    expect(contactPatchOf({ chat: '123456@lid', pushName: 'Bia' })).toEqual({ id: '123456@lid', softName: 'Bia' })
    expect(contactPatchOf({ chat: '5511900000002@s.whatsapp.net', businessName: 'Loja X' })).toMatchObject({ name: 'Loja X' })
  })
})

describe('what agents write and read', () => {
  it('reads a poll, and says what is wrong with one that is not', () => {
    expect(pollOf(undefined)).toBeUndefined()
    expect(pollOf({ question: ' Que dia? ', options: ['Seg', ' Ter ', ''], multiple: true })).toEqual({ question: 'Que dia?', options: ['Seg', 'Ter'], multiple: true })
    expect(pollOf({ question: 'Que dia?', options: 'Seg, Ter' })).toEqual({ question: 'Que dia?', options: ['Seg', 'Ter'], multiple: false })
    expect(() => pollOf({ question: 'Que dia?', options: ['Só uma'] })).toThrow('2 a')
    expect(() => pollOf({ question: 'Que dia?', options: ['Seg', 'seg'] })).toThrow('diferentes')
    expect(() => pollOf({ question: 'Que dia?', options: Array.from({ length: 13 }, (_, i) => `o${i}`) })).toThrow('2 a')
    expect(() => pollOf({ question: '', options: ['a', 'b'] })).toThrow('question')
    expect(() => pollOf({ question: 'x'.repeat(256), options: ['a', 'b'] })).toThrow('255')
    expect(() => pollOf('uma enquete')).toThrow('question')
  })

  it('reads a list given as an array or as a text with commas, and nothing else', () => {
    expect(listOf(['a', ' b ', 3, null, ''])).toEqual(['a', 'b', '3'])
    expect(listOf('a, b,,c')).toEqual(['a', 'b', 'c'])
    expect(listOf(42)).toEqual([])
    expect(listOf(undefined)).toEqual([])
    expect(listOf(['a', 'b', 'c'], 2)).toEqual(['a', 'b'])
  })

  it('shows a message with its short id, what it answers and its marks', () => {
    const m = { id: 'wamid.XY3EB0A1', chat: 'c', fromMe: false, text: '[imagem] nota fiscal', at: NOW, quoted: { id: 'q', text: 'manda a nota?' } }
    const line = lineOf(m, 'Marina', '14/11 09:32')
    expect(line).toContain('[14/11 09:32] (#3EB0A1) Marina: [imagem] nota fiscal')
    expect(line).toContain('↪')
    expect(line).toContain('"manda a nota?"')
    expect(lineOf({ ...m, quoted: undefined, edited: true }, 'Marina', 'x')).toContain('editada')
    expect(lineOf({ ...m, quoted: undefined, deleted: true, text: '' }, 'Marina', 'x')).toContain('apagada')
    expect(lineOf({ ...m, quoted: { id: 'q', text: '' } }, 'Marina', 'x')).toContain('mais antiga')
    const reaction = lineOf({ ...m, id: 'rx:q:Marina:1', text: '[reagiu 👍 a "nota"]', quoted: { id: 'q', text: 'nota' } }, 'Marina', 'x')
    expect(reaction).toBe('[x] Marina: [reagiu 👍 a "nota"]') // a reaction has no id of its own and no quote line
    expect(lineOf({ ...m, fromMe: true, agentId: 'ag' }, 'Marina', 'x')).toContain('Agente')
  })
})

describe('media: the room one number gets', () => {
  it('drops the oldest files once a number passes its limit, and keeps the newest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-media-'))
    try {
      const media = new WhatsAppMedia(dir, 1000)
      const rels: string[] = []
      for (let i = 0; i < 4; i++) {
        const rel = await media.save('n1', `m${i}`, Buffer.alloc(300, i), 'image/png')
        if (i < 3) utimesSync(join(dir, 'whatsapp-media', rel), 1_000 + i, 1_000 + i) // an older file each: the last keeps "now"
        rels.push(rel)
      }
      // 1200 bytes passed 1000: the oldest went until a fifth of the room was free (600 left).
      expect(readdirSync(join(dir, 'whatsapp-media', 'n1')).sort()).toEqual(['m2.png', 'm3.png'])
      expect((await media.read(rels[3]!)).length).toBe(300)
      await expect(media.read(rels[0]!)).rejects.toThrow()
      await media.save('n2', 'x', Buffer.alloc(900), 'image/png') // another number has its own room
      expect(readdirSync(join(dir, 'whatsapp-media', 'n1')).length).toBe(2)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('typing pace', () => {
  it('types for about as long as the words take, within 1.5 to 6 seconds', () => {
    expect(PACE.typingMs(0)).toBe(1_500)
    expect(PACE.typingMs(40)).toBeGreaterThan(1_500)
    expect(PACE.typingMs(5_000)).toBe(6_000)
  })
})

describe('reading what Meta sends', () => {
  const PHONE_ID = '1098765432101'

  it('finds the variables of a template, numbered or named', () => {
    expect(variablesOf('Oi {{1}}, {{2}} e {{1}}')).toEqual(['1', '2'])
    expect(variablesOf('Oi {{first_name}}')).toEqual(['first_name'])
    const t: WhatsAppTemplate = { name: 'x', language: 'pt_BR', body: 'Oi {{1}}', variables: ['1'] }
    expect(t.variables).toHaveLength(1)
  })

  it('skips what is shaped differently, and contacts known only by a username', () => {
    expect(parse(null)).toEqual({ messages: [], reactions: [], edits: [], failures: [] })
    expect(parse({ entry: [{ changes: [{ value: { metadata: { phone_number_id: PHONE_ID }, messages: [{ id: 'x', type: 'text', text: { body: 'oi' }, from_user_id: 'BR.123' }] } }] }] }).messages).toEqual([])
    expect(parse({ entry: 'x' }).messages).toEqual([])
  })
})

describe("the webhook's guards", () => {
  it('on a server, one address calling too often is turned away before the core is asked', async () => {
    const { WebhookRate } = await import('../src/server/whatsapp-http')
    let asked = 0
    const limit = new WebhookRate(2)
    const server: Server = createServer((req, res) => whatsappRequest(req, res, new URL(req.url ?? '/', 'http://x'), async () => (asked++, { status: 200, body: 'ok' }), false, limit))
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/whatsapp/webhook?hub.mode=subscribe`
    try {
      const codes = [await fetch(base), await fetch(base), await fetch(base)].map((r) => r.status)
      expect(codes).toEqual([200, 200, 429])
      expect(asked).toBe(2)
    } finally {
      server.close()
    }
  })
})
