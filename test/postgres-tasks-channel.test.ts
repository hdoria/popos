// A to-do sent to a channel on PostgreSQL (docs/postgres-tasks.md, "Sending to a channel"): picked only where the
// person reads a channel with the agent fixed in it; started once, in the channel's turn, as the person's own message
// that names the agent by @handle, with the agent's request queued in the same transaction; and, when the channel was
// lost, hidden, set aside or left by the agent since, refused with the to-do kept and nothing written anywhere, the
// agent's DM included. The DM default stays as it was. Made-up people, agents and channels. These tests start real
// PostgreSQL servers in Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openingFor } from '../src/core/postgres/opening'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresChat, type ChatAgents, type ChatDelivery } from '../src/core/postgres/chat'
import { lockAdministration, PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresTasks, preserveTaskDestination, taskFromRow } from '../src/core/postgres/tasks'
import { transaction } from '../src/core/postgres/transaction'
import { setLang } from '../src/shared/lang'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

const UNAVAILABLE = "That channel isn't available to you."
const NOT_IN = 'That agent isn\u2019t in that channel.'

const why = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (error) {
    return error instanceof Refusal ? error.message : `not a refusal: ${(error as Error).message}`
  }
  return 'ok'
}

it('presents a deleted destination as the original channel id on the board', () => {
  const fields = { id: 'task', owner: 'person', title: 'Report', createdAt: 1, position: 0 }
  expect(taskFromRow({
    ...fields, notes: null, agentId: null, dueAt: null, conversationId: null, deletedConversationId: 'removed'
  })).toEqual({ ...fields, conversationId: 'removed' })
})

