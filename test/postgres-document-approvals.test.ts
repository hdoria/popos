// Approval in the team's folders in Documentos on PostgreSQL (docs/postgres-documents.md, "Approval"): an owner or an
// admin switches it on a team folder, followed by every folder under it; what an editor saves there waits for an owner
// or an admin, who approves the version they saw or asks for changes; a newer version that arrived since is never
// approved unseen; whoever loses the role or the folder decides nothing more from that commit on; switched off, or
// moved out from under it, nothing waits any more. Every file, folder and person is made up, and no text reader runs.
//
// Run only against the disposable proof installations.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveDocuments } from '../src/server/postgres-documents'
import { noAccess, type Doc, type DocFolder, type DocLevel, type FolderAccess } from '../src/shared/docs'
import { setLang } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'
import type { Role } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
// Names of this run's own, so a database reused for another run takes them too.
const RUN = randomUUID().slice(0, 6)

const why = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (error) {
    return error instanceof Refusal ? error.message : `not a refusal: ${(error as Error).message}`
  }
  return 'ok'
}
const b64 = (s: string): string => Buffer.from(s).toString('base64')
const people = (who: Record<string, DocLevel>, everyone?: DocLevel): FolderAccess => ({ ...noAccess(), ...(everyone ? { everyone } : {}), people: who })
const GONE_DOC = "That document doesn't exist, or you don't have access to it."
const ONLY_ADMIN = 'Only the owner or an admin can do that.'
const NOT_SHARED = 'A personal folder cannot be shared.'
const NOT_ALLOWED = 'You may not do that.'
const ONLY_APPROVER = 'Only whoever looks after this folder can approve.'
const NOT_WAITING = "This document isn't waiting for approval."
const NEWER = 'A new version of this file arrived. Open it again before deciding.'
const SAY = 'Say what needs to change.'
const COUNTS = 'This document already counts as it is.'
const CANT = "You can't make this official."
const TRASHED = 'This document is in the trash. Restore it before changing it.'

