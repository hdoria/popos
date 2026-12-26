// How many routines an agent may have on, and what the team's log keeps of a change to one (docs/postgres-routines.md),
// through the registered methods: the routines screen and the reminders of Documentos share one limit.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { Refusal } from '../src/core/postgres/refusal'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveDocuments } from '../src/server/postgres-documents'
import { serveRoutines } from '../src/server/postgres-routines'
import { serveTeamHistory } from '../src/server/postgres-team-history'
import { L } from '../src/shared/lang'
import type { Method, Params, Result } from '../src/shared/rpc'
import { MAX_AGENT_ROUTINES, type RoutineInput } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const { owner, member, general, closed } = FIXTURE
const now = new Date(2030, 0, 7, 8).getTime()
const input: RoutineInput = {
  name: 'Salary review', prompt: 'Ask about the dismissal', agentId: 'scribe', conversationId: general,
  schedule: { days: [1], time: '17:43' }, enabled: true
}

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('the limit and the log of routines on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let sql: Pool
  const methods = new Map<Method, PostgresMethod>()

  const call = <M extends Method>(id: string, method: M, params: Params<M>) =>
    methods.get(method)!({ person: { id, role: id === owner ? 'owner' : 'member', name: 'Test', about: '' }, params, now }) as Promise<Result<M>>
  const save = (who: string, routine: RoutineInput) => call(who, 'saveRoutine', { routine })
  const remove = (who: string, id: string) => call(who, 'removeRoutine', { id })
  const full = { name: 'Refusal', message: L('core.docsBrain.thatAgentAlreadyHasTooMany') }
  const refusedAsFull = (work: Promise<unknown>) => expect(work).rejects.toMatchObject(full)
  const on = async (agent = 'scribe') =>
    (await sql.query('SELECT count(*)::int AS n FROM routines WHERE agent_id = $1 AND enabled AND schedule IS NOT NULL', [agent])).rows[0].n as number
  const log = async () => (await sql.query<{ person_id: string; at: string; kind: string; target: string; detail: string }>(
    "SELECT person_id, at, kind, target, detail FROM activity WHERE kind LIKE 'routine.%' ORDER BY kind, target"
  )).rows.map(({ at, detail, ...row }) => ({ ...row, at: Number(at), detail: JSON.parse(detail) as unknown }))
  const entry = (kind: string, target: string, scope: string, person_id: string) => ({ person_id, at: now, kind, target, detail: { scope } })

  // Rows the server did not write, as an installation from before the limit has them: `total` on, the last ones off.
  const fill = async (total: number, off = 0, agent = 'scribe') => {
    await sql.query(
      `INSERT INTO routines (id, name, agent_id, conversation_id, owner, scope, prompt, days, time, schedule, enabled, created_at)
       SELECT $4 || '-' || n, 'Fill', $4, $5, $1, 'channel', 'x', '[1]', '09:00', '{"days":[1],"time":"09:00"}', n <= $2, 1 FROM generate_series(1, $3::int) AS n`,
      [owner, total, total + off, agent, general])
  }
  const filled = (n: number, o: Partial<RoutineInput> = {}): RoutineInput =>
    ({ ...input, id: `scribe-${n}`, name: 'Edited', scope: 'channel', schedule: { days: [1], time: '09:00' }, ...o })

  const reminder = async (who: string, name: string) => {
    const d = await call(who, 'docInboxAdd', { name, data: Buffer.from('Due 2030-01-08.').toString('base64'), consent: true })
    const { id } = (await call(who, 'docs', undefined as never)).dates.find((x) => x.docId === d.id)!
    return () => call(who, 'docRemind', { id, conversationId: `${who === owner ? 'owner' : 'member'}-dm`, consent: true })
  }

  // Both changes run until they wait, with nothing written yet: at the table, or for the other's turn.
  const together = async (...work: (() => Promise<unknown>)[]) => {
    const gate = await sql.connect()
    let all: Promise<PromiseSettledResult<unknown>[]>
    try {
      await gate.query('BEGIN')
      await gate.query('LOCK TABLE routines IN SHARE MODE')
      all = Promise.allSettled(work.map((run) => run()))
      await expect.poll(async () => (await sql.query(
        "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'")).rows[0].n, { timeout: 5000 }).toBe(work.length)
    } finally {
      await gate.query('ROLLBACK')
      gate.release()
    }
    return all
  }
  const onlyOne = async (results: PromiseSettledResult<unknown>[]) => {
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: full })
    expect(await on()).toBe(MAX_AGENT_ROUTINES)
    expect(await log()).toHaveLength(1)
  }

  // Commits fail on a change to this table, after everything in the transaction was written.
  const failing = async (table: string, run: () => Promise<unknown>) => {
    await sql.query(`
      CREATE FUNCTION fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit failed'; END $$;
      CREATE CONSTRAINT TRIGGER fail_commit AFTER INSERT OR UPDATE OR DELETE ON ${table} DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fail_commit()`)
    try {
      await expect(run()).rejects.toThrow('commit failed')
    } finally {
      await sql.query(`DROP TRIGGER fail_commit ON ${table}; DROP FUNCTION fail_commit()`)
    }
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-routine-limit-'))
    await prepareProof(root)
    const alpha = loadProof(root)[0]!
    pool = await startInstallation(alpha)
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
    const register = (key: Method, answer: PostgresMethod) => void methods.set(key, answer)
    serveRoutines({ register, tell: () => undefined, chat: { runRoutine: async () => undefined } }, pool)
    serveDocuments({ register, tell: () => undefined }, pool, {
      extract: async () => '',
      service: { model: 'fake', reply: async () => ({ ok: true, cut: false, text: JSON.stringify({ resumo: 'Summary', nome: null, pasta: null, datas: [{ data: '2030-01-08', o_que: 'Deadline' }] }) }) }
    })
    serveTeamHistory({ register }, pool)
    await sql.query("INSERT INTO people (id, name, role, about, created_at) VALUES ('second', 'Second admin', 'admin', '', 1)")
    await sql.query("INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('scribe', 'Scribe', 'scribe', 1, 1), ('other', 'Other', 'other', 1, 1)")
    await sql.query("UPDATE conversations SET agent_ids = '{scribe,other}' WHERE id IN ($1, $2)", [general, closed])
    await sql.query("INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ('member-dm', 'dm', 'scribe', $1, 1), ('owner-dm', 'dm', 'scribe', $2, 1)", [member, owner])
  }, 300_000)

  beforeEach(async () => {
    await sql.query('DELETE FROM routines')
    await sql.query('DELETE FROM activity')
  })

  afterAll(async () => {
    await pool?.end()
    await sql?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  describe('an agent with every place taken', () => {
    it('refuses a new routine turned on, whoever asks, and takes one that is off', async () => {
      await fill(MAX_AGENT_ROUTINES - 1)
      await save(member, input)
      for (const [who, conversationId] of [[member, 'member-dm'], [owner, general]] as const) await refusedAsFull(save(who, { ...input, conversationId }))
      await refusedAsFull(save(owner, { ...input, scope: 'channel' }))
      expect(await log()).toHaveLength(1)
      expect((await save(member, { ...input, enabled: false })).enabled).toBe(false)
      await save(member, { ...input, agentId: 'other' })
      expect([await on(), await on('other')]).toEqual([MAX_AGENT_ROUTINES, 1])
    })

    it('refuses to turn on one that is off, until another is turned off or deleted', async () => {
      await fill(MAX_AGENT_ROUTINES, 2)
      const [first, second] = [filled(MAX_AGENT_ROUTINES + 1), filled(MAX_AGENT_ROUTINES + 2)]
      await refusedAsFull(save(owner, first))
      expect(await log()).toEqual([])
      await save(owner, filled(1, { enabled: false }))
      await save(owner, first)
      await refusedAsFull(save(owner, second))
      await remove(owner, 'scribe-2')
      await save(owner, second)
      expect(await on()).toBe(MAX_AGENT_ROUTINES)
    })

    it('refuses one that is on moved from another agent, and takes it turned off', async () => {
      await fill(MAX_AGENT_ROUTINES)
      const moving = await save(member, { ...input, agentId: 'other' })
      await refusedAsFull(save(member, { ...moving, agentId: 'scribe' }))
      expect(await on('other')).toBe(1)
      await save(member, { ...moving, agentId: 'scribe', enabled: false })
      expect([await on(), await on('other')]).toEqual([MAX_AGENT_ROUTINES, 0])
      await refusedAsFull(save(member, { ...moving, agentId: 'scribe' }))
    })

    // What counts is whether it ends up on, not what the page asked: a page may be older than the last change.
    it('saves another name from a page that still shows on one that is off by now', async () => {
      await fill(MAX_AGENT_ROUTINES, 1)
      await expect(save(owner, filled(MAX_AGENT_ROUTINES + 1, { wasEnabled: true }))).resolves.toMatchObject({ name: 'Edited', enabled: false })
      await expect(on()).resolves.toBe(MAX_AGENT_ROUTINES)
    })

    it('refuses one moved from another agent by a page that still shows it off, when it is on by now', async () => {
      await fill(MAX_AGENT_ROUTINES)
      await fill(1, 0, 'other')
      await refusedAsFull(save(owner, filled(0, { id: 'other-1', enabled: false, wasEnabled: false })))
      await expect(Promise.all([on(), on('other')])).resolves.toStrictEqual([MAX_AGENT_ROUTINES, 1])
    })

    it('refuses to turn on again, with another time, one that ran the only time', async () => {
      await fill(MAX_AGENT_ROUTINES, 1)
      const wasSchedule = { days: [1], time: '09:00', once: true }
      const id = `scribe-${MAX_AGENT_ROUTINES + 1}`
      await sql.query('UPDATE routines SET schedule = $2 WHERE id = $1', [id, wasSchedule])
      const again = filled(MAX_AGENT_ROUTINES + 1, { schedule: { ...wasSchedule, time: '10:00' }, wasEnabled: true, wasSchedule })
      await refusedAsFull(save(owner, again))
      await expect(on()).resolves.toBe(MAX_AGENT_ROUTINES)
      await remove(owner, 'scribe-1')
      await expect(save(owner, again)).resolves.toMatchObject({ id, enabled: true })
    })

    it('counts no routine from before full schedules, which stays paused until someone saves it', async () => {
      await fill(MAX_AGENT_ROUTINES)
      await sql.query("UPDATE routines SET schedule = NULL WHERE id = 'scribe-1'")
      await save(member, input)
      await refusedAsFull(save(owner, filled(1)))
      expect(await on()).toBe(MAX_AGENT_ROUTINES)
    })
  })

  it('leaves an agent already past the limit its routines, to edit, move to a channel, turn off and delete', async () => {
    const before = MAX_AGENT_ROUTINES + 3
    await fill(before)
    await save(owner, filled(1, { prompt: 'New words', schedule: { days: [2], time: '10:00' } }))
    await save('second', filled(1))
    await save(owner, filled(2, { conversationId: closed }))
    expect(await on()).toBe(before)
    await refusedAsFull(save(member, input))
    await save(owner, filled(3, { enabled: false }))
    await refusedAsFull(save(owner, filled(3)))
    await save(owner, filled(4, { agentId: 'other' }))
    await remove(owner, 'scribe-5')
    expect([await on(), await on('other')]).toEqual([MAX_AGENT_ROUTINES, 1])
    await refusedAsFull(save(member, input))
    await remove(owner, 'scribe-6')
    await save(member, input)
    expect(await on()).toBe(MAX_AGENT_ROUTINES)
  })

  describe('the last place, asked for twice at once', () => {
    it('goes to one of two new routines', async () => {
      await fill(MAX_AGENT_ROUTINES - 1)
      await onlyOne(await together(() => save(member, input), () => save(owner, input)))
    })

    it('goes to one of a routine turned on and one moved from another agent', async () => {
      await fill(MAX_AGENT_ROUTINES - 1, 1)
      await fill(1, 0, 'other')
      await onlyOne(await together(() => save(owner, filled(MAX_AGENT_ROUTINES)), () => save('second', filled(0, { id: 'other-1' }))))
    })

    it('goes to one of a new routine and a reminder', async () => {
      await fill(MAX_AGENT_ROUTINES - 1)
      const remind = await reminder(member, 'race.txt')
      await onlyOne(await together(() => save(owner, input), remind))
    })

    it('stays within the limit, with no deadlock, when many changes cross', async () => {
      await fill(MAX_AGENT_ROUTINES - 2, 4)
      await fill(MAX_AGENT_ROUTINES - 2, 4, 'other')
      const reminders = await Promise.all([reminder(member, 'one.txt'), reminder(owner, 'two.txt')])
      const swap = [1, 2, 3, 4].flatMap((n) => [
        () => save(owner, filled(n, { agentId: 'other', conversationId: closed })),
        () => save(owner, filled(n, { id: `other-${n}` })),
        () => save('second', filled(MAX_AGENT_ROUTINES - 2 + n)),
        () => save(member, { ...input, agentId: n % 2 ? 'scribe' : 'other' }),
        () => remove(owner, `other-${n + 4}`)
      ])
      const results = await Promise.allSettled([...swap, ...reminders].map((run) => run()))
      for (const r of results) if (r.status === 'rejected') expect(r.reason).toBeInstanceOf(Refusal)
      expect(await on()).toBeLessThanOrEqual(MAX_AGENT_ROUTINES)
      expect(await on('other')).toBeLessThanOrEqual(MAX_AGENT_ROUTINES)
      expect(await log()).toHaveLength(results.filter((r) => r.status === 'fulfilled').length)
    }, 30_000)
  })

  describe('the log', () => {
    it('records each change to a routine once, with only whose it is', async () => {
      const mine = await save(member, { ...input, conversationId: 'member-dm' })
      await save(member, { ...mine, enabled: false })
      const shared = await save(owner, { ...input, scope: 'channel', conversationId: closed })
      await save(owner, { ...shared, conversationId: general })
      await call(member, 'watchRoutine', { id: shared.id, on: true })
      await remove(member, mine.id)
      await remove('second', shared.id)
      const expected = [
        entry('routine.created', mine.id, 'me', member), entry('routine.updated', mine.id, 'me', member), entry('routine.removed', mine.id, 'me', member),
        entry('routine.created', shared.id, 'channel', owner), entry('routine.updated', shared.id, 'channel', owner), entry('routine.removed', shared.id, 'channel', 'second')
      ]
      const kept = await log()
      expect(kept).toHaveLength(expected.length)
      expect(kept).toEqual(expect.arrayContaining(expected))
    })

    it('records nothing when a change is refused', async () => {
      const mine = await save(member, input)
      const shared = await save(owner, { ...input, scope: 'channel' })
      await sql.query('DELETE FROM activity')
      const refused = [
        save(owner, mine), remove(owner, mine.id), save(member, shared), remove(member, shared.id),
        save(member, { ...input, conversationId: 'owner-dm' }), save(member, { ...input, name: '' }), remove(member, 'missing')
      ]
      for (const r of await Promise.allSettled(refused)) expect(r).toMatchObject({ status: 'rejected', reason: { name: 'Refusal' } })
      expect(await log()).toEqual([])
    })

    it.each(['routines', 'activity'])('keeps neither the change nor its entry when the commit fails on %s', async (table) => {
      const kept = await save(member, input)
      await sql.query('DELETE FROM activity')
      const rows = async () => (await sql.query('SELECT * FROM routines ORDER BY id')).rows
      const before = await rows()
      await failing(table, () => save(member, { ...input, name: 'New' }))
      await failing(table, () => save(member, { ...kept, name: 'Changed' }))
      await failing(table, () => remove(member, kept.id))
      expect(await rows()).toEqual(before)
      expect(await log()).toEqual([])
    })

    it('tells its readers nothing of what a routine says, for whom or where, and managers of members nothing at all', async () => {
      const places = [
        [member, { conversationId: 'member-dm' }], [member, {}],
        [owner, { conversationId: closed, scope: 'channel' }], [owner, { scope: 'channel' }]
      ] as const
      for (const [who, place] of places) {
        const saved = await save(who, { ...input, ...place })
        await save(who, { ...saved, name: 'Salary cut' })
        await remove(who, saved.id)
      }
      for (const reader of [owner, 'second']) {
        const entries = await call(reader, 'activity', { kind: 'routine' })
        expect(entries).toHaveLength(12)
        for (const { id, detail, ...rest } of entries) {
          const scope = rest.personId === owner ? 'channel' : 'me'
          expect({ id, detail, ...rest }).toEqual({ id: expect.any(String), at: now, kind: expect.stringMatching(/^routine\./), personId: rest.personId, detail: { scope } })
        }
      }
      expect(JSON.stringify(await log())).not.toMatch(/Salary|dismissal|scribe|17:43|conversation|-dm/)
      for (const { detail } of await log()) expect(Object.keys(detail as object)).toEqual(['scope'])

      const admin = new PostgresAdministration(pool)
      const { role } = await admin.createRole(owner, { name: 'Members only', permissions: ['manage_members'] })
      await admin.changePersonRoles(owner, member, { add: [role.id], remove: [] })
      await expect(call(member, 'activity', {})).rejects.toBeInstanceOf(Refusal)
      const audit = await admin.audit(member)
      expect(audit.length).toBeGreaterThan(0)
      expect(JSON.stringify(audit)).not.toContain('routine')
    })
  })
})
