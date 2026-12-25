import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool, QueryConfig } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { Refusal } from '../src/core/postgres/refusal'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveTeamHistory } from '../src/server/postgres-team-history'
import { ACTIVITY_PAGE_SIZE } from '../src/shared/administration'
import type { Result } from '../src/shared/rpc'
import type { Person } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const now = Date.UTC(2026, 11, 20)
const owner: Person = { id: FIXTURE.owner, role: 'owner', name: 'Ari', about: '' }

// The same signed-in page can outlive the role it had when it opened.
function page(pool: Pool, person = owner) {
  const handlers = new Map<string, PostgresMethod>()
  serveTeamHistory({ register: (method, handler) => void handlers.set(method, handler) }, pool)
  return <M extends 'activity' | 'removedPeople'>(method: M, params?: unknown) =>
    handlers.get(method)!({ person, params, now }) as Promise<Result<M>>
}

// Drizzle receives arrays from pg. Supply each SELECT's answer in order, without imitating the database's filtering.
function scripted(...answers: unknown[][][]) {
  const sent: { sql: string; values: unknown[] }[] = []
  const query = async (q: string | QueryConfig, values: unknown[] = []) => {
    sent.push({ sql: typeof q === 'string' ? q : q.text, values })
    return { rows: typeof q === 'string' ? [] : answers.shift() }
  }
  const pool = { connect: async () => ({ query, release: () => undefined }) } as unknown as Pool
  return { call: page(pool), sent }
}