describe.skipIf(!PROOF)('to-dos sent to a channel on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool // with the migration credentials: looking from outside the application
  const pools: Pool[] = []
  let n = 0

  const server = async () => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    return { pool, tasks: new PostgresTasks(pool), people: new PostgresPeople(pool), admin: new PostgresAdministration(pool) }
  }
  type Server = Awaited<ReturnType<typeof server>>
  const newcomer = async (s: Server, name = `Pessoa Canal ${++n}`): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const agent = async (id: string): Promise<string> => {
    await sql.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ($1, $2, $1, 1, 1)`, [id, `Agente ${id}`])
    return id
  }
  // A channel with these agents fixed in it: open to everyone, or closed to `people`, made by the first of them.
  const channel = async (agents: string[], people?: string[]): Promise<string> => {
    const id = `canal-${++n}`
    await sql.query(`INSERT INTO conversations (id, kind, name, closed, agent_ids, created_by, created_at) VALUES ($1, 'channel', $1, $2, $3, $4, 1)`, [id, !!people, agents, people?.[0] ?? FIXTURE.owner])
    for (const p of people ?? []) await sql.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, 1)', [id, p])
    return id
  }
  const fake = (calls: string[]) => ({ model: 'fake', reply: async () => (calls.push('called'), { ok: true as const, text: 'Feito.', cut: false }) })
  const count = async (q: string, params: unknown[]): Promise<number> => (await sql.query(`SELECT count(*)::int AS n FROM (${q}) x`, params)).rows[0].n
  // Nothing of a refused start stays: the to-do, and no message, receipt, request or DM of the person's.
  const untouched = async (who: string, taskId: string): Promise<void> => {
    expect(await count('SELECT 1 FROM tasks WHERE id = $1', [taskId])).toBe(1)
    expect(await count(`SELECT 1 FROM messages WHERE author_kind = 'person' AND author_id = $1`, [who])).toBe(0)
    expect(await count('SELECT 1 FROM message_receipts WHERE person_id = $1', [who])).toBe(0)
    expect(await count('SELECT 1 FROM agent_replies WHERE requested_by = $1', [who])).toBe(0)
    expect(await count(`SELECT 1 FROM conversations WHERE kind = 'dm' AND owner = $1`, [who])).toBe(0)
  }

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-tasks-channel-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('keeps a channel only where the person reads it and the agent is in it, and says nothing of one they don’t read', async () => {
    const s = await server()
    const ana = await newcomer(s, 'Ana Canal')
    const lia = await agent('lia-canal-salva')
    const outro = await agent('outro-canal-salva')
    const open = await channel([lia])
    const theirs = await channel([lia], [FIXTURE.owner])
    const aside = await channel([lia], [ana])
    await sql.query('UPDATE conversations SET archived = true WHERE id = $1', [aside])

    const kept = await s.tasks.save(ana, { title: 'No canal', agentId: lia, conversationId: open })
    expect(kept).toMatchObject({ agentId: lia, conversationId: open })
    expect(await s.tasks.list(ana)).toEqual([kept])
    // No agent yet: a channel may wait for one, as on SQLite.
    expect(await s.tasks.save(ana, { title: 'Sem agente', conversationId: open })).toMatchObject({ conversationId: open })

    const dm = (await sql.query(`INSERT INTO conversations (id, kind, name, owner, created_by, created_at) VALUES ('dm-canal-ana', 'dm', $1, $2, $2, 1) RETURNING id`, [lia, ana])).rows[0].id
    const cases: [string, () => Promise<unknown>, string | undefined][] = [
      ['an agent not in it', () => s.tasks.save(ana, { title: 'A', agentId: outro, conversationId: open }), NOT_IN],
      ['a closed channel she doesn’t read', () => s.tasks.save(ana, { title: 'A', conversationId: theirs }), UNAVAILABLE],
      ['a conversation never here', () => s.tasks.save(ana, { title: 'A', conversationId: 'conversa-nunca' }), UNAVAILABLE],
      ['an id too long', () => s.tasks.save(ana, { title: 'A', conversationId: 'x'.repeat(201) }), UNAVAILABLE],
      ['a DM', () => s.tasks.save(ana, { title: 'A', conversationId: dm }), 'Pick a channel, or leave it in the agent\u2019s DM.'],
      ['a channel set aside', () => s.tasks.save(ana, { title: 'A', conversationId: aside }), undefined],
      ['another agent on a kept channel', () => s.tasks.save(ana, { id: kept.id, title: 'A', agentId: outro }), NOT_IN]
    ]
    for (const [what, p, said] of cases) {
      const answer = await why(p())
      expect(answer, what).not.toBe('ok')
      expect(answer, what).not.toMatch(/^not a refusal/)
      if (said !== undefined) expect(answer, what).toBe(said)
    }
    expect(await s.tasks.list(ana)).toHaveLength(2)

    // Taken out of it later: her words still save, the destination stays (the start decides), and clearing it is the DM.
    await sql.query(`UPDATE conversations SET closed = true WHERE id = $1`, [open])
    await sql.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, 1)', [open, FIXTURE.owner])
    expect(await s.tasks.save(ana, { id: kept.id, title: 'Outras palavras' })).toMatchObject({ title: 'Outras palavras', conversationId: open })
    expect(await why(s.tasks.save(ana, { id: kept.id, title: 'A', conversationId: open, agentId: lia, notes: 'x' }))).toBe('ok')
    expect(await s.tasks.save(ana, { id: kept.id, title: 'A', conversationId: '' })).not.toHaveProperty('conversationId')
  })

  it('reassigns a task whose channel was already unavailable and checks it again at start', async () => {
    const s = await server()
    const id = await newcomer(s)
    const original = await agent('lia-reassign')
    const next = await agent('rui-reassign')
    const lost = await channel([original], [FIXTURE.owner, id])
    const aside = await channel([original, next], [id])
    const left = await channel([original])
    const active = await channel([original])
    const save = (conversationId: string) => s.tasks.save(id, { title: 'Report', agentId: original, conversationId })
    const lostTask = await save(lost)
    const asideTask = await save(aside)
    const leftTask = await save(left)
    const activeTask = await save(active)
    const { chat, replies } = agentChat(s.pool, { revocations: revocationsOf(alpha), service: fake([]) })
    const channels = new PostgresChannels(s.pool, chat)
    await replies.start()
    try {
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: lost, people: [FIXTURE.owner] })
      await channels.leaveChannel({ id }, { id: aside })
      await channels.setChannelMembers({ id: FIXTURE.owner }, { id: left, agentIds: [] })
      const blocked = [
        [lostTask, UNAVAILABLE],
        [asideTask, 'This group is set aside. Bring it back to write here.'],
        [leftTask, NOT_IN]
      ] as const
      for (const [task, reason] of blocked) {
        const change = { id: task.id, title: task.title, agentId: next, ...(task === asideTask ? { conversationId: aside } : {}) }
        expect(await s.tasks.save(id, change)).toEqual({ ...task, agentId: next })
        expect(await why(chat.startTask({ id }, task.id))).toBe(reason)
        await untouched(id, task.id)
      }
      // A stale tab cleared the channel on reassignment. Only a separate choice may switch this task to a DM.
      expect(await s.tasks.save(id, { ...lostTask, agentId: next, conversationId: '' })).toMatchObject({ conversationId: lost })
      expect(await s.tasks.save(id, { id: lostTask.id, title: lostTask.title, conversationId: '' })).not.toHaveProperty('conversationId')
      // An available channel and a newly chosen destination still require validation.
      const change = { id: activeTask.id, title: activeTask.title, agentId: next }
      expect(await why(s.tasks.save(id, change))).toBe(NOT_IN)
      expect(await why(s.tasks.save(id, { ...change, conversationId: lost }))).toBe(UNAVAILABLE)
      expect(await s.tasks.list(id)).toContainEqual(activeTask)
      expect(await s.tasks.save(id, { ...change, conversationId: '' })).not.toHaveProperty('conversationId')
      await channels.restoreChannel({ id }, { id: aside })
      expect(await chat.startTask({ id }, asideTask.id)).toEqual({ conversationId: aside })
      await replies.idle()
    } finally {
      await replies.stop()
    }
  })

  it('keeps every owner’s tasks blocked after deletion until each one chooses an available destination', async () => {
    const s = await server()
    const id = await newcomer(s)
    const agentId = await agent('lia-deleted')
    const nextAgent = await agent('rui-deleted')
    const removed = await channel([agentId])
    const replacement = await channel([nextAgent])
    const title = 'Report'
    const draft = { title, agentId, conversationId: removed }
    const task = await s.tasks.save(id, draft)
    const another = await s.tasks.save(FIXTURE.owner, draft)
    const kept = await s.tasks.save(id, { title, agentId: nextAgent, conversationId: replacement })
    const destination = async () => (await sql.query('SELECT conversation_id, deleted_conversation_id FROM tasks WHERE id = $1', [task.id])).rows[0]
    await expect(sql.query('DELETE FROM conversations WHERE id = $1', [removed])).rejects.toMatchObject({ code: '23503' })
    await expect(sql.query('UPDATE tasks SET deleted_conversation_id = conversation_id WHERE id = $1', [task.id])).rejects.toMatchObject({ code: '23514' })
    const erase = (abort: boolean) => transaction(s.pool, async c => {
      await lockAdministration(c)
      await preserveTaskDestination(c, removed)
      await c.query('DELETE FROM conversations WHERE id = $1', [removed])
      if (abort) return 'refused'
    })
    await erase(true)
    expect(await destination()).toEqual({ conversation_id: removed, deleted_conversation_id: null })
    await erase(false)
    expect(await destination()).toEqual({ conversation_id: null, deleted_conversation_id: removed })
    expect(await s.tasks.list(FIXTURE.owner)).toContainEqual(another)
    expect(await s.tasks.list(id)).toEqual([kept, task])
    expect(await s.tasks.save(id, { id: task.id, title, notes: 'Updated' })).toEqual({ ...task, notes: 'Updated' })
    expect(await s.tasks.save(id, { ...task, notes: 'Edited again' })).toMatchObject({ conversationId: removed, notes: 'Edited again' })
    // A board still showing the old channel clears it automatically on reassignment.
    const reassign = { id: task.id, title, agentId: nextAgent, conversationId: '' }
    expect(await s.tasks.save(id, reassign)).toMatchObject({ conversationId: removed, agentId: nextAgent })
    expect(await s.tasks.save(id, reassign)).toMatchObject({ conversationId: removed, agentId: nextAgent })
    expect(await why(s.tasks.save(id, { id: task.id, title, conversationId: 'unknown' }))).toBe(UNAVAILABLE)
    expect(await destination()).toEqual({ conversation_id: null, deleted_conversation_id: removed })

    const { chat, replies } = agentChat(s.pool, { revocations: revocationsOf(alpha), service: fake([]) })
    await replies.start()
    try {
      expect(await why(chat.startTask({ id }, task.id))).toBe(UNAVAILABLE)
      await untouched(id, task.id)
      await s.tasks.save(id, { id: task.id, title, conversationId: replacement })
      expect(await destination()).toEqual({ conversation_id: replacement, deleted_conversation_id: null })
      expect(await chat.startTask({ id }, task.id)).toEqual({ conversationId: replacement })
      expect(await why(chat.startTask({ id: FIXTURE.owner }, another.id))).toBe(UNAVAILABLE)
      expect(await s.tasks.save(FIXTURE.owner, { id: another.id, title, conversationId: '' })).not.toHaveProperty('conversationId')
      const dm = await chat.startTask({ id: FIXTURE.owner }, another.id)
      expect(await count("SELECT 1 FROM conversations WHERE id = $1 AND kind = 'dm' AND owner = $2", [dm.conversationId, FIXTURE.owner])).toBe(1)
      await replies.idle()
      expect(await s.tasks.list(id)).toEqual([kept])
    } finally {
      await replies.stop()
    }
  })

  it('waits for deletion before applying an assignment made from a stale board', async () => {
    const s = await server()
    const id = await newcomer(s)
    const agentId = await agent('lia-delete-edit')
    const next = await agent('rui-delete-edit')
    const room = await channel([agentId])
    const task = await s.tasks.save(id, { title: 'Report', agentId, conversationId: room })
    const chat = new PostgresChat(s.pool, { revocations: revocationsOf(alpha) })
    const channels = new PostgresChannels(s.pool, chat)
    const waitingOn = async (pid: number) => (await sql.query('SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [pid])).rows[0]?.pid
    const hold = await sql.connect()
    try {
      // The deletion holds the administration lock and waits for the channel. The edit must wait for that deletion.
      await hold.query('BEGIN')
      const { pid } = (await hold.query('SELECT pg_backend_pid() AS pid FROM conversations WHERE id = $1 FOR UPDATE', [room])).rows[0]
      const deletion = why(channels.deleteConversation({ id: FIXTURE.owner }, { id: room }))
      await expect.poll(() => waitingOn(pid), { timeout: 5000 }).toBeDefined()
      const deleting = await waitingOn(pid)
      const edit = why(s.tasks.save(id, { id: task.id, title: 'Edited', agentId: next, conversationId: '' }))
      await expect.poll(() => waitingOn(deleting), { timeout: 5000 }).toBeDefined()
      await hold.query('COMMIT')
      expect(await deletion).toBe('ok')
      expect(await edit).toBe('ok')
      expect(await s.tasks.list(id)).toEqual([{ ...task, title: 'Edited', agentId: next }])
      expect(await why(chat.startTask({ id }, task.id))).toBe(UNAVAILABLE)
      await untouched(id, task.id)
    } finally {
      await hold.query('ROLLBACK')
      hold.release()
      await chat.idle()
    }
  }, 20_000)

  it('counts the whole task body once and keeps the generated address out of the input budget', async () => {
    const s = await server()
    const id = await newcomer(s, 'Ana Limite')
    const agentId = await agent('lia-limite')
    const conversationId = await channel([agentId])
    const prompts: string[] = []
    const { chat, replies } = agentChat(s.pool, {
      revocations: revocationsOf(alpha), deliver: () => {},
      service: { model: 'fake', reply: async ({ input }) => {
        prompts.push(input.at(-1)!.text)
        return { ok: true, text: 'Feito.', cut: false }
      } }
    })
    await replies.start()
    try {
      const title = 'Projeto'
      const notes = 'fim'.padStart(4000 - title.length - 2, 'z')
      const body = title + '\n\n' + notes
      const over = await s.tasks.save(id, { title, notes: notes + 'x', agentId, conversationId })
      await expect(chat.startTask({ id }, over.id)).rejects.toMatchObject({ code: 'too-long' })
      await expect(chat.sendMessage({ id }, { conversationId, text: '@' + agentId + ' ' + body })).rejects.toMatchObject({ code: 'too-long' })
      await untouched(id, over.id)
      const task = await s.tasks.save(id, { title, notes, agentId, conversationId })
      await chat.startTask({ id }, task.id)
      await replies.idle()
      expect(prompts).toEqual(['Ana Limite: ' + body])
      expect((await sql.query('SELECT text FROM messages WHERE conversation_id = $1 AND author_id = $2', [conversationId, id])).rows).toEqual([{ text: '@' + agentId + ' ' + body }])
    } finally {
      await replies.stop()
    }
  })

  it('keeps a pending request on the board when other messages push it off the first page', async () => {
    const s = await server()
    const id = await newcomer(s)
    const agentId = await agent('holding')
    const conversationId = await channel([agentId])
    const task = await s.tasks.save(id, { title: 'Still pending', agentId, conversationId })
    const { chat, replies } = agentChat(s.pool, { revocations: revocationsOf(alpha), deliver: () => {}, service: fake([]) })
    try {
      await replies.stop() // simulate a worker that has not taken this request yet
      await chat.startTask({ id }, task.id)
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId, text: 'A newer line' }, Date.now() + 60_000)
      const mine = await openingFor(s.pool, { id }, 1)
      const progress = mine.boardReplies.find(r => r.conversationId === conversationId)
      expect(progress?.status).toBe('pending')
      expect(mine.messages.find(m => m.id === progress?.requestId)?.text).toContain('Still pending')
      const other = await openingFor(s.pool, { id: FIXTURE.owner }, 1)
      expect(other.messages.some(m => m.id === progress?.requestId)).toBe(false)
    } finally {
      await replies.start()
      await replies.idle()
      await replies.stop()
    }
  })

  it('starts once in the channel, as her message naming the agent, with its request in the same transaction, even from two tabs or after a restart', async () => {
    const s = await server()
    const bia = await newcomer(s, 'Bia Canal')
    const lia = await agent('lia-canal-inicia')
    await agent('rui')
    const room = await channel([lia])
    const task = await s.tasks.save(bia, { title: 'Resumo fictício', notes: 'Duas linhas sobre @rui', agentId: lia, conversationId: room })
    const calls: string[] = []
    const heard: ChatDelivery[] = []
    const build = () => agentChat(s.pool, { revocations: revocationsOf(alpha), deliver: (b) => void heard.push(...b), service: fake(calls) })
    const first = build()
    await first.replies.start()
    try {
      const results = await Promise.all([first.chat.startTask({ id: bia }, task.id), first.chat.startTask({ id: bia }, task.id)])
      await first.replies.idle()
      await first.chat.idle()
      expect(results).toEqual([{ conversationId: room }, { conversationId: room }])
      const written = (await sql.query('SELECT author_kind, author_id, text FROM messages WHERE conversation_id = $1 ORDER BY seq', [room])).rows
      expect(written).toEqual([
        { author_kind: 'person', author_id: bia, text: `@${lia} Resumo fictício\n\nDuas linhas sobre @rui` },
        { author_kind: 'agent', author_id: lia, text: 'Feito.' }
      ])
      expect(calls).toHaveLength(1)
      const progress = (await openingFor(s.pool, { id: bia })).boardReplies.find((r) => r.conversationId === room)
      expect(progress).toMatchObject({ agentId: lia, status: 'done' })
      expect(progress?.threadId).toBe(progress?.requestId)
      expect((await openingFor(s.pool, { id: FIXTURE.owner })).boardReplies.some((r) => r.conversationId === room)).toBe(false)
      expect(await count('SELECT 1 FROM tasks WHERE id = $1', [task.id])).toBe(0)
      expect(await count(`SELECT 1 FROM conversations WHERE kind = 'dm' AND owner = $1`, [bia])).toBe(0)
      expect(heard.filter((d) => d.event.type === 'tasks')).toEqual([{ to: bia, event: { type: 'tasks', for: bia } }])
      // A channel's readers see its message; the task event is hers alone.
      expect(heard.some((d) => d.to !== bia && d.event.type === 'message')).toBe(true)
      expect(heard.filter((d) => d.to !== bia).every((d) => d.event.type !== 'tasks')).toBe(true)
    } finally {
      await first.replies.stop()
    }
    const restarted = build()
    await restarted.replies.start()
    try {
      heard.length = 0
      expect(await restarted.chat.startTask({ id: bia }, task.id)).toEqual({ conversationId: room })
      await restarted.chat.idle()
      expect(heard).toEqual([])
      expect(calls).toHaveLength(1)
      // Taken out since: the retry says the to-do is gone, never where it went.
      await sql.query(`UPDATE conversations SET closed = true WHERE id = $1`, [room])
      await sql.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, 1)', [room, FIXTURE.owner])
      expect(await why(restarted.chat.startTask({ id: bia }, task.id))).toBe('That task no longer exists.')
    } finally {
      await restarted.replies.stop()
    }
  })

  it('refuses a channel lost, hidden, set aside or left by the agent, keeping the to-do and never sending it to the DM', async () => {
    const s = await server()
    const caio = await newcomer(s, 'Caio Canal')
    const lia = await agent('lia-canal-perdido')
    const retired = await agent('lia-canal-aposentada')
    const chat = agentChat(s.pool, { revocations: revocationsOf(alpha), service: fake([]) })
    await chat.replies.start()
    try {
      // Read by him when saved, each changed before the start.
      const lost = await channel([lia], [FIXTURE.owner, caio])
      const hidden = await channel([lia])
      const aside = await channel([lia], [caio])
      const left = await channel([lia])
      const gone = await channel([retired])
      const save = (conversationId: string, agentId = lia) => s.tasks.save(caio, { title: `Para ${conversationId}`, agentId, conversationId })
      const tasks = { lost: await save(lost), hidden: await save(hidden), aside: await save(aside), left: await save(left), gone: await save(gone, retired) }
      await chat.chat.setChannelPeople({ id: FIXTURE.owner }, { id: lost, people: [FIXTURE.owner] })
      await sql.query("UPDATE people SET access = $1 WHERE id = $2", [{ mode: 'picked', agents: [lia, retired], channels: [], sectors: [] }, caio])
      await sql.query('UPDATE conversations SET archived = true WHERE id = $1', [aside])
      await sql.query(`UPDATE conversations SET agent_ids = '{}' WHERE id = $1`, [left])
      await sql.query('UPDATE agents SET archived_at = 1 WHERE id = $1', [retired])

      expect(await why(chat.chat.startTask({ id: caio }, tasks.lost.id))).toBe(UNAVAILABLE)
      expect(await why(chat.chat.startTask({ id: caio }, tasks.hidden.id))).toBe(UNAVAILABLE)
      // Set aside only shows to whoever still reads it; he picked it, so he hears why.
      expect(await why(chat.chat.startTask({ id: caio }, tasks.aside.id))).not.toMatch(/^(ok|not a refusal)/)
      await sql.query("UPDATE people SET access = NULL WHERE id = $1", [caio])
      expect(await why(chat.chat.startTask({ id: caio }, tasks.left.id))).toBe(NOT_IN)
      expect(await why(chat.chat.startTask({ id: caio }, tasks.gone.id))).toBe('That agent is no longer on the team.')
      await chat.chat.idle()
      for (const t of Object.values(tasks)) await untouched(caio, t.id)
    } finally {
      await chat.replies.stop()
    }
  })

  it('never takes the to-do off the board without the agent’s request queued with the message', async () => {
    const s = await server()
    const dani = await newcomer(s, 'Dani Canal')
    const lia = await agent('lia-canal-sem-pedido')
    const room = await channel([lia])
    const inChannel = await s.tasks.save(dani, { title: 'Sem pedido', agentId: lia, conversationId: room })
    const inDm = await s.tasks.save(dani, { title: 'Sem pedido no DM', agentId: lia })
    // Agents that say they answer and queue nothing: the start must not happen.
    const silent: ChatAgents = { service: () => 'available', sent: async () => undefined, committed: () => undefined }
    const chat = new PostgresChat(s.pool, { revocations: revocationsOf(alpha), agents: silent })
    expect(await why(chat.startTask({ id: dani }, inChannel.id))).toBe('This task changed. Open it again before starting.')
    expect(await why(chat.startTask({ id: dani }, inDm.id))).toBe('This task changed. Open it again before starting.')
    await chat.idle()
    expect(await count('SELECT 1 FROM tasks WHERE owner = $1', [dani])).toBe(2)
    expect(await count(`SELECT 1 FROM messages WHERE author_id = $1`, [dani])).toBe(0)
    expect(await count('SELECT 1 FROM message_receipts WHERE person_id = $1', [dani])).toBe(0)
    expect(await count(`SELECT 1 FROM conversations WHERE kind = 'dm' AND owner = $1`, [dani])).toBe(0)
  })

  it('settles a start against a change of the channel at the same moment: sent with its request, or refused and kept', async () => {
    const s = await server()
    for (let round = 0; round < 6; round++) {
      const eva = await newcomer(s, `Eva Canal ${round}`)
      const lia = await agent(`lia-canal-corrida-${round}`)
      const room = await channel([lia], [FIXTURE.owner, eva])
      const task = await s.tasks.save(eva, { title: `Corrida ${round}`, agentId: lia, conversationId: room })
      const chat = agentChat(s.pool, { revocations: revocationsOf(alpha), service: fake([]) })
      // Taking her out, or the agent out, through the chat's own turn for the channel.
      const change = round % 2
        ? chat.chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [FIXTURE.owner] })
        : new PostgresChannels(s.pool, chat.chat).setChannelMembers({ id: FIXTURE.owner }, { id: room, agentIds: [] })
      const [started, changedToo] = await Promise.allSettled([chat.chat.startTask({ id: eva }, task.id), change])
      await chat.chat.idle()
      await chat.replies.stop()
      expect(changedToo.status, `round ${round}`).toBe('fulfilled')
      const sent = await count(`SELECT 1 FROM messages WHERE conversation_id = $1 AND author_id = $2`, [room, eva])
      const asked = await count('SELECT 1 FROM agent_replies WHERE requested_by = $1 AND conversation_id = $2', [eva, room])
      const kept = await count('SELECT 1 FROM tasks WHERE id = $1', [task.id])
      if (started.status === 'fulfilled') expect({ sent, asked, kept }, `round ${round}`).toEqual({ sent: 1, asked: 1, kept: 0 })
      else expect({ sent, asked, kept }, `round ${round}`).toEqual({ sent: 0, asked: 0, kept: 1 })
      expect(await count(`SELECT 1 FROM conversations WHERE kind = 'dm' AND owner = $1`, [eva])).toBe(0)
    }
  })

  it('still sends a to-do with no channel to the agent’s DM', async () => {
    const s = await server()
    const gil = await newcomer(s, 'Gil Canal')
    const lia = await agent('lia-canal-dm')
    await channel([lia])
    const task = await s.tasks.save(gil, { title: 'Pelo DM', agentId: lia })
    const chat = agentChat(s.pool, { revocations: revocationsOf(alpha), service: fake([]) })
    await chat.replies.start()
    try {
      const { conversationId } = await chat.chat.startTask({ id: gil }, task.id)
      await chat.replies.idle()
      const dm = (await sql.query('SELECT kind, owner, name FROM conversations WHERE id = $1', [conversationId])).rows[0]
      expect(dm).toEqual({ kind: 'dm', owner: gil, name: lia })
      expect((await sql.query(`SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'person'`, [conversationId])).rows).toEqual([{ text: 'Pelo DM' }])
      expect(await count('SELECT 1 FROM agent_replies WHERE request_id IN (SELECT id FROM messages WHERE conversation_id = $1)', [conversationId])).toBe(1)
    } finally {
      await chat.replies.stop()
    }
  })
})
