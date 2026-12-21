// A real installation for the wiki's manual review and a second one to check isolation.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresWiki } from '../src/core/postgres/wiki'
import { PostgresWikiReview } from '../src/core/postgres/wiki-review'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveWikiReview } from '../src/server/postgres-wiki-review'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { WikiReview } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const diary = '## History\n' + '- item\n'.repeat(8)
const common = 'Dora Exemplo. Construtora Azul.'

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('the PostgreSQL wiki review', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let sql: Pool
  let pool: Pool
  let wiki: PostgresWiki
  let review: PostgresWikiReview
  const methods = new Map<Method, PostgresMethod>()
  const events: { event: CoreEvent; to?: string; visible: Promise<WikiReview> }[] = []
  // Deliberately claim the owner role, even after a demotion or removal.
  const call = (id: string, method: Method, params?: unknown, now = 100) =>
    methods.get(method)!({ person: { id, name: id, role: 'owner', about: '' }, params, now })

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-wiki-review-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
    await sql.query("UPDATE people SET name = 'Dora Exemplo' WHERE id = $1", [owner])
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [member, { mode: 'picked', sectors: [], agents: [], channels: [] }])
    pool = await startInstallation(alpha)
    wiki = new PostgresWiki(pool)
    const outside = new PostgresWikiReview(sql)
    review = serveWikiReview({
      register: (method, answer) => void methods.set(method, answer),
      tell: (event, to) => void events.push({ event, to, visible: outside.status(member) })
    }, pool)
  }, 300_000)

  beforeEach(async () => {
    await sql.query('TRUNCATE wiki_review_state, wiki_findings, wiki_pages, wiki_versions')
    events.length = 0
  })

  afterAll(async () => {
    await pool?.end()
    await sql?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  async function seed() {
    await wiki.save(member, { title: 'A', body: common + ' [[B]] [[Custo]]' })
    await wiki.save(member, { title: 'B', body: common + ' [[A]] [[custo]]' })
    await wiki.save(member, { title: 'C', body: common })
    await wiki.save(member, { title: 'D', body: diary })
  }

  it('checks the current role in each call, lets every present person read and publishes only committed changes', async () => {
    await seed()
    expect(await call(member, 'wikiReview')).toEqual({ running: false, findings: [] })
    const admin = new PostgresAdministration(pool)
    const { code } = await admin.createInvite(owner, { role: 'admin' })
    const joined = await new PostgresPeople(pool).join(code, 'Alex Exemplo')
    if ('error' in joined) throw new Error(joined.error)
    const id = joined.person.id
    await expect(call(member, 'wikiRunReview')).rejects.toBeInstanceOf(Refusal)
    await call(id, 'wikiRunReview')
    const result = await review.status(member)
    expect(result).toMatchObject({
      running: false, at: 100, findings: [
        { kind: 'broken', name: 'Custo', pages: ['A', 'B'] },
        { kind: 'orphan', pages: ['C', 'D'] },
        { kind: 'missing', name: 'Construtora Azul', pages: ['A', 'B', 'C'] },
        { kind: 'log', pages: ['D'] }
      ]
    })
    expect(result.findings.every((f) => f.at === 100 && !f.change)).toBe(true)
    expect(await events[0]!.visible).toEqual(result)
    expect((await wiki.overview(member)).findings).toBe(4)
    expect(await wiki.history(owner, 'D')).toHaveLength(1)
    const target = { id: result.findings[0]!.id }
    await expect(call(member, 'wikiDismissFinding', target)).rejects.toBeInstanceOf(Refusal)
    await Promise.all([call(id, 'wikiDismissFinding', target), call(owner, 'wikiDismissFinding', target)])
    expect((await events[1]!.visible).findings).toEqual(result.findings.slice(1))
    expect((await wiki.overview(member)).findings).toBe(3)
    await call(owner, 'wikiDismissFinding', { id: 'not-found' })
    await admin.setBaseRole(owner, id, 'member')
    await expect(call(id, 'wikiRunReview')).rejects.toBeInstanceOf(Refusal)
    await expect(call(id, 'wikiDismissFinding', { id: result.findings[1]!.id })).rejects.toBeInstanceOf(Refusal)
    await admin.removePerson(owner, id)
    for (const method of methods.keys()) await expect(call(id, method, target)).rejects.toBeInstanceOf(Refusal)
    expect(events.map(({ event, to }) => [event, to])).toEqual([[{ type: 'wiki' }, undefined], [{ type: 'wiki' }, undefined]])
  })

  it('keeps dismissals across connections and expires resolved links, missing names and obsolete orphan groups', async () => {
    await seed()
    await review.run(owner)
    for (const f of (await review.status(member)).findings) expect(await review.dismiss(owner, f.id)).toBe(true)
    const restarted = await startInstallation(alpha)
    const other = await startInstallation(beta)
    try {
      const fresh = new PostgresWikiReview(restarted)
      await fresh.run(owner, 200)
      expect(await fresh.status(member)).toEqual({ running: false, at: 200, findings: [] })
      expect(await new PostgresWikiReview(other).status(member)).toEqual({ running: false, findings: [] })
      await wiki.save(member, { title: 'Custo', body: '[[C]] [[D]]' })
      await wiki.save(member, { title: 'Construtora Azul', body: 'Empresa.' })
      await wiki.save(member, { title: 'D', body: 'Resumo.' })
      await fresh.run(owner, 300)
      expect((await sql.query("SELECT 1 FROM wiki_findings WHERE dismissed AND kind = 'orphan'")).rowCount).toBe(0)
      await wiki.remove(member, 'Custo')
      await wiki.remove(member, 'Construtora Azul')
      await wiki.save(member, { title: 'D', body: diary })
      await Promise.all([fresh.run(owner), review.run(owner)])
      expect((await review.status(member)).findings.map((f) => f.kind)).toEqual(['broken', 'orphan', 'missing'])
    } finally {
      await restarted.end()
      await other.end()
    }
  })

  it('leaves the previous review intact and sends no event if the last write fails', async () => {
    await wiki.save(member, { title: 'A', body: '[[B]]' })
    await review.run(owner, 100)
    const before = await review.status(member)
    expect(before.findings).toHaveLength(1)
    await wiki.save(member, { title: 'B', body: 'Done' })
    await sql.query('ALTER TABLE wiki_review_state ADD CONSTRAINT fail_review CHECK (at <> 200)')
    try {
      await expect(call(owner, 'wikiRunReview', undefined, 200)).rejects.toThrow()
    } finally {
      await sql.query('ALTER TABLE wiki_review_state DROP CONSTRAINT fail_review')
    }
    expect(await review.status(member)).toEqual(before)
    expect(events).toEqual([])
    await review.run(owner, 300)
    expect(await review.status(member)).toEqual({ at: 300, running: false, findings: [] })
  })
})
