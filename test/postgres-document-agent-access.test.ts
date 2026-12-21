// Agents that read a team folder in Documentos on PostgreSQL (0028_document_agent_access.sql, documents.ts,
// document-access.ts, docs/adr/0006-leitura-pelos-agentes.md): an owner or an admin lets one agent or every agent read a
// team folder, and the folders under it follow until one says its own; nothing is opened by default; an agent that
// writes, a sector and any grant on a personal folder are refused, by the application and by the database; an editor
// changes no agent's grant, and nobody widens or drops one by leaving it out of a request; a grant of an agent the actor
// doesn't see (set aside, or out of what their access shows) is neither shown to them nor lost by their save; the world
// the server reads (loadWorld) holds the real grants for the shared rule; and the documents' lock taken shared waits for
// a write. Made-up people, agents and folders. These tests start real PostgreSQL servers in Docker, so they run only
// with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { presentPerson } from '../src/core/postgres/agents'
import { loadWorld, type World } from '../src/core/postgres/document-access'
import { DOCS_LOCK, PostgresDocuments, shareDocsLock } from '../src/core/postgres/documents'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { agentMayFor } from '../src/shared/doc-access'
import { noAccess, type DocFolder, type DocLevel, type DocsTree } from '../src/shared/docs'
import { setLang } from '../src/shared/lang'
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
const ONLY_ADMIN = 'Only the owner or an admin can do that.'
const UNSUPPORTED = "This isn't available on this server yet."
const NOT_SHARED = 'A personal folder cannot be shared.'

