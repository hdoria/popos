// A person's to-dos on PostgreSQL (docs/postgres-tasks.md): their own list and no one else's, the owner and an admin
// included; new ones at the top and the order a page sets; titles, notes, dates and places checked as on SQLite and
// against the table's own limits; only agents the person sees, and a channel only where they read it and the agent is in it
// (test/postgres-tasks-channel.test.ts starts them there); writes of one person
// taking turns; refusals that tell nothing; each installation apart; and the person's own pages told only after the
// commit. The HTTP tests use a local reply in place of an external AI service. These tests start real PostgreSQL
// servers in Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import type { ChatDelivery } from '../src/core/postgres/chat'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { deviceIdOf } from '../src/core/postgres/devices'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresTasks, TASK_LIMITS } from '../src/core/postgres/tasks'
import { PostgresChatPages, type PostgresMethod } from '../src/server/postgres-chat'
import { servePeople } from '../src/server/postgres-people'
import { serveTasks } from '../src/server/postgres-tasks'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { openingFor } from '../src/core/postgres/opening'
import { setLang } from '../src/shared/lang'
import type { CoreEvent, Method, Snapshot } from '../src/shared/rpc'
import type { Task, TaskInput } from '../src/shared/types'
import { openPage, type Page, waitFor } from './helpers/postgres-page'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

const why = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (error) {
    return error instanceof Refusal ? error.message : `not a refusal: ${(error as Error).message}`
  }
  return 'ok'
}

