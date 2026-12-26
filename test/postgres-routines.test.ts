import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresRoutines, routineFromRow } from '../src/core/postgres/routines'
import { L } from '../src/shared/lang'
import type { RoutineInput } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const { owner, member, general, closed } = FIXTURE
const now = new Date(2030, 0, 7, 8).getTime() // Monday, local time
const input: RoutineInput = {
  name: 'Morning digest', prompt: 'Summarize new requests', agentId: 'scribe', conversationId: general,
  schedule: { days: [1, 3], time: '09:00', times: ['09:00', '14:00'] }, enabled: true
}

it.each(['1,3', '[1, 3]'])('reads weekdays saved as %s before full schedules', (days) => {
  const row = {
    id: 'old', name: 'Digest', prompt: 'Summarize', agentId: 'scribe', conversationId: general, scope: 'channel' as const,
    owner, schedule: null, days, time: '13:00', enabled: false, nextAt: 123, lastAt: 0, createdAt: 0, revision: 0
  }
  expect(routineFromRow(row)).toMatchObject({ schedule: { days: [1, 3], time: '13:00' }, lastAt: 0 })
  expect(routineFromRow(row)).not.toHaveProperty('nextAt')
  const legacy = routineFromRow({ ...row, enabled: true })
  expect(legacy.enabled).toBe(false)
  expect(legacy).not.toHaveProperty('nextAt')
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('timed routines on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let store: PostgresRoutines
  const gone = async (work: Promise<unknown>) => {
    await expect(work).rejects.toEqual(new Refusal(L('core.index.thatRoutineNoLongerExists')))
  }
  const find = async (who: string, id: string) => (await store.list(who)).find((r) => r.id === id)

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-routines-')), 'proof')
    await prepareProof(root)
    pool = await startInstallation(loadProof(root)[0]!)
    store = new PostgresRoutines(pool)
    await pool.query(`INSERT INTO people (id, name, role, created_at) VALUES
      ('admin', 'Channel admin', 'admin', 1), ('reader', 'Reader', 'member', 1), ('former', 'Former', 'member', 1)`)
    await pool.query("UPDATE people SET removed_at = 2 WHERE id = 'former'")
    await pool.query(`UPDATE people SET access = '{"mode":"picked","agents":[],"channels":["conversation-general"],"sectors":[]}' WHERE id = 'reader'`)
    await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES
      ('scribe', 'Scribe', 'scribe', 1, 1), ('other', 'Other', 'other', 1, 1)`)
    await pool.query("UPDATE conversations SET agent_ids = '{scribe}' WHERE id IN ($1, $2)", [general, closed])
    await pool.query(`INSERT INTO conversations (id, kind, name, owner, created_at)
      VALUES ('member-dm', 'dm', 'scribe', $1, 1), ('owner-dm', 'dm', 'scribe', $2, 1)`, [member, owner])
    await pool.query(`INSERT INTO conversations (id, kind, name, closed, pair, archived, agent_ids, created_at) VALUES
      ('pair', 'channel', 'pair', true, true, false, '{}', 1),
      ('parked', 'channel', 'parked', true, false, true, '{scribe}', 1),
      ('temporary', 'channel', 'temporary', true, false, false, '{scribe}', 1)`)
    await pool.query(`INSERT INTO conversation_people (conversation_id, person_id, joined_at)
      VALUES ('pair', $1, 1), ('pair', $2, 1), ('parked', $1, 1), ('temporary', $1, 1)`, [member, owner])
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('persists the schedule and server-owned fields, preserving history when edited or paused', async () => {
    const forged = { ...input, owner, createdAt: 8, lastAt: 9, nextAt: 10, watchers: [owner] }
    const saved = await store.save(member, forged, now)
    expect(saved).toMatchObject({ ...input, scope: 'me', owner: member, createdAt: now, nextAt: new Date(2030, 0, 7, 9).getTime() })
    expect(saved).not.toHaveProperty('lastAt')
    expect(saved).not.toHaveProperty('watchers')
    expect(await new PostgresRoutines(pool).list(member)).toContainEqual(saved)
    await pool.query('UPDATE routines SET last_at = $1 WHERE id = $2', [now, saved.id])
    const firstOnly = { ...saved.schedule, times: undefined }
    const paused = await store.save(member, { ...saved, schedule: firstOnly, name: 'Evening', enabled: false }, now + 1)
    expect(paused).toMatchObject({ name: 'Evening', owner: member, createdAt: now, lastAt: now, schedule: saved.schedule })
    const single = await store.save(member, { ...paused, schedule: { ...firstOnly, times: [firstOnly.time] } }, now + 1)
    expect(single.schedule).not.toHaveProperty('times')
    expect(paused).not.toHaveProperty('nextAt')
    expect((await pool.query('SELECT next_at FROM routines WHERE id = $1', [saved.id])).rows).toEqual([{ next_at: null }])
    const schedule = { date: '2030-01-08', days: [2], time: '18:15', once: true }
    const resumed = await store.save(member, { ...paused, enabled: true, schedule }, now + 2)
    expect(resumed.nextAt).toBe(new Date(2030, 0, 8, 18, 15).getTime())
    expect((await find(member, saved.id))?.schedule).toEqual(schedule)
    await store.remove(member, saved.id)
    expect(await find(member, saved.id)).toBeUndefined()
    await gone(store.save(member, saved, now))
  })

  it('keeps a personal routine private even in an open channel and refuses changes of scope', async () => {
    const saved = await store.save(member, input, now)
    for (const who of [owner, 'admin']) {
      expect(await find(who, saved.id)).toBeUndefined()
      await gone(store.save(who, saved, now))
      await gone(store.save(who, { ...saved, scope: 'channel' }, now))
      await gone(store.remove(who, saved.id))
      await gone(store.watch(who, saved.id, true))
    }
    await gone(store.watch(member, saved.id, true))
    await gone(store.save(member, { ...saved, scope: 'channel' }, now))
    expect(await find(member, saved.id)).toEqual(saved)
    await store.remove(member, saved.id)
    const personal = await store.save(owner, input, now)
    await gone(store.save(owner, { ...personal, scope: 'channel' }, now))
    await store.remove(owner, personal.id)
  })

  it('requires a matching personal DM or a readable, active channel with the agent fixed in it', async () => {
    const dm = await store.save(member, { ...input, conversationId: 'member-dm' }, now)
    expect(await find(member, dm.id)).toEqual(dm)
    expect(await find(owner, dm.id)).toBeUndefined()
    for (const conversationId of ['owner-dm', 'pair', 'parked', closed, 'missing']) {
      await gone(store.save(member, { ...input, conversationId }, now))
    }
    await gone(store.save(owner, { ...input, scope: 'channel', conversationId: 'owner-dm' }, now))
    await gone(store.save(member, { ...dm, agentId: 'other' }, now))
    await gone(store.save(member, { ...input, agentId: 'other' }, now))
    await gone(store.save('reader', input, now))
    await expect(store.list('former')).rejects.toBeInstanceOf(Refusal)
    await expect(store.save('former', input, now)).rejects.toBeInstanceOf(Refusal)
    await store.remove(member, dm.id)
  })

  it('reserves management for base admins, makes watches personal and drops them on a channel move', async () => {
    const channel = { ...input, scope: 'channel' as const }
    await pool.query("INSERT INTO roles (id, name, permissions, created_at, updated_at) VALUES ('editor', 'Editor', '{manage_agents}', 1, 1)")
    await pool.query("INSERT INTO person_roles (person_id, role_id, granted_at) VALUES ($1, 'editor', 1)", [member])
    await gone(store.save(member, channel, now))
    const saved = await store.save(owner, channel, now)
    expect(saved.owner).toBe(owner)
    await gone(store.save(owner, { ...saved, scope: 'me' }, now))
    await gone(store.save(member, saved, now))
    await gone(store.remove(member, saved.id))
    expect(await find('reader', saved.id)).toBeUndefined()
    await gone(store.watch('reader', saved.id, true))
    await Promise.all([store.watch(member, saved.id, true), store.watch(member, saved.id, true)])
    expect((await find(member, saved.id))?.watchers).toEqual([member])
    expect(await find(owner, saved.id)).toEqual(saved)
    await store.watch('admin', saved.id, true)
    const taken = await store.save('admin', { ...saved, scope: undefined, name: 'Afternoon' }, now)
    expect(taken).toMatchObject({ scope: 'channel', owner: 'admin', watchers: ['admin'] })
    expect((await find(member, saved.id))?.watchers).toEqual([member])
    await store.watch('admin', saved.id, false)
    expect((await find('admin', saved.id))?.watchers).toBeUndefined()
    await store.save(owner, { ...saved, conversationId: closed }, now)
    expect((await pool.query('SELECT * FROM routine_watchers WHERE routine_id = $1', [saved.id])).rowCount).toBe(0)
    for (const who of [member, 'admin']) {
      expect(await find(who, saved.id)).toBeUndefined()
      await gone(store.watch(who, saved.id, true))
      await gone(store.save(who, saved, now))
      await gone(store.remove(who, saved.id))
    }
    await store.watch(owner, saved.id, true)
    await store.remove(owner, saved.id)
    expect((await pool.query('SELECT * FROM routine_watchers WHERE routine_id = $1', [saved.id])).rowCount).toBe(0)
  })

  it('checks current invocation rights when saving, even if reading a channel and watching remain allowed', async () => {
    const personal = await store.save(member, input, now)
    const channel = await store.save(owner, { ...input, scope: 'channel' }, now)
    const { permissions } = (await pool.query('SELECT permissions FROM member_permissions')).rows[0]
    try {
      await pool.query("UPDATE member_permissions SET permissions = '{post,talk_to_agents}'")
      await gone(store.save(member, { ...input, conversationId: 'member-dm' }, now))
      await pool.query("UPDATE member_permissions SET permissions = '{post}'")
      await gone(store.save(member, personal, now))
      await store.watch(member, channel.id, true)
      expect((await find(member, channel.id))?.watchers).toEqual([member])
      await store.remove(member, personal.id)
    } finally {
      await pool.query('UPDATE member_permissions SET permissions = $1', [permissions])
      await store.remove(owner, channel.id)
    }
  })

  it('refuses archived agents, hiding their routines until they return', async () => {
    const saved = await store.save(owner, { ...input, scope: 'channel' }, now)
    await pool.query("UPDATE agents SET archived_at = 2 WHERE id = 'scribe'")
    try {
      expect(await find(owner, saved.id)).toBeUndefined()
      await gone(store.save(owner, saved, now))
      await gone(store.watch(member, saved.id, true))
    } finally {
      await pool.query("UPDATE agents SET archived_at = NULL WHERE id = 'scribe'")
    }
    expect(await find(owner, saved.id)).toEqual(saved)
    await store.remove(owner, saved.id)
  })

  it('waits for the channel before locking the routine and rechecks access after a revocation', async () => {
    const saved = await store.save(member, { ...input, conversationId: 'temporary' }, now)
    const hold = await pool.connect()
    try {
      await hold.query('BEGIN')
      const { pid } = (await hold.query("SELECT pg_backend_pid() AS pid FROM conversations WHERE id = 'temporary' FOR UPDATE")).rows[0]
      const edit = store.save(member, { ...saved, name: 'Late change' }, now).catch((error: unknown) => error)
      const waiting = async () => (await pool.query('SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rowCount
      await expect.poll(waiting, { timeout: 5000 }).toBe(1)
      await hold.query('SELECT 1 FROM routines WHERE id = $1 FOR UPDATE NOWAIT', [saved.id])
      await hold.query("DELETE FROM conversation_people WHERE conversation_id = 'temporary'")
      await hold.query('COMMIT')
      expect(await edit).toBeInstanceOf(Refusal)
    } finally {
      await hold.query('ROLLBACK')
      hold.release()
    }
    expect(await find(member, saved.id)).toBeUndefined()
    await gone(store.save(member, { ...saved, conversationId: general }, now))
    await gone(store.remove(owner, saved.id))
    await store.remove(member, saved.id)
    expect((await pool.query('SELECT * FROM routines WHERE id = $1', [saved.id])).rowCount).toBe(0)
  }, 15_000)
})
