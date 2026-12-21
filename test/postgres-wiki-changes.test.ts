// Change proposals, decisions and undo against two disposable installations. No providers or network
// outside the PostgreSQL proof. See docs/postgres-wiki-changes.md.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresWikiChanges } from '../src/core/postgres/wiki-changes'
import { WIKI_LIMITS } from '../src/core/postgres/wiki-rules'
import { PostgresWikiSources } from '../src/core/postgres/wiki-sources'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveWikiChanges } from '../src/server/postgres-wiki-changes'
import { setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { WikiOp } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const create = (page: string, text = 'Start'): WikiOp => ({ op: 'create', page, text })
const append = (page: string, text = 'More'): WikiOp => ({ op: 'append', page, text })

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('wiki change packages on PostgreSQL', () => {
  let root = ''
  let sql: Pool
  let pool: Pool
  let other: Pool
  let wiki: PostgresWikiChanges

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-wiki-changes-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    const [alpha, beta] = loadProof(root)
    sql = new pg.Pool(connection(alpha!, 'admin'))
    sql.on('error', () => undefined)
    pool = await startInstallation(alpha!)
    other = await startInstallation(beta!)
    wiki = new PostgresWikiChanges(pool)
  }, 300_000)

  beforeEach(async () => {
    await sql.query('TRUNCATE wiki_changes, wiki_sources, wiki_versions, wiki_pages')
  })

  afterAll(async () => {
    for (const db of [pool, other, sql]) await db?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('shares proposals within one installation and checks current membership and role on every decision', async () => {
    const admin = new PostgresAdministration(pool)
    const { code } = await admin.createInvite(owner, { role: 'admin' })
    const joined = await new PostgresPeople(pool).join(code, 'Reviewer')
    if ('error' in joined) throw new Error(joined.error)
    const reviewer = joined.person.id
    const proposal = await wiki.propose(member, { ops: [create('First')], reason: 'For the team' }, 100)
    expect(await wiki.changes(reviewer, 'pending')).toEqual([proposal])
    expect(await wiki.change(member, proposal.id)).toMatchObject({ at: 100, by: member, reason: 'For the team', state: 'pending' })
    expect(await new PostgresWikiChanges(other).change(owner, proposal.id)).toBeNull()
    expect(await wiki.page(owner, 'First')).toBeNull()
    for (const call of [
      () => wiki.applyChange(member, proposal.id), () => wiki.refuseChange(member, proposal.id),
      () => wiki.applyWaiting(member, [proposal.id]), () => wiki.undoChange(member, proposal.id)
    ]) await expect(call()).rejects.toThrow('Only an admin can do that.')
    expect(await wiki.applyChange(reviewer, proposal.id, 200)).toMatchObject({ value: { state: 'applied', decidedAt: 200 }, changed: true })
    expect(await wiki.page(member, 'First')).toMatchObject({ updatedBy: reviewer })
    await admin.setBaseRole(owner, reviewer, 'member')
    await expect(wiki.undoChange(reviewer, proposal.id)).rejects.toThrow('Only an admin can do that.')
    await admin.removePerson(owner, reviewer)
    await expect(wiki.changes(reviewer)).rejects.toThrow('You may not do that.')
    await expect(wiki.change(reviewer, proposal.id)).rejects.toBeInstanceOf(Refusal)
    await expect(wiki.propose(reviewer, { ops: [create('Gone')] })).rejects.toBeInstanceOf(Refusal)
  })

  it('applies one version per key even under simultaneous approvals, then undoes the full package once', async () => {
    await wiki.save(member, { title: 'Café', kind: 'Project', body: '---\ntags: old\n---\nFirst' }, 1)
    const change = await wiki.propose(member, { ops: [
      append('café', 'See [[List]]'), { op: 'replace', page: 'CAFE\u0301', old: 'First', new: 'Second' }, create('List', 'Part of [[Café]]')
    ] }, 2)
    const results = await Promise.all([3, 4, 5].map((now) => wiki.applyChange(owner, change.id, now)))
    expect(results.filter((r) => r.changed)).toHaveLength(1)
    expect(await wiki.page(member, 'Café')).toMatchObject({ body: 'Second\n\nSee [[List]]\n', kind: 'Project', backlinks: ['List'], meta: { tags: 'old' } })
    expect(await wiki.history(owner, 'Café')).toHaveLength(2)
    expect(await wiki.refuseChange(owner, change.id)).toBe(false)
    expect(await wiki.undoChange(owner, change.id, 7)).toBe(true)
    expect(await wiki.undoChange(owner, change.id, 8)).toBe(false)
    expect(await wiki.change(member, change.id)).toMatchObject({ state: 'undone', decidedAt: 7 })
    expect(await wiki.page(owner, 'Café')).toMatchObject({ body: 'First\n', kind: 'Project', backlinks: [], meta: { tags: 'old' } })
    expect(await wiki.page(owner, 'List')).toBeNull()
    expect((await wiki.history(member, 'List')).map((v) => v.action)).toEqual(['delete', 'create'])
    expect((await wiki.applyChange(owner, change.id)).changed).toBe(false)
  })

  it('prevents partial acceptance and partial undo after a human edit or a delete and recreate', async () => {
    await wiki.save(owner, { title: 'Keep', body: 'Old' })
    const first = await wiki.propose(member, { ops: [create('Never'), append('Keep')] })
    await wiki.save(member, { title: 'Keep', body: 'Edit' })
    expect(await wiki.applyChange(owner, first.id)).toMatchObject({ changed: true, value: { state: 'conflict' } })
    expect(await wiki.applyChange(owner, first.id)).toMatchObject({ changed: false, value: { state: 'conflict' } })
    expect(await wiki.page(owner, 'Never')).toBeNull()
    expect(await wiki.refuseChange(owner, first.id)).toBe(true)

    const second = await wiki.propose(member, { ops: [append('Keep'), create('New')] })
    await wiki.applyChange(owner, second.id)
    await wiki.remove(member, 'New')
    await wiki.save(member, { title: 'New', body: 'Start' })
    await expect(wiki.undoChange(owner, second.id)).rejects.toBeInstanceOf(Refusal)
    expect(await wiki.page(owner, 'New')).toMatchObject({ body: 'Start\n' })
    expect(await wiki.page(owner, 'Keep')).toMatchObject({ body: 'Edit\n\nMore\n' })
    expect(await wiki.change(member, second.id)).toMatchObject({ state: 'applied' })
  })

  it('orders proposals by time and insertion, composing only edits within that batch', async () => {
    await wiki.save(owner, { title: 'Plan', body: 'Start' })
    await wiki.save(owner, { title: 'Other', body: 'First' })
    const old = await wiki.propose(member, { ops: [append('Other'), create('Skipped')] }, 1)
    await wiki.save(owner, { title: 'Other', body: 'Human edit' })
    const a = await wiki.propose(member, { ops: [append('Plan', 'A')] }, 2)
    const b = await wiki.propose(member, { ops: [append('Plan', 'B')] }, 2)
    expect(await wiki.applyWaiting(owner, [b.id, a.id, old.id])).toEqual({ changed: true, value: { applied: 2, left: 1 } })
    expect((await wiki.page(member, 'Plan'))?.body).toBe('Start\n\nA\n\nB\n')
    expect((await wiki.page(member, 'Other'))?.body).toBe('Human edit\n')
    expect(await wiki.page(member, 'Skipped')).toBeNull()
    expect((await wiki.change(member, old.id))?.state).toBe('conflict')
    await expect(wiki.applyWaiting(owner, [old.id])).rejects.toBeInstanceOf(Refusal)
  })

  it('rejects a stale, incomplete or substituted batch before editing any page or notifying anyone', async () => {
    const methods = new Map<Method, PostgresMethod>()
    const events: CoreEvent[] = []
    serveWikiChanges({ register: (m, fn) => void methods.set(m, fn), tell: (e) => void events.push(e) }, pool)
    const approve = (ids: string[]) => methods.get('wikiApplyWaiting')!({ person: { id: owner, name: 'Reviewer', role: 'owner', about: '' }, params: { ids }, now: 50 })
    const first = await wiki.propose(member, { ops: [create('First')] })
    const second = await wiki.propose(member, { ops: [create('Second')] })
    const shown = [second.id, first.id]
    const later = await wiki.propose(member, { ops: [create('Later')] })
    for (const ids of [shown, [...shown, 'unknown'], [later.id, second.id]]) {
      await expect(approve(ids)).rejects.toThrow('The list of proposals changed.')
    }
    await wiki.refuseChange(owner, second.id)
    await expect(approve([...shown, later.id])).rejects.toBeInstanceOf(Refusal)
    expect((await wiki.overview(owner)).pages).toEqual([])
    expect(events).toEqual([])
    expect(await approve([first.id, later.id])).toEqual({ applied: 2, left: 0 })
    expect(events).toEqual([{ type: 'wiki' }])
    await expect(approve([first.id, later.id])).rejects.toBeInstanceOf(Refusal)
    expect(events).toHaveLength(1)
  })

  it('never approves an older proposal beyond the 200 displayed, even if its id is supplied', async () => {
    const older = await wiki.propose(member, { ops: [create('Outside')] }, 1)
    await sql.query(`
      INSERT INTO wiki_changes (id, at, proposed_by, state, ops, base)
      SELECT 'p' || n, 2, $1, 'pending',
             jsonb_build_array(jsonb_build_object('op', 'create', 'page', 'Item ' || n, 'text', 'Reviewed')),
             jsonb_build_object('item ' || n, NULL)
        FROM generate_series(1, 200) n`, [member])
    const shown = (await wiki.changes(owner, 'pending')).map((c) => c.id)
    expect(shown).toHaveLength(200)
    expect(shown).not.toContain(older.id)
    await expect(wiki.applyWaiting(owner, [...shown.slice(1), older.id])).rejects.toBeInstanceOf(Refusal)
    expect(await wiki.applyWaiting(owner, shown)).toMatchObject({ value: { applied: 200, left: 0 } })
    expect(await wiki.page(owner, 'Outside')).toBeNull()
    expect(await wiki.changes(owner, 'pending')).toEqual([older])
  }, 60_000)

  it('detaches removed sources, refuses pending and conflicting proposals and keeps accepted ones undoable', async () => {
    const sources = new PostgresWikiSources(pool)
    const { id, file, title } = await sources.addNote(member, { title: 'Report', text: 'Team note.' })
    const source = { id, title, file }
    await expect(wiki.propose(member, { source: { ...source, title: 'Forged' }, ops: [create('Wrong')] })).rejects.toBeInstanceOf(Refusal)
    const a = await wiki.propose(member, { source, ops: [create('Accepted')] })
    const b = await wiki.propose(member, { source, ops: [create('Pending')] })
    const c = await wiki.propose(member, { source, ops: [create('Newer')] })
    await wiki.applyChange(owner, a.id)
    await wiki.save(member, { title: 'Newer', body: 'Edited' })
    expect((await wiki.applyChange(owner, c.id)).value.state).toBe('conflict')
    expect((await wiki.change(owner, b.id))?.source).toEqual(source)
    await sources.removeSource(owner, id)
    expect(await wiki.change(owner, a.id)).not.toHaveProperty('source')
    for (const { id } of [b, c]) expect((await wiki.applyChange(owner, id)).value.state).toBe('refused')
    expect(await wiki.page(owner, 'Pending')).toBeNull()
    expect(await wiki.undoChange(owner, a.id)).toBe(true)
    expect(await wiki.page(owner, 'Accepted')).toBeNull()
    await expect(wiki.propose(member, { source, ops: [create('Late')] })).rejects.toBeInstanceOf(Refusal)
  })

  it('revalidates stored operations and rolls back a failed write without telling pages', async () => {
    const methods = new Map<Method, PostgresMethod>()
    const events: CoreEvent[] = []
    serveWikiChanges({ register: (m, fn) => void methods.set(m, fn), tell: (e) => void events.push(e) }, pool)
    const call = (method: Method, id: string, who: string = owner) => methods.get(method)!({ person: { id: who, name: 'Caller', role: 'owner', about: '' }, params: { id }, now: 42 })
    const bad = await wiki.propose(member, { ops: [create('Bad')] })
    await sql.query('UPDATE wiki_changes SET ops = $1::jsonb WHERE id = $2', [JSON.stringify([{ op: 'delete', page: 'Bad' }]), bad.id])
    await expect(call('wikiApplyChange', bad.id)).rejects.toBeInstanceOf(Refusal)
    await expect(call('wikiRefuseChange', bad.id, member)).rejects.toBeInstanceOf(Refusal)
    const good = await wiki.propose(member, { ops: [create('Earlier'), create('Later')] })
    await sql.query("ALTER TABLE wiki_versions ADD CONSTRAINT simulate_failure CHECK (title <> 'Later')")
    try {
      await expect(call('wikiApplyChange', good.id)).rejects.toThrow()
      expect(await wiki.page(owner, 'Earlier')).toBeNull()
      expect(await wiki.history(owner, 'Earlier')).toEqual([])
      expect(await wiki.change(owner, good.id)).toMatchObject({ state: 'pending' })
      expect(events).toEqual([])
    } finally {
      await sql.query('ALTER TABLE wiki_versions DROP CONSTRAINT simulate_failure')
    }
    await call('wikiApplyChange', good.id)
    await call('wikiApplyChange', good.id)
    await call('wikiRefuseChange', bad.id)
    await call('wikiUndoChange', good.id)
    expect(events).toEqual([{ type: 'wiki' }, { type: 'wiki' }, { type: 'wiki' }])
  })

  it('rolls back just the package that ran out of space, leaving room for a smaller one', async () => {
    const large = await wiki.propose(member, { ops: [create('Half'), create('Full')] }, 1)
    const small = await wiki.propose(member, { ops: [create('Fits')] }, 2)
    await sql.query(
      `INSERT INTO wiki_pages (key, title, kind, body, summary, meta, folded, links, link_keys, hash, created_at, created_by, updated_at, updated_by)
       SELECT 'page ' || g, 'Page ' || g, 'Other', 'x', 'x', '{}', 'page ' || g, '{}', '{}', '0000000000000000', 1, $1, 1, $1 FROM generate_series(1, $2) g`,
      [owner, WIKI_LIMITS.pages - 1]
    )
    expect((await wiki.applyWaiting(owner, [small.id, large.id])).value).toEqual({ applied: 1, left: 1 })
    expect(await wiki.history(owner, 'Half')).toEqual([])
    expect(await wiki.page(owner, 'Half')).toBeNull()
    expect(await wiki.page(owner, 'Fits')).toMatchObject({ body: 'Start\n' })
  })
})
