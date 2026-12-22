// What Documentos leaves in the team's log on PostgreSQL (docs/postgres-documents.md), through the registered methods:
// one entry per change, in its transaction, with no name its readers could not see; and the limit on reminders.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { DOCS_LOCK } from '../src/core/postgres/documents'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresRoutines } from '../src/core/postgres/routines'
import type { PostgresMethod } from '../src/server/postgres-chat'
import { serveDocuments } from '../src/server/postgres-documents'
import { serveTeamHistory } from '../src/server/postgres-team-history'
import { noAccess, type Doc, type DocFolder, type FolderAccess } from '../src/shared/docs'
import { L } from '../src/shared/lang'
import type { Method, Params, Result } from '../src/shared/rpc'
import { MAX_AGENT_ROUTINES } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const now = new Date(2030, 0, 7, 8).getTime()
const data = Buffer.from('Confidential terms. Due 2030-01-08.').toString('base64')
const editable: FolderAccess = { ...noAccess(), people: { [member]: 'edit' } }

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('the team log of Documentos on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let sql: Pool
  const methods = new Map<Method, PostgresMethod>()

  const call = <M extends Method>(id: string, method: M, params: Params<M>) =>
    methods.get(method)!({ person: { id, role: id === owner ? 'owner' : 'member', name: 'Test', about: '' }, params, now }) as Promise<Result<M>>
  const log = async () => (await sql.query<{ person_id: string; at: string; kind: string; target: string; detail: string }>(
    "SELECT person_id, at, kind, target, detail FROM activity WHERE kind LIKE 'document.%' OR kind LIKE 'routine.%' ORDER BY kind, target"
  )).rows.map(({ at, detail, ...row }) => ({ ...row, at: Number(at), detail: JSON.parse(detail) as unknown }))
  const entry = (kind: string, target: string, detail: unknown, person_id: string = owner) => ({ person_id, at: now, kind, target, detail })
  const refused = (operation: Promise<unknown>) => expect(operation).rejects.toBeInstanceOf(Refusal)

  const folder = (name: string, o: { parentId?: string | null; access?: FolderAccess | null } = {}): Promise<DocFolder> =>
    call(owner, 'docFolderSave', { parentId: null, name, rule: '', ...o })
  const change = (f: DocFolder, o: Partial<Params<'docFolderSave'>>, who: string = owner) =>
    call(who, 'docFolderSave', { id: f.id, parentId: f.parentId, name: f.name, rule: f.rule, ...o })
  const tree = (who: string) => call(who, 'docs', undefined as never)
  const personal = async (who: string) => (await tree(who)).folders.find((f) => f.privateTo === who && !f.parentId)!
  const add = (who: string, folderId: string, name: string) => call(who, 'docAdd', { folderId, name, data })
  const move = async (who: string, d: Doc, folderId: string, name?: string) => call(who, 'docMove', {
    id: d.id, folderId, version: d.version, audience: (await tree(who)).folders.find((f) => f.id === folderId)?.audience, ...(name ? { name } : {})
  })

  // Commits fail on a change to this table, after everything in the transaction was written.
  async function failing(table: string, run: () => Promise<void>): Promise<void> {
    await sql.query(`
      CREATE FUNCTION fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'commit failed'; END $$;
      CREATE CONSTRAINT TRIGGER fail_commit AFTER INSERT OR UPDATE OR DELETE ON ${table} DEFERRABLE INITIALLY DEFERRED
        FOR EACH ROW EXECUTE FUNCTION fail_commit()`)
    try {
      await run()
    } finally {
      await sql.query(`DROP TRIGGER fail_commit ON ${table}; DROP FUNCTION fail_commit()`)
    }
  }

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-document-audit-'))
    await prepareProof(root)
    const alpha = loadProof(root)[0]!
    pool = await startInstallation(alpha)
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
    const register = (key: Method, answer: PostgresMethod) => void methods.set(key, answer)
    serveDocuments({ register, tell: () => undefined }, pool, {
      extract: async () => '',
      service: { model: 'fake', reply: async () => ({ ok: true, cut: false, text: JSON.stringify({ resumo: 'Summary', nome: null, pasta: null, datas: [{ data: '2030-01-08', o_que: 'Confidential deadline' }] }) }) }
    })
    serveTeamHistory({ register }, pool)
    await sql.query("INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('scribe', 'Scribe', 'scribe', 1, 1)")
    await sql.query("INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ('member-dm', 'dm', 'scribe', $1, 1), ('owner-dm', 'dm', 'scribe', $2, 1)", [member, owner])
  }, 300_000)

  beforeEach(async () => {
    await sql.query('DELETE FROM activity')
    await sql.query("DELETE FROM routines WHERE agent_id = 'scribe'")
  })

  afterAll(async () => {
    await pool?.end()
    await sql?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  describe('document.folder_access', () => {
    it('records a change of who sees a team folder under its new path, and nothing for any other change', async () => {
      const top = await folder('Finance', { access: noAccess() })
      const inner = await folder('Payroll', { parentId: top.id })
      const mine = await call(member, 'docFolderSave', { parentId: (await personal(member)).id, name: 'Diary', rule: '' })
      await change(mine, { name: 'Diary 2' }, member)
      await change(top, { rule: 'Invoices' })
      await change(top, { access: noAccess() })
      await change(top, { needsApproval: true })
      // Its own access now says what it already got from above: no one gains or loses anything.
      await change(inner, { access: noAccess() })
      expect(await log()).toEqual([])
      await change(inner, { name: 'Salaries', access: editable })
      expect(await log()).toEqual([entry('document.folder_access', inner.id, { name: 'Finance › Salaries' })])
    })

    it('records agents allowed or removed, and access dropped to follow the folder above', async () => {
      const f = await folder('Contracts', { access: editable })
      await change(f, { access: { ...editable, agents: { scribe: 'read' } } })
      await change(f, { access: { ...editable, agents: {} } })
      await change(f, { access: null })
      expect((await log()).map((e) => e.detail)).toEqual(Array(3).fill({ name: 'Contracts' }))
    })

    it('records a move only when it changes the access the folder gets from above', async () => {
      const [open, closed] = [await folder('Open', { access: editable }), await folder('Closed', { access: noAccess() })]
      const same = await folder('Same as open', { access: editable })
      const [inherits, own] = [await folder('Inherits', { parentId: open.id }), await folder('Own', { parentId: open.id, access: editable })]
      await change(own, { parentId: closed.id })
      await change(inherits, { parentId: same.id })
      expect(await log()).toEqual([])
      await change(inherits, { parentId: closed.id })
      expect(await log()).toEqual([entry('document.folder_access', inherits.id, { name: 'Closed › Inherits' })])
    })

    it('records nothing when it is refused or rolled back', async () => {
      const f = await folder('Refused', { access: editable })
      await refused(change(f, { access: { ...noAccess(), everyone: 'edit' } }, member))
      await failing('document_folders', async () => {
        await expect(change(f, { access: noAccess() })).rejects.toThrow('commit failed')
      })
      expect(await log()).toEqual([])
      expect((await tree(owner)).folders.find((x) => x.id === f.id)!.access!.people).toEqual(editable.people)
    })
  })

  describe('document.to_personal', () => {
    it('records where a file left the team from, by a move or by taking an arrival back, without its name', async () => {
      const parent = await folder('Legal', { access: noAccess() })
      const f = await folder('Disputes', { parentId: parent.id })
      const mine = await personal(owner)
      const moved = await add(owner, f.id, 'dismissal.txt')
      await move(owner, moved, mine.id, 'private-name.txt')
      const arrived = await call(owner, 'docInboxAdd', { name: 'arrived.txt', data })
      await move(owner, arrived, f.id)
      expect(await log()).toHaveLength(1)
      await call(owner, 'docUnfile', { id: arrived.id, version: arrived.version })
      const expected = [moved, arrived].map((d) => entry('document.to_personal', d.id, { folder: 'Legal › Disputes' }))
      const kept = await log()
      expect(kept).toHaveLength(2)
      expect(kept).toEqual(expect.arrayContaining(expected))
      expect(JSON.stringify(kept)).not.toMatch(/dismissal|private-name|arrived|Confidential/)
    })

    it('records nothing for a rename, a move inside the team or inside a personal folder, or a refusal', async () => {
      const [a, b] = [await folder('From', { access: editable }), await folder('To', { access: editable })]
      const mine = await personal(member)
      const inside = await call(member, 'docFolderSave', { parentId: mine.id, name: 'Inside', rule: '' })
      const own = await add(member, mine.id, 'own.txt')
      await move(member, own, inside.id)
      await move(member, own, a.id)
      await call(member, 'docRename', { id: own.id, name: 'renamed.txt' })
      await move(member, own, b.id)
      await refused(move(member, own, mine.id))
      expect(await log()).toEqual([])
    })

    it('records nothing when the move rolls back', async () => {
      const f = await folder('Rollback', { access: noAccess() })
      const d = await add(owner, f.id, 'stays.txt')
      const mine = await personal(owner)
      await failing('documents', async () => {
        await expect(move(owner, d, mine.id)).rejects.toThrow('commit failed')
      })
      expect(await log()).toEqual([])
      expect((await tree(owner)).docs.find((x) => x.id === d.id)!.folderId).toBe(f.id)
    })
  })

  describe('document.deleted', () => {
    it('keeps who deleted a team file for good and from where, once its history is gone', async () => {
      const parent = await folder('Archive', { access: editable })
      const f = await folder('2029', { parentId: parent.id })
      const d = await add(member, f.id, 'agreement.txt')
      await refused(call(owner, 'docPurge', { id: d.id }))
      await call(member, 'docTrash', { id: d.id })
      await refused(call(member, 'docPurge', { id: d.id }))
      await failing('documents', async () => {
        await expect(call(owner, 'docPurge', { id: d.id })).rejects.toThrow('commit failed')
      })
      expect(await log()).toEqual([])
      await call(owner, 'docPurge', { id: d.id })
      expect((await sql.query('SELECT 1 FROM document_events WHERE document_id = $1', [d.id])).rows).toEqual([])
      expect(await log()).toEqual([entry('document.deleted', d.id, { name: 'agreement.txt', folder: 'Archive › 2029' })])
      await refused(call(owner, 'docPurge', { id: d.id }))
      expect(await log()).toHaveLength(1)
    })

    it('says nothing about a file in a personal folder, nor about what goes with a removed person', async () => {
      const admin = new PostgresAdministration(pool)
      const mine = await personal(member)
      const d = await add(member, mine.id, 'diary.txt')
      await call(member, 'docTrash', { id: d.id })
      await call(member, 'docPurge', { id: d.id })
      await sql.query("INSERT INTO people (id, name, role, about, created_at) VALUES ('leaver', 'Leaver', 'member', '', 1)")
      await add('leaver', (await personal('leaver')).id, 'left.txt')
      await admin.removePerson(owner, 'leaver', now)
      await admin.purgePerson(owner, 'leaver', now)
      expect((await sql.query("SELECT 1 FROM documents WHERE owner = 'leaver'")).rows).toEqual([])
      expect(await log()).toEqual([])
    })

    it('does not delete the file when its entry cannot be written', async () => {
      const f = await folder('Kept', { access: noAccess() })
      const d = await add(owner, f.id, 'kept.txt')
      await call(owner, 'docTrash', { id: d.id })
      await failing('activity', async () => {
        await expect(call(owner, 'docPurge', { id: d.id })).rejects.toThrow('commit failed')
      })
      expect((await tree(owner)).docs.some((x) => x.id === d.id)).toBe(true)
    })
  })

  it('shows the entries only to the owner and admins, and keeps them from whoever only manages members', async () => {
    const f = await folder('Board', { access: noAccess() })
    const d = await add(owner, f.id, 'minutes.txt')
    await call(owner, 'docTrash', { id: d.id })
    await call(owner, 'docPurge', { id: d.id })
    expect(await call(owner, 'activity', { kind: 'document' })).toEqual([
      expect.objectContaining({ kind: 'document.deleted', personId: owner, detail: { name: 'minutes.txt', folder: 'Board' } })
    ])
    await refused(call(member, 'activity', {}))
    const admin = new PostgresAdministration(pool)
    const { role } = await admin.createRole(owner, { name: 'Members only', permissions: ['manage_members'] })
    await admin.changePersonRoles(owner, member, { add: [role.id], remove: [] })
    const audit = await admin.audit(member)
    expect(audit.length).toBeGreaterThan(0)
    expect(JSON.stringify(audit)).not.toMatch(/document\.|minutes|Board/)
  })

  describe('reminders', () => {
    const dated = async (who: string, name: string) => {
      const d = await call(who, 'docInboxAdd', { name, data, consent: true })
      return (await tree(who)).dates.find((x) => x.docId === d.id)!.id
    }
    const remind = (who: string, id: string) => call(who, 'docRemind', { id, conversationId: who === owner ? 'owner-dm' : 'member-dm', consent: true })
    const fill = (on: number, off = 0) => sql.query(
      `INSERT INTO routines (id, name, agent_id, conversation_id, owner, prompt, days, time, schedule, enabled, created_at)
       SELECT 'fill-' || n, 'Fill', 'scribe', 'owner-dm', $1, 'x', '[1]', '09:00', '{"days":[1],"time":"09:00"}', n <= $2, 1 FROM generate_series(1, $3::int) AS n`,
      [owner, on, on + off])
    const on = async () => Number((await sql.query("SELECT count(*) AS n FROM routines WHERE agent_id = 'scribe' AND enabled")).rows[0].n)
    const full = { message: L('core.docsBrain.thatAgentAlreadyHasTooMany') }

    it('records a reminder once, with nothing of the file or the date', async () => {
      const id = await dated(member, 'lease.txt')
      const { routineId } = await remind(member, id)
      expect(await remind(member, id)).toEqual({ routineId })
      expect(await log()).toEqual([entry('routine.created', routineId, { scope: 'me' }, member)])
      expect(await call(owner, 'activity', { kind: 'routine' })).toEqual([expect.objectContaining({ kind: 'routine.created', personId: member, detail: { scope: 'me' } })])
    })

    it('records nothing when it is refused or rolled back', async () => {
      const id = await dated(member, 'refused.txt')
      await refused(call(member, 'docRemind', { id, conversationId: 'owner-dm', consent: true }))
      await failing('document_dates', async () => {
        await expect(remind(member, id)).rejects.toThrow('commit failed')
      })
      expect(await log()).toEqual([])
      expect(await on()).toBe(0)
    })

    it('counts the agent’s enabled routines, everyone’s, and refuses past the limit until one is gone', async () => {
      await fill(MAX_AGENT_ROUTINES, 2)
      const id = await dated(member, 'full.txt')
      await expect(remind(member, id)).rejects.toMatchObject(full)
      expect(await log()).toEqual([])
      await new PostgresRoutines(pool).remove(owner, 'fill-1')
      const made = await remind(member, id)
      expect(await on()).toBe(MAX_AGENT_ROUTINES)
      // A retry of a reminder already made still answers it.
      expect(await remind(member, id)).toEqual(made)
    })

    it('gives the last place to only one of two reminders asked at once', async () => {
      await fill(MAX_AGENT_ROUTINES - 1)
      const ids = [[member, await dated(member, 'first.txt')], [owner, await dated(owner, 'second.txt')]] as const
      const gate = await sql.connect()
      let both: Promise<PromiseSettledResult<unknown>[]>
      try {
        await gate.query('BEGIN')
        await gate.query('SELECT pg_advisory_xact_lock($1, 0)', [DOCS_LOCK])
        both = Promise.allSettled(ids.map(([who, id]) => remind(who, id)))
        await expect.poll(async () => (await gate.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND classid = $1::oid AND NOT granted", [DOCS_LOCK])).rows[0].n).toBe(2)
      } finally {
        await gate.query('ROLLBACK')
        gate.release()
      }
      const results = await both
      expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
      expect(results.find((r) => r.status === 'rejected')).toMatchObject({ reason: full })
      expect(await on()).toBe(MAX_AGENT_ROUTINES)
      expect(await log()).toHaveLength(1)
    })
  })
})
