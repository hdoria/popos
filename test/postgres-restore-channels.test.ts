// A channel closed, or handed on, after a copy stays so when the copy is restored (docs/postgres-restore.md), though
// neither took anyone out. Changes are made as the app makes them, and the registry is the installation's own. Runs
// only with POSTGRES_PROOF=1.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat } from '../src/core/postgres/chat'
import { reconcile } from '../src/core/postgres/restore'
import { PostgresTeams } from '../src/core/postgres/teams'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf } from './helpers/postgres-proof'

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('channels changed after a copy', () => {
  let root = ''
  let alpha: ProofInstallation
  let original: pg.Pool
  let copy: pg.Pool
  let restored: PostgresChat
  const ids = { handed: '', late: '', closed: '', left: '', retried: '' }
  const pool = (database?: string): pg.Pool => {
    const p = new pg.Pool({ ...connection(alpha, 'admin'), ...(database ? { database } : {}) })
    p.on('error', () => undefined)
    return p
  }
  const serve = (db: pg.Pool): { chat: PostgresChat; channels: PostgresChannels } => {
    const chat = new PostgresChat(db, { revocations: revocationsOf(alpha), deliver: () => undefined })
    return { chat, channels: new PostgresChannels(db, chat) }
  }
  const room = async (db: pg.Pool, id: string): Promise<{ closed: boolean; keeper: string; people: string[] }> =>
    (await db.query<{ closed: boolean; keeper: string; people: string[] }>(
      `SELECT closed, created_by AS keeper, ARRAY(SELECT person_id FROM conversation_people WHERE conversation_id = c.id ORDER BY person_id) AS people FROM conversations c WHERE id = $1`, [id]
    )).rows[0]!

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-restore-channels-')), 'proof')
    await prepareProof(root)
    alpha = loadProof(root)[0]!
    original = pool()
    for (const id of ['ana', 'bia', 'caio', 'davi']) await original.query("INSERT INTO people (id, name, role, created_at) VALUES ($1, initcap($1) || ' Ficticia', 'member', 1)", [id])
    // Eva reads the channel 'closed' only through her team.
    await original.query(`INSERT INTO people (id, name, role, created_at, access) VALUES ('eva', 'Eva Ficticia', 'member', 1, '{"mode":"picked","sectors":[],"agents":[],"channels":[]}')`)
    let s = serve(original)
    ids.handed = await s.channels.createChannel({ id: 'ana' }, { name: 'handed', people: ['bia', 'caio'] })
    ids.late = await s.channels.createChannel({ id: 'ana' }, { name: 'late', people: ['bia'] })
    ids.closed = await s.channels.createChannel({ id: 'ana' }, { name: 'closed' })
    const teams = new PostgresTeams(original)
    const { id: team } = (await teams.createTeam(FIXTURE.owner, { name: 'Vendas' })).team
    await teams.setPeople(FIXTURE.owner, team, { add: ['eva'], remove: [] })
    await teams.setGrants(FIXTURE.owner, team, { agents: { add: [], remove: [] }, channels: { add: [ids.closed], remove: [] } })
    ids.left = await s.channels.createChannel({ id: 'ana' }, { name: 'left' })
    ids.retried = await s.channels.createChannel({ id: 'ana' }, { name: 'retried', people: ['bia', 'caio'] })
    // Handed to Bia, recorded, and lost before it committed; then handed to Caio.
    revocationsOf(alpha).record({ id: 'never-committed', conversationId: ids.retried, removed: [], members: ['ana', 'bia', 'caio'], keeper: 'bia', at: 1 })
    await s.channels.passChannel({ id: 'ana' }, { id: ids.retried, to: 'caio' })
    await s.chat.idle()

    await original.end()
    const server = pool('postgres')
    await server.query(`CREATE DATABASE at_backup TEMPLATE ${String(connection(alpha, 'admin').database)}`)
    await server.end()
    original = pool()
    copy = pool('at_backup')

    s = serve(original)
    await s.channels.passChannel({ id: 'ana' }, { id: ids.handed, to: 'caio' })
    await s.chat.setChannelPeople({ id: 'ana' }, { id: ids.late, people: ['ana', 'bia', 'davi'] })
    await s.channels.passChannel({ id: 'ana' }, { id: ids.late, to: 'davi' })
    const everyone = (await original.query<{ id: string }>('SELECT id FROM people WHERE removed_at IS NULL')).rows.map((r) => r.id)
    await s.chat.setChannelPeople({ id: 'ana' }, { id: ids.closed, people: everyone })
    await s.chat.setChannelPeople({ id: 'ana' }, { id: ids.left, people: ['bia'] })
    await s.chat.idle()
    expect((await reconcile(copy, revocationsOf(alpha), Date.now())).reapplied).toHaveLength(5)
    restored = serve(copy).chat
  }, 300_000)

  afterAll(async () => {
    for (const p of [original, copy]) await p?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('keeps a closed channel with whoever it was handed to, and not with whoever handed it on', async () => {
    expect(await room(copy, ids.handed)).toEqual({ closed: true, keeper: 'caio', people: ['ana', 'bia', 'caio'] })
    await expect(restored.setChannelPeople({ id: 'ana' }, { id: ids.handed, people: ['ana'] })).rejects.toThrow()
    expect((await room(copy, ids.handed)).people).toEqual(['ana', 'bia', 'caio'])
  })

  it('ignores a handover that never committed, when the copy holds a later one', async () => {
    expect(await room(copy, ids.retried)).toEqual({ closed: true, keeper: 'caio', people: ['ana', 'bia', 'caio'] })
  })

  it('lets nobody in to look after it, so it stays with its earlier keeper when the next one came after the copy', async () => {
    expect(await room(original, ids.late)).toEqual({ closed: true, keeper: 'davi', people: ['ana', 'bia', 'davi'] })
    expect(await room(copy, ids.late)).toEqual({ closed: true, keeper: 'ana', people: ['ana', 'bia'] })
  })

  it('closes again a channel closed with everyone in it, to the same people', async () => {
    const now = await room(copy, ids.closed)
    expect(now).toEqual(await room(original, ids.closed))
    expect(now).toMatchObject({ closed: true, keeper: 'ana' })
    expect(now.people).toEqual(expect.arrayContaining(['ana', 'bia', 'caio', 'davi', 'eva']))
    expect(await room(copy, ids.left)).toEqual({ closed: true, keeper: 'ana', people: ['ana', 'bia'] })
  })

  it('repeats nothing a second time, and changes of the same people write no entry', async () => {
    expect((await reconcile(copy, revocationsOf(alpha), Date.now())).reapplied).toEqual([])
    const before = revocationsOf(alpha).read().length
    const s = serve(original)
    await s.chat.setChannelPeople({ id: 'ana' }, { id: ids.left, people: ['ana', 'bia', 'caio'] })
    await s.chat.idle()
    expect(revocationsOf(alpha).read()).toHaveLength(before)
  })
})
