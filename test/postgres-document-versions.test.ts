import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { Refusal } from '../src/core/postgres/refusal'
import { noAccess, type Doc } from '../src/shared/docs'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const data = (text: string) => Buffer.from(text).toString('base64')
const replacement = (doc: Doc, text: string) => ({ id: doc.id, folderId: doc.folderId, expectedVersion: doc.version, name: 'updated.txt', data: data(text) })

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('document versions on PostgreSQL', () => {
  const { owner, member } = FIXTURE
  let root = ''
  let pool: Pool
  let docs: PostgresDocuments

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-versions-')), 'proof')
    await prepareProof(root)
    pool = await startInstallation(loadProof(root)[0]!)
    docs = new PostgresDocuments(pool)
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('keeps old bytes and text, restores as a new version, and purges the whole history', async () => {
    const folderId = (await docs.tree(member)).folders.find((f) => f.privateTo === member)!.id
    const first = await docs.add(member, { folderId, name: 'plan.txt', data: data('blueprint') })
    const next = await docs.addVersion(member, replacement(first, 'revised'))
    expect(next).toMatchObject({ id: first.id, version: 2, name: 'plan.txt' })
    await expect(docs.addVersion(member, replacement(first, 'revised'))).rejects.toBeInstanceOf(Refusal)
    expect(await docs.text(member, first.id, 1)).toEqual({ text: 'blueprint' })
    expect(await docs.text(member, first.id)).toEqual({ text: 'revised' })
    expect(await docs.search(member, 'blueprint')).toEqual([])
    expect(await docs.file(owner, first.id, 1)).toBeUndefined()
    expect(await docs.file(member, first.id, 3)).toBeUndefined()
    await expect(docs.restoreVersion(owner, { id: first.id, n: 1, expectedVersion: 2 })).rejects.toBeInstanceOf(Refusal)
    await expect(docs.restoreVersion(member, { id: first.id, n: 2, expectedVersion: 2 })).rejects.toBeInstanceOf(Refusal)
    const again = await docs.restoreVersion(member, { id: first.id, n: 1, expectedVersion: 2 })
    expect(again).toMatchObject({ version: 3, hash: first.hash })
    expect((await docs.file(member, first.id, 2))?.data.toString()).toBe('revised')
    expect((await docs.file(member, first.id))?.data.toString()).toBe('blueprint')
    expect((await docs.search(member, 'blueprint'))[0]?.doc.version).toBe(3)
    const history = await docs.history(member, first.id)
    expect(history.versions.map((v) => v.n)).toEqual([1, 2, 3])
    expect(history.events.map((e) => e.action)).toEqual(['created', 'version', 'reverted'])
    // Restoring an archive records the decision even when its bytes are already current.
    const restored = await docs.restoreVersion(member, { id: first.id, n: 1, expectedVersion: again.version })
    expect(restored).toMatchObject({ version: 4, hash: first.hash })
    expect((await docs.history(member, first.id)).events.at(-1)).toMatchObject({ action: 'reverted', detail: '1' })
    await docs.trash(member, first.id)
    await expect(docs.addVersion(member, replacement(restored, 'unwanted'))).rejects.toBeInstanceOf(Refusal)
    await docs.purge(member, first.id)
    expect((await pool.query('SELECT n FROM document_versions WHERE document_id = $1', [first.id])).rows).toEqual([])
  })

  it('recognizes identical bytes at the version limit and still refuses another revision', async () => {
    const folderId = (await docs.tree(member)).folders.find(f => f.privateTo === member)!.id
    const doc = await docs.add(member, { folderId, name: 'limit.txt', data: data('latest') })
    await pool.query('UPDATE documents SET version = 1000 WHERE id = $1', [doc.id])
    const latest = { ...doc, version: 1000 }
    expect(await docs.addVersion(member, replacement(latest, 'latest'))).toEqual(latest)
    await expect(docs.addVersion(member, replacement(latest, 'changed'))).rejects.toBeInstanceOf(Refusal)
    await docs.trash(member, doc.id)
    await docs.purge(member, doc.id)
  })

  it('reads an identical upload again only when the current file has no text', async () => {
    let reading: string | undefined
    const flaky = new PostgresDocuments(pool, { extract: async () => reading ?? Promise.reject(new Error('unreadable')) })
    const pdf = data('%PDF-1.4 fictitious quarterly report')
    const again = (doc: Doc) => flaky.addVersion(member, { id: doc.id, folderId: doc.folderId, expectedVersion: doc.version, name: 'report.pdf', data: pdf })
    const folderId = (await docs.tree(member)).folders.find((f) => f.privateTo === member)!.id
    const unread = await flaky.add(member, { folderId, name: 'report.pdf', data: pdf }, 100)
    await expect(flaky.text(member, unread.id)).rejects.toBeInstanceOf(Refusal)
    const before = await flaky.history(member, unread.id)

    // The first read failed; the same bytes read now give the file its text, and nothing else moves.
    reading = 'Fictitious quarterly figures'
    const read = await again(unread)
    // Only the text marker the reading pane keys on, and the empty summary, move.
    expect(unread.textless).toBe(true)
    const { textless: _unread, ...readMeta } = unread
    expect(read).toEqual({ ...readMeta, summary: 'Fictitious quarterly figures' })
    expect(await flaky.text(member, unread.id)).toEqual({ text: 'Fictitious quarterly figures' })
    expect((await flaky.search(member, 'quarterly figures')).map((h) => h.doc.id)).toEqual([unread.id])
    expect(await flaky.history(member, unread.id)).toEqual(before)

    // Text already there stays, whether the next read differs or fails.
    reading = 'Another reading'
    expect(await again(read)).toEqual(read)
    reading = undefined
    expect(await again(read)).toEqual(read)
    expect(await flaky.text(member, unread.id)).toEqual({ text: 'Fictitious quarterly figures' })
    expect(await flaky.history(member, unread.id)).toEqual(before)
    await flaky.trash(member, unread.id)
    await flaky.purge(member, unread.id)
  })

  it('fills the text of a file waiting for approval without approving it', async () => {
    let reading: string | undefined
    const flaky = new PostgresDocuments(pool, { extract: async () => reading ?? Promise.reject(new Error('unreadable')) })
    const pdf = data('%PDF-1.4 fictitious contract')
    const folder = (await docs.saveFolder(owner, { parentId: null, name: 'Signed contracts', rule: '', needsApproval: true, access: { ...noAccess(), people: { [member]: 'edit' } } })).value
    const pending = await flaky.add(member, { folderId: folder.id, name: 'contract.pdf', data: pdf }, 100)
    expect(pending).toMatchObject({ version: 1, status: 'review', officialVersion: null })
    const before = await flaky.history(owner, pending.id)
    reading = 'Fictitious contract terms'
    const read = await flaky.addVersion(owner, { id: pending.id, folderId: folder.id, expectedVersion: 1, name: 'contract.pdf', data: pdf })
    const { textless: _pending, ...pendingMeta } = pending
    expect(read).toEqual({ ...pendingMeta, summary: 'Fictitious contract terms' })
    expect(await flaky.text(member, pending.id)).toEqual({ text: 'Fictitious contract terms' })
    expect(await flaky.history(owner, pending.id)).toEqual(before)
    expect((await flaky.waitingFor(owner)).map((w) => w.doc.id)).toContain(pending.id)
  })

  it('rejects stale and wrong-kind updates, counts history against storage and serializes editors', async () => {
    const folderId = (await docs.tree(owner)).folders.find((f) => f.privateTo === owner)!.id
    const limited = new PostgresDocuments(pool, { limits: { totalBytes: 8 } })
    const first = await limited.add(owner, { folderId, name: 'only.txt', data: data('one') })
    await expect(limited.addVersion(owner, { ...replacement(first, 'one'), name: 'file.md' })).rejects.toBeInstanceOf(Refusal)
    const full = new PostgresDocuments(pool, { limits: { totalBytes: first.size } })
    expect(await full.addVersion(owner, replacement(first, 'one'))).toEqual(first)
    const results = await Promise.allSettled(['four', 'five'].map((s) => limited.addVersion(owner, replacement(first, s))))
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((r) => r.status === 'rejected')).toMatchObject([{ reason: expect.any(Refusal) }])
    await expect(docs.restoreVersion(owner, { id: first.id, n: 1, expectedVersion: 1 })).rejects.toBeInstanceOf(Refusal)
    await expect(limited.restoreVersion(owner, { id: first.id, n: 1, expectedVersion: 2 })).rejects.toBeInstanceOf(Refusal)
    await expect(limited.add(owner, { folderId, name: 'extra.txt', data: data('xx') })).rejects.toBeInstanceOf(Refusal)
    expect((await docs.history(owner, first.id)).versions).toHaveLength(2)
  })

  it('checks the current folder on each read, download, replacement and restore', async () => {
    const access = (level?: 'view' | 'edit') => ({ ...noAccess(), people: level ? { [member]: level } : {} })
    const input = { parentId: null, name: 'Shared drafts', rule: '' }
    const folder = (await docs.saveFolder(owner, { ...input, access: access('edit') })).value
    const first = await docs.add(owner, { folderId: folder.id, name: 'scope.txt', data: data('alpha') })
    const { audience } = (await docs.tree(member)).folders.find((f) => f.id === folder.id)!
    expect(audience).toBeTruthy()
    const duplicate = { ...replacement(first, 'alpha'), audience }
    const before = await docs.history(owner, first.id)
    expect(await docs.addVersion(member, duplicate)).toEqual(first)
    expect(await docs.history(owner, first.id)).toEqual(before)
    await docs.saveFolder(owner, { ...input, id: folder.id, access: { ...access('edit'), everyone: 'view' } })
    await expect(docs.addVersion(member, duplicate)).rejects.toBeInstanceOf(Refusal)
    const next = await docs.addVersion(member, replacement(first, 'beta'))
    const history = await docs.history(owner, first.id)
    expect(history.versions.map((v) => v.by)).toEqual(['person:' + owner, 'person:' + member])
    await docs.saveFolder(owner, { ...input, id: folder.id, access: access('view') })
    expect((await docs.file(member, first.id, 1))?.data.toString()).toBe('alpha')
    await expect(docs.addVersion(member, replacement(next, 'beta'))).rejects.toBeInstanceOf(Refusal)
    await expect(docs.restoreVersion(member, { id: first.id, n: 1, expectedVersion: 2 })).rejects.toBeInstanceOf(Refusal)
    await docs.saveFolder(owner, { ...input, id: folder.id, access: access() })
    expect(await docs.file(member, first.id, 1)).toBeUndefined()
    await expect(docs.text(member, first.id, 1)).rejects.toBeInstanceOf(Refusal)
    await expect(docs.history(member, first.id)).rejects.toBeInstanceOf(Refusal)
    expect((await docs.history(owner, first.id)).versions).toHaveLength(2)
  })

  it('shares only the current file when moving a personal draft, including on stale retries', async () => {
    const folderId = (await docs.tree(member)).folders.find((f) => f.privateTo === member)!.id
    const team = (await docs.saveFolder(owner, { parentId: null, name: 'Team review', rule: '', access: { ...noAccess(), people: { [member]: 'edit' } } })).value
    const first = await docs.add(member, { folderId, name: 'budget.txt', data: data('private') }, 100)
    const next = await docs.addVersion(member, replacement(first, 'shared'), 200)
    const current = await pool.query(
      'SELECT (SELECT coalesce(sum(size),0) FROM documents WHERE team) + (SELECT coalesce(sum(size),0) FROM document_versions WHERE private_to IS NULL) AS n'
    )
    const teamBytes = Number(current.rows[0].n) + 6
    const small = new PostgresDocuments(pool, { limits: { teamBytes, totalBytes: 7 } })
    // Only the six shared bytes move. The seven private bytes continue to count against the person.
    await small.move(member, next.id, team.id, undefined, 300)
    await docs.rename(owner, next.id, 'renamed.txt', 400)
    await expect(small.add(member, { folderId, name: 'extra.txt', data: data('x') })).rejects.toBeInstanceOf(Refusal)
    await expect(small.add(owner, { folderId: team.id, name: 'extra.txt', data: data('x') })).rejects.toBeInstanceOf(Refusal)
    await expect(docs.addVersion(member, replacement(next, 'shared'))).rejects.toBeInstanceOf(Refusal)
    await expect(docs.restoreVersion(member, { id: next.id, n: 1, expectedVersion: 2, folderId: folderId })).rejects.toBeInstanceOf(Refusal)
    const shared = await docs.history(owner, next.id)
    expect(shared.versions).toMatchObject([{ n: 2, by: 'person:' + member, at: 300 }])
    expect(shared.events.map((e) => e.action)).toEqual(['moved', 'renamed'])
    expect((await docs.history(member, next.id)).versions.at(-1)?.at).toBe(200)
    expect((await docs.history(member, next.id)).versions.map((v) => v.n)).toEqual([1, 2])
    expect(await docs.text(owner, next.id)).toEqual({ text: 'shared' })
    expect(await docs.file(owner, next.id, 1)).toBeUndefined()
    await expect(docs.text(owner, next.id, 1)).rejects.toBeInstanceOf(Refusal)
    await expect(docs.restoreVersion(owner, { id: next.id, n: 1, expectedVersion: 2, folderId: team.id })).rejects.toBeInstanceOf(Refusal)
    expect(await docs.text(member, next.id, 1)).toEqual({ text: 'private' })
    await docs.restoreVersion(member, { id: next.id, n: 1, expectedVersion: 2, folderId: team.id })
    const publicHistory = await docs.history(owner, next.id)
    expect(publicHistory.versions[0]).toMatchObject({ n: 2, at: 300, by: 'person:' + member })
    expect(publicHistory.versions.at(-1)?.note).toBe('')
    expect(publicHistory.events.at(-1)?.detail).toBe('')
    expect((await docs.history(member, next.id)).events.at(-1)?.detail).toBe('1')
  })
})
