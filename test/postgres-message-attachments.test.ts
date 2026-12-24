// Pictures and files a person attaches to a message on PostgreSQL (src/core/postgres/attachments.ts,
// attachment-store.ts, PostgresChat.sendMessage): which uploads a message takes and what each one is, with no
// database; then, against real PostgreSQL servers, that they are written with their message in its transaction and
// nothing of them stays when it fails, that readers get their details (never their bytes) in the event, the opening,
// a page further back and a thread, that a message of attachments alone goes and is never shown to agents, and that
// a file is given only to whoever reads its message now: not to someone outside a closed channel, taken out of it,
// removed, or before the history limit. The database part runs only with POSTGRES_PROOF=1.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { readAttachments, servedAs } from '../src/core/postgres/attachments'
import { type ChatAgents, type ChatDelivery, PostgresChat, type SentMessage } from '../src/core/postgres/chat'
import { openingFor } from '../src/core/postgres/opening'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { answerRpc } from '../src/core/postgres/server-messages'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { setLang } from '../src/shared/lang'
import { base64Length, MESSAGE_ATTACHMENTS } from '../src/shared/message-attachments'
import type { Message } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1])
const PDF = Buffer.from('%PDF-1.4\n1 0 obj <<>> endobj\ntrailer <<>>\n%%EOF\n')
const b64 = (b: Buffer | string): string => Buffer.from(b).toString('base64')