describe('team history for a signed-in page', () => {
  it('checks the reader on every call, independently of the actor filter and the role on the page', async () => {
    const { call, sent } = scripted([['admin']], [], [['member']], [])
    expect(await call('activity', { personId: 'other' })).toEqual([])
    expect(sent[0]!.sql).toBe('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    expect(sent[1]!.values).toEqual([owner.id])
    expect(sent[2]!.values).toContain('other')
    expect(sent[3]!.sql).toBe('COMMIT')
    await expect(call('activity', { personId: owner.id, role: 'owner' })).rejects.toBeInstanceOf(Refusal)
    await expect(call('removedPeople', { id: owner.id })).rejects.toBeInstanceOf(Refusal)
    expect(sent.filter(({ sql }) => sql === 'ROLLBACK')).toHaveLength(2)
  })

  it('omits hashes, grants, arbitrary text, invalid roles and malformed details even on public actions', async () => {
    const { call } = scripted([['owner']], [
      ['6', '6', 'a', 'invite.renewed', 'hash', '{"from":"old-hash","role":"member","name":"secret"}'],
      ['5', '5', 'a', 'person.role', 'b', '{"from":"admin","to":"member","text":"secret"}'],
      ['4', '4', 'a', 'person.roles', 'b', '{"added":["id"]}'],
      ['3', '3', 'a', 'person.joined', 'a', '{"role":"private text"}'],
      ['2', '2', null, 'invite.created', 'hash', '{'],
      ['1', '1', 'a', 'agent.updated', 'id', '{"fields":["instructions"]}']
    ])
    expect(await call('activity')).toEqual([
      { id: '6', at: 6, personId: 'a', kind: 'invite.renewed', detail: { role: 'member' } },
      { id: '5', at: 5, personId: 'a', kind: 'person.role', target: 'b', detail: { from: 'admin', to: 'member' } },
      { id: '4', at: 4, personId: 'a', kind: 'person.roles', target: 'b' },
      { id: '3', at: 3, personId: 'a', kind: 'person.joined', target: 'a' },
      { id: '2', at: 2, kind: 'invite.created' },
      { id: '1', at: 1, personId: 'a', kind: 'agent.updated' }
    ])
  })

  it('shows only whose a routine is, and never which', async () => {
    const { call } = scripted([['owner']], [
      ['4', '4', 'a', 'routine.created', null, '{"scope":"me","name":"secret"}'],
      ['3', '3', 'a', 'routine.updated', null, '{"scope":"channel","agentId":"secret"}'],
      ['2', '2', 'a', 'routine.removed', null, '{"scope":"secret"}'],
      ['1', '1', 'a', 'routine.removed', null, null]
    ])
    expect(await call('activity')).toEqual([
      { id: '4', at: 4, personId: 'a', kind: 'routine.created', detail: { scope: 'me' } },
      { id: '3', at: 3, personId: 'a', kind: 'routine.updated', detail: { scope: 'channel' } },
      { id: '2', at: 2, personId: 'a', kind: 'routine.removed' },
      { id: '1', at: 1, personId: 'a', kind: 'routine.removed' }
    ])
  })

  it('says that a routine read a service or was kept from it, and never which', async () => {
    const { call } = scripted([['owner']], [
      ['2', '2', 'a', 'connector.used', 'c', '{"agent":"Clio","name":"Linear","tool":"search","routine":"yes","prompt":"secret"}'],
      ['1', '1', 'a', 'destination.refused', 'c', '{"agent":"Clio","destination":"mcp.linear.app","name":"Linear","routine":"yes","routineId":"secret"}']
    ])
    await expect(call('activity')).resolves.toStrictEqual([
      { id: '2', at: 2, personId: 'a', kind: 'connector.used', detail: { agent: 'Clio', name: 'Linear', tool: 'search', routine: 'yes' } },
      { id: '1', at: 1, personId: 'a', kind: 'destination.refused', detail: { agent: 'Clio', destination: 'mcp.linear.app', name: 'Linear', routine: 'yes' } }
    ])
  })

  it('shows only the names a team document entry may show, and never its target', async () => {
    const { call } = scripted([['owner']], [
      ['5', '5', 'a', 'document.folder_access', null, '{"name":"Finance › Payroll","people":["b"]}'],
      ['4', '4', 'a', 'document.to_personal', null, '{"folder":"Finance","name":"secret.txt"}'],
      ['3', '3', 'a', 'document.deleted', null, '{"name":"old.txt","folder":"Finance","body":"secret"}'],
      ['2', '2', 'a', 'document.deleted', null, '{"name":{"secret":1}}']
    ])
    expect(await call('activity')).toEqual([
      { id: '5', at: 5, personId: 'a', kind: 'document.folder_access', detail: { name: 'Finance › Payroll' } },
      { id: '4', at: 4, personId: 'a', kind: 'document.to_personal', detail: { folder: 'Finance' } },
      { id: '3', at: 3, personId: 'a', kind: 'document.deleted', detail: { name: 'old.txt', folder: 'Finance' } },
      { id: '2', at: 2, personId: 'a', kind: 'document.deleted', detail: {} }
    ])
  })

  it('refuses malformed or unbounded filters before opening a transaction', async () => {
    const { call, sent } = scripted()
    for (const params of [{ personId: [] }, { kind: 'x'.repeat(1000) }, { before: -1 }, { before: 1.5 }, { before: 2 ** 53 }, { beforeId: 'x' }, { before: 1, beforeId: '' }, { before: 1, beforeId: 'x\0' }]) {
      await expect(call('activity', params)).rejects.toBeInstanceOf(Refusal)
    }
    await expect(call('removedPeople', [])).rejects.toBeInstanceOf(Refusal)
    expect(sent).toEqual([])
  })
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('team history on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let other: Pool

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-history-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    const [alpha, beta] = loadProof(root)
    pool = await startInstallation(alpha!)
    other = await startInstallation(beta!)
  }, 300_000)

  afterAll(async () => {
    await Promise.all([pool?.end(), other?.end()])
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('paginates ties after filtering by actor and kind, keeping unknown actions out of the page', async () => {
    const call = page(pool)
    await pool.query(`INSERT INTO activity (id, at, person_id, kind, target)
      SELECT 'event-' || n, $1, $2, 'person.renamed', $3 FROM generate_series(1, $4::int) AS n`,
      [now, FIXTURE.member, owner.id, ACTIVITY_PAGE_SIZE + 1])
    await pool.query(`INSERT INTO activity (id, at, person_id, kind, target) VALUES
      ('earlier', $1, $2, 'person.removed', $3), ('another', $4, $3, 'person.renamed', $2),
      ('private', $4, $2, 'person.secret', 'private'), ('unknown', $4, $2, 'channel.deleted', 'private')`,
      [now - 1, FIXTURE.member, owner.id, now + 1])
    const filter = { personId: FIXTURE.member, kind: 'person' }
    const first = await call('activity', { ...filter, limit: 1000 })
    expect(first).toHaveLength(ACTIVITY_PAGE_SIZE)
    expect(first.every((e) => e.at === now && e.kind === 'person.renamed' && e.personId === FIXTURE.member && e.target === owner.id)).toBe(true)
    const last = first.at(-1)!
    const next = await call('activity', { ...filter, before: last.at, beforeId: last.id })
    expect(next.map((e) => e.at)).toEqual([now, now - 1])
    expect(new Set([...first, ...next].map((e) => e.id)).size).toBe(ACTIVITY_PAGE_SIZE + 2)
    expect(await call('activity', { ...filter, before: now })).toEqual([next[1]])
    expect(await call('activity', { ...filter, kind: 'person.removed' })).toEqual([next[1]])
    expect(await call('activity', { kind: 'person.secret' })).toEqual([])
    expect(await call('activity', { kind: '%' })).toEqual([])
    expect(await page(other)('activity')).toEqual([])
  })

  it('requires an active admin or owner even when a custom role can manage members', async () => {
    const admin = new PostgresAdministration(pool)
    const call = page(pool, { ...owner, id: FIXTURE.member })
    const { role } = await admin.createRole(owner.id, { name: 'Gestão', permissions: ['manage_members'] })
    await admin.changePersonRoles(owner.id, FIXTURE.member, { add: [role.id], remove: [] })
    expect(await admin.can(FIXTURE.member, 'manage_members')).toBe(true)
    await expect(call('activity', { personId: owner.id })).rejects.toBeInstanceOf(Refusal)
    await expect(call('removedPeople')).rejects.toBeInstanceOf(Refusal)
    await admin.setBaseRole(owner.id, FIXTURE.member, 'admin', now)
    await expect(call('removedPeople', { includeUnpurged: true })).rejects.toBeInstanceOf(Refusal)
    expect(await call('activity', { kind: 'person.role' })).toMatchObject([{ target: FIXTURE.member, detail: { from: 'member', to: 'admin' } }])
    expect(await call('removedPeople')).not.toContainEqual(expect.objectContaining({ id: FIXTURE.member }))
    await admin.removePerson(owner.id, FIXTURE.member, now - 31 * 86_400_000)
    await expect(call('activity')).rejects.toBeInstanceOf(Refusal)
    await expect(call('removedPeople')).rejects.toBeInstanceOf(Refusal)
  })

  it('uses the server clock for the inclusive 30-day window and omits profile and access data', async () => {
    const since = now - 30 * 86_400_000
    await pool.query(`INSERT INTO people (id, name, role, about, picture, access, created_at, removed_at)
      VALUES ('recent', 'Estrela', 'admin', '', NULL, NULL, 1, $4),
        ('edge', 'Lua', 'member', 'secret', 'secret', '{"mode":"picked"}', 1, $1),
        ('past', 'Sol', 'member', '', NULL, NULL, 1, $2), ('future', 'Mar', 'member', '', NULL, NULL, 1, $3)`,
      [since, since - 1, now + 1, now])
    const result = await page(pool)('removedPeople', { now: now + 1 })
    const all = () => page(pool)('removedPeople', { includeUnpurged: true })
    expect(await all()).toContainEqual(expect.objectContaining({ id: 'past' }))
    await pool.query("UPDATE people SET purged_at = $1 WHERE id = 'past'", [now])
    expect(await all()).not.toContainEqual(expect.objectContaining({ id: 'past' }))
    expect(result).toEqual([
      { id: 'recent', name: 'Estrela', role: 'admin', removedAt: now, about: '' },
      { id: 'edge', name: 'Lua', role: 'member', removedAt: since, about: '' }
    ])
    expect(await page(other)('removedPeople')).toEqual([])
  })
})