describe.skipIf(!PROOF)('the board to-dos on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let sql: Pool // alpha with the migration credentials: looking from outside the application
  let sqlBeta: Pool
  const pools: Pool[] = []

  const server = async (installation: ProofInstallation) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    return {
      pool,
      tasks: new PostgresTasks(pool),
      people: new PostgresPeople(pool),
      admin: new PostgresAdministration(pool)
    }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server, name = `Pessoa ${++n}`): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, {
      role: 'member'
    })
    const out = await s.people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const agent = async (db: Pool, id: string): Promise<string> => {
    await db.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ($1, $2, $1, 1, 1)`, [id, `Agente ${id}`])
    return id
  }
  const rows = async (db: Pool, owner: string) => (await db.query('SELECT id, title, position FROM tasks WHERE owner = $1 ORDER BY position, created_at, id', [owner])).rows

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-tasks-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sqlBeta = new pg.Pool(connection(beta, 'admin'))
    sql.on('error', () => undefined)
    sqlBeta.on('error', () => undefined)
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    await sqlBeta?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('keeps each list its person’s, new ones on top, in the order a page sets, with what each field asked', async () => {
    const s = await server(alpha)
    const ana = await newcomer(s, 'Ana Ficticia')
    const lia = await agent(sql, 'lia-tarefas')

    const first = await s.tasks.save(
      ana,
      {
        title: '  Revisar\nproposta   fictícia \u0007 ',
        notes: ' Ver valores\ncom calma ',
        agentId: lia,
        dueAt: 1_800_000_000_000.4
      },
      1000
    )
    expect(first).toEqual({
      id: expect.any(String),
      owner: ana,
      title: 'Revisar proposta fictícia',
      notes: 'Ver valores\ncom calma',
      agentId: lia,
      dueAt: 1_800_000_000_000,
      position: 0,
      createdAt: 1000
    })
    const second = await s.tasks.save(ana, { title: 'Ligar para o fornecedor' }, 2000)
    const third = await s.tasks.save(ana, { title: 'Mandar o relatório' }, 3000)
    expect([second.position, third.position]).toEqual([-1, -2])
    expect((await s.tasks.list(ana)).map((t) => t.title)).toEqual(['Mandar o relatório', 'Ligar para o fornecedor', 'Revisar proposta fictícia'])

    // A page moves one between two others, and the order follows.
    await s.tasks.save(ana, {
      id: third.id,
      title: third.title,
      position: -0.5
    })
    expect((await s.tasks.list(ana)).map((t) => t.title)).toEqual(['Ligar para o fornecedor', 'Mandar o relatório', 'Revisar proposta fictícia'])

    // Fields left out keep what they had; null, '' and 0 clear them; the id, owner and creation stay the server's.
    const kept = await s.tasks.save(ana, {
      id: first.id,
      title: 'Revisar proposta',
      owner: 'person-owner',
      createdAt: 5
    })
    expect(kept).toEqual({ ...first, title: 'Revisar proposta' })
    const cleared = await s.tasks.save(ana, {
      id: first.id,
      title: 'Revisar proposta',
      notes: '',
      agentId: '',
      dueAt: 0,
      conversationId: ''
    })
    expect(cleared).toEqual({
      id: first.id,
      owner: ana,
      title: 'Revisar proposta',
      position: 0,
      createdAt: 1000
    })
    expect(
      await s.tasks.save(ana, {
        id: first.id,
        title: 'Revisar proposta',
        notes: 'de novo',
        dueAt: 1_900_000_000_000
      })
    ).toMatchObject({ notes: 'de novo', dueAt: 1_900_000_000_000 })
    expect(
      await s.tasks.save(ana, {
        id: first.id,
        title: 'Revisar proposta',
        notes: null,
        dueAt: null
      })
    ).not.toHaveProperty('notes')

    // Over the limits as on SQLite: cut, never refused.
    const long = await s.tasks.save(ana, {
      title: 'x'.repeat(400),
      notes: 'y'.repeat(9000)
    })
    expect([long.title.length, long.notes?.length]).toEqual([300, 8000])

    expect(await s.tasks.remove(ana, long.id)).toBe(true)
    expect(await s.tasks.remove(ana, long.id)).toBe(false)
    expect((await rows(sql, ana)).map((r) => r.title)).toEqual(['Ligar para o fornecedor', 'Mandar o relatório', 'Revisar proposta'])
  })

  it('refuses what it can’t keep, the same way for what isn’t there and what is someone else’s, and writes nothing', async () => {
    const s = await server(alpha)
    const [bia, caio, dani] = [await newcomer(s, 'Bia Ficticia'), await newcomer(s, 'Caio Ficticio'), await newcomer(s, 'Dani Ficticia')]
    await s.admin.setBaseRole(FIXTURE.owner, caio, 'admin')
    const [seen, hidden, retired] = [await agent(sql, 'agente-visto'), await agent(sql, 'agente-oculto'), await agent(sql, 'agente-aposentado')]
    await sql.query('UPDATE agents SET archived_at = 1 WHERE id = $1', [retired])
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [bia, { mode: 'picked', sectors: [], agents: [seen, retired], channels: [] }])
    const hers = await s.tasks.save(bia, {
      title: 'Só da Bia',
      notes: 'Nota reservada da Bia',
      agentId: seen
    })
    const before = JSON.stringify(await sql.query('SELECT * FROM tasks ORDER BY id'))

    const gone = 'That task no longer exists.'
    const cases: [string, () => Promise<unknown>, string][] = [
      ['an empty title', () => s.tasks.save(bia, { title: ' \n\t ' }), 'Write what is to be done.'],
      ['no title', () => s.tasks.save(bia, { notes: 'sem título' }), "That request isn't valid."],
      ['not an object', () => s.tasks.save(bia, ['Lista']), "That request isn't valid."],
      ['notes that aren’t text', () => s.tasks.save(bia, { title: 'A', notes: 5 }), "That request isn't valid."],
      ['a date that isn’t a number', () => s.tasks.save(bia, { title: 'A', dueAt: '2027-01-01' }), "That request isn't valid."],
      ['a date before 1970', () => s.tasks.save(bia, { title: 'A', dueAt: -5 }), "That request isn't valid."],
      ['a date past what a Date holds', () => s.tasks.save(bia, { title: 'A', dueAt: TASK_LIMITS.dueAt + 1 }), "That request isn't valid."],
      ['an endless place', () => s.tasks.save(bia, { title: 'A', position: Infinity }), "That request isn't valid."],
      ['a place too far', () => s.tasks.save(bia, { title: 'A', position: -1e16 }), "That request isn't valid."],
      ['a place that isn’t a number', () => s.tasks.save(bia, { title: 'A', position: '1' }), "That request isn't valid."],
      ['an agent she doesn’t see', () => s.tasks.save(bia, { title: 'A', agentId: hidden }), 'Pick one of the team’s agents.'],
      ['an agent set aside', () => s.tasks.save(bia, { title: 'A', agentId: retired }), 'Pick one of the team’s agents.'],
      ['an agent never here', () => s.tasks.save(bia, { title: 'A', agentId: 'agente-nunca' }), 'Pick one of the team’s agents.'],
      [
        'a channel',
        () =>
          s.tasks.save(bia, {
            title: 'A',
            agentId: seen,
            conversationId: FIXTURE.general
          }),
        // Picked channels only, and none picked: the same answer as for one that isn't there.
        "That channel isn't available to you."
      ],
      ['a channel she doesn’t read', () => s.tasks.save(bia, { title: 'A', conversationId: FIXTURE.closed }), "That channel isn't available to you."],
      ['a conversation never here', () => s.tasks.save(bia, { title: 'A', conversationId: 'conversa-nunca' }), "That channel isn't available to you."],
      ['an id never here', () => s.tasks.save(bia, { id: 'tarefa-nunca', title: 'A' }), gone],
      ['an id too long', () => s.tasks.save(bia, { id: 'x'.repeat(201), title: 'A' }), gone],
      ['an id that isn’t text', () => s.tasks.save(bia, { id: 7, title: 'A' }), gone],
      // Another's, whoever asks: a member, an admin, the owner.
      ...[dani, caio, FIXTURE.owner].map((who): [string, () => Promise<unknown>, string] => [`hers, changed by ${who}`, () => s.tasks.save(who, { id: hers.id, title: 'Tomada' }), gone])
    ]
    for (const [what, p, said] of cases) expect(await why(p()), what).toBe(said)
    for (const who of [dani, caio, FIXTURE.owner]) {
      expect(await s.tasks.remove(who, hers.id), who).toBe(false)
      expect(JSON.stringify(await s.tasks.list(who)), who).not.toContain('Nota reservada')
    }
    expect(await s.tasks.remove(bia, { id: hers.id })).toBe(false)
    expect(JSON.stringify(await sql.query('SELECT * FROM tasks ORDER BY id'))).toBe(before)

    // An agent she stops seeing, or one set aside, leaves her to-dos unassigned on screen, and comes back with access.
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [bia, { mode: 'picked', sectors: [], agents: [], channels: [] }])
    expect((await s.tasks.list(bia))[0]).not.toHaveProperty('agentId')
    expect(await s.tasks.save(bia, { id: hers.id, title: 'Só da Bia, editada' })).not.toHaveProperty('agentId')
    await sql.query('UPDATE people SET access = NULL WHERE id = $1', [bia])
    expect((await s.tasks.list(bia))[0]).toMatchObject({
      agentId: seen,
      title: 'Só da Bia, editada'
    })

    // Someone removed is refused.
    await s.admin.removePerson(FIXTURE.owner, bia)
    expect(await why(s.tasks.list(bia))).toBe('You may not do that.')
    expect(await why(s.tasks.save(bia, { title: 'Depois de sair' }))).toBe('You may not do that.')
    expect(await why(s.tasks.remove(bia, hers.id))).toBe('You may not do that.')
  })

  it('takes one person’s writes in turns: new ones at once each go on top, the limit holds, and an edit never brings one back', async () => {
    const s = await server(alpha)
    const eva = await newcomer(s, 'Eva Ficticia')
    const made = await Promise.all(Array.from({ length: 12 }, (_, i) => s.tasks.save(eva, { title: `Ao mesmo tempo ${i}` })))
    expect(new Set(made.map((t) => t.position)).size).toBe(12)
    expect((await rows(sql, eva)).map((r) => r.position)).toEqual(Array.from({ length: 12 }, (_, i) => -11 + i))

    const capped = new PostgresTasks(s.pool, { limit: 15 })
    const asked = await Promise.all(Array.from({ length: 10 }, (_, i) => why(capped.save(eva, { title: `Além do limite ${i}` }))))
    expect(asked.filter((x) => x === 'ok')).toHaveLength(3)
    expect(asked.filter((x) => x === 'There are too many already. Remove one first.')).toHaveLength(7)
    expect((await rows(sql, eva)).length).toBe(15)

    for (const t of made.slice(0, 6)) {
      const [edited, removed] = await Promise.all([why(s.tasks.save(eva, { id: t.id, title: 'Editada enquanto saía' })), s.tasks.remove(eva, t.id)])
      expect(removed).toBe(true)
      expect(['ok', 'That task no longer exists.']).toContain(edited)
    }
    expect((await rows(sql, eva)).length).toBe(9)
    expect((await rows(sql, eva)).some((r) => r.title === 'Editada enquanto saía')).toBe(false)
  })

  it('keeps each installation apart under the same ids', async () => {
    const a = await server(alpha)
    const b = await server(beta)
    await agent(sqlBeta, 'agente-beta')
    const mine = await a.tasks.save(FIXTURE.member, {
      title: 'Tarefa da alpha',
      notes: 'Só na alpha'
    })
    expect(JSON.stringify(await b.tasks.list(FIXTURE.member))).not.toContain('alpha')
    expect(await why(b.tasks.save(FIXTURE.member, { id: mine.id, title: 'Na beta' }))).toBe('That task no longer exists.')
    expect(await b.tasks.remove(FIXTURE.member, mine.id)).toBe(false)
    expect(
      await why(
        a.tasks.save(FIXTURE.member, {
          title: 'Com agente da beta',
          agentId: 'agente-beta'
        })
      )
    ).toBe('Pick one of the team’s agents.')
    expect((await sqlBeta.query('SELECT count(*)::int AS n FROM tasks')).rows[0].n).toBe(0)
    expect((await a.tasks.list(FIXTURE.member)).map((t) => t.id)).toEqual([mine.id])
  })

  it('starts once through the DM writer, even from two tabs or after losing the answer and restarting', async () => {
    const s = await server(alpha)
    const who = await newcomer(s)
    const agentId = await agent(sql, 'lia-start')
    const task = await s.tasks.save(who, { title: 'Fictional brief', notes: 'Two lines', agentId, dueAt: 1800000000000 })
    const requests: string[] = []
    const sent: ChatDelivery[] = []
    const build = () => agentChat(s.pool, {
      revocations: revocationsOf(alpha),
      deliver: (batch) => { sent.push(...batch) },
      service: { model: 'fake', reply: async () => {
        requests.push('called')
        return { ok: true, text: 'Noted.', cut: false }
      } }
    })
    const first = build()
    await first.replies.start()
    try {
      await expect(first.chat.startTask({ id: FIXTURE.owner }, task.id)).rejects.toThrow(/no longer exists/)
      const results = await Promise.all([first.chat.startTask({ id: who }, task.id), first.chat.startTask({ id: who }, task.id)])
      await first.replies.idle()
      await first.chat.idle()
      expect(results[1]).toEqual(results[0])
      const { conversationId } = results[0]
      const own = await openingFor(s.pool, { id: who })
      expect(own.boardReplies).toEqual([expect.objectContaining({ agentId, conversationId, status: 'done' })])
      const owner = await openingFor(s.pool, { id: FIXTURE.owner })
      expect(owner.boardReplies.some((r) => r.conversationId === conversationId)).toBe(false)
      expect(await s.tasks.list(who)).toEqual([])
      const written = (await sql.query('SELECT text FROM messages WHERE conversation_id = $1 ORDER BY seq', [conversationId])).rows
      expect(written).toEqual([{ text: expect.stringMatching(/^Fictional brief\n\nTwo lines\n\nDue/) }, { text: 'Noted.' }])
      expect(requests).toHaveLength(1)
      expect(sent.filter(d => d.event.type === 'tasks')).toEqual([{ to: who, event: { type: 'tasks', for: who } }])
      expect(sent.every(d => d.to === who)).toBe(true)
      expect(sent.findIndex(d => d.event.type === 'conversation')).toBeLessThan(sent.findIndex(d => d.event.type === 'message'))
      const restarted = build()
      await first.replies.stop()
      await restarted.replies.start()
      try {
        sent.length = 0
        expect(await restarted.chat.startTask({ id: who }, task.id)).toEqual({ conversationId })
        await restarted.chat.idle()
        expect(sent).toEqual([])
        expect(requests).toHaveLength(1)
        await expect(restarted.chat.sendMessage({ id: who }, { conversationId, text: 'test', clientId: `task ${task.id}` })).rejects.toThrow()
        const other = await s.tasks.save(who, { title: 'Same DM', agentId })
        expect(await restarted.chat.startTask({ id: who }, other.id)).toEqual({ conversationId })
        await restarted.replies.idle()
        expect(requests).toHaveLength(2)
      } finally { await restarted.replies.stop() }
    } finally { await first.replies.stop() }
  })

  it('retains the to-do without an empty DM, receipt or event when the service, access or queue refuses it', async () => {
    const s = await server(alpha)
    const who = await newcomer(s)
    const agentId = await agent(sql, 'lia-rollback')
    const task = await s.tasks.save(who, { title: 'Still on the board', agentId })
    const heard: ChatDelivery[] = []
    const options = { revocations: revocationsOf(alpha), deliver: (batch: ChatDelivery[]) => { heard.push(...batch) } }
    const offline = agentChat(s.pool, options)
    const limited = agentChat(s.pool, { ...options, limits: { pendingPerPerson: 0 }, service: { model: 'fake', reply: async () => { throw new Error('must not dispatch') } } })
    await expect(offline.chat.startTask({ id: who }, task.id)).rejects.toThrow(/answer on this server/)
    try {
      await s.admin.setMemberPermissions(FIXTURE.owner, ['talk_to_agents', 'dm_agents'])
      await expect(limited.chat.startTask({ id: who }, task.id)).rejects.toMatchObject({ code: 'not-allowed' })
    } finally {
      await s.admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
    }
    await expect(limited.chat.startTask({ id: who }, task.id)).rejects.toMatchObject({ code: 'busy' })
    await s.tasks.save(who, { id: task.id, title: task.title, notes: 'x'.repeat(4001) })
    await expect(limited.chat.startTask({ id: who }, task.id)).rejects.toMatchObject({ code: 'too-long' })
    await s.tasks.save(who, { id: task.id, title: task.title, notes: '' })
    await sql.query("UPDATE people SET access = $1 WHERE id = $2", [{mode: 'picked', agents: [], channels: [], sectors: []}, who])
    await expect(limited.chat.startTask({ id: who }, task.id)).rejects.toMatchObject({ code: 'not-found' })
    await limited.chat.idle()
    expect(heard).toEqual([])
    expect(await rows(sql, who)).toHaveLength(1)
    expect((await sql.query('SELECT id FROM conversations WHERE owner = $1', [who])).rows).toEqual([])
    expect((await sql.query('SELECT * FROM message_receipts WHERE person_id = $1', [who])).rows).toEqual([])
    await s.admin.removePerson(FIXTURE.owner, who)
    expect(await rows(sql, who)).toEqual([])
    await expect(limited.chat.startTask({ id: who }, task.id)).rejects.toThrow()
  })

  it('serves tasks, saveTask and removeTask to pages, telling only the person’s own pages, after the commit', async () => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const s = {
      pool,
      people: new PostgresPeople(pool),
      admin: new PostgresAdministration(pool),
      tasks: new PostgresTasks(pool)
    }
    const [gil, hana] = [await newcomer(s, 'Gil Ficticio'), await newcomer(s, 'Hana Ficticia')]
    const methods = new Map<Method, PostgresMethod>()
    const told: { event: CoreEvent; to: string | undefined; rows: number }[] = []
    let pending: Promise<void>[] = []
    serveTasks(
      {
        chat: agentChat(pool, { revocations: revocationsOf(alpha) }).chat,
        register: (method, answer) => void methods.set(method, answer),
        // What the database shows from outside the transaction when the pages are told.
        tell: (event, to) => void pending.push(sql.query('SELECT count(*)::int AS n FROM tasks WHERE owner = $1', [to]).then((r) => void told.push({ event, to, rows: r.rows[0].n })))
      },
      pool
    )
    expect([...methods.keys()].sort()).toEqual(['removeTask', 'saveTask', 'startTask', 'tasks'])
    const call = (who: string, method: Method, params?: unknown) =>
      methods.get(method)!({
        person: { id: who, name: '', role: 'member', about: '' },
        params,
        now: 4242
      })
    const settle = async () => {
      await Promise.all(pending)
      pending = []
    }

    const saved = (await call(gil, 'saveTask', {
      task: { title: 'Pela página' }
    })) as Task
    await settle()
    expect(saved).toMatchObject({
      owner: gil,
      title: 'Pela página',
      createdAt: 4242
    })
    expect(told).toEqual([{ event: { type: 'tasks', for: gil }, to: gil, rows: 1 }])
    expect(await call(gil, 'tasks')).toEqual([saved])
    expect(await call(hana, 'tasks')).toEqual([])

    // Refusals, a wrong shape and a removal that changes nothing tell no page.
    told.length = 0
    expect(await why(call(gil, 'saveTask', { task: 'Pela página' }))).not.toBe('ok')
    expect(await why(call(gil, 'saveTask', {}))).not.toBe('ok')
    expect(await why(call(gil, 'saveTask', { task: { title: '' } }))).toBe('Write what is to be done.')
    expect(await why(call(hana, 'saveTask', { task: { id: saved.id, title: 'Tomada' } }))).toBe('That task no longer exists.')
    expect(await why(call(gil, 'removeTask', {}))).not.toBe('ok')
    expect(await call(hana, 'removeTask', { id: saved.id })).toBeUndefined()
    await settle()
    expect(told).toEqual([])

    await call(gil, 'removeTask', { id: saved.id })
    await settle()
    expect(told).toEqual([{ event: { type: 'tasks', for: gil }, to: gil, rows: 0 }])
  })

  describe('the board over /rpc and /events for the owner and an invited member', { timeout: 60_000 }, () => {
    let pages: PostgresChatPages
    let http: ReturnType<typeof createServer>
    let ana: Page
    let bia: Page
    let lia: string
    const save = (task: TaskInput) => ana.call<Task>('saveTask', { task })
    const list = () => ana.call<Task[]>('tasks')

    beforeAll(async () => {
      const { pool, people } = await server(alpha)
      pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        installation: { name: alpha.identity.name },
        agents: { service: { model: 'fake', reply: async () => ({ ok: true, text: 'Noted.', cut: false }) } }
      })
      servePeople(pages, pool)
      serveTasks(pages, pool)
      await pages.start()
      http = createServer((req, res) => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const key = /(?:^|;\s*)tucano=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
        void people.authenticate(key).then((person) => {
          if (!person || !pages.handles(url.pathname)) return void res.writeHead(401).end()
          pages.handle(req, res, url, person, deviceIdOf(key))
        })
      })
      await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
      const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
      const owner = await people.deviceKey(FIXTURE.owner, 'Board')
      ana = await openPage(base, { cookie: `tucano=${owner!.key}` })
      await ana.call('setMyName', { name: 'Ana' })
      await ana.call('createAgent', { name: 'Lia', handle: 'lia' })
      const snap = await ana.call<Snapshot>('snapshot')
      expect(snap.postgres?.methods).toEqual(expect.arrayContaining(['tasks', 'saveTask', 'startTask', 'removeTask']))
      lia = snap.agents.find((a) => a.handle === 'lia')!.id
      const { code } = await ana.call<{ code: string }>('invitePerson', { role: 'member' })
      const joined = await people.join(code, 'Bia')
      if ('error' in joined) throw new Error(joined.error)
      bia = await openPage(base, { cookie: `tucano=${joined.key}` })
      expect((await bia.call<Snapshot>('snapshot')).you).toBe(joined.person.id)
    }, 60_000)

    afterEach(async () => {
      for (const task of await list()) await ana.call('removeTask', { id: task.id })
    })

    afterAll(async () => {
      ana?.close()
      bia?.close()
      await pages?.stop()
      if (http) {
        http.closeAllConnections()
        await new Promise((resolve) => http.close(resolve))
      }
    }, 60_000)

    it('puts new tasks first, keeps omitted fields and trims and caps titles', async () => {
      const a = await save({ title: '  Revisar   o contrato ' })
      const b = await save({ title: 'Levantar os clientes', agentId: lia, notes: 'dos últimos 30 dias' })
      expect(a.title).toBe('Revisar o contrato')
      expect(await list()).toEqual([b, a])
      const edited = await save({ id: b.id, title: 'Levantar os clientes parados' })
      expect(edited).toEqual({ ...b, title: 'Levantar os clientes parados', agentId: lia, notes: 'dos últimos 30 dias' })
      const cleared = await save({ id: b.id, title: edited.title, agentId: '' })
      expect(cleared.agentId).toBeUndefined()
      expect(cleared.notes).toBe('dos últimos 30 dias')
      expect((await save({ title: 'x'.repeat(1000) })).title).toBe('x'.repeat(300))
      await expect(save({ title: '   ' })).rejects.toThrow('Write what is to be done.')
    })

    it('moves a task below another by position', async () => {
      const a = await save({ title: 'Primeira' })
      const b = await save({ title: 'Segunda' })
      expect(await list()).toEqual([b, a])
      await save({ id: b.id, title: b.title, position: a.position + 1 })
      expect(await list()).toEqual([a, { ...b, position: a.position + 1 }])
    })

    it('keeps another person from reading, editing, starting or removing a task', async () => {
      const before = ana.events().length
      const mine = await save({ title: 'Só da Ana', agentId: lia })
      await waitFor('the owner’s task update', () => ana.events().slice(before).some(e => e.type === 'tasks' && e.for === FIXTURE.owner))
      expect(await bia.call('tasks')).toEqual([])
      await expect(bia.call('saveTask', { task: { id: mine.id, title: 'da Bia' } })).rejects.toThrow('That task no longer exists.')
      await expect(bia.call('startTask', { id: mine.id })).rejects.toThrow('That task no longer exists.')
      await bia.call('removeTask', { id: mine.id })
      expect(await list()).toEqual([mine])
      // Neither tab has an opening in flight. A real edit by Bia checks that
      // her stream receives her own updates and didn't receive Ana's.
      const herId = (await bia.call<Snapshot>('snapshot')).you
      const hers = await bia.call<Task>('saveTask', { task: { title: 'Só da Bia' } })
      try {
        await waitFor('the member’s task update', () => bia.events().some(e => e.type === 'tasks' && e.for === herId))
        expect(bia.events().filter(e => e.type === 'tasks')).toEqual([{ type: 'tasks', for: herId }])
        expect(ana.events().filter(e => e.type === 'tasks' && e.for === herId)).toEqual([])
        expect(await list()).toEqual([mine])
      } finally {
        await bia.call('removeTask', { id: hers.id })
      }
    })

    it('refuses an explicit DM and a channel without the assigned agent', async () => {
      const dm = await ana.call<string>('openDm', { agentId: lia })
      const snap = await ana.call<Snapshot>('snapshot')
      expect(snap.conversations.find((c) => c.id === dm)).toMatchObject({ kind: 'dm', name: lia })
      const channel = snap.conversations.find((c) => c.id === FIXTURE.general)!
      expect(channel.kind).toBe('channel')
      expect(channel.members).not.toContain(lia)
      await expect(save({ title: 'na DM', conversationId: dm })).rejects.toThrow('Pick a channel, or leave it in the agent’s DM.')
      await expect(save({ title: 'fora', agentId: lia, conversationId: channel.id })).rejects.toThrow('That agent isn’t in that channel.')
      expect(await list()).toEqual([])
    })

    it('requires an agent and starts the task as its owner’s own message in the private DM', async () => {
      const task = await save({ title: 'Escrever o post 4242', notes: 'Tom leve.' })
      await expect(ana.call('startTask', { id: task.id })).rejects.toThrow('Pick who does it before starting.')
      expect(await list()).toEqual([task])
      await save({ id: task.id, title: task.title, agentId: lia })
      const { conversationId } = await ana.call<{ conversationId: string }>('startTask', { id: task.id })
      expect(await list()).toEqual([])
      await pages.replies.idle()
      await pages.chat.idle()
      const snap = await ana.call<Snapshot>('snapshot')
      expect(snap.conversations.find((c) => c.id === conversationId)).toMatchObject({ kind: 'dm', name: lia })
      expect(snap.messages.filter((m) => m.conversationId === conversationId)).toMatchObject([
        { author: { kind: 'person', id: FIXTURE.owner }, text: 'Escrever o post 4242\n\nTom leve.' },
        { author: { kind: 'agent', id: lia }, text: 'Noted.' }
      ])
      const other = await bia.call<Snapshot>('snapshot')
      expect(other.messages.some((m) => m.text.includes('4242'))).toBe(false)
      expect(other.conversations.map((c) => c.id)).not.toContain(conversationId)
      expect(JSON.stringify(bia.events())).not.toContain(conversationId)
    })

    it('removes a task from the list', async () => {
      const task = await save({ title: 'Apagar' })
      expect(await list()).toEqual([task])
      await ana.call('removeTask', { id: task.id })
      expect(await list()).toEqual([])
    })
  })
})
