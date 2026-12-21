// The team wiki on PostgreSQL (docs/postgres-wiki.md): one wiki per installation that every present person reads and
// writes, the owner, an admin, a member and a member who sees only some agents and channels alike; links, what links
// back and what has no page yet; a save made on an older copy refused; renames that carry the history; deletion and
// restoration; a person removed refused from the commit on; writes at the same moment taking turns; each
// installation apart; and every open page told only after the commit. Nothing reaches a model, a file or another
// app. These tests start real PostgreSQL servers in Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresWiki } from '../src/core/postgres/wiki'
import { WIKI_LIMITS } from '../src/core/postgres/wiki-rules'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveWiki } from '../src/server/postgres-wiki'
import { L, setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Person } from '../src/shared/types'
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
const CONFLICT = 'This page changed since it was opened. Reload it and make the change again.'
const NOT_ALLOWED = 'You may not do that.'

describe.skipIf(!PROOF)('the team wiki on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let sql: Pool // alpha with the migration credentials: looking from outside the application
  const pools: Pool[] = []

  const server = async (installation: ProofInstallation) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    return { pool, wiki: new PostgresWiki(pool), people: new PostgresPeople(pool), admin: new PostgresAdministration(pool) }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server, name = `Pessoa ${++n}`): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const versions = async (key: string) => (await sql.query('SELECT action, title, person_id FROM wiki_versions WHERE key = $1 ORDER BY id', [key])).rows

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-wiki-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('is one wiki every present person reads and writes, a member who sees only some channels included', async () => {
    const s = await server(alpha)
    const [ana, bia, caio] = [await newcomer(s, 'Ana Ficticia'), await newcomer(s, 'Bia Ficticia'), await newcomer(s, 'Caio Ficticio')]
    await s.admin.setBaseRole(FIXTURE.owner, caio, 'admin')
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [bia, { mode: 'picked', sectors: [], agents: [], channels: [] }])

    const marcos = (await s.wiki.save(ana, { title: 'Marcos Lima', kind: 'Pessoa', body: 'Cliente da reforma do apto 302.\n\nQuer começar em janeiro.' }, 1000)).value
    expect(marcos).toMatchObject({ title: 'Marcos Lima', kind: 'Pessoa', summary: 'Cliente da reforma do apto 302.', updatedBy: ana, updatedAt: 1000, links: [], missing: [], backlinks: [], file: '' })
    expect(marcos.meta).toMatchObject({ type: 'Pessoa' })
    expect(marcos.hash).toMatch(/^[0-9a-f]{16}$/)
    const reforma = (await s.wiki.save(bia, { title: 'Reforma do apto 302', kind: 'Projeto', body: 'De [[Marcos Lima]], com a [[Construtora Alpha]]. Orçamento aprovado: R$ 12.960. `[[não é link]]`' }, 2000)).value
    expect(reforma).toMatchObject({ links: ['Marcos Lima', 'Construtora Alpha'], missing: ['Construtora Alpha'], updatedBy: bia })
    await s.wiki.save(caio, { title: 'Viagem a Morretes', body: 'Trem pela Serra do Mar.' }, 3000)

    // Everyone reads the same pages, whatever role or reach.
    for (const who of [FIXTURE.owner, FIXTURE.member, ana, bia, caio]) {
      expect((await s.wiki.page(who, 'marcos lima'))?.backlinks, who).toEqual(['Reforma do apto 302'])
      expect((await s.wiki.overview(who)).pages.map((p) => p.title), who).toEqual(expect.arrayContaining(['Marcos Lima', 'Reforma do apto 302', 'Viagem a Morretes']))
    }
    const all = await s.wiki.overview(bia)
    expect(all).toMatchObject({ dir: '', pending: 0, findings: 0, server: true, sources: 0 })
    expect(all.kinds).toEqual(expect.arrayContaining(['Pessoa', 'Projeto', 'Other']))
    expect(all.kinds.at(-1)).toBe('Other')
    expect(all.graph.edges).toEqual(expect.arrayContaining([['Reforma do apto 302', 'Marcos Lima'], ['Reforma do apto 302', 'Construtora Alpha']]))
    expect(all.graph.nodes).toContainEqual({ title: 'Construtora Alpha', kind: '', links: 1, missing: true })
    expect(all.log[0]).toContain('**Caio Ficticio** created [[Viagem a Morretes]]')
    expect(all.recent[0]).toMatchObject({ title: 'Viagem a Morretes', by: caio, action: 'create' })
    expect(all.recent[0]).not.toHaveProperty('before')

    // Searched without accents or case, the words in a title first, each hit with its words marked.
    expect((await s.wiki.search(ana, 'orcamento')).map((h) => h.title)).toEqual(['Reforma do apto 302'])
    expect((await s.wiki.search(ana, 'ORÇAMENTO aprovado'))[0]!.snippet).toContain('**Orçamento** **aprovado**')
    expect((await s.wiki.search(bia, 'morretes'))[0]).toMatchObject({ title: 'Viagem a Morretes', kind: 'Other' })
    expect(await s.wiki.search(ana, 'nada disso')).toEqual([])
    expect((await s.wiki.search(ana, 'morretes pizza')).map((h) => h.title)).toEqual(['Viagem a Morretes']) // any word, when none has them all
    expect(await s.wiki.search(ana, '100%')).toEqual([])
    expect(await s.wiki.page(ana, 'Ninguém')).toBeNull()
  })

  it('refuses a save made on an older copy, or on a page deleted since, and writes nothing then', async () => {
    const s = await server(alpha)
    const ana = await newcomer(s, 'Ana Conflito')
    const bia = await newcomer(s, 'Bia Conflito')
    const v1 = (await s.wiki.save(ana, { title: 'Contrato', body: 'v1' })).value
    const v2 = (await s.wiki.save(bia, { title: 'Contrato', body: 'v2', expectedHash: v1.hash })).value
    expect(await why(s.wiki.save(ana, { title: 'Contrato', body: 'v3', expectedHash: v1.hash }))).toBe(CONFLICT)
    expect((await s.wiki.page(ana, 'Contrato'))!.body).toBe('v2\n')
    expect(await why(s.wiki.remove(ana, 'Contrato', 100, v1.hash))).toBe(CONFLICT)
    const oldest = (await s.wiki.history(ana, 'Contrato')).at(-1)!
    expect(await why(s.wiki.restore(ana, oldest.id, 101, v1.hash))).toBe(CONFLICT)
    // Saving the same text changes nothing: no version, nothing to tell.
    const same = await s.wiki.save(ana, { title: 'Contrato', body: 'v2', expectedHash: v2.hash })
    expect(same.changed).toBe(false)
    expect((await versions('contrato')).map((v) => v.action)).toEqual(['create', 'edit'])
    await s.wiki.remove(bia, 'Contrato')
    expect(await why(s.wiki.save(ana, { title: 'Contrato', body: 'v4', expectedHash: v2.hash }))).toBe(CONFLICT)
    expect(await s.wiki.page(ana, 'Contrato')).toBeNull()
    // A blind save in another spelling of a page that is there is not an overwrite of it.
    await s.wiki.save(ana, { title: 'Fornecedor', body: 'x' })
    expect(await why(s.wiki.save(bia, { title: 'fornecedor', body: 'y' }))).toBe('There\'s already a page called "Fornecedor".')
    expect((await s.wiki.page(bia, 'Fornecedor'))!.body).toBe('x\n')
  })

  it('renames a page with its history, deletes it, and puts it back from that history', async () => {
    const s = await server(alpha)
    const ana = await newcomer(s, 'Ana Historia')
    const p = (await s.wiki.save(ana, { title: 'Marta', kind: 'Pessoa', body: 'Cliente.' })).value
    await s.wiki.save(ana, { title: 'Outra Pessoa', body: 'x' })
    expect(await why(s.wiki.save(ana, { title: 'Outra Pessoa', body: 'Cliente.', rename: 'Marta', expectedHash: p.hash }))).toBe('There\'s already a page called "Outra Pessoa".')
    const renamed = (await s.wiki.save(ana, { title: 'Marta Souza', body: 'Cliente antiga.', rename: 'Marta', expectedHash: p.hash })).value
    expect(renamed).toMatchObject({ title: 'Marta Souza', kind: 'Pessoa' })
    expect(await s.wiki.page(ana, 'Marta')).toBeNull()
    expect((await s.wiki.history(ana, 'marta souza')).map((v) => [v.action, v.title])).toEqual([
      ['edit', 'Marta Souza'],
      ['create', 'Marta']
    ])
    expect((await s.wiki.overview(ana)).log[0]).toContain('renamed [[Marta]] to [[Marta Souza]]')

    // An earlier version put back is an edit of its own, with its reason.
    const first = (await s.wiki.history(ana, 'Marta Souza')).at(-1)!
    const back = await s.wiki.restore(ana, first.id)
    expect(back).toMatchObject({ changed: true, value: { title: 'Marta Souza', body: 'Cliente.\n' } })
    expect((await s.wiki.history(ana, 'Marta Souza'))[0]).toMatchObject({ action: 'edit', reason: 'restored an earlier version', before: 'Cliente antiga.\n', after: 'Cliente.\n' })

    expect(await s.wiki.remove(ana, ' marta  SOUZA ')).toBe(true)
    expect(await s.wiki.remove(ana, 'Marta Souza')).toBe(false)
    const del = (await s.wiki.history(ana, 'Marta Souza')).find((v) => v.action === 'delete')!
    expect(del).toMatchObject({ before: 'Cliente.\n', after: null })
    // A deletion gives back the text it took, under the page's last title and kind, even from a version before the rename.
    expect((await s.wiki.restore(ana, first.id)).value).toMatchObject({ title: 'Marta Souza', kind: 'Pessoa', body: 'Cliente.\n' })
    expect((await s.wiki.restore(ana, del.id)).changed).toBe(false)
    await s.wiki.remove(ana, 'Marta Souza')
    expect((await s.wiki.restore(ana, del.id)).value.title).toBe('Marta Souza')
    expect(await why(s.wiki.restore(ana, 987_654_321))).toBe('That version no longer exists.')
    expect(await why(s.wiki.restore(ana, -1))).toBe('That version no longer exists.')
  })

  it('takes a frontmatter block pasted at the top of a body out of its text, keeping its keys', async () => {
    const s = await server(alpha)
    const ana = await newcomer(s, 'Ana Frente')
    const p = (await s.wiki.save(ana, { title: 'Shipper', body: '\n---\ntipo: Agente\ncriada: 2020-01-01\ntags:\n  - time\nalias: Ship\n---\n\n# Shipper\n\nInstala.' })).value
    expect(p.kind).toBe('Agente')
    expect(p.body.trimStart().startsWith('# Shipper')).toBe(true)
    expect(p.meta).toMatchObject({ type: 'Agente', tags: 'time', alias: 'Ship' })
    expect(p.meta['created']).not.toBe('2020-01-01')
    expect((await s.wiki.save(ana, { title: 'Outra frente', kind: 'Projeto', body: '---\ntipo: Agente\n---\nTexto.' })).value.kind).toBe('Projeto')
    expect((await s.wiki.save(ana, { title: 'Regra', body: '---\nUm parágrafo entre réguas.\n---\nFim.' })).value.body).toContain('Um parágrafo entre réguas.')
  })

  it('refuses a person removed from the commit of their removal on, and keeps what they wrote under their name', async () => {
    const s = await server(alpha)
    const dani = await newcomer(s, 'Dani Removida')
    const p = (await s.wiki.save(dani, { title: 'Escrita pela Dani', body: 'Fica.' })).value
    await s.admin.removePerson(FIXTURE.owner, dani)
    // Attach a handler to each operation immediately. Several can reject in the same turn.
    const denied = await Promise.all([
      s.wiki.overview(dani),
      s.wiki.page(dani, 'Escrita pela Dani'),
      s.wiki.search(dani, 'fica'),
      s.wiki.history(dani, 'Escrita pela Dani'),
      s.wiki.save(dani, { title: 'Nova', body: 'x' }),
      s.wiki.save(dani, { title: 'Escrita pela Dani', body: 'Mudou', expectedHash: p.hash }),
      s.wiki.remove(dani, 'Escrita pela Dani'),
      s.wiki.restore(dani, 1)
    ].map(why))
    expect(denied).toEqual(Array(8).fill(NOT_ALLOWED))
    expect(await why(s.wiki.overview('no-such-person'))).toBe(NOT_ALLOWED)
    expect(await s.wiki.page(FIXTURE.member, 'Escrita pela Dani')).toMatchObject({ body: 'Fica.\n', updatedBy: dani })
    expect(await s.wiki.page(FIXTURE.member, 'Nova')).toBeNull()
  })

  it('makes one page of creations at the same moment, takes one of saves on the same copy, and keeps every version of the rest', async () => {
    const s = await server(alpha)
    const people = await Promise.all(Array.from({ length: 8 }, (_, i) => newcomer(s, `Concorrente ${i}`)))
    // An empty expectedHash is a copy of no page: only a creation. Of eight at once, one makes it.
    const made = await Promise.all(people.map((id, i) => why(s.wiki.save(id, { title: 'Ata de hoje', body: `por ${i}`, expectedHash: '' }))))
    expect(made.filter((r) => r === 'ok')).toHaveLength(1)
    expect(made.filter((r) => r === 'There\'s already a page called "Ata de hoje".')).toHaveLength(people.length - 1)
    expect((await sql.query(`SELECT count(*)::int AS n FROM wiki_pages WHERE key = 'ata de hoje'`)).rows[0].n).toBe(1)

    const base = (await s.wiki.page(people[0]!, 'Ata de hoje'))!
    const onSame = await Promise.all(people.map((id, i) => why(s.wiki.save(id, { title: 'Ata de hoje', body: `editada por ${i}`, expectedHash: base.hash }))))
    expect(onSame.filter((r) => r === 'ok')).toHaveLength(1)
    expect(onSame.filter((r) => r === CONFLICT)).toHaveLength(people.length - 1)

    // Saves that name no copy take turns: each one lands, each one is in the history.
    await Promise.all(people.map((id, i) => s.wiki.save(id, { title: 'Ata de hoje', body: `livre ${i}` })))
    expect((await versions('ata de hoje')).length).toBe(1 + 1 + people.length)
    // A rename and a creation of its new title at once: one of them, never both.
    const r = await Promise.all([why(s.wiki.save(people[0]!, { title: 'Ata final', body: 'renomeada', rename: 'Ata de hoje' })), why(s.wiki.save(people[1]!, { title: 'Ata final', body: 'nova', expectedHash: '' }))])
    expect(r.filter((x) => x === 'ok')).toHaveLength(1)
    expect((await sql.query(`SELECT count(*)::int AS n FROM wiki_pages WHERE key IN ('ata de hoje', 'ata final')`)).rows[0].n).toBe(r[0] === 'ok' ? 1 : 2)
  })

  it('tells every open page only after the commit, and nobody for a refusal or a change of nothing', async () => {
    const s = await server(alpha)
    const ana = await newcomer(s, 'Ana Aviso')
    const person = (id: string): Person => ({ id, name: id, role: 'member', about: '' })
    const methods = new Map<Method, PostgresMethod>()
    const told: { event: CoreEvent; to: string | undefined; committed: boolean }[] = []
    let watching = ''
    serveWiki(
      {
        register: (m, a) => void methods.set(m, a),
        tell: (event, to) => {
          // What another connection reads at the moment the pages are told: the change is already there.
          const at = told.push({ event, to, committed: false }) - 1
          void sql.query('SELECT 1 FROM wiki_pages WHERE key = $1', [watching]).then((q) => (told[at]!.committed = q.rowCount === 1))
        }
      },
      s.pool
    )
    const call = (m: Method, params: unknown) => methods.get(m)!({ person: person(ana), params, now: 5000 })
    watching = 'aviso'
    const page = (await call('wikiSave', { title: 'Aviso', body: 'Primeiro.' })) as { hash: string }
    await new Promise((r) => setTimeout(r, 200))
    expect(told).toEqual([{ event: { type: 'wiki' }, to: undefined, committed: true }])
    await call('wikiSave', { title: 'Aviso', body: 'Primeiro.', expectedHash: page.hash })
    expect(await why(call('wikiSave', { title: 'Aviso', body: 'Outro.', expectedHash: '0000000000000000' }))).toBe(CONFLICT)
    await call('wikiRemove', { title: 'Nada aqui' })
    expect(await why(call('wikiRestore', { id: 987_654_321 }))).toBe('That version no longer exists.')
    expect(told).toHaveLength(1)
    await call('wikiRemove', { title: 'Aviso' })
    expect(told.map((t) => t.event)).toEqual([{ type: 'wiki' }, { type: 'wiki' }])
  })

  it('keeps each installation’s wiki apart, and refuses a new page past its limit', async () => {
    const a = await server(alpha)
    const b = await server(beta)
    await a.wiki.save(FIXTURE.owner, { title: 'Segredo de Alpha', body: 'Só em Alpha.' })
    expect(await b.wiki.page(FIXTURE.owner, 'Segredo de Alpha')).toBeNull()
    expect(await b.wiki.search(FIXTURE.owner, 'alpha')).toEqual([])
    expect((await b.wiki.overview(FIXTURE.owner)).pages.map((p) => p.title)).not.toContain('Segredo de Alpha')

    const sqlBeta = new pg.Pool(connection(beta, 'admin'))
    try {
      const have = (await sqlBeta.query('SELECT count(*)::int AS n FROM wiki_pages')).rows[0].n as number
      await sqlBeta.query(
        `INSERT INTO wiki_pages (key, title, kind, body, summary, meta, folded, links, link_keys, hash, created_at, created_by, updated_at, updated_by)
         SELECT 'cheia ' || g, 'Cheia ' || g, 'Other', 'x', 'x', '{}', 'cheia ' || g || E'\\nx', '{}', '{}', '0000000000000000', 1, $1, 1, $1 FROM generate_series(1, $2) g`,
        [FIXTURE.owner, WIKI_LIMITS.pages - have]
      )
      // Its own sentence (locales: core.postgresWiki.tooManyPages), never the key's id.
      const full = L('core.postgresWiki.tooManyPages', { max: WIKI_LIMITS.pages })
      expect(full).not.toBe('core.postgresWiki.tooManyPages')
      expect(await why(b.wiki.save(FIXTURE.owner, { title: 'Uma a mais', body: 'x' }))).toBe(full)
      // A page that is there still changes.
      expect(await why(b.wiki.save(FIXTURE.owner, { title: 'Cheia 1', body: 'y' }))).toBe('ok')
    } finally {
      await sqlBeta.end()
    }
  })
})
