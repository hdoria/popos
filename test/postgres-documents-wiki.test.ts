// Publishing is one transaction over Documentos and the wiki. Only the selected revision,
// already readable by everyone, crosses that boundary. All content and people here are fictional.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresWikiSources } from '../src/core/postgres/wiki-sources'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveDocuments } from '../src/server/postgres-documents'
import { noAccess, type Doc, type FolderAccess } from '../src/shared/docs'
import { L, setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { WikiSource } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const all: FolderAccess = { ...noAccess(), everyone: 'view' }
const editors: FolderAccess = { ...noAccess(), everyone: 'edit' }
const b64 = (text: string) => Buffer.from(text).toString('base64')
const selected = ({ id, version }: Doc) => ({ id, version })
const revision = (doc: Doc, text: string) => ({ id: doc.id, folderId: doc.folderId, expectedVersion: doc.version, name: doc.name, data: b64(text) })

function endpoint(pool: Pool, tell: (event: CoreEvent, to?: string) => void) {
  const methods = new Map<Method, PostgresMethod>()
  serveDocuments({ register: (method, run) => void methods.set(method, run), tell }, pool)
  // Deliberately stale role. Only the id may decide which person's rights to recheck.
  return (id: string, params: unknown) => methods.get('docToWiki')!({ person: { id, name: 'Pessoa', role: 'owner', about: '' }, params, now: 500 })
}

it('rejects a malformed docToWiki request before reading anything or notifying a page', async () => {
  const connect = vi.fn(async () => { throw new Error('unexpected connection') })
  const tell = vi.fn()
  const publish = endpoint({ connect } as never, tell)
  for (const params of [{}, { id: 1 }, { id: 'file', version: '1' }, { id: 'file', version: [] }]) {
    await expect(publish(member, params)).rejects.toBeInstanceOf(Refusal)
  }
  for (const version of [undefined, null, 0, -1, 1.5, 2 ** 31]) {
    await expect(publish(member, { id: 'file', version })).rejects.toThrow(L('core.postgresTasks.invalid'))
  }
  expect(connect).not.toHaveBeenCalled()
  expect(tell).not.toHaveBeenCalled()
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('publishing a document to the team wiki on PostgreSQL', () => {
  let root = ''
  let sql: Pool
  let pool: Pool
  let other: Pool
  let docs: PostgresDocuments
  let wiki: PostgresWikiSources
  let admin: PostgresAdministration

  beforeAll(async () => {
    setLang('en')
    root = mkdtempSync(join(tmpdir(), 'pg-docs-wiki-'))
    await prepareProof(root)
    const [a, b] = loadProof(root)
    pool = await startInstallation(a!)
    other = await startInstallation(b!)
    sql = new pg.Pool(connection(a!, 'admin'))
    sql.on('error', () => undefined)
    admin = new PostgresAdministration(pool)
    docs = new PostgresDocuments(pool)
    wiki = new PostgresWikiSources(pool)
  }, 300_000)

  afterAll(async () => {
    await Promise.all([pool?.end(), other?.end(), sql?.end()])
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  const team = async (name: string, access: FolderAccess = all, needsApproval = false) =>
    (await docs.saveFolder(owner, { name, parentId: null, rule: '', access, needsApproval })).value
  const personal = async (store: PostgresDocuments, id: string) =>
    (await store.tree(id)).folders.find((f) => f.privateTo === id && !f.parentId)!
  const sent = async (doc: Doc) => (await docs.history(owner, doc.id)).events.filter((e) => e.action === 'sent-to-wiki')

  it('checks inherited access, named grants and current membership again at publication', async () => {
    const top = await team('Projetos')
    const inside = (await docs.saveFolder(owner, { name: 'Materiais', rule: '', parentId: top.id })).value
    const restricted = (await docs.saveFolder(owner, { name: 'Reservado', rule: '', parentId: top.id, access: noAccess() })).value
    const doc = await docs.add(owner, { folderId: inside.id, name: 'plano.md', data: b64('Plano do projeto') })
    const tree = await docs.tree(owner)
    expect(tree.forAll).toEqual(expect.arrayContaining([top.id, inside.id]))
    expect(tree.forAll).not.toContain(restricted.id)
    const share = (access: FolderAccess) => docs.saveFolder(owner, { id: top.id, name: top.name, rule: '', parentId: null, access })
    await share({ ...noAccess(), people: { [member]: 'edit' } })
    expect((await docs.tree(member)).forAll).toContain(inside.id)
    // A pending administrator can read every team folder. An invited member cannot
    // already have a named grant. Check before the invite is accepted or revoked.
    const invitedAdmin = await admin.createInvite(owner, { role: 'admin' })
    expect((await docs.tree(owner)).forAll).toContain(inside.id)
    await admin.revokeInvite(owner, invitedAdmin.id)
    const pending = await admin.createInvite(owner, { role: 'member' })
    expect((await docs.tree(member)).forAll).not.toContain(inside.id)
    await expect(docs.toWiki(member, selected(doc))).rejects.toThrow(L('core.docs.onlyADocumentTheWholeTeam'))
    expect(await sent(doc)).toHaveLength(0)
    await admin.revokeInvite(owner, pending.id)
    expect((await docs.tree(member)).forAll).toContain(inside.id)
    const { code } = await admin.createInvite(owner, { role: 'member' })
    const joined = await new PostgresPeople(pool).join(code, 'Pessoa Convidada')
    if ('error' in joined) throw new Error(joined.error)
    const newcomer = joined.person.id
    expect((await docs.tree(member)).forAll).not.toContain(inside.id)
    for (const who of [owner, member]) {
      await expect(docs.toWiki(who, selected(doc))).rejects.toThrow(L('core.docs.onlyADocumentTheWholeTeam'))
    }
    await expect(docs.toWiki(newcomer, selected(doc))).rejects.toThrow(L('core.docsCore.thatDocumentDoesntExistOr'))
    await admin.removePerson(owner, newcomer)
    expect((await docs.tree(member)).forAll).toContain(inside.id)
    await expect(docs.toWiki(newcomer, selected(doc))).rejects.toThrow(L('core.postgresTasks.notAllowed'))
    await share(noAccess())
    const tell = vi.fn()
    await expect(endpoint(pool, tell)(member, selected(doc))).rejects.toThrow(L('core.docsCore.thatDocumentDoesntExistOr'))
    expect(tell).not.toHaveBeenCalled()
    expect(await sent(doc)).toEqual([])
    await share(all)
    expect((await docs.tree(member)).can[inside.id]).toBe('view')
    await expect(endpoint(pool, tell)(member, selected(doc))).rejects.toThrow(L('core.postgresTasks.notAllowed'))
    expect(tell).not.toHaveBeenCalled()
    expect(await sent(doc)).toEqual([])
    await share(editors)
    expect(await docs.toWiki(member, selected(doc))).toMatchObject({ changed: true, value: { title: doc.name, addedBy: member } })
  })

  it('publishes the original Markdown when named grants cover every member', async () => {
    const folder = await team('Contratos', noAccess())
    const file = { name: 'politica.md', data: b64('Reembolso em 30 dias') }
    const doc = await docs.add(owner, { folderId: folder.id, ...file })
    expect((await docs.tree(owner)).forAll).not.toContain(folder.id)
    await expect(docs.toWiki(owner, selected(doc))).rejects.toThrow(L('core.docs.onlyADocumentTheWholeTeam'))
    for (const id of [doc.id, 'absent']) {
      await expect(docs.toWiki(member, { id, version: doc.version })).rejects.toThrow(L('core.docsCore.thatDocumentDoesntExistOr'))
    }
    expect(await sent(doc)).toEqual([])

    await docs.saveFolder(owner, { ...folder, access: { ...noAccess(), people: { [member]: 'view' } } })
    expect((await docs.tree(member)).forAll).toContain(folder.id)
    const { value: source } = await docs.toWiki(owner, selected(doc))
    expect(await wiki.original(member, source.id)).toEqual(file)
    expect(await sent(doc)).toMatchObject([{ by: `person:${owner}` }])
  })

  it('never publishes a personal folder, even when the owner is the only person left', async () => {
    const single = new PostgresDocuments(other)
    await new PostgresAdministration(other).removePerson(owner, member)
    const mine = await personal(single, owner)
    const team = (await single.saveFolder(owner, { name: 'Equipe', rule: '', parentId: null })).value
    const tree = await single.tree(owner)
    expect(tree.forAll).toContain(team.id)
    expect(tree.forAll).not.toContain(mine.id)
    const doc = await single.add(owner, { folderId: mine.id, name: 'diario.txt', data: b64('Anotações pessoais') })
    await expect(single.toWiki(owner, selected(doc))).rejects.toThrow(L('core.docs.onlyADocumentTheWholeTeam'))
    expect(await new PostgresWikiSources(other).list(owner)).toEqual([])
    await single.move(owner, doc.id, team.id)
    expect((await single.toWiki(owner, selected(doc))).value).toMatchObject({ title: doc.name, kind: 'file' })
  })

  it('keeps private files indistinguishable from missing ones and never sends an earlier personal revision', async () => {
    const mine = await personal(docs, member)
    expect((await docs.tree(member)).forAll).not.toContain(mine.id)
    const first = await docs.add(member, { folderId: mine.id, name: 'ata.txt', data: b64('Rascunho privado') })
    const second = await docs.addVersion(member, revision(first, 'Versão pública'))
    const tell = vi.fn()
    const publish = endpoint(pool, tell)
    const before = await wiki.list(owner)
    for (const id of [second.id, 'absent']) {
      await expect(publish(owner, { id, version: second.version })).rejects.toThrow(L('core.docsCore.thatDocumentDoesntExistOr'))
    }
    await expect(publish(member, selected(second))).rejects.toThrow(L('core.docs.onlyADocumentTheWholeTeam'))
    expect(tell).not.toHaveBeenCalled()
    expect(await wiki.list(owner)).toEqual(before)
    const shared = await team('Atas', { ...noAccess(), everyone: 'edit' })
    await docs.move(member, second.id, shared.id)
    await expect(publish(owner, selected(first))).rejects.toThrow(L('core.docsStatus.newVersionOfThisFileArrived'))
    const source = await publish(owner, selected(second)) as WikiSource
    expect(await wiki.original(owner, source.id)).toEqual({ name: second.name, data: b64('Versão pública') })
    expect((await wiki.source(owner, source.id))?.text).toBe('# ata.txt\n\nVersão pública\n')
    const history = await docs.history(owner, second.id)
    expect(history.versions.map((v) => v.n)).toEqual([2])
    expect(history.events.map((e) => e.action)).toEqual(['moved', 'sent-to-wiki'])
  })

  it('withholds drafts, revisions awaiting approval and trash, preserving the approved snapshot through purge', async () => {
    const folder = await team('Políticas', { ...noAccess(), everyone: 'edit' }, true)
    const draft = await docs.add(member, { folderId: folder.id, name: 'normas.txt', data: b64('Preliminar') })
    expect(draft.status).toBe('review')
    await expect(docs.toWiki(owner, selected(draft))).rejects.toThrow(L('core.docs.thisDocumentIsStillWaiting'))
    const returned = await docs.decide(owner, { ...selected(draft), ok: false, note: 'Revisar' })
    expect(returned.status).toBe('draft')
    await expect(docs.toWiki(member, selected(returned))).rejects.toThrow(L('core.docs.thisDocumentIsStillWaiting'))
    const next = await docs.addVersion(member, revision(returned, 'Aprovado'))
    const accepted = await docs.decide(owner, { ...selected(next), ok: true })
    const { value: source } = await docs.toWiki(member, selected(accepted))
    const newer = await docs.addVersion(member, revision(accepted, 'Ainda em revisão'))
    expect(newer).toMatchObject({ status: 'review', officialVersion: accepted.version })
    await expect(docs.toWiki(member, selected(newer))).rejects.toThrow(L('core.docs.thisDocumentIsStillWaiting'))
    await expect(docs.toWiki(member, selected(accepted))).rejects.toThrow(L('core.docsStatus.newVersionOfThisFileArrived'))
    await docs.trash(owner, newer.id)
    await expect(docs.toWiki(owner, selected(newer))).rejects.toThrow(L('core.docsCore.thisDocumentIsInTheTrash'))
    expect(await sent(newer)).toHaveLength(1)
    await docs.purge(owner, newer.id)
    expect(await wiki.original(member, source.id)).toEqual({ name: accepted.name, data: b64('Aprovado') })
    expect((await wiki.source(member, source.file))?.text).toContain('Aprovado')
  })

  it('copies stored text and original bytes without another extraction and refuses a document without text', async () => {
    const extract = vi.fn(async () => 'Leitura fictícia')
    const uploader = new PostgresDocuments(pool, { extract })
    const folder = await team('Relatórios', editors)
    const file = { name: 'relatorio.pdf', data: b64('%PDF-1.5 fictício') }
    const doc = await uploader.add(owner, { ...file, folderId: folder.id })
    const { value: source } = await uploader.toWiki(member, selected(doc))
    expect(extract).toHaveBeenCalledTimes(1)
    expect(await wiki.original(member, source.id)).toEqual(file)
    expect((await wiki.source(member, source.id))?.text).toContain('Leitura fictícia')
    const unreadable = await docs.add(owner, { ...file, folderId: folder.id })
    await expect(docs.toWiki(member, selected(unreadable))).rejects.toThrow(L('core.postgresDocuments.noText'))
    expect(await sent(unreadable)).toEqual([])
  })

  it('makes a single copy per revision across simultaneous requests and rechecks access on a retry', async () => {
    const folder = await team('Publicações', editors)
    const doc = await docs.add(owner, { folderId: folder.id, name: 'noticias.txt', data: b64('Primeira edição') })
    const tell = vi.fn()
    const publish = endpoint(pool, tell)
    const copies = await Promise.all([owner, member, owner, member].map((who) => publish(who, selected(doc)))) as WikiSource[]
    const source = copies[0]!
    expect(copies).toEqual(Array(4).fill(source))
    expect(await sent(doc)).toHaveLength(1)
    expect(tell.mock.calls.filter(([e]) => e.type === 'wiki')).toHaveLength(1)
    expect(tell.mock.calls.filter(([e]) => e.type === 'docs')).toHaveLength(2)
    tell.mockClear()
    expect(await publish(member, selected(doc))).toEqual(source)
    expect(tell).not.toHaveBeenCalled()
    const [stored] = (await sql.query('SELECT id FROM wiki_sources WHERE document_id = $1 AND document_version = $2', [doc.id, doc.version])).rows
    expect(stored.id).toBe(source.id)
    for (const entry of [source, (await wiki.list(owner)).find((s) => s.id === source.id), await wiki.source(owner, source.id)]) {
      expect(entry).not.toHaveProperty('documentId')
      expect(entry).not.toHaveProperty('documentVersion')
      expect(JSON.stringify(entry)).not.toContain(doc.id)
    }

    const share = (access: FolderAccess) => docs.saveFolder(owner, { id: folder.id, name: folder.name, parentId: null, rule: '', access })
    await share(all)
    await expect(publish(member, selected(doc))).rejects.toThrow(L('core.postgresTasks.notAllowed'))
    await share(noAccess())
    await expect(publish(owner, selected(doc))).rejects.toThrow(L('core.docs.onlyADocumentTheWholeTeam'))
    expect(tell).not.toHaveBeenCalled()
    await share(editors)
    const next = await docs.addVersion(member, revision(doc, 'Segunda edição'))
    await expect(publish(member, selected(doc))).rejects.toThrow(L('core.docsStatus.newVersionOfThisFileArrived'))
    const later = await publish(owner, selected(next)) as WikiSource
    expect(later.id).not.toBe(source.id)
    expect(await sent(next)).toHaveLength(2)
    expect((await wiki.source(owner, source.id))?.text).toContain('Primeira edição')
    expect((await wiki.source(owner, later.id))?.text).toContain('Segunda edição')
    await expect(wiki.removeSource(member, 'missing')).rejects.toThrow(L('core.policyPeople.onlyAnAdminCanDoThat'))
    await wiki.removeSource(owner, later.id)
    expect((await publish(member, selected(next)) as WikiSource).id).not.toBe(later.id)
  })

  it('requires the selected version and broadcasts both committed writes, with no notice on rollback', async () => {
    const folder = await team('Informes', editors)
    const first = await docs.add(owner, { folderId: folder.id, name: 'informe.txt', data: b64('Anterior') }, 100)
    const current = await docs.addVersion(owner, revision(first, 'Conteúdo atual'), 200)
    const before = await wiki.list(owner)
    const events: Array<{ event: CoreEvent; to?: string }> = []
    const committed: Promise<boolean>[] = []
    const publish = endpoint(pool, (event, to) => {
      events.push({ event, to })
      // An independent connection must already see the source and its history entry together.
      committed.push(sql.query(`SELECT EXISTS (SELECT FROM wiki_sources WHERE title = $1 AND body = $2 AND added_by = $3)
        AND EXISTS (SELECT FROM document_events WHERE document_id = $4 AND action = 'sent-to-wiki' AND by_person = $3) AS visible`,
        [current.name, 'Conteúdo atual', member, current.id]).then((r) => r.rows[0].visible))
    })
    await expect(publish(member, { id: first.id })).rejects.toThrow(L('core.postgresTasks.invalid'))
    await expect(publish(member, selected(first))).rejects.toThrow(L('core.docsStatus.newVersionOfThisFileArrived'))
    await sql.query("ALTER TABLE document_events ADD CONSTRAINT fail_wiki_event CHECK (action <> 'sent-to-wiki') NOT VALID")
    try {
      await expect(publish(member, selected(current))).rejects.toThrow()
    } finally {
      await sql.query('ALTER TABLE document_events DROP CONSTRAINT fail_wiki_event')
    }
    expect(events).toEqual([])
    expect(await sent(current)).toEqual([])
    expect(await wiki.list(owner)).toEqual(before)

    const source = await publish(member, selected(current)) as WikiSource
    expect(source).toMatchObject({ title: current.name, addedBy: member, addedAt: 500, kind: 'file', status: 'done' })
    expect(await wiki.original(owner, source.id)).toEqual({ name: current.name, data: b64('Conteúdo atual') })
    expect(await sent(current)).toEqual([{ action: 'sent-to-wiki', docId: current.id, by: `person:${member}`, at: 500, detail: '' }])
    expect(events.filter((e) => e.event.type === 'docs').map((e) => e.to).sort()).toEqual([owner, member].sort())
    expect(events.filter((e) => e.event.type === 'wiki')).toEqual([{ event: { type: 'wiki' }, to: undefined }])
    expect(await Promise.all(committed)).toEqual([true, true, true])
  })
})