describe.skipIf(!PROOF)('approval in team folders on PostgreSQL', () => {
  let root = ''
  let app: Pool // the application's credentials
  let sql: Pool // looking from outside the application
  let docs: PostgresDocuments
  let admin: PostgresAdministration
  let folks: PostgresPeople
  const told: string[][] = []
  let n = 0

  const newcomer = async (name: string, role: Exclude<Role, 'owner'> = 'member'): Promise<string> => {
    const { code } = await admin.createInvite(FIXTURE.owner, { role })
    const out = await folks.join(code, `${name} ficticia ${RUN} ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const top = async (name: string, access: FolderAccess, needsApproval?: boolean): Promise<DocFolder> =>
    (await docs.saveFolder(FIXTURE.owner, { parentId: null, name: `${name} ${++n}`, rule: '', access, ...(needsApproval !== undefined ? { needsApproval } : {}) })).value
  const ask = (by: string, f: DocFolder, needsApproval: boolean) => docs.saveFolder(by, { id: f.id, parentId: f.parentId, name: f.name, rule: f.rule, needsApproval })
  const version = (by: string, d: Doc, text: string) => docs.addVersion(by, { id: d.id, folderId: d.folderId, expectedVersion: d.version, name: d.name, data: b64(text) })
  const now = async (by: string, id: string): Promise<Doc> => (await docs.tree(by)).docs.find((d) => d.id === id)!
  // What waits for someone among these files (other tests leave files waiting for the owner and every admin).
  const waiting = async (by: string, ...ids: string[]): Promise<string[]> => (await docs.waitingFor(by)).map((w) => w.doc.id).filter((id) => ids.includes(id))
  const actions = async (by: string, id: string): Promise<string[]> => (await docs.history(by, id)).events.map((e) => e.action)

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-doc-approvals-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    const [alpha] = loadProof(root) as [ProofInstallation]
    app = await startInstallation(alpha)
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
    docs = new PostgresDocuments(app, { extract: async () => '', told: (ids) => void told.push([...ids].sort()) })
    admin = new PostgresAdministration(app)
    folks = new PostgresPeople(app)
  }, 300_000)

  afterAll(async () => {
    await app?.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('is switched by an owner or an admin on a team folder only, and every folder under it follows', async () => {
    const [ana, adm] = [await newcomer('Ana'), await newcomer('Adm', 'admin')]
    const f = await top('Contratos', people({ [ana]: 'edit' }))
    expect(f.needsApproval).toBe(false)
    expect(await why(ask(ana, f, true))).toBe(ONLY_ADMIN)
    expect(await why(docs.saveFolder(ana, { parentId: f.id, name: 'Sub', rule: '', needsApproval: true }))).toBe(ONLY_ADMIN)
    const on = (await ask(adm, f, true)).value
    expect(on.needsApproval).toBe(true)
    // Sent back as it is, with a rename, by an editor: nothing to decide, so no refusal.
    expect((await docs.saveFolder(ana, { id: f.id, parentId: null, name: f.name, rule: 'Assinados', needsApproval: true })).value.rule).toBe('Assinados')
    const sub = (await docs.saveFolder(ana, { parentId: f.id, name: 'Aditivos', rule: '' })).value
    expect(sub.needsApproval).toBe(false)
    expect((await docs.add(ana, { folderId: sub.id, name: 'aditivo.txt', data: b64('Aditivo fictício') })).status).toBe('review')
    // A personal folder never asks, and the database holds it whatever the application sends.
    const mine = (await docs.tree(ana)).folders.find((x) => x.privateTo === ana)!
    expect(await why(docs.saveFolder(ana, { id: mine.id, parentId: null, name: mine.name, rule: '', needsApproval: true }))).toBe(NOT_SHARED)
    expect(await why(docs.saveFolder(ana, { parentId: mine.id, name: 'Minha', rule: '', needsApproval: true }))).toBe(NOT_SHARED)
    expect(await why(sql.query('UPDATE document_folders SET needs_approval = true WHERE id = $1', [mine.id]))).not.toBe('ok')
    const own = await docs.add(ana, { folderId: mine.id, name: 'meu.txt', data: b64('Só meu') })
    expect(own.status).toBeNull()
    expect(await why(sql.query("UPDATE documents SET status = 'review', status_at = 1 WHERE id = $1", [own.id]))).not.toBe('ok')
  })

  it("keeps an editor's save waiting and an admin's official, and lets only an owner or an admin decide", async () => {
    const [ana, bia, adm] = [await newcomer('Ana'), await newcomer('Bia'), await newcomer('Adm', 'admin')]
    const f = await top('Financeiro', people({ [ana]: 'edit', [bia]: 'view' }), true)
    told.length = 0
    const pending = await docs.add(ana, { folderId: f.id, name: 'balanco.txt', data: b64('Balanço fictício') }, 50)
    expect(pending).toMatchObject({ status: 'review', officialVersion: null, statusBy: `person:${ana}`, statusAt: 50, statusNote: '' })
    expect(told.at(-1)).toEqual(expect.arrayContaining([FIXTURE.owner, adm, ana, bia]))
    const mine = await docs.add(adm, { folderId: f.id, name: 'parecer.txt', data: b64('Parecer fictício') })
    expect(mine).toMatchObject({ status: 'official', officialVersion: 1, statusBy: `person:${adm}` })

    // Only an owner or an admin decides; an editor and a reader are told so, and someone who doesn't see it gets nothing.
    const caio = await newcomer('Caio')
    expect(await why(docs.decide(ana, { id: pending.id, ok: true, version: 1 }))).toBe(ONLY_APPROVER)
    expect(await why(docs.decide(bia, { id: pending.id, ok: true, version: 1 }))).toBe(ONLY_APPROVER)
    expect(await why(docs.decide(caio, { id: pending.id, ok: true, version: 1 }))).toBe(GONE_DOC)
    expect(await why(docs.decide(adm, { id: mine.id, ok: true, version: 1 }))).toBe(NOT_WAITING)
    expect(await why(docs.decide(adm, { id: pending.id, ok: false, version: 1, note: '   ' }))).toBe(SAY)

    expect((await docs.waitingFor(adm)).filter((w) => w.doc.id === pending.id).map((w) => w.folderPath)).toEqual([[f.name]])
    expect(await docs.waitingFor(ana)).toEqual([])
    expect(await docs.waitingFor(caio)).toEqual([])

    told.length = 0
    const approved = await docs.decide(adm, { id: pending.id, ok: true, version: 1 }, 60)
    expect(approved).toMatchObject({ status: 'official', officialVersion: 1, statusBy: `person:${adm}`, statusAt: 60 })
    expect(told).toEqual([expect.arrayContaining([FIXTURE.owner, adm, ana, bia])])
    expect(told[0]).not.toContain(caio)
    expect(await waiting(adm, pending.id)).toEqual([])
    expect(await actions(bia, pending.id)).toEqual(['created', 'approved'])
    expect((await docs.history(bia, pending.id)).events.at(-1)).toMatchObject({ by: `person:${adm}`, detail: '1' })
    // Deciding twice is refused, and tells no one.
    told.length = 0
    expect(await why(docs.decide(FIXTURE.owner, { id: pending.id, ok: true, version: 1 }))).toBe(NOT_WAITING)
    expect(told).toEqual([])
  })

  it('never approves a version unseen, keeps the approved one while a newer waits, and sends it back as a draft', async () => {
    const ana = await newcomer('Ana')
    const f = await top('Juridico', people({ [ana]: 'edit' }), true)
    const first = await docs.add(ana, { folderId: f.id, name: 'contrato.txt', data: b64('Versão 1 fictícia') })
    const second = await version(ana, first, 'Versão 2 fictícia')
    expect(second).toMatchObject({ version: 2, status: 'review', officialVersion: null })
    // Even an approver's duplicate upload cannot approve a pending revision.
    expect(await version(FIXTURE.owner, second, 'Versão 2 fictícia')).toEqual(second)
    expect(await why(docs.decide(FIXTURE.owner, { id: first.id, ok: true, version: 1 }))).toBe(NEWER)
    expect(await why(docs.makeOfficial(FIXTURE.owner, { id: first.id, version: 1 }))).toBe(NEWER)
    expect(await now(ana, first.id)).toMatchObject({ version: 2, status: 'review', officialVersion: null })
    expect((await docs.decide(FIXTURE.owner, { id: first.id, ok: true, version: 2 })).officialVersion).toBe(2)

    const approved = await now(ana, first.id)
    expect(await version(ana, approved, 'Versão 2 fictícia')).toEqual(approved)

    // A newer version waits again; the one approved still counts until someone decides.
    const third = await version(ana, await now(ana, first.id), 'Versão 3 fictícia')
    expect(third).toMatchObject({ version: 3, status: 'review', officialVersion: 2 })
    const back = await docs.decide(FIXTURE.owner, { id: first.id, ok: false, note: '  Faltou a cláusula\u0007 fictícia  ', version: 3 })
    expect(back).toMatchObject({ status: 'draft', officialVersion: 2, statusNote: 'Faltou a cláusula  fictícia' })
    expect((await docs.history(ana, first.id)).events.at(-1)).toMatchObject({ action: 'changes-asked', detail: 'Faltou a cláusula  fictícia' })
    // The editor answers with a new version, which waits again; restoring an older one is a save too.
    const fourth = await version(ana, back, 'Versão 4 fictícia')
    expect(fourth).toMatchObject({ version: 4, status: 'review', officialVersion: 2, statusNote: '' })
    const fifth = await docs.restoreVersion(ana, { id: first.id, n: 2, expectedVersion: 4 })
    expect(fifth).toMatchObject({ version: 5, status: 'review', officialVersion: 2 })
    // Where approval is asked, only who decides makes it count as it is.
    expect(await why(docs.makeOfficial(ana, { id: first.id, version: 5 }))).toBe(CANT)
    expect(await docs.makeOfficial(FIXTURE.owner, { id: first.id, version: 5 })).toMatchObject({ status: 'official', officialVersion: 5 })
    expect(await why(docs.makeOfficial(FIXTURE.owner, { id: first.id, version: 5 }))).toBe(COUNTS)
    // An admin's own new version is official at once.
    expect(await version(FIXTURE.owner, await now(ana, first.id), 'Versão 6 fictícia')).toMatchObject({ version: 6, status: 'official', officialVersion: 6 })
    expect(await actions(ana, first.id)).toEqual(['created', 'version', 'approved', 'version', 'changes-asked', 'version', 'reverted', 'made-official', 'version'])
  })

  it('serializes a decision and a new version: either the approval lands first or it is refused', async () => {
    const ana = await newcomer('Ana')
    const f = await top('Corrida', people({ [ana]: 'edit' }), true)
    for (let i = 0; i < 4; i++) {
      const d = await docs.add(ana, { folderId: f.id, name: `corrida-${i}.txt`, data: b64(`Rascunho ${i}`) })
      const approve = i % 2
        ? docs.makeOfficial(FIXTURE.owner, { id: d.id, version: 1 })
        : docs.decide(FIXTURE.owner, { id: d.id, ok: true, version: 1 })
      const [decided, uploaded] = await Promise.allSettled([approve, version(ana, d, `Revisão ${i}`)])
      expect(uploaded.status).toBe('fulfilled')
      const after = await now(ana, d.id)
      expect(after).toMatchObject({ version: 2, status: 'review' })
      if (decided.status === 'fulfilled') expect(after.officialVersion).toBe(1)
      else expect([(decided.reason as Error).message, after.officialVersion]).toEqual([NEWER, null])
    }
  })

  it('stops whoever lost the role or the folder from the commit on', async () => {
    const [ana, adm] = [await newcomer('Ana'), await newcomer('Adm', 'admin')]
    const f = await top('Compras', people({ [ana]: 'edit' }), true)
    const d = await docs.add(ana, { folderId: f.id, name: 'pedido.txt', data: b64('Pedido fictício') })
    expect(await waiting(adm, d.id)).toEqual([d.id])
    await admin.setBaseRole(FIXTURE.owner, adm, 'member')
    expect(await why(docs.decide(adm, { id: d.id, ok: true, version: 1 }))).toBe(GONE_DOC)
    expect(await docs.waitingFor(adm)).toEqual([])
    // Named on the folder as an editor, a former admin still decides nothing.
    await docs.saveFolder(FIXTURE.owner, { id: f.id, parentId: null, name: f.name, rule: '', access: people({ [ana]: 'edit', [adm]: 'edit' }) })
    expect(await why(docs.decide(adm, { id: d.id, ok: true, version: 1 }))).toBe(ONLY_APPROVER)
    // An editor who lost the folder neither sees what waits nor sends a new version.
    await docs.saveFolder(FIXTURE.owner, { id: f.id, parentId: null, name: f.name, rule: '', access: people({ [adm]: 'edit' }) })
    expect(await why(version(ana, d, 'Outra'))).toBe(GONE_DOC)
    expect(await why(docs.makeOfficial(ana, { id: d.id, version: d.version }))).toBe(GONE_DOC)
    // Someone removed decides nothing; the owner still does.
    const other = await newcomer('Outra', 'admin')
    await admin.removePerson(FIXTURE.owner, other)
    expect(await why(docs.decide(other, { id: d.id, ok: true, version: 1 }))).toBe(NOT_ALLOWED)
    expect(await docs.decide(FIXTURE.owner, { id: d.id, ok: true, version: 1 })).toMatchObject({ status: 'official' })
  })

  it('lets nothing wait once a folder stops asking or a file or folder leaves it, and keeps a draft a draft', async () => {
    const ana = await newcomer('Ana')
    const f = await top('Marketing', people({ [ana]: 'edit' }), true)
    const free = await top('Livre', people({ [ana]: 'edit' }))
    const sub = (await docs.saveFolder(FIXTURE.owner, { parentId: f.id, name: 'Campanhas', rule: '' })).value
    const waits = await docs.add(ana, { folderId: f.id, name: 'peca.txt', data: b64('Peça fictícia') })
    const draft = await docs.decide(FIXTURE.owner, { id: (await docs.add(ana, { folderId: f.id, name: 'texto.txt', data: b64('Texto fictício') })).id, ok: false, version: 1, note: 'Mais curto' })
    const counted = await docs.add(FIXTURE.owner, { folderId: f.id, name: 'marca.txt', data: b64('Marca fictícia') })
    const below = await docs.add(ana, { folderId: sub.id, name: 'banner.txt', data: b64('Banner fictício') })

    // Out of the folder that asks: nothing waits nor counts, a draft stays a draft. Into it: it waits.
    expect(await docs.move(ana, waits.id, free.id).then((x) => x.value.status)).toBeNull()
    expect(await docs.move(ana, waits.id, f.id).then((x) => x.value)).toMatchObject({ status: 'review', officialVersion: null })
    expect(await docs.move(ana, draft.id, free.id).then((x) => x.value)).toMatchObject({ status: 'draft', statusNote: 'Mais curto' })
    // Outside a folder that asks, whoever may change it makes a draft count.
    expect(await docs.makeOfficial(ana, { id: draft.id, version: draft.version })).toMatchObject({ status: null, officialVersion: null, statusNote: '' })

    // A trashed file waits for no one and is not decided.
    await docs.trash(ana, waits.id)
    expect(await waiting(FIXTURE.owner, waits.id, below.id)).toEqual([below.id])
    expect(await why(docs.decide(FIXTURE.owner, { id: waits.id, ok: true, version: 1 }))).toBe(TRASHED)
    await docs.restore(ana, waits.id)

    // A folder moved out from under it no longer asks (at the top with no access of its own, only admins see it).
    await docs.saveFolder(FIXTURE.owner, { id: sub.id, parentId: null, name: sub.name, rule: '' })
    expect(await now(FIXTURE.owner, below.id)).toMatchObject({ status: null, officialVersion: null })
    // Switched off, what waited or counted is a normal file again.
    expect((await ask(FIXTURE.owner, f, false)).value.needsApproval).toBe(false)
    for (const id of [waits.id, counted.id]) expect(await now(ana, id)).toMatchObject({ status: null, officialVersion: null, statusBy: null, statusAt: null })
    expect(await waiting(FIXTURE.owner, waits.id, counted.id, below.id)).toEqual([])
  })

  it('answers docDecide and docMakeOfficial on the pages, with the params checked at the door', async () => {
    const methods = new Map<Method, PostgresMethod>()
    serveDocuments({ register: (m, a) => void methods.set(m, a), tell: () => undefined }, app, { extract: async () => '' })
    expect([...methods.keys()]).toEqual(expect.arrayContaining(['docDecide', 'docMakeOfficial']))
    const call = (who: string, role: Role, method: Method, params?: unknown) => methods.get(method)!({ person: { id: who, name: '', role, about: '' }, params, now: 90 })
    const ana = await newcomer('Ana')
    const f = await top('Paginas', people({ [ana]: 'edit' }), true)
    const d = (await call(ana, 'member', 'docAdd', { folderId: f.id, name: 'pagina.txt', data: b64('Página fictícia') })) as Doc
    expect(d.status).toBe('review')
    expect(await why(call(FIXTURE.owner, 'owner', 'docDecide', { id: d.id, ok: true }))).not.toBe('ok')
    expect(await why(call(FIXTURE.owner, 'owner', 'docDecide', { id: d.id, version: 1, ok: 'yes' }))).not.toBe('ok')
    expect(await why(call(FIXTURE.owner, 'owner', 'docDecide', { id: d.id, ok: false, version: 1, note: 'x'.repeat(2001) }))).not.toBe('ok')
    expect(await call(FIXTURE.owner, 'owner', 'docDecide', { id: d.id, ok: false, note: 'Revise o título', version: 1 })).toMatchObject({ status: 'draft', statusAt: 90 })
    expect(await why(call(FIXTURE.owner, 'owner', 'docMakeOfficial', { id: d.id }))).not.toBe('ok')
    expect(await call(FIXTURE.owner, 'owner', 'docMakeOfficial', { id: d.id, version: 1 })).toMatchObject({ status: 'official', officialVersion: 1 })
  })
})
