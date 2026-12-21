// Team folders in Documentos on PostgreSQL (docs/postgres-documents.md): a team folder at the top only by an owner or an
// admin; access said per person or for everyone, inherited by the folders under it until one says its own;
// sharing controlled by owners and admins; a personal folder still its person's alone, the owner and the admins
// included, and nothing of it in anyone else's answers; a personal file the team's only when its person moves it; an
// agent that writes and sectors refused rather than kept (agents that read: postgres-document-agent-access.test.ts;
// approval: postgres-document-approvals.test.ts); everyone who saw or sees a change told after the commit, with an event
// that names nothing; and writes that take turns, so an access taken away, an upload and a limit never interleave.
// Every file and name is made up, and no text reader or AI service runs. These tests start real PostgreSQL servers in
// Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresDocuments, type DocumentsOptions } from '../src/core/postgres/documents'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveDocuments } from '../src/server/postgres-documents'
import { noAccess, type DocFolder, type DocLevel, type DocsTree, type FolderAccess } from '../src/shared/docs'
import { setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Role } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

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
const GONE_FOLDER = "That folder doesn't exist, or you don't have access to it."
const ONLY_ADMIN = 'Only the owner or an admin can do that.'
const NOT_ALLOWED = 'You may not do that.'
const UNSUPPORTED = "This isn't available on this server yet."
const NOT_SHARED = 'A personal folder cannot be shared.'