describe.skipIf(!PROOF)('agents that read team folders in Documentos on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool // with the migration credentials: looking from outside the application
  const pools: Pool[] = []

  const server = async () => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const told: string[][] = []
    const docs = new PostgresDocuments(pool, { told: (ids) => void told.push([...ids].sort()) })
    return { pool, docs, told, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool) }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server, name: string, role: Exclude<Role, 'owner'> = 'member'): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role })
    const out = await s.people.join(code, `${name} ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const agent = async (name: string, archived: number | null = null): Promise<string> => {
    const id = `${name}-${++n}`
    await sql.query('INSERT INTO agents (id, name, handle, created_at, updated_at, archived_at) VALUES ($1, $1, $1, 1, 1, $2)', [id, archived])
    return id
  }
  const access = (o: { everyone?: DocLevel; people?: Record<string, DocLevel>; agents?: Record<string, string>; allAgents?: string | null }): Record<string, unknown> => ({ people: {}, ...o })
  const top = async (s: Server, name: string, a: Record<string, unknown> | null): Promise<DocFolder> => (await s.docs.saveFolder(FIXTURE.owner, { parentId: null, name, rule: '', access: a })).value
  const save = (s: Server, who: string, f: DocFolder, a: object | null | undefined) =>
    s.docs.saveFolder(who, { id: f.id, parentId: f.parentId, name: f.name, rule: f.rule, ...(a !== undefined ? { access: a } : {}) })
  const stored = async (folderId: string): Promise<{ allAgents: string | null; agents: Record<string, string> }> => {
    const [row] = (await sql.query<{ all_agents: string | null }>('SELECT all_agents FROM document_folders WHERE id = $1', [folderId])).rows
    const grants = (await sql.query<{ agent_id: string; level: string }>('SELECT agent_id, level FROM document_folder_agent_access WHERE folder_id = $1', [folderId])).rows
    return { allAgents: row!.all_agents, agents: Object.fromEntries(grants.map((g) => [g.agent_id, g.level])) }
  }
  // The world the server reads for a person, in a transaction of its own, as an agent's reply would.
  const worldOf = async (s: Server, personId: string): Promise<World> => {
    const c = await s.pool.connect()
    try {
      await c.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
      return await loadWorld(c, (await presentPerson(c, personId))!)
    } finally {
      await c.query('ROLLBACK').catch(() => undefined)
      c.release()
    }
  }
  const folderIn = (t: DocsTree, id: string): DocFolder => t.folders.find((f) => f.id === id)!

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-agent-docs-')), 'proof')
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

  it('lets an owner or an admin open a team folder to one agent or to every agent, followed below, none by default', async () => {
    const s = await server()
    const [adm, ana] = [await newcomer(s, 'Adm', 'admin'), await newcomer(s, 'Ana')]
    const [fin, jur] = [await agent('financeiro'), await agent('juridico')]
    const closed = await top(s, 'Sem agentes ficticios', access({ everyone: 'view' }))
    expect(await stored(closed.id)).toEqual({ allAgents: null, agents: {} })
    const reads = (w: World, who: string, folder: string, requester: Parameters<typeof agentMayFor>[2] = null): boolean => agentMayFor({ id: who }, [], requester, w.folders, folder, 'read')
    expect(reads(await worldOf(s, FIXTURE.owner), fin, closed.id)).toBe(false)

    const shared = (await s.docs.saveFolder(adm, { parentId: null, name: 'Contratos ficticios', rule: '', access: access({ everyone: 'view', agents: { [fin]: 'read' } }) })).value
    expect(shared.access).toEqual({ ...noAccess(), everyone: 'view', agents: { [fin]: 'read' } })
    expect((await sql.query('SELECT granted_by FROM document_folder_agent_access WHERE folder_id = $1', [shared.id])).rows).toEqual([{ granted_by: adm }])
    const sub = (await s.docs.saveFolder(adm, { parentId: shared.id, name: 'Assinados', rule: '' })).value
    const own = (await s.docs.saveFolder(adm, { parentId: shared.id, name: 'Rascunhos', rule: '', access: access({ everyone: 'view' }) })).value
    const w = await worldOf(s, ana)
    expect(reads(w, fin, shared.id)).toBe(true)
    expect(reads(w, fin, sub.id)).toBe(true)
    expect(reads(w, fin, own.id)).toBe(false)
    expect(reads(w, jur, shared.id)).toBe(false)
    expect(reads(w, fin, shared.id, { id: ana, role: 'member' })).toBe(true)
    expect(agentMayFor({ id: fin }, [], null, w.folders, shared.id, 'write')).toBe(false)

    await save(s, adm, shared, access({ everyone: 'view', agents: { [fin]: 'read' }, allAgents: 'read' }))
    expect(await stored(shared.id)).toEqual({ allAgents: 'read', agents: { [fin]: 'read' } })
    expect(reads(await worldOf(s, ana), jur, sub.id)).toBe(true)
    // Following the folder above again takes every agent's grant away with the rest.
    await save(s, adm, shared, null)
    expect(await stored(shared.id)).toEqual({ allAgents: null, agents: {} })
    expect(reads(await worldOf(s, FIXTURE.owner), fin, shared.id)).toBe(false)
  })

  it('refuses an agent that writes, a sector and any grant on a personal folder, in the application and the database', async () => {
    const s = await server()
    const ana = await newcomer(s, 'Ana')
    const fin = await agent('financeiro')
    const f = await top(s, 'Apenas leitura ficticia', access({ everyone: 'view' }))
    for (const a of [access({ agents: { [fin]: 'write' } }), access({ allAgents: 'write' }), { ...access({}), sectors: { [fin]: 'read' } }]) {
      expect(await why(save(s, FIXTURE.owner, f, a))).toBe(UNSUPPORTED)
      expect(await why(s.docs.saveFolder(FIXTURE.owner, { parentId: null, name: 'Nova ficticia', rule: '', access: a }))).toBe(UNSUPPORTED)
    }
    expect(await stored(f.id)).toEqual({ allAgents: null, agents: {} })
    const mine = (await s.docs.tree(ana)).folders.find((x) => x.privateTo === ana && x.parentId === null)!
    for (const a of [access({ agents: { [fin]: 'read' } }), access({ allAgents: 'read' })]) expect(await why(save(s, ana, mine, a))).toBe(NOT_SHARED)
    const inside = (await s.docs.saveFolder(ana, { parentId: mine.id, name: 'Meus rascunhos', rule: '' })).value
    expect(await why(s.docs.saveFolder(ana, { parentId: mine.id, name: 'Outra', rule: '', access: access({ agents: { [fin]: 'read' } }) }))).toBe(NOT_SHARED)
    // The database holds it whatever the application sends.
    for (const [q, p] of [
      ['INSERT INTO document_folder_agent_access (folder_id, agent_id, level, granted_at) VALUES ($1, $2, $3, 1)', [mine.id, fin, 'read']],
      ['INSERT INTO document_folder_agent_access (folder_id, agent_id, level, granted_at) VALUES ($1, $2, $3, 1)', [inside.id, fin, 'read']],
      ['INSERT INTO document_folder_agent_access (folder_id, agent_id, level, granted_at) VALUES ($1, $2, $3, 1)', [f.id, fin, 'write']],
      ['UPDATE document_folders SET all_agents = $2 WHERE id = $1', [mine.id, 'read']],
      ['UPDATE document_folders SET all_agents = $2 WHERE id = $1', [f.id, 'write']],
      ['UPDATE document_folders SET own_access = false, everyone = null, all_agents = $2 WHERE id = $1', [f.id, 'read']]
    ] as [string, unknown[]][]) {
      expect(await why(sql.query(q, p))).not.toBe('ok')
    }
  })

  it('lets only an owner or an admin change which agents read, and an editor never drops one by leaving it out', async () => {
    const s = await server()
    const bia = await newcomer(s, 'Bia')
    const [fin, jur] = [await agent('financeiro'), await agent('juridico')]
    const f = await top(s, 'Vendas ficticias', access({ people: { [bia]: 'edit' }, agents: { [fin]: 'read' }, allAgents: 'read' }))
    const asShown = folderIn(await s.docs.tree(bia), f.id)
    expect(asShown.access).toEqual({ ...noAccess(), people: { [bia]: 'edit' }, agents: { [fin]: 'read' }, allAgents: 'read' })
    // Renaming with the access as shown, or with none, changes no grant.
    expect((await save(s, bia, { ...asShown, name: 'Vendas ficticias 2' }, asShown.access)).changed).toBe(true)
    expect((await save(s, bia, { ...asShown, name: 'Vendas ficticias 3' }, undefined)).changed).toBe(true)
    // Its people alone, with the agents left out: the same access, nothing to refuse.
    expect((await save(s, bia, { ...asShown, name: 'Vendas ficticias 3' }, access({ people: { [bia]: 'edit' } }))).changed).toBe(false)
    for (const a of [access({ people: { [bia]: 'edit' }, agents: { [fin]: 'read', [jur]: 'read' }, allAgents: 'read' }), access({ people: { [bia]: 'edit' }, agents: {}, allAgents: 'read' }), access({ people: { [bia]: 'edit' }, agents: { [fin]: 'read' }, allAgents: null })]) {
      expect(await why(save(s, bia, { ...asShown, name: 'Vendas ficticias 3' }, a))).toBe(ONLY_ADMIN)
    }
    expect(await stored(f.id)).toEqual({ allAgents: 'read', agents: { [fin]: 'read' } })
    // An owner changing only who of the people sees it keeps every agent's reading.
    await save(s, FIXTURE.owner, { ...asShown, name: 'Vendas ficticias 3' }, access({ everyone: 'view', people: {} }))
    expect(await stored(f.id)).toEqual({ allAgents: 'read', agents: { [fin]: 'read' } })
  })

  it('neither shows nor loses a grant of an agent the actor does not see', async () => {
    const s = await server()
    const lia = await newcomer(s, 'Lia')
    const [fin, jur, old] = [await agent('financeiro'), await agent('juridico'), await agent('antigo')]
    const f = await top(s, 'Diretoria ficticia', access({ everyone: 'view', agents: { [fin]: 'read', [jur]: 'read', [old]: 'read' } }))
    await sql.query('UPDATE agents SET archived_at = 2 WHERE id = $1', [old])
    // Lia sees only one agent: the folder names that one to her, and the world keeps them all.
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [lia, JSON.stringify({ mode: 'picked', sectors: [], agents: [fin], channels: [] })])
    const ofLia = folderIn(await s.docs.tree(lia), f.id)
    expect(ofLia.access?.agents).toEqual({ [fin]: 'read' })
    expect(JSON.stringify(await s.docs.tree(lia))).not.toContain(jur)
    expect(JSON.stringify(await s.docs.tree(lia))).not.toContain(old)
    expect(folderIn(await s.docs.tree(FIXTURE.owner), f.id).access?.agents).toEqual({ [fin]: 'read', [jur]: 'read' })
    expect((await worldOf(s, lia)).folders.find((x) => x.id === f.id)?.access?.agents).toEqual({ [fin]: 'read', [jur]: 'read' })

    // The owner takes every agent they see away: the one set aside keeps its row, and reads again once it is back.
    const saved = (await save(s, FIXTURE.owner, f, access({ everyone: 'view', agents: {} }))).value
    expect(saved.access?.agents).toEqual({})
    expect(await stored(f.id)).toEqual({ allAgents: null, agents: { [old]: 'read' } })
    await sql.query('UPDATE agents SET archived_at = NULL WHERE id = $1', [old])
    expect(folderIn(await s.docs.tree(FIXTURE.owner), f.id).access?.agents).toEqual({ [old]: 'read' })
    // An agent named that the actor doesn't see, or that doesn't exist, is not granted.
    await save(s, FIXTURE.owner, f, access({ everyone: 'view', agents: { [old]: 'read', 'agente-inexistente': 'read' } }))
    expect(await stored(f.id)).toEqual({ allAgents: null, agents: { [old]: 'read' } })
  })

  it('makes a reader that takes the documents lock shared wait for a write under way', async () => {
    const s = await server()
    const writer = await s.pool.connect()
    const reader = await s.pool.connect()
    try {
      await writer.query('BEGIN')
      await writer.query('SELECT pg_advisory_xact_lock($1, 0)', [DOCS_LOCK])
      await reader.query('BEGIN')
      await reader.query(`SET LOCAL lock_timeout = '300ms'`)
      expect(await why(shareDocsLock(reader))).toContain('lock timeout')
      await reader.query('ROLLBACK')
      await writer.query('COMMIT')
      await reader.query('BEGIN')
      await shareDocsLock(reader)
      // Two readers share it.
      await writer.query('BEGIN')
      await shareDocsLock(writer)
      await writer.query('COMMIT')
      await reader.query('COMMIT')
    } finally {
      await writer.query('ROLLBACK').catch(() => undefined)
      await reader.query('ROLLBACK').catch(() => undefined)
      writer.release()
      reader.release()
    }
  })
})