describe('what a message on PostgreSQL takes as pictures and files', () => {
  it('tells each upload by its bytes, keeps a safe name, and serves nothing as a page', () => {
    const got = readAttachments(
      [{ name: 'foto da tela.PNG', mime: 'image/png', data: b64(PNG) }, { name: 'retrato', mime: 'image/jpeg', data: b64(JPEG) }],
      [
        { name: 'notas.txt', data: b64('olá, equipe\n') },
        { name: 'contrato.pdf', data: b64(PDF) },
        { name: '../../planilha.csv', data: b64('a,b\n1,2\n') },
        { name: 'pagina.html', data: b64('<script>alert(1)</script>') }
      ]
    )
    expect(got.map((a) => [a.kind, a.name, a.mime])).toEqual([
      ['image', 'foto da tela.png', 'image/png'],
      ['image', 'retrato.jpg', 'image/jpeg'],
      ['text', 'notas.txt', 'text/plain; charset=utf-8'],
      ['pdf', 'contrato.pdf', 'application/pdf'],
      ['csv', '_.._planilha.csv', 'text/plain; charset=utf-8'],
      ['file', 'pagina.html', 'application/octet-stream']
    ])
    expect(got[0]!.data.equals(PNG)).toBe(true)
    expect(new Set(got.map((a) => a.id)).size).toBe(6)
    // A picture in `files` is still a picture; a text file with a NUL, or of another extension, only downloads.
    expect(readAttachments([], [{ name: 'x.bin', data: b64(PNG) }])[0]!.kind).toBe('image')
    expect(readAttachments([], [{ name: 'x.txt', data: b64(Buffer.from([0x61, 0, 0x62])) }])[0]!.kind).toBe('file')
    expect(readAttachments([], [{ name: 'desenho.svg', data: b64('<svg onload="alert(1)"/>') }])[0]).toMatchObject({ kind: 'file', mime: 'application/octet-stream' })
    // A text or CSV shows only as plain text, a mere file only saves, and anything saved is a download.
    expect(servedAs({ kind: 'text', mime: 'text/plain; charset=utf-8' }, false)).toEqual({ type: 'text/plain; charset=utf-8', inline: true })
    expect(servedAs({ kind: 'file', mime: 'application/octet-stream' }, false)).toEqual({ type: 'application/octet-stream', inline: false })
    expect(servedAs({ kind: 'image', mime: 'image/png' }, true)).toEqual({ type: 'application/octet-stream', inline: false })
    expect(servedAs({ kind: 'image', mime: 'image/png' }, false)).toEqual({ type: 'image/png', inline: true })
  })

  it('refuses the whole message over a limit before decoding anything, and what is not what it says', () => {
    setLang('en')
    const many = Array.from({ length: MESSAGE_ATTACHMENTS.count + 1 }, () => ({ name: 'a.txt', data: b64('a') }))
    expect(() => readAttachments([], many)).toThrow(Refusal)
    expect(() => readAttachments([], many)).toThrow(/Up to 6/)
    // Over the size of one by its text alone: not valid base64 either, so nothing was decoded to tell.
    expect(() => readAttachments([], [{ name: 'big.txt', data: '#'.repeat(base64Length(MESSAGE_ATTACHMENTS.bytes) + 4) }])).toThrow(/big.txt is over 5 MB/)
    const four = 'A'.repeat(base64Length(4 * 1024 * 1024))
    expect(() => readAttachments([], [{ name: 'a.bin', data: four }, { name: 'b.bin', data: four }, { name: 'c.bin', data: four }])).toThrow(/at most 10 MB/)
    expect(() => readAttachments([], [{ name: 'broken.txt', data: 'not base64!' }])).toThrow(/broken.txt couldn't be read/)
    expect(() => readAttachments([], [{ name: 'empty.txt', data: '' }])).toThrow(Refusal)
    expect(() => readAttachments([{ name: 'fake.png', mime: 'image/png', data: b64('<svg/>') }], [])).toThrow(/fake.png couldn't be read/)
    expect(() => readAttachments(['nonsense'], [])).toThrow(Refusal)
    expect(readAttachments()).toEqual([])
  })
})

describe.skipIf(!PROOF)('pictures and files in messages on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool // the migration credentials, for looking from outside the application
  let pool: Pool
  let n = 0

  const server = (sent: (s: SentMessage) => Promise<void> = async () => undefined) => {
    const heard: ChatDelivery[] = []
    const seen: SentMessage[] = []
    const agents: ChatAgents = {
      service: () => 'unavailable',
      sent: async (_c, s) => {
        seen.push(s)
        await sent(s)
      },
      committed: () => undefined
    }
    return { chat: new PostgresChat(pool, { revocations: revocationsOf(alpha), deliver: (out) => void heard.push(...out), agents }), heard, seen }
  }
  const newcomer = async (): Promise<string> => {
    const { code } = await new PostgresAdministration(pool).createInvite(FIXTURE.owner, { role: 'member' })
    const out = await new PostgresPeople(pool).join(code, `Attachments ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const room = async (chat: PostgresChat, people: string[]): Promise<string> => {
    const id = `conversation-attachments-${++n}`
    await sql.query(`INSERT INTO conversations (id, kind, name, created_by, created_at) VALUES ($1, 'channel', $1, $2, $3)`, [id, FIXTURE.owner, Date.now()])
    await chat.setChannelPeople({ id: FIXTURE.owner }, { id, people })
    await chat.idle()
    return id
  }
  const stored = async (messageId: string): Promise<{ kind: string; name: string; size: number }[]> =>
    (await sql.query('SELECT kind, name, size FROM message_attachments WHERE message_id = $1 ORDER BY ordinal', [messageId])).rows
  const allIn = async (conversationId: string): Promise<number> =>
    Number((await sql.query('SELECT count(*) AS n FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.conversation_id = $1', [conversationId])).rows[0].n)
  const send = (chat: PostgresChat, who: string, params: Record<string, unknown>): Promise<unknown> => answerRpc(chat, { id: who }, 'sendMessage', params)
  const sentIn = async (conversationId: string): Promise<Message> => {
    const { rows } = await sql.query<{ id: string }>('SELECT id FROM messages WHERE conversation_id = $1 ORDER BY seq DESC LIMIT 1', [conversationId])
    return { id: rows[0]!.id } as Message
  }

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-attachments-')), 'proof')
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

  it('writes the files with their message, tells each reader their details without the bytes, and reads them back everywhere a message comes', async () => {
    const { chat, heard, seen } = server()
    const [ana, bia] = [await newcomer(), await newcomer()]
    const id = await room(chat, [ana, bia])
    heard.length = 0
    await send(chat, ana, { conversationId: id, text: 'segue o print', images: [{ name: 'tela.png', mime: 'image/png', data: b64(PNG) }], files: [{ name: 'notas.txt', data: b64('linha 1\n') }] })
    await chat.idle()
    const message = await sentIn(id)
    expect(await stored(message.id)).toEqual([
      { kind: 'image', name: 'tela.png', size: PNG.length },
      { kind: 'text', name: 'notas.txt', size: 8 }
    ])
    // Each reader's event carries the details, and no event carries the bytes.
    const events = heard.filter((d) => d.event.type === 'message')
    expect(events.map((d) => d.to).sort()).toEqual([FIXTURE.owner, ana, bia].sort())
    for (const d of events) {
      const m = (d.event as { message: Message }).message
      expect(m.attachments?.map((a) => [a.kind, a.name, a.agentId, a.messageId, a.conversationId, a.source])).toEqual([
        ['image', 'tela.png', '', message.id, id, 'anexo'],
        ['text', 'notas.txt', '', message.id, id, 'anexo']
      ])
    }
    expect(JSON.stringify(heard)).not.toContain(b64(PNG))
    // The agents see the message, not its files.
    expect(seen).toHaveLength(1)
    expect(JSON.stringify(seen[0]!.message)).not.toContain(b64(PNG))

    // The opening, a page further back and the thread bring the same details.
    const opening = await openingFor(pool, { id: bia })
    expect(opening.messages.find((m) => m.id === message.id)?.attachments?.map((a) => a.name)).toEqual(['tela.png', 'notas.txt'])
    expect(JSON.stringify(opening)).not.toContain(b64(PNG))
    const older = await chat.olderMessages({ id: bia }, { conversationId: id, before: Date.now() + 1_000 })
    expect(older.messages.find((m) => m.id === message.id)?.attachments).toHaveLength(2)
    const thread = await chat.threadMessages({ id: bia }, { rootId: message.id })
    expect(thread[0]?.attachments).toHaveLength(2)
    // A reply in its thread with a file of its own.
    await send(chat, bia, { conversationId: id, text: '', threadId: message.id, files: [{ name: 'resposta.pdf', data: b64(PDF) }] })
    await chat.idle()
    const replies = await chat.threadMessages({ id: ana }, { rootId: message.id })
    expect(replies.map((m) => m.attachments?.map((a) => a.kind))).toEqual([['image', 'text'], ['pdf']])

    // The file itself, as its readers get it.
    const [picture, notes] = opening.messages.find((m) => m.id === message.id)!.attachments!
    const png = (await chat.attachmentFile({ id: bia }, picture!.id))!
    expect(png).toMatchObject({ name: 'tela.png', kind: 'image', mime: 'image/png' })
    expect(png.data.equals(PNG)).toBe(true)
    expect(await answerRpc(chat, { id: ana }, 'artifactText', { id: notes!.id })).toBe('linha 1\n')
    expect(await answerRpc(chat, { id: ana }, 'artifactText', { id: picture!.id })).toBeNull()
  })

  it('writes a message of attachments alone, never shown to agents, and still writes nothing for blank text alone', async () => {
    const { chat, seen } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    await send(chat, ana, { conversationId: id, text: '   ', files: [{ name: 'só o arquivo.txt', data: b64('conteúdo') }] })
    await chat.idle()
    const rows = (await sql.query<{ text: string }>('SELECT text FROM messages WHERE conversation_id = $1', [id])).rows
    expect(rows).toEqual([{ text: '' }])
    expect(await allIn(id)).toBe(1)
    expect(seen).toEqual([])
    await send(chat, ana, { conversationId: id, text: '  ' })
    await chat.idle()
    expect((await sql.query('SELECT 1 FROM messages WHERE conversation_id = $1', [id])).rowCount).toBe(1)
  })

  it('leaves no message and no file when the transaction fails after the files were written, or while they are written', async () => {
    let fail = true
    const { chat, heard } = server(async () => {
      if (fail) throw new Error('simulated failure after the files were written')
    })
    const ana = await newcomer()
    const id = await room(chat, [ana])
    heard.length = 0
    await expect(send(chat, ana, { conversationId: id, text: 'com anexo', files: [{ name: 'a.txt', data: b64('a') }] })).rejects.toThrow(/simulated failure/)
    await chat.idle()
    expect((await sql.query('SELECT 1 FROM messages WHERE conversation_id = $1', [id])).rowCount).toBe(0)
    expect(await allIn(id)).toBe(0)
    expect(heard).toEqual([])

    // The database refuses the attachment's own insert: the message goes with it.
    fail = false
    const trigger = `refuse_attachments_${randomUUID().replace(/-/g, '')}`
    await sql.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`)
    await sql.query(`CREATE TRIGGER ${trigger} BEFORE INSERT ON message_attachments FOR EACH ROW EXECUTE FUNCTION ${trigger}()`)
    try {
      await expect(send(chat, ana, { conversationId: id, text: '', files: [{ name: 'a.txt', data: b64('a') }] })).rejects.toThrow(/refused by the test/)
    } finally {
      await sql.query(`DROP TRIGGER ${trigger} ON message_attachments`)
      await sql.query(`DROP FUNCTION ${trigger}()`)
    }
    await chat.idle()
    expect((await sql.query('SELECT 1 FROM messages WHERE conversation_id = $1', [id])).rowCount).toBe(0)
    expect(heard).toEqual([])
    // And the next one goes.
    await send(chat, ana, { conversationId: id, text: 'agora vai', files: [{ name: 'a.txt', data: b64('a') }] })
    await chat.idle()
    expect(await allIn(id)).toBe(1)
  })

  it('refuses files to someone who may not post, and a message over a limit, writing nothing', async () => {
    const { chat } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    await expect(send(chat, ana, { conversationId: id, text: '', files: Array.from({ length: 7 }, () => ({ name: 'a.txt', data: b64('a') })) })).rejects.toThrow(/Up to 6/)
    const admin = new PostgresAdministration(pool)
    await admin.setMemberPermissions(FIXTURE.owner, [])
    try {
      await expect(send(chat, ana, { conversationId: id, text: '', files: [{ name: 'a.txt', data: b64('a') }] })).rejects.toThrow(/can't send messages/)
    } finally {
      await admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
    }
    expect(await allIn(id)).toBe(0)
  })

  it('gives a file only to whoever reads its message now', async () => {
    const { chat } = server()
    const [ana, bia, outsider] = [await newcomer(), await newcomer(), await newcomer()]
    const id = await room(chat, [ana, bia])
    await send(chat, ana, { conversationId: id, text: 'só para a sala', images: [{ name: 'sala.png', mime: 'image/png', data: b64(PNG) }] })
    await chat.idle()
    const attachment = (await openingFor(pool, { id: ana })).messages.find((m) => m.conversationId === id)!.attachments![0]!
    // The bytes, and the same asked without them.
    const file = async (who: string) => {
      const [whole, details] = await Promise.all([chat.attachmentFile({ id: who }, attachment.id), chat.attachmentDetails({ id: who }, attachment.id)])
      expect(details).toStrictEqual(whole && { name: whole.name, kind: whole.kind, mime: whole.mime, size: whole.data.length })
      return whole
    }
    expect((await file(bia))?.name).toBe('sala.png')
    expect((await file(FIXTURE.owner))?.name).toBe('sala.png')
    // Outside the closed channel: nothing, the same as for one that isn't there, and no details in their opening.
    expect(await file(outsider)).toBeUndefined()
    expect(await chat.attachmentFile({ id: outsider }, randomUUID())).toBeUndefined()
    await expect(chat.attachmentDetails({ id: FIXTURE.owner }, randomUUID())).resolves.toBeUndefined()
    expect(JSON.stringify(await openingFor(pool, { id: outsider }))).not.toContain(attachment.id)
    await expect(answerRpc(chat, { id: outsider }, 'artifactText', { id: attachment.id })).resolves.toBeNull()
    // Taken out of the channel: from that commit on.
    await chat.setChannelPeople({ id: FIXTURE.owner }, { id, people: [ana] })
    await chat.idle()
    expect(await file(bia)).toBeUndefined()
    expect((await file(ana))?.name).toBe('sala.png')
    // Removed from the installation.
    await sql.query('UPDATE people SET removed_at = $2 WHERE id = $1', [ana, Date.now()])
    expect(await file(ana)).toBeUndefined()
    expect((await file(FIXTURE.owner))?.name).toBe('sala.png')
  })

  it("keeps a channel's file from before the history limit for the owner alone", async () => {
    const { chat } = server()
    const ana = await newcomer()
    const limit = Number((await sql.query<{ at: string }>('SELECT min(created_at) AS at FROM invites')).rows[0]!.at)
    expect(limit).toBeGreaterThan(0)
    // An open channel both read, with a message of the owner's from before the first invite.
    const id = `conversation-attachments-${++n}`
    const messageId = randomUUID()
    const attachmentId = randomUUID()
    await sql.query(`INSERT INTO conversations (id, kind, name, created_by, created_at) VALUES ($1, 'channel', $1, $2, $3)`, [id, FIXTURE.owner, limit - 10])
    await sql.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ($1, $2, 'person', $3, '', $4)`, [messageId, id, FIXTURE.owner, limit - 5])
    await sql.query(`INSERT INTO message_attachments (id, message_id, ordinal, kind, name, mime, size, data, created_at) VALUES ($1, $2, 0, 'image', 'antes.png', 'image/png', $3, $4, $5)`, [attachmentId, messageId, PNG.length, PNG, limit - 5])
    expect((await chat.attachmentFile({ id: FIXTURE.owner }, attachmentId))?.name).toBe('antes.png')
    expect(await chat.attachmentFile({ id: ana }, attachmentId)).toBeUndefined()
    await expect(chat.attachmentDetails({ id: ana }, attachmentId)).resolves.toBeUndefined()
    expect(JSON.stringify(await openingFor(pool, { id: ana }))).not.toContain(attachmentId)
    expect((await openingFor(pool, { id: FIXTURE.owner })).messages.find((m) => m.id === messageId)?.attachments?.[0]?.id).toBe(attachmentId)
  })

  it('deletes the files with their message', async () => {
    const { chat } = server()
    const ana = await newcomer()
    const id = await room(chat, [ana])
    await send(chat, ana, { conversationId: id, text: '', files: [{ name: 'a.txt', data: b64('a') }] })
    await chat.idle()
    expect(await allIn(id)).toBe(1)
    await sql.query('DELETE FROM messages WHERE conversation_id = $1', [id])
    expect(Number((await sql.query("SELECT count(*) AS n FROM message_attachments WHERE name = 'a.txt' AND message_id NOT IN (SELECT id FROM messages)")).rows[0].n)).toBe(0)
  })
})