describe.skipIf(!PROOF)('team folders in Documentos on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool // with the migration credentials: looking from outside the application
  const pools: Pool[] = []

  const server = async (o: DocumentsOptions = {}, installation = alpha) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const told: string[][] = []
    const docs = new PostgresDocuments(pool, { ...o, told: (ids) => void told.push([...ids].sort()) })
    return { pool, docs, told, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool) }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Pick<Server, 'admin' | 'people'>, name = `Pessoa ${++n}`, role: Exclude<Role, 'owner'> = 'member'): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role })
    const out = await s.people.join(code, `${name} ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const personal = (tree: DocsTree, who: string): DocFolder => tree.folders.find((f) => f.privateTo === who && f.parentId === null)!
  const names = (tree: DocsTree): string[] => tree.folders.map((f) => f.name).sort()
  const root_ = async (s: Server, name: string, access?: FolderAccess | null): Promise<DocFolder> => (await s.docs.saveFolder(FIXTURE.owner, { parentId: null, name, rule: '', ...(access !== undefined ? { access } : {}) })).value

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-team-docs-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('makes a team folder at the top only for an owner or an admin, and keeps every personal folder out of their sight', async () => {
    const s = await server()
    const [ana, adm] = [await newcomer(s, 'Ana'), await newcomer(s, 'Adm', 'admin')]
    expect(await why(s.docs.saveFolder(ana, { parentId: null, name: 'Da Ana', rule: '' }))).toBe(ONLY_ADMIN)
    const team = (await s.docs.saveFolder(adm, { parentId: null, name: 'Financeiro ficticio', rule: 'Notas fictícias' })).value
    expect(team).toMatchObject({ parentId: null, privateTo: null, access: null, needsApproval: false, createdBy: `person:${adm}` })
    // Two at the top never share a name, case aside.
    expect((await s.docs.saveFolder(FIXTURE.owner, { parentId: null, name: 'FINANCEIRO FICTICIO', rule: '' })).value.name).toBe('FINANCEIRO FICTICIO (2)')

    const mine = personal(await s.docs.tree(ana), ana)
    const secret = await s.docs.add(ana, { folderId: mine.id, name: 'diario.txt', data: b64('Segredo fictício da Ana') })
    for (const boss of [FIXTURE.owner, adm]) {
      const tree = await s.docs.tree(boss)
      expect(tree.folders.some((f) => f.id === mine.id || f.privateTo === ana)).toBe(false)
      expect(tree.docs.some((d) => d.id === secret.id)).toBe(false)
      expect(await why(s.docs.text(boss, secret.id))).toBe(GONE_DOC)
      expect(await why(s.docs.history(boss, secret.id))).toBe(GONE_DOC)
      expect(await why(s.docs.trash(boss, secret.id))).toBe(GONE_DOC)
      expect(await why(s.docs.move(boss, secret.id, team.id))).toBe(GONE_DOC)
      expect(await why(s.docs.saveFolder(boss, { id: mine.id, parentId: null, name: 'x', rule: '' }))).toBe(GONE_FOLDER)
      expect(await why(s.docs.removeFolder(boss, mine.id))).toBe(GONE_FOLDER)
      expect(await why(s.docs.search(boss, 'segredo', mine.id))).toBe(GONE_FOLDER)
      expect(await s.docs.search(boss, 'segredo')).toEqual([])
      expect(await s.docs.file(boss, secret.id)).toBeUndefined()
    }
    // A team folder without its own access is the owner's and the admins' alone.
    expect((await s.docs.tree(ana)).folders.some((f) => f.id === team.id)).toBe(false)
    expect(await why(s.docs.add(ana, { folderId: team.id, name: 'a.txt', data: b64('x') }))).toBe(GONE_FOLDER)
    // A personal folder is never shared: not by its person, not inside it, and the database holds it too.
    expect(await why(s.docs.saveFolder(ana, { id: mine.id, parentId: null, name: mine.name, rule: '', access: people({}, 'view') }))).toBe(NOT_SHARED)
    expect(await why(sql.query('INSERT INTO document_folder_access (folder_id, person_id, level, granted_at) VALUES ($1, $2, $3, 1)', [mine.id, FIXTURE.owner, 'view']))).not.toBe('ok')
    expect(await why(sql.query('UPDATE documents SET team = true WHERE id = $1', [secret.id]))).not.toBe('ok')
  })

  it('gives access per person or to everyone, inherited by the folders under it until one says its own', async () => {
    const s = await server()
    const [ana, bia, caio] = [await newcomer(s, 'Ana'), await newcomer(s, 'Bia'), await newcomer(s, 'Caio')]
    const top = await root_(s, 'Projetos ficticios', people({ [ana]: 'view', [bia]: 'edit' }))
    expect(top.access).toEqual(people({ [ana]: 'view', [bia]: 'edit' }))
    const inside = (await s.docs.saveFolder(bia, { parentId: top.id, name: 'Inherited', rule: '' })).value
    expect(inside.access).toBeNull()
    const doc = await s.docs.add(bia, { folderId: inside.id, name: 'plano.md', data: b64('# Plano fictício\n\nOrçamento de março') })
    expect(doc).toMatchObject({ createdBy: `person:${bia}`, updatedBy: `person:${bia}` })

    const ofAna = await s.docs.tree(ana)
    expect(ofAna.can).toMatchObject({ [top.id]: 'view', [inside.id]: 'view' })
    expect(ofAna.docs.map((d) => d.id)).toContain(doc.id)
    expect(await s.docs.text(ana, doc.id)).toEqual({ text: '# Plano fictício\n\nOrçamento de março' })
    expect((await s.docs.file(ana, doc.id))?.data.toString()).toContain('Plano')
    expect((await s.docs.search(ana, 'orçamento')).map((h) => h.doc.id)).toEqual([doc.id])
    expect(await why(s.docs.add(ana, { folderId: inside.id, name: 'b.txt', data: b64('x') }))).toBe(NOT_ALLOWED)
    expect(await why(s.docs.rename(ana, doc.id, 'meu.md'))).toBe(NOT_ALLOWED)
    expect(await why(s.docs.trash(ana, doc.id))).toBe(NOT_ALLOWED)
    expect((await s.docs.tree(caio)).folders.some((f) => f.id === top.id || f.id === inside.id)).toBe(false)

    // A folder that says its own access narrows what it inherited: Ana no longer sees it, Caio sees it alone at the top.
    const closed = (await s.docs.saveFolder(FIXTURE.owner, { parentId: top.id, name: 'Restrita', rule: '', access: people({ [caio]: 'edit' }) })).value
    const hidden = await s.docs.add(caio, { folderId: closed.id, name: 'salarios.csv', data: b64('nome,valor\nFicticio,1') })
    const nowAna = await s.docs.tree(ana)
    expect(nowAna.folders.some((f) => f.id === closed.id)).toBe(false)
    expect(nowAna.docs.some((d) => d.id === hidden.id)).toBe(false)
    expect(await why(s.docs.text(ana, hidden.id))).toBe(GONE_DOC)
    expect(await s.docs.file(ana, hidden.id)).toBeUndefined()
    // Both files match, with and without the accent. Each reader gets only their own hit.
    expect((await s.docs.search(ana, 'ficticio')).map(h => h.doc.id)).toEqual([doc.id])
    expect((await s.docs.search(caio, 'fictício')).map(h => h.doc.id)).toEqual([hidden.id])
    expect(await s.docs.search(ana, 'Ficticio,1')).toEqual([])
    expect(await why(s.docs.search(ana, 'x', closed.id))).toBe(GONE_FOLDER)
    const nowCaio = await s.docs.tree(caio)
    expect(nowCaio.folders.map((f) => [f.id, f.parentId])).toContainEqual([closed.id, null])
    expect(names(nowCaio)).not.toContain('Projetos ficticios')
    const edit = { id: closed.id, name: closed.name, rule: 'Updated', parentId: null }
    for (const changed of [true, false]) {
      const saved = await s.docs.saveFolder(caio, edit)
      expect(saved.changed).toBe(changed)
      expect(saved.value.parentId).toBeNull()
      expect(JSON.stringify(saved.value)).not.toContain(top.id)
    }
    expect((await s.docs.tree(FIXTURE.owner)).folders.find((f) => f.id === closed.id)?.parentId).toBe(top.id)
    // Caio's search over everything he sees never reaches the folder above.
    expect((await s.docs.search(caio, 'plano')).length).toBe(0)
    // Everyone, then back to following the folder above.
    await s.docs.saveFolder(FIXTURE.owner, { id: top.id, parentId: null, name: top.name, rule: '', access: people({}, 'view') })
    expect((await s.docs.tree(caio)).can[top.id]).toBe('view')
    await s.docs.saveFolder(FIXTURE.owner, { id: closed.id, parentId: top.id, name: closed.name, rule: '', access: null })
    expect((await s.docs.tree(caio)).can[closed.id]).toBe('view')
    expect(await why(s.docs.add(caio, { folderId: closed.id, name: 'c.txt', data: b64('x') }))).toBe(NOT_ALLOWED)
    expect((await sql.query('SELECT count(*)::int AS n FROM document_folder_access WHERE folder_id = $1', [closed.id])).rows[0].n).toBe(0)
  })

  it('reserves sharing for owners and admins, including direct requests by an editor', async () => {
    const s = await server()
    const [ana, bia, caio, dani] = [await newcomer(s, 'Ana'), await newcomer(s, 'Bia'), await newcomer(s, 'Caio'), await newcomer(s, 'Dani')]
    const top = await root_(s, 'Vendas ficticias', people({ [ana]: 'edit', [dani]: 'view' }))
    const save = (who: string, access: FolderAccess | null) => s.docs.saveFolder(who, { id: top.id, parentId: null, name: top.name, rule: '', access })

    // An editor can change content, but cannot grant, promote, revoke or make a folder public.
    const initial = { [ana]: 'edit', [dani]: 'view' } as const
    expect((await save(ana, people(initial))).changed).toBe(false)
    for (const next of [people({ ...initial, [bia]: 'edit' }), people({ ...initial, [dani]: 'edit' }),
      people({ [ana]: 'edit' }), { ...people(initial), everyone: 'view' as const }, null]) {
      expect(await why(save(ana, next))).toBe(ONLY_ADMIN)
    }
    expect((await s.docs.tree(bia)).can[top.id]).toBeUndefined()
    expect((await s.docs.tree(dani)).can[top.id]).toBe('view')
    await save(FIXTURE.owner, people({ ...initial, [bia]: 'edit' }))
    expect((await s.docs.tree(bia)).can[top.id]).toBe('edit')
    await save(FIXTURE.owner, people(initial))
    expect((await s.docs.tree(bia)).can[top.id]).toBeUndefined()
    // A folder that follows the one above takes nothing passed on: that is the owner's or an admin's to decide.
    const sub = (await s.docs.saveFolder(ana, { parentId: top.id, name: 'Sub', rule: '' })).value
    expect(await why(s.docs.saveFolder(ana, { id: sub.id, parentId: top.id, name: 'Sub', rule: '', access: people({ [caio]: 'view' }) }))).toBe(ONLY_ADMIN)
    expect(await why(s.docs.saveFolder(ana, { parentId: top.id, name: 'Outra', rule: '', access: people({ [caio]: 'view' }) }))).toBe(ONLY_ADMIN)
    // Moving a team folder changes who sees what is in it: an owner's or an admin's.
    const other = await root_(s, 'Outro topo ficticio', people({ [ana]: 'edit' }))
    expect(await why(s.docs.saveFolder(ana, { id: sub.id, parentId: other.id, name: 'Sub', rule: '' }))).toBe(ONLY_ADMIN)
  })

  it('gives the same refusals for a missing document and one whose access was revoked', async () => {
    const s = await server()
    const { owner, member } = FIXTURE
    const mine = personal(await s.docs.tree(member), member)
    const top = await root_(s, 'Notas restritas', people({ [member]: 'edit' }))
    const first = await s.docs.add(owner, { folderId: top.id, name: 'notas.txt', data: b64('Primeira') })
    const file = { folderId: top.id, name: first.name }
    const doc = await s.docs.addVersion(owner, { ...file, id: first.id, expectedVersion: first.version, data: b64('Segunda') })
    expect(await s.docs.text(member, doc.id, 1)).toEqual({ text: 'Primeira' })
    await s.docs.saveFolder(owner, { id: top.id, parentId: null, name: top.name, rule: '', access: people({}) })
    const history = await s.docs.history(owner, doc.id)
    const missing = '00000000-0000-4000-8000-000000000000'
    const version = doc.version
    s.told.length = 0
    for (const id of [doc.id, missing]) {
      expect(await why(s.docs.text(member, id))).toBe(GONE_DOC)
      expect(await why(s.docs.text(member, id, 1))).toBe(GONE_DOC)
      expect(await s.docs.file(member, id)).toBeUndefined()
      expect(await s.docs.file(member, id, 1)).toBeUndefined()
      expect(await why(s.docs.history(member, id))).toBe(GONE_DOC)
      expect(await why(s.docs.rename(member, id, 'novo.txt'))).toBe(GONE_DOC)
      expect(await why(s.docs.move(member, id, mine.id))).toBe(GONE_DOC)
      expect(await why(s.docs.addVersion(member, { ...file, id, expectedVersion: version, data: b64('Terceira') }))).toBe(GONE_DOC)
      expect(await why(s.docs.restoreVersion(member, { id, n: 1, folderId: top.id, expectedVersion: version }))).toBe(GONE_DOC)
      expect(await why(s.docs.decide(member, { id, ok: true, version }))).toBe(GONE_DOC)
      expect(await why(s.docs.makeOfficial(member, { id, version }))).toBe(GONE_DOC)
      expect(await why(s.docs.toWiki(member, { id, version }))).toBe(GONE_DOC)
      expect(await why(s.docs.trash(member, id))).toBe(GONE_DOC)
    }
    expect(s.told).toEqual([])
    expect((await s.docs.tree(owner)).docs.find((d) => d.id === doc.id)).toEqual(doc)
    expect(await s.docs.history(owner, doc.id)).toEqual(history)

    await s.docs.trash(owner, doc.id)
    s.told.length = 0
    for (const id of [doc.id, missing]) {
      expect(await why(s.docs.restore(member, id))).toBe(GONE_DOC)
      expect(await why(s.docs.purge(member, id))).toBe(GONE_DOC)
    }
    expect(s.told).toEqual([])
    expect((await s.docs.restore(owner, doc.id)).changed).toBe(true)
    expect(await s.docs.text(owner, doc.id)).toEqual({ text: 'Segunda' })
  })

  it('takes access back from the commit on, and tells whoever lost it, with an event that names nothing', async () => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const base = { people: new PostgresPeople(pool), admin: new PostgresAdministration(pool) }
    const [ana, bia, caio] = [await newcomer(base, 'Ana'), await newcomer(base, 'Bia'), await newcomer(base, 'Caio')]
    const methods = new Map<Method, PostgresMethod>()
    const told: { event: CoreEvent; to: string | undefined; sees: boolean }[] = []
    let pending: Promise<void>[] = []
    let folderId = ''
    serveDocuments(
      {
        register: (method, answer) => void methods.set(method, answer),
        // What the database shows from outside the transaction when the pages are told.
        tell: (event, to) =>
          void pending.push(
            sql.query('SELECT count(*)::int AS n FROM document_folder_access WHERE folder_id = $1 AND person_id = $2', [folderId, to]).then((r) => void told.push({ event, to, sees: r.rows[0].n > 0 }))
          )
      },
      pool,
      { extract: async () => '' }
    )
    const call = (who: string, role: Role, method: Method, params?: unknown) => methods.get(method)!({ person: { id: who, name: '', role, about: '' }, params, now: 77 })
    const settle = async (): Promise<void> => {
      await Promise.all(pending)
      pending = []
    }
    const top = (await call(FIXTURE.owner, 'owner', 'docFolderSave', { parentId: null, name: 'Juridico ficticio', rule: '', access: people({ [ana]: 'view', [bia]: 'edit' }) })) as DocFolder
    folderId = top.id
    await settle()
    // The owner, the admins and the people named; never Caio, who sees none of it.
    const heard = (): string[] => told.map((t) => t.to!)
    expect(heard()).toEqual(expect.arrayContaining([FIXTURE.owner, ana, bia]))
    expect(heard()).not.toContain(caio)
    expect(told.every((t) => JSON.stringify(t.event) === '{"type":"docs"}')).toBe(true)

    told.length = 0
    const doc = (await call(bia, 'member', 'docAdd', { folderId: top.id, name: 'contrato.txt', data: b64('Contrato fictício') })) as { id: string }
    await settle()
    expect(heard()).toEqual(expect.arrayContaining([FIXTURE.owner, ana, bia]))
    expect(heard()).not.toContain(caio)

    // Something only Ana sees tells Ana alone.
    told.length = 0
    const mine = ((await call(ana, 'member', 'docs')) as DocsTree).folders.find((f) => f.privateTo === ana)!
    await call(ana, 'member', 'docAdd', { folderId: mine.id, name: 'so-meu.txt', data: b64('Só meu') })
    await settle()
    expect(heard()).toEqual([ana])

    told.length = 0
    await call(FIXTURE.owner, 'owner', 'docFolderSave', { id: top.id, parentId: null, name: top.name, rule: '', access: people({ [bia]: 'edit' }) })
    await settle()
    // Ana, who lost it, is told too, once her access is gone for anyone reading.
    expect(told.find((t) => t.to === ana)).toEqual({ event: { type: 'docs' }, to: ana, sees: false })
    expect(heard()).not.toContain(caio)
    expect(await why(call(ana, 'member', 'docText', { id: doc.id }))).toBe(GONE_DOC)

    // A refusal and a write that changes nothing tell no one.
    told.length = 0
    expect(await why(call(ana, 'member', 'docFolderSave', { id: top.id, parentId: null, name: 'x', rule: '' }))).toBe(GONE_FOLDER)
    await call(bia, 'member', 'docFolderSave', { id: top.id, parentId: null, name: top.name, rule: '' })
    await settle()
    expect(told).toEqual([])
  })

  it('refuses agents that write and sectors rather than keeping them as if they held', async () => {
    const s = await server()
    const top = await root_(s, 'Sem agentes ficticios')
    for (const access of [
      { ...noAccess(), allAgents: 'write' as const },
      { ...noAccess(), agents: { 'agent-summary': 'write' as const } },
      { ...noAccess(), sectors: { 'agent-summary': 'read' as const } }
    ]) {
      expect(await why(s.docs.saveFolder(FIXTURE.owner, { id: top.id, parentId: null, name: top.name, rule: '', access }))).toBe(UNSUPPORTED)
      expect(await why(s.docs.saveFolder(FIXTURE.owner, { parentId: null, name: 'Nova', rule: '', access }))).toBe(UNSUPPORTED)
    }
    const row = (await sql.query('SELECT own_access, everyone, all_agents FROM document_folders WHERE id = $1', [top.id])).rows[0]
    expect(row).toEqual({ own_access: false, everyone: null, all_agents: null })
    expect((await sql.query('SELECT count(*)::int AS n FROM document_folder_agent_access WHERE folder_id = $1', [top.id])).rows[0].n).toBe(0)
    expect((await s.docs.tree(FIXTURE.owner)).folders.filter((f) => f.needsApproval)).toEqual([])
  })

  it('gives a personal file to the team only when its person moves it, keeping what came before theirs', async () => {
    const s = await server()
    const [ana, bia] = [await newcomer(s, 'Ana'), await newcomer(s, 'Bia')]
    const top = await root_(s, 'Compartilhada ficticia', people({ [ana]: 'edit', [bia]: 'view' }))
    const mine = personal(await s.docs.tree(ana), ana)
    const sub = (await s.docs.saveFolder(ana, { parentId: mine.id, name: 'Rascunhos secretos', rule: '' })).value
    const doc = await s.docs.add(ana, { folderId: sub.id, name: 'proposta.txt', data: b64('Proposta fictícia') }, 1)
    await s.docs.rename(ana, doc.id, 'proposta final.txt', 2)
    // Renaming, trashing and restoring never take it anywhere.
    await s.docs.trash(ana, doc.id, 3)
    await s.docs.restore(ana, doc.id, 4)
    expect((await sql.query('SELECT owner, team FROM documents WHERE id = $1', [doc.id])).rows[0]).toEqual({ owner: ana, team: false })
    expect((await s.docs.tree(bia)).docs.some((d) => d.id === doc.id)).toBe(false)

    // A folder never changes hands: neither a personal one into the team's nor the other way round.
    expect(await why(s.docs.saveFolder(ana, { id: sub.id, parentId: top.id, name: sub.name, rule: '' }))).toBe(NOT_ALLOWED)
    const teamSub = (await s.docs.saveFolder(ana, { parentId: top.id, name: 'Equipe', rule: '' })).value
    expect(await why(s.docs.saveFolder(FIXTURE.owner, { id: teamSub.id, parentId: mine.id, name: 'Equipe', rule: '' }))).toBe(GONE_FOLDER)

    const moved = (await s.docs.move(ana, doc.id, top.id, undefined, 5)).value
    expect(moved.folderId).toBe(top.id)
    expect((await sql.query('SELECT owner, team FROM documents WHERE id = $1', [doc.id])).rows[0]).toEqual({ owner: null, team: true })
    const forBia = await s.docs.history(bia, doc.id)
    expect(forBia.events.map((e) => [e.action, e.detail])).toEqual([['moved', 'Compartilhada ficticia']])
    expect(JSON.stringify(forBia)).not.toContain('Rascunhos')
    expect(JSON.stringify(forBia)).not.toContain('proposta final')
    expect((await s.docs.history(ana, doc.id)).events.map((e) => e.action)).toEqual(['created', 'renamed', 'trashed', 'restored', 'moved'])

    // Back to a personal folder only when no one else still here sees it where it is.
    expect(await why(s.docs.move(ana, doc.id, mine.id))).toBe('Other people see this document, so it does not go to a personal folder. First the owner or an admin makes its folder yours alone.')
    // Only an owner or an admin deletes the team's for good.
    await s.docs.trash(ana, doc.id)
    expect(await why(s.docs.purge(ana, doc.id))).toBe(ONLY_ADMIN)
    await s.docs.purge(FIXTURE.owner, doc.id)
    expect((await sql.query('SELECT count(*)::int AS n FROM documents WHERE id = $1', [doc.id])).rows[0].n).toBe(0)
  })

  it('lets the owner take a team file into a personal folder only as its sole reader, never the folder itself', async () => {
    // Use the second installation so admins added in other cases cannot see this team folder.
    const s = await server({}, loadProof(root)[1]!)
    const { owner, member } = FIXTURE
    const mine = personal(await s.docs.tree(owner), owner)
    const top = await root_(s, 'Minutas ficticias', people({ [member]: 'view' }))
    const doc = await s.docs.add(owner, { folderId: top.id, name: 'minuta.txt', data: b64('Minuta fictícia') })
    const folder = { id: top.id, name: top.name, rule: '' }
    s.told.length = 0
    expect(await why(s.docs.saveFolder(owner, { ...folder, parentId: mine.id }))).toBe(NOT_ALLOWED)
    expect(await why(s.docs.move(owner, doc.id, mine.id))).toBe('Other people see this document, so it does not go to a personal folder. First the owner or an admin makes its folder yours alone.')
    expect(s.told).toEqual([])
    expect((await s.docs.tree(member)).docs.find((d) => d.id === doc.id)).toEqual(doc)
    expect(await s.docs.text(member, doc.id)).toEqual({ text: 'Minuta fictícia' })

    await s.docs.saveFolder(owner, { ...folder, parentId: null, access: people({}) })
    s.told.length = 0
    expect(await why(s.docs.saveFolder(owner, { ...folder, parentId: mine.id }))).toBe(NOT_ALLOWED)
    const moved = await s.docs.move(owner, doc.id, mine.id, undefined, Date.now(), { version: doc.version })
    expect(moved.value).toMatchObject({ id: doc.id, folderId: mine.id, version: doc.version, hash: doc.hash })
    expect(s.told).toEqual([[owner]])
    expect((await s.pool.query('SELECT owner, team FROM documents WHERE id = $1', [doc.id])).rows[0]).toEqual({ owner, team: false })
    expect(await s.docs.text(owner, doc.id)).toEqual({ text: 'Minuta fictícia' })
    expect((await s.docs.history(owner, doc.id)).events.map((e) => e.action)).toEqual(['created', 'moved'])

    // Restoring access to the original folder does not return the file or disclose its private move.
    await s.docs.saveFolder(owner, { ...folder, parentId: null, access: people({ [member]: 'view' }) })
    expect((await s.docs.tree(member)).docs.map(d => d.id)).not.toContain(doc.id)
    expect(await why(s.docs.text(member, doc.id))).toBe(GONE_DOC)
    expect(await why(s.docs.history(member, doc.id))).toBe(GONE_DOC)
    await s.docs.move(owner, doc.id, top.id)
    expect((await s.docs.history(member, doc.id)).events.map((e) => [e.action, e.detail])).toEqual([['created', ''], ['moved', top.name]])
  })

  it('names a folder in a file’s history only to whoever sees it now', async () => {
    const s = await server()
    const [ana, bia] = [await newcomer(s, 'Ana'), await newcomer(s, 'Bia')]
    const open = await root_(s, 'Aberta ficticia', people({ [ana]: 'edit', [bia]: 'view' }))
    const closed = await root_(s, 'Diretoria ficticia', people({ [ana]: 'edit' }))
    const doc = await s.docs.add(ana, { folderId: closed.id, name: 'ata.txt', data: b64('Ata fictícia') })
    await s.docs.move(ana, doc.id, open.id)
    expect((await s.docs.history(ana, doc.id)).events.map((e) => e.detail)).toEqual(['', 'Aberta ficticia'])
    await s.docs.move(ana, doc.id, closed.id)
    await s.docs.move(ana, doc.id, open.id)
    const seen = await s.docs.history(bia, doc.id)
    expect(seen.events.map((e) => [e.action, e.detail])).toEqual([
      ['created', ''],
      ['moved', 'Aberta ficticia'],
      ['moved', ''],
      ['moved', 'Aberta ficticia']
    ])
    expect(JSON.stringify(seen)).not.toContain('Diretoria')
  })

  it('takes writes in turns: the team’s limits hold, and an upload never lands after the access that allowed it is gone', async () => {
    // The team's files of the tests before this one count too.
    const held = async (): Promise<number> => (await sql.query('SELECT count(*)::int AS n FROM documents WHERE team')).rows[0].n
    const s = await server({ limits: { teamFiles: (await held()) + 4 } })
    const ana = await newcomer(s, 'Ana')
    const top = await root_(s, 'Limite ficticio', people({ [ana]: 'edit' }))
    const before = await held()
    const outs = await Promise.all(Array.from({ length: 9 }, (_, i) => why(s.docs.add(ana, { folderId: top.id, name: 'mesmo.txt', data: b64(`cópia ${i}`) }))))
    expect(outs.filter((o) => o === 'ok')).toHaveLength(4)
    expect(await held()).toBe(before + 4)
    expect(new Set((await s.docs.tree(ana)).docs.filter((d) => d.folderId === top.id).map((d) => d.name.toLowerCase())).size).toBe(4)

    const s2 = await server()
    const bia = await newcomer(s2, 'Bia')
    const room = (await s2.docs.saveFolder(FIXTURE.owner, { parentId: null, name: 'Corrida ficticia', rule: '', access: people({ [bia]: 'edit' }) })).value
    const revoke = s2.docs.saveFolder(FIXTURE.owner, { id: room.id, parentId: null, name: room.name, rule: '', access: people({}) })
    const uploads = Array.from({ length: 6 }, (_, i) => s2.docs.add(bia, { folderId: room.id, name: `f${i}.txt`, data: b64(`arquivo ${i}`) }))
    const results = await Promise.allSettled([revoke, ...uploads])
    expect(results[0]!.status).toBe('fulfilled')
    for (const r of results.slice(1)) if (r.status === 'rejected') expect((r.reason as Error).message).toBe(GONE_FOLDER)
    // Every file that landed was in before the access went, by the order the database kept.
    const rows = (await sql.query(`SELECT xmin::text::bigint AS tx FROM documents WHERE folder_id = $1`, [room.id])).rows
    const revoked = (await sql.query(`SELECT xmin::text::bigint AS tx FROM document_folders WHERE id = $1`, [room.id])).rows[0].tx
    for (const r of rows) expect(Number(r.tx)).toBeLessThan(Number(revoked))
    expect((await s2.docs.tree(bia)).folders.some((f) => f.id === room.id)).toBe(false)

    // Two team folders made at once with the same name still get two names.
    const both = await Promise.all([root_(s2, 'Gêmea ficticia'), root_(s2, 'gêmea FICTICIA')])
    expect(new Set(both.map((f) => f.name.toLowerCase())).size).toBe(2)
  })

  it('refuses someone removed from the commit on, team folders included', async () => {
    const s = await server()
    const ana = await newcomer(s, 'Ana')
    const top = await root_(s, 'Saida ficticia', people({ [ana]: 'edit' }))
    const doc = await s.docs.add(ana, { folderId: top.id, name: 'fica.txt', data: b64('Fica com o time') })
    await s.admin.removePerson(FIXTURE.owner, ana)
    expect(await s.docs.file(ana, doc.id)).toBeUndefined()
    expect(await why(s.docs.tree(ana))).toBe(NOT_ALLOWED)
    expect(await why(s.docs.add(ana, { folderId: top.id, name: 'b.txt', data: b64('x') }))).toBe(NOT_ALLOWED)
    // The team keeps the file, and the access names no one who left.
    expect((await s.docs.tree(FIXTURE.owner)).docs.some((d) => d.id === doc.id)).toBe(true)
    expect((await s.docs.tree(FIXTURE.owner)).folders.find((f) => f.id === top.id)?.access).toEqual(people({}))
  })
})
