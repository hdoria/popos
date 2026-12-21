import { answerFrom } from '../src/core/postgres/document-questions'
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool, PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { shareAdministration } from '../src/core/postgres/administration'
import { excerpts, stillReadable } from '../src/core/postgres/document-excerpts'
import { PostgresDocuments, shareDocsLock } from '../src/core/postgres/documents'
import { transaction } from '../src/core/postgres/transaction'
import { noAccess, type Doc } from '../src/shared/docs'
import type { Params } from '../src/shared/rpc'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const data = (text: string) => Buffer.from(text).toString('base64')
const { owner, member } = FIXTURE

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('personal questions in Documentos on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let docs: PostgresDocuments
  const read = <T>(fn: (c: PoolClient) => Promise<T>) => transaction(pool, async c => {
    await shareAdministration(c)
    await shareDocsLock(c)
    return fn(c)
  })
  const ask = (p: Params<'docAsk'>, by: string = member) => read(c => excerpts(c, by, p))
  const team = async (name: string, needsApproval = false) => (await docs.saveFolder(owner, {
    parentId: null, name, rule: '', needsApproval, access: { ...noAccess(), people: { [member]: needsApproval ? 'edit' : 'view' } }
  })).value
  const personal = async (by: string) => (await docs.tree(by)).folders.find(f => f.privateTo === by)!.id
  const revise = (by: string, doc: Doc, text: string) => docs.addVersion(by, {
    id: doc.id, folderId: doc.folderId, name: doc.name, expectedVersion: doc.version, data: data(text)
  })

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-doc-excerpts-')), 'proof')
    await prepareProof(root)
    pool = await startInstallation(loadProof(root)[0]!)
    docs = new PostgresDocuments(pool)
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('respects personal ownership, inherited view rights, exceptions and both scope ids', async () => {
    const mine = await docs.add(member, { folderId: await personal(member), name: 'note.txt', data: data('lilac personal') })
    const parent = await team('Shared')
    const child = (await docs.saveFolder(owner, { parentId: parent.id, name: 'Inside', rule: '' })).value
    const shared = await docs.add(owner, { folderId: child.id, name: 'shared.txt', data: data('lilac shared') })
    const closed = (await docs.saveFolder(owner, { parentId: parent.id, name: 'Closed', rule: '', access: noAccess() })).value
    const secret = await docs.add(owner, { folderId: closed.id, name: 'secret.txt', data: data('lilac closed') })
    const q = 'LILAC?'
    expect((await ask({ q })).map(r => r.doc.id).sort()).toEqual([mine.id, shared.id].sort())
    expect(await ask({ q, folderId: parent.id })).toEqual([{ doc: shared, text: 'lilac shared' }])
    expect(await ask({ q, folderId: parent.id, docId: mine.id })).toEqual([])
    expect(await ask({ q, docId: mine.id }, owner)).toEqual([])
    for (const docId of [secret.id, 'absent', '']) expect(await ask({ q, docId })).toEqual([])
    for (const folderId of [closed.id, 'absent', '']) expect(await ask({ q, folderId })).toEqual([])
    expect(await ask({ q: ' ', docId: mine.id })).toEqual([])
    expect(await ask({ q: '.*%' })).toEqual([])
  })

  it('finds the same passage through a new view grant, its folder and the parent, until the file is trashed', async () => {
    const parent = (await docs.saveFolder(owner, { parentId: null, name: 'Finance', rule: '', access: noAccess() })).value
    const child = (await docs.saveFolder(owner, { parentId: parent.id, name: 'Contracts', rule: '' })).value
    const other = await team('Engineering')
    const text = 'Contrato com a empresa Zorgon: multa de 10% por atraso.'
    const doc = await docs.add(owner, { folderId: child.id, name: 'contrato.md', data: data(text) })
    const q = 'zorgon multa'
    const scopes = [{ q }, { q, folderId: parent.id }, { q, folderId: child.id }, { q, docId: doc.id }]
    expect(await ask({ q }, owner)).toEqual([{ doc, text }])
    for (const p of scopes) expect(await ask(p)).toEqual([])

    await docs.saveFolder(owner, { ...parent, access: { ...noAccess(), people: { [member]: 'view' } } })
    for (const p of scopes) expect(await ask(p)).toEqual([{ doc, text }])
    expect(await ask({ q, folderId: other.id })).toEqual([])
    expect(await ask({ q: 'unrelated', docId: doc.id })).toEqual([{ doc, text }])
    await docs.trash(owner, doc.id)
    for (const p of scopes) expect(await ask(p)).toEqual([])
  })

  it('never searches personal history, earlier approvals, drafts, review or trash', async () => {
    const folder = await team('Approvals', true)
    const privateFile = await docs.add(owner, { folderId: await personal(owner), name: 'budget.txt', data: data('privatehistory') })
    await revise(owner, privateFile, 'bluebell')
    const doc = (await docs.move(owner, privateFile.id, folder.id)).value
    const p = { q: 'bluebell', folderId: folder.id }
    const used = await ask(p)
    expect(used).toEqual([{ doc, text: 'bluebell' }])
    expect(await ask({ ...p, q: 'privatehistory' })).toEqual([])
    const next = await revise(member, doc, 'pendingtext')
    expect(next).toMatchObject({ status: 'review', officialVersion: doc.version })
    expect(await read(c => stillReadable(c, member, p, used))).toBe(false)
    expect(await ask(p)).toEqual([])
    expect(await ask({ q: 'pendingtext' })).toEqual([])
    await docs.decide(owner, { id: next.id, ok: false, note: 'Revise', version: next.version })
    expect(await ask({ q: 'pendingtext', docId: doc.id }, owner)).toEqual([])
    await docs.makeOfficial(owner, { id: next.id, version: next.version })
    const current = await ask({ q: 'pendingtext' })
    expect(current).toHaveLength(1)
    await docs.trash(owner, doc.id)
    expect(await ask({ q: 'pendingtext', docId: doc.id })).toEqual([])
    expect(await read(c => stillReadable(c, member, { q: 'pendingtext' }, current))).toBe(false)
  })

  it('ranks and limits matches, windows a late hit, and gives a longer fallback only for a specified file', async () => {
    const { id: folderId } = await team('Filing')
    const doc = await docs.add(owner, { folderId, name: 'terms.txt', data: data('x'.repeat(9000) + ' orchid lavender ' + 'y'.repeat(2000)) }, 1)
    for (let i = 0; i < 7; i++) await docs.add(owner, { folderId, name: i + '.txt', data: data('orchid') })
    const hits = await ask({ q: 'Orchi, lavender?', folderId })
    expect(hits).toHaveLength(6)
    expect(hits[0]!.doc).toEqual(doc)
    expect(hits[0]!.text).toHaveLength(1500)
    expect(hits[0]!.text).toContain('orchid lavender')
    const answer = answerFrom({ ok: true, cut: false, text: '{"achou":true,"resposta":"Flower [1]"}' }, hits)
    expect(answer.sources[0]!.snippet).toContain('orchid lavender')
    expect(await ask({ q: 'unrelated', folderId })).toEqual([])
    expect(await ask({ q: 'unrelated', docId: doc.id })).toEqual([{ doc, text: 'x'.repeat(6000) }])
  })

  it('rechecks every source after a rename, move, new version or revoked grant, ignoring new matches', async () => {
    const folder = await team('Reports')
    const child = (await docs.saveFolder(owner, { parentId: folder.id, name: 'Published', rule: '' })).value
    const doc = await docs.add(owner, { folderId: folder.id, name: 'memo.txt', data: data('calendula') })
    const p = { q: 'calendula', folderId: folder.id }
    const valid = (used: Awaited<ReturnType<typeof ask>>) => read(c => stillReadable(c, member, p, used))
    const original = await ask(p)
    await docs.add(owner, { folderId: folder.id, name: 'other.txt', data: data('calendula') })
    expect(await valid(original)).toBe(true)
    const both = await ask(p)
    expect(both).toHaveLength(2)
    await docs.rename(owner, doc.id, 'renamed.txt')
    expect(await valid(both)).toBe(false)
    const renamed = await ask(p)
    const moved = (await docs.move(owner, doc.id, child.id)).value
    expect(await valid(renamed)).toBe(false)
    const beforeRevision = await ask(p)
    expect(await revise(owner, moved, 'calendula')).toEqual(moved)
    expect(moved.version).toBe(1)
    expect((await docs.history(owner, moved.id)).versions.map(v => v.n)).toEqual([1])
    expect(await valid(beforeRevision)).toBe(true)
    await revise(owner, moved, 'calendula in bloom')
    expect(await valid(beforeRevision)).toBe(false)
    const latest = await ask(p)
    await docs.saveFolder(owner, { ...folder, access: noAccess() })
    expect(await valid(latest)).toBe(false)
    expect(await ask(p)).toEqual([])
  })
})
