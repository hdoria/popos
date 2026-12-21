import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { shareAdministration } from '../src/core/postgres/administration'
import { Refusal } from '../src/core/postgres/refusal'
import { drizzleOn } from '../src/core/postgres/drizzle'
import { skills as library } from '../src/core/postgres/skills-schema'
import { skillScope, PostgresSkills, shareSkillsLock, skillName } from '../src/core/postgres/skills'
import { transaction } from '../src/core/postgres/transaction'
import { MAX_SKILL_BODY_LENGTH } from '../src/shared/skills'
import type { SkillInput } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const recipe: SkillInput = { name: ' Revisão de testes ', description: ' Before a change ', body: ' Run the tests. ', agents: [] }

it('uses the original name rules, including the 40-character limit', () => {
  expect(skillName(recipe.name)).toBe('revisao-de-testes')
  expect(skillName('...A__B! / C.')).toBe('a-b-c')
  expect(skillName('   __   ')).toBe('')
  expect(skillName('á'.repeat(45))).toBe('a'.repeat(40))
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('skills on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let other: Pool
  let sql: Pool
  let store: PostgresSkills
  const changed = vi.fn()
  const forAgent = (id: string) => transaction(pool, async c => {
    await shareAdministration(c)
    await shareSkillsLock(c)
    const db = drizzleOn(c)
    return db.select().from(library).where(skillScope(db, id, true)).orderBy(library.name)
  })

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-skills-'))
    await prepareProof(root)
    const [alpha, beta] = loadProof(root)
    pool = await startInstallation(alpha!)
    other = await startInstallation(beta!)
    sql = new pg.Pool(connection(alpha!, 'admin'))
    sql.on('error', () => undefined)
    store = new PostgresSkills(pool, changed)
    await pool.query(`INSERT INTO people (id, name, role, created_at, access, removed_at) VALUES
      ('admin', 'Administrator', 'admin', 1, NULL, NULL),
      ('gone', 'Former administrator', 'admin', 1, NULL, 2),
      ('picked', 'Restricted member', 'member', 1, $1, NULL),
      ('none', 'No agents', 'member', 1, $2, NULL)`,
    [{ mode: 'picked', agents: ['one'], sectors: [], channels: [] }, { mode: 'picked', agents: [], sectors: [], channels: [] }])
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES
      ('one', 'One', 'one', 1, 1), ('two', 'Two', 'two', 1, 1)`)
  }, 300_000)

  beforeEach(async () => {
    await pool.query('DELETE FROM skills')
    await pool.query('UPDATE agents SET archived_at = NULL')
    changed.mockClear()
  })

  afterAll(async () => {
    for (const p of [pool, other, sql]) await p?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('shows an assignment only to people who see at least one target and never widens it to everyone', async () => {
    const all = await store.save(owner, recipe)
    const both = await store.save('admin', { ...recipe, name: 'Shared', agents: ['two', 'one', 'two'] })
    const hidden = await store.save(owner, { ...recipe, name: 'Secret', agents: ['two'] })
    expect(all).toMatchObject({ name: 'revisao-de-testes', description: 'Before a change', body: 'Run the tests.', state: 'active' })
    expect(both.agents).toEqual(['two', 'one'])
    expect(await store.list('picked')).toEqual([all, { ...both, agents: ['one'] }])
    expect(await store.list('none')).toEqual([all])
    expect(await store.list(member)).toEqual([all, hidden, both])
    expect(await forAgent('one')).toEqual([all, both])
    expect(await forAgent('two')).toEqual([all, hidden, both])
    expect(await forAgent('missing')).toEqual([])
    expect(await new PostgresSkills(other).list(owner)).toEqual([])

    await pool.query("UPDATE agents SET archived_at = 2 WHERE id = 'two'")
    expect(await forAgent('two')).toEqual([])
    expect(await store.list(member)).toEqual([all, { ...both, agents: ['one'] }])
    expect(await store.list(owner)).toEqual([all, hidden, both])
    await expect(store.save(owner, { ...recipe, name: 'New', agents: ['one', 'two'] })).rejects.toBeInstanceOf(Refusal)
    const edited = await store.save(owner, { ...hidden, body: 'New text' }, hidden.updatedAt)
    expect(edited.agents).toEqual(['two'])
    expect(await forAgent('one')).toEqual([all, both])
    await pool.query("UPDATE agents SET archived_at = NULL WHERE id = 'two'")
    expect(await forAgent('two')).toEqual([all, edited, both])
  })

  it('reserves writing and history for present administrators and owners', async () => {
    const first = await store.save('admin', recipe)
    const edit = await store.save(owner, { ...first, body: 'Revision' }, first.updatedAt)
    const [v] = await store.versions('admin', first.id)
    expect(v).toMatchObject({ by: owner, body: first.body, at: edit.updatedAt })
    for (const actor of ['', 'unknown', 'gone', member, 'picked']) {
      if (actor !== member && actor !== 'picked') await expect(store.list(actor)).rejects.toBeInstanceOf(Refusal)
      await expect(store.versions(actor, edit.id)).rejects.toBeInstanceOf(Refusal)
      await expect(store.save(actor, { ...recipe, name: 'Another' })).rejects.toBeInstanceOf(Refusal)
      await expect(store.save(actor, { ...edit, body: 'Changed' }, edit.updatedAt)).rejects.toBeInstanceOf(Refusal)
      await expect(store.archive(actor, edit.id, true, edit.updatedAt)).rejects.toBeInstanceOf(Refusal)
      await expect(store.restore(actor, edit.id, v!.id, edit.updatedAt)).rejects.toBeInstanceOf(Refusal)
      await expect(store.remove(actor, edit.id, edit.updatedAt)).rejects.toBeInstanceOf(Refusal)
    }
    expect(await store.list(owner)).toEqual([edit])
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('keeps the previous text, not assignment changes, and undoes a restore without taking a reused name', async () => {
    const first = await store.save(owner, recipe)
    const assigned = await store.save('admin', { ...first, agents: ['one'] }, first.updatedAt)
    expect(await store.versions(owner, first.id)).toEqual([])
    const edit = await store.save('admin', { ...assigned, name: 'Next', body: 'New' }, assigned.updatedAt)
    const [v] = await store.versions(owner, edit.id)
    expect(v).toMatchObject({ skillId: first.id, by: 'admin', body: first.body, name: first.name })
    const reused = await store.save(owner, recipe)
    await expect(store.restore(owner, reused.id, v!.id, reused.updatedAt)).rejects.toBeInstanceOf(Refusal)
    const restored = await store.restore(owner, edit.id, v!.id, edit.updatedAt)
    expect(restored).toMatchObject({ name: 'next', body: first.body, agents: ['one'], createdAt: first.createdAt })
    const history = await store.versions(owner, edit.id)
    expect(history.map(x => x.body)).toEqual(['New', first.body])
    const undone = await store.restore(owner, edit.id, history[0]!.id, restored.updatedAt)
    expect(undone.body).toBe('New')
    await store.remove(owner, edit.id, undone.updatedAt)
    expect(await store.versions(owner, edit.id)).toEqual([])
    await expect(store.save(owner, undone, undone.updatedAt)).rejects.toBeInstanceOf(Refusal)
  })

  it('releases the name on archive but refuses a conflicting reactivation', async () => {
    const first = await store.save(owner, recipe)
    const archived = await store.archive(owner, first.id, true, first.updatedAt)
    expect(archived.updatedAt).toBeGreaterThan(first.updatedAt)
    expect(await store.list(member)).toEqual([])
    expect(await forAgent('one')).toEqual([])
    expect(await store.list('admin')).toEqual([archived])
    const reused = await store.save(owner, recipe)
    await expect(store.archive(owner, first.id, false, archived.updatedAt)).rejects.toBeInstanceOf(Refusal)
    await expect(store.save(owner, archived, archived.updatedAt)).rejects.toBeInstanceOf(Refusal)
    await store.remove(owner, reused.id, reused.updatedAt)
    const back = await store.archive('admin', first.id, false, archived.updatedAt)
    expect(await forAgent('one')).toEqual([back])
  })

  it('rejects malformed requests, links, proposals and missing targets without writing', async () => {
    for (const change of [
      { name: ' ! ' }, { description: ' ' }, { body: '' }, { body: 'a\0b' }, { body: 3 }, { agents: null },
      { agents: [''] }, { agents: ['one', 'missing'] }, { agents: [5] }, { id: '' }, { id: 'unknown' },
      { body: 'a'.repeat(MAX_SKILL_BODY_LENGTH + 1) }, { state: 'pending' }, { proposedBy: 'one' }, { source: 'SKILL.md' }
    ]) await expect(store.save(owner, { ...recipe, ...change } as SkillInput)).rejects.toBeInstanceOf(Refusal)
    expect(changed).not.toHaveBeenCalled()
    expect(await store.list(owner)).toEqual([])
    const full = 'x'.repeat(MAX_SKILL_BODY_LENGTH)
    expect((await store.save(owner, { ...recipe, body: full })).body).toBe(full)
  })

  it('serializes competing creates and edits and refuses every stale operation, even after a clock rollback', async () => {
    const created = await Promise.allSettled([store.save(owner, recipe), store.save('admin', { ...recipe, name: 'revisao-de-testes' })])
    expect(created.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const at = Date.now() + 60_000
    await pool.query('UPDATE skills SET updated_at = $1', [at])
    const first = (await store.list(owner))[0]!
    await expect(store.save(owner, first)).rejects.toBeInstanceOf(Refusal)
    const race = await Promise.allSettled(['A', 'B'].map(body => store.save(owner, { ...first, body }, at)))
    expect(race.filter(r => r.status === 'fulfilled')).toHaveLength(1)
    const current = (await store.list(owner))[0]!
    expect(current.updatedAt).toBe(at + 1)
    const history = await store.versions(owner, current.id)
    expect(history).toHaveLength(1)
    await expect(store.archive(owner, current.id, true, at)).rejects.toBeInstanceOf(Refusal)
    await expect(store.remove(owner, current.id, at)).rejects.toBeInstanceOf(Refusal)
    await expect(store.restore(owner, current.id, history[0]!.id, at)).rejects.toBeInstanceOf(Refusal)
    expect(await store.list(owner)).toEqual([current])
    expect(changed).toHaveBeenCalledTimes(2)
  })

  it('rolls back the edit and its version and sends no event when commit fails', async () => {
    const original = await store.save(owner, recipe)
    await sql.query(`
      CREATE FUNCTION fail_skill() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test failure'; END $$;
      CREATE CONSTRAINT TRIGGER fail_skill AFTER UPDATE ON skills DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fail_skill()`)
    try {
      await expect(store.save(owner, { ...original, body: 'Never saved' }, original.updatedAt)).rejects.toThrow('test failure')
      expect(await store.list(owner)).toEqual([original])
      expect(await store.versions(owner, original.id)).toEqual([])
      expect(changed).toHaveBeenCalledTimes(1)
    } finally {
      await sql.query('DROP TRIGGER fail_skill ON skills; DROP FUNCTION fail_skill()')
    }
  })
})
