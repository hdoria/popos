// Keeping a chat attachment makes an independent document. Its link back to chat is visible only while
// both ends are readable. Use real messages, folders and access changes, with no external file reader.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { readAttachments } from '../src/core/postgres/attachments'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat } from '../src/core/postgres/chat'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { madeFile } from '../src/core/postgres/made-files'
import { Refusal } from '../src/core/postgres/refusal'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveDocuments } from '../src/server/postgres-documents'
import { noAccess, type Doc } from '../src/shared/docs'
import { L, setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member, general } = FIXTURE
const access = { ...noAccess(), people: { [member]: 'edit' as const } }
const pdf = '%PDF-1.4\noriginal\n%%EOF\n'

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('keeping chat attachments in Documents on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let chat: PostgresChat
  let docs: PostgresDocuments
  const methods = new Map<Method, PostgresMethod>()
  const events: { event: CoreEvent; to?: string }[] = []
  const call = (id: string, method: 'docSaveArtifact' | 'docByArtifact', params?: unknown) =>
    methods.get(method)!({ person: { id, role: 'owner', name: 'Untrusted role', about: '' }, params, now: 4242 })

  beforeAll(async () => {
    setLang('en')
    root = mkdtempSync(join(tmpdir(), 'pg-document-attachments-'))
    await prepareProof(root)
    const alpha = loadProof(root)[0]!
    pool = await startInstallation(alpha)
    chat = new PostgresChat(pool, { revocations: revocationsOf(alpha), deliver: () => {} })
    docs = serveDocuments({
      register: (key, answer) => void methods.set(key, answer),
      tell: (event, to) => void events.push({ event, to })
    }, pool, { extract: async () => '' })
    await new PostgresAdministration(pool).createInvite(owner, { role: 'member' })
  }, 300_000)

  beforeEach(() => { events.length = 0 })

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  const attach = async (name: string, text: string, conversationId: string = general, at = Date.now()) => {
    const attachments = readAttachments([], [{ name, data: Buffer.from(text).toString('base64') }])
    const message = await chat.sendMessage({ id: owner }, { conversationId, text: 'Private message text', attachments }, at)
    return message!.attachments![0]!
  }
  const room = (name: string) => new PostgresChannels(pool, chat).createChannel({ id: owner }, { name, people: [member] })
  const personal = async (id: string) => (await docs.tree(id)).folders.find((f) => f.privateTo === id && !f.parentId)!.id
  const audience = async (id: string, folderId: string) => (await docs.tree(id)).folders.find((f) => f.id === folderId)!.audience!
  const link = async (id: string, artifactId: string) => (await docs.docByArtifact(id))[artifactId]

  it('saves the stored bytes once across two tabs and follows the visible copy through moves, trash and purge', async () => {
    const folderId = await personal(member)
    const file = await attach('plan.md', '# Plan\n\nCafé')
    const params = { folderId, artifactId: file.id, consent: true, name: 'forged.txt', data: 'eA==' }
    const [doc, retry] = await Promise.all([call(member, 'docSaveArtifact', params), call(member, 'docSaveArtifact', params)]) as [Doc, Doc]
    expect(doc).toMatchObject({ name: file.name, kind: 'markdown', folderId, version: 1, createdBy: 'person:' + member, createdAt: 4242, origin: {} })
    expect(retry).toEqual(doc)
    expect((await docs.file(member, doc.id))?.data.toString()).toBe('# Plan\n\nCafé')
    expect((await docs.search(member, 'Café', folderId)).map((hit) => hit.doc.id)).toEqual([doc.id])
    expect((await docs.history(member, doc.id)).events.map((e) => e.action)).toEqual(['created'])
    expect(await call(member, 'docByArtifact')).toMatchObject({ [file.id]: { docId: doc.id, folderId } })
    expect(events).toEqual([{ event: { type: 'docs' }, to: member }])

    const sub = (await docs.saveFolder(member, { parentId: folderId, name: 'Archive', rule: '' })).value
    await docs.move(member, doc.id, sub.id)
    expect(await link(member, file.id)).toEqual({ docId: doc.id, folderId: sub.id })
    expect(await docs.saveFromArtifact(member, { ...params, folderId: sub.id })).toMatchObject({ id: doc.id, folderId: sub.id })
    // A different confirmed folder is an independent destination, even with an existing visible copy.
    const second = await docs.saveFromArtifact(member, params)
    expect(second.folderId).toBe(folderId)
    expect(second.id).not.toBe(doc.id)
    expect(await docs.saveFromArtifact(member, params)).toEqual(second)
    expect(await docs.saveFromArtifact(member, { ...params, folderId: sub.id })).toMatchObject({ id: doc.id })
    await docs.trash(member, second.id)
    await docs.trash(member, doc.id)
    expect(await link(member, file.id)).toBeUndefined()
    await docs.restore(member, doc.id)
    expect(await link(member, file.id)).toEqual({ docId: doc.id, folderId: sub.id })
    await docs.trash(member, doc.id)
    await docs.purge(member, doc.id)
    expect(await link(member, file.id)).toBeUndefined()
    expect((await docs.saveFromArtifact(member, params)).id).not.toBe(doc.id)
  })

  it('keeps a file an agent made as it does one a person sent, for whoever reads the answer', async () => {
    const make = async (conversationId: string) => {
      const { file } = await madeFile({ format: 'docx', message: 'Here it is.', name: 'Plan' }, 'Start on Monday.', { cut: false, limit: 8000 })
      const message = await chat.agentMessage({ conversationId, agentId: 'maker', text: 'Here it is.', attachments: [file!] }, { allowed: async () => true, written: async () => {} })
      return { artifactId: message!.attachments![0]!.id, data: file!.data }
    }
    const folderId = await personal(member)
    const { artifactId, data } = await make(await room('made-for-both'))
    const doc = await docs.saveFromArtifact(member, { artifactId, folderId, consent: true })
    expect(doc).toMatchObject({ name: 'Plan.docx', createdBy: `person:${member}` })
    await expect(docs.file(member, doc.id)).resolves.toMatchObject({ data })
    await expect(link(member, artifactId)).resolves.toMatchObject({ docId: doc.id })

    const alone = await new PostgresChannels(pool, chat).createChannel({ id: owner }, { name: 'made-for-the-owner', people: [] })
    const other = await make(alone)
    await expect(docs.saveFromArtifact(member, { artifactId: other.artifactId, folderId, consent: true })).rejects.toThrow(L('core.docs.thatFileIsNoLongerAvailable'))
    await expect(docs.saveFromArtifact(owner, { artifactId: other.artifactId, folderId: await personal(owner), consent: true })).resolves.toMatchObject({ name: 'Plan.docx' })
  })

  it('keeps private copies separate even from the owner and keeps both files after the message goes', async () => {
    const file = await attach('private.txt', 'Two readers')
    const params = { artifactId: file.id, folderId: await personal(member), consent: true }
    await expect(docs.saveFromArtifact(member, { ...params, consent: undefined })).rejects.toThrow(L('core.miniApps.needsConfirmation'))
    await expect(docs.saveFromArtifact(owner, params)).rejects.toBeInstanceOf(Refusal)
    const first = await docs.saveFromArtifact(member, params)
    expect(await link(owner, file.id)).toBeUndefined()
    expect(await docs.file(owner, first.id)).toBeUndefined()
    const second = await docs.saveFromArtifact(owner, { ...params, folderId: await personal(owner) })
    expect(second.id).not.toBe(first.id)
    expect((await link(owner, file.id))?.docId).toBe(second.id)
    expect((await link(member, file.id))?.docId).toBe(first.id)
    await pool.query('DELETE FROM messages WHERE id = $1', [file.messageId])
    for (const [id, copy] of [[member, first], [owner, second]] as const) {
      expect(await link(id, file.id)).toBeUndefined()
      expect(await docs.text(id, copy.id)).toEqual({ text: 'Two readers' })
    }
  })

  it('requires explicit consent and the effective team audience, then applies the folder’s approval policy', async () => {
    const file = await attach('draft.txt', 'Proposed wording')
    const input = { parentId: null, name: 'Review', rule: '', access, needsApproval: true }
    const parent = (await docs.saveFolder(owner, input)).value
    const folderId = (await docs.saveFolder(owner, { parentId: parent.id, name: 'Notes', rule: '' })).value.id
    const params = { artifactId: file.id, folderId, audience: await audience(member, folderId) }
    expect(params.audience).toBeTruthy()
    await docs.saveFolder(owner, { ...input, id: parent.id, access: { ...access, allAgents: 'read' } })
    const current = { ...params, audience: await audience(member, folderId) }
    expect(current.audience).not.toEqual(params.audience)
    events.length = 0
    for (const p of [current, { ...current, consent: false }]) {
      await expect(call(member, 'docSaveArtifact', p)).rejects.toThrow(L('core.miniApps.needsConfirmation'))
    }
    for (const p of [params, { ...current, audience: undefined }]) {
      await expect(call(member, 'docSaveArtifact', { ...p, consent: true })).rejects.toThrow(L('core.postgresDocuments.audienceChanged'))
    }
    expect(await link(member, file.id)).toBeUndefined()
    expect(events).toEqual([])

    const doc = await call(member, 'docSaveArtifact', { ...current, consent: true }) as Doc
    expect(doc).toMatchObject({ status: 'review', officialVersion: null, createdBy: 'person:' + member })
    expect((await docs.waitingFor(owner)).map((item) => item.doc.id)).toContain(doc.id)
    expect(await docs.saveFromArtifact(owner, { ...current, consent: true })).toEqual(doc)
    expect(events.map((e) => e.to).sort()).toEqual([member, owner].sort())
    expect(events.map((e) => e.event)).toEqual([{ type: 'docs' }, { type: 'docs' }])
    const other = await attach('second.txt', 'For approval')
    expect(await docs.saveFromArtifact(owner, { ...current, artifactId: other.id, consent: true })).toMatchObject({ status: 'official', officialVersion: 1 })
    await docs.saveFolder(owner, { ...input, id: parent.id, access: noAccess() })
    expect(await link(member, file.id)).toBeUndefined()
    expect(await docs.file(member, doc.id)).toBeUndefined()
    expect((await link(owner, file.id))?.docId).toBe(doc.id)
  })

  it('removes the link on leaving a closed channel without exposing the source through the team document', async () => {
    const id = await room('private-notes')
    const file = await attach('shared.txt', 'Shared content', id)
    const folderId = (await docs.saveFolder(owner, { parentId: null, name: 'Shared', rule: '', access })).value.id
    const params = { folderId, artifactId: file.id, consent: true, audience: await audience(owner, folderId) }
    const doc = await docs.saveFromArtifact(owner, params)
    expect(await link(member, file.id)).toEqual({ docId: doc.id, folderId })
    await chat.setChannelPeople({ id: owner }, { id, people: [owner] })
    events.length = 0
    expect(await link(member, file.id)).toBeUndefined()
    expect(await link(owner, file.id)).toEqual({ docId: doc.id, folderId })
    expect(await docs.text(member, doc.id)).toEqual({ text: 'Shared content' })
    const exposed = JSON.stringify([doc, await docs.tree(member), await docs.history(member, doc.id), await docs.search(member, 'Shared content')])
    for (const privateValue of [file.id, file.messageId, id, 'Private message text']) expect(exposed).not.toContain(privateValue)
    for (const artifactId of [file.id, randomUUID()]) {
      await expect(docs.saveFromArtifact(member, { ...params, artifactId })).rejects.toThrow(L('core.docs.thatFileIsNoLongerAvailable'))
    }
    expect(events).toEqual([])
  })

  it('refuses pre-invite history, what a routine asks, unsupported bytes and a full destination', async () => {
    const folderId = await personal(member)
    const old = await attach('earlier.txt', 'Earlier', general, 1_700_000_000_010)
    const routine = await attach('routine.txt', 'Routine')
    await pool.query("UPDATE messages SET author_kind = 'routine', author_id = 'example-routine' WHERE id = $1", [routine.messageId])
    const wrongKind = await attach('wrong.pdf', 'Plain text')
    for (const file of [old, routine, wrongKind]) {
      await expect(docs.saveFromArtifact(member, { folderId, artifactId: file.id, consent: true })).rejects.toBeInstanceOf(Refusal)
    }
    const limited = new PostgresDocuments(pool, { limits: { totalBytes: 1 }, told: () => events.push({ event: { type: 'docs' } }) })
    const full = await attach('full.txt', 'More than one byte')
    await expect(limited.saveFromArtifact(member, { folderId, artifactId: full.id, consent: true })).rejects.toBeInstanceOf(Refusal)
    expect(await link(member, full.id)).toBeUndefined()
    expect(events).toEqual([])
  })

  it.each(['channel removal', 'wider folder access', 'lost edit access', 'replaced bytes'])('checks again after PDF extraction during %s', async (change) => {
    const id = await room('extract-' + change.replaceAll(' ', '-'))
    const file = await attach('pending.pdf', pdf, id)
    const input = { parentId: null, name: 'Pending ' + change, rule: '', access }
    const folderId = (await docs.saveFolder(owner, input)).value.id
    const params = { artifactId: file.id, folderId, consent: true, audience: await audience(member, folderId) }
    const told: string[][] = []
    let read: string | undefined
    const pending = new PostgresDocuments(pool, {
      told: (ids) => void told.push(ids),
      // Commit a change from another connection while the reader still has the original PDF.
      extract: async (_, bytes) => {
        if (change === 'channel removal') await chat.setChannelPeople({ id: owner }, { id, people: [owner] })
        else if (change === 'wider folder access') await docs.saveFolder(owner, { ...input, id: folderId, access: { ...access, everyone: 'view' } })
        else if (change === 'lost edit access') await docs.saveFolder(owner, { ...input, id: folderId, access: { ...noAccess(), people: { [member]: 'view' } } })
        else await pool.query('UPDATE message_attachments SET data = $2 WHERE id = $1', [file.id, Buffer.from(pdf.replace('original', 'modified'))])
        read = bytes.toString()
        return 'Text from the original'
      }
    })
    await expect(pending.saveFromArtifact(member, params)).rejects.toBeInstanceOf(Refusal)
    expect(read).toBe(pdf)
    expect((await docs.tree(owner)).docs.filter((d) => d.folderId === folderId)).toEqual([])
    expect(await link(owner, file.id)).toBeUndefined()
    expect(told).toEqual([])
  })
})
