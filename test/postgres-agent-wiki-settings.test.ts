// Whether an agent reads the team wiki on PostgreSQL (src/core/postgres/agents.ts, db/migrations/0027_agent_wiki.sql):
// always said as 'none' or 'read', never left for the desktop's wikiAccess to read as 'read'; off for every agent made
// before the migration and every new one unless its maker asks; kept by an update that doesn't say it; anything else
// refused; changed only by whoever may manage agents, under the administration lock alone, so a reply being
// dispatched ends first and none starts until the change commits; heard by every page after the commit.
//
// The first part runs anywhere. The second starts real PostgreSQL servers in Docker, so it runs only with
// POSTGRES_PROOF=1, as the PostgreSQL proof workflow does.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { ADMINISTRATION_LOCK, PostgresAdministration } from '../src/core/postgres/administration'
import type { ChatDelivery } from '../src/core/postgres/chat'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { PostgresPeople } from '../src/core/postgres/people'
import { type AgentRecord, AgentRefusal, isAgentWiki, toAgent } from '../src/shared/agents'
import type { CoreEvent } from '../src/shared/rpc'
import { wikiAccess } from '../src/shared/types'
import { PostgresAgentPages } from '../src/server/postgres-agents'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, scratchDatabase, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

const record = (wiki: AgentRecord['wiki']): AgentRecord => ({ id: 'a1', name: 'Desk', handle: 'desk', instructions: 'secret', wiki, createdAt: 1, updatedAt: 1 })

describe('an agent’s wiki reading as pages and the server read it', () => {
  it('is always said, for whoever reads the agent, and never left for wikiAccess to read as read', () => {
    for (const manages of [true, false]) {
      expect(toAgent(record('none'), manages).wiki).toBe('none')
      expect(wikiAccess(toAgent(record('none'), manages))).toBe('none')
      expect(toAgent(record('read'), manages).wiki).toBe('read')
    }
    expect(['none', 'read', undefined, null, 'write', 'READ', true].map(isAgentWiki)).toEqual([true, true, false, false, false, false, false])
  })

  it('passes wiki to the store only when the page says it, and a wrong one is refused before the store', async () => {
    const seen: { method: string; p: unknown }[] = []
    const agents = {
      create: async (_: string, p: unknown) => (seen.push({ method: 'create', p }), toAgent(record('none'), true)),
      update: async (_: string, __: string, p: unknown) => (seen.push({ method: 'update', p }), toAgent(record('none'), true))
    }
    const pages = new PostgresAgentPages({} as Pool, { agents, chat: {}, replies: {}, tools: {}, log: () => undefined } as unknown as ConstructorParameters<typeof PostgresAgentPages>[1])
    const answer = new Map(pages.methods())
    const person = { id: 'p1', name: 'Ana', role: 'owner' as const, about: '' }
    await answer.get('createAgent')!({ person, params: { name: 'Desk' }, now: 1 })
    await answer.get('createAgent')!({ person, params: { name: 'Desk', wiki: 'read' }, now: 1 })
    await answer.get('updateAgent')!({ person, params: { id: 'a1', name: 'Desk' }, now: 1 })
    await answer.get('updateAgent')!({ person, params: { id: 'a1', wiki: 'none' }, now: 1 })
    expect(seen).toEqual([
      { method: 'create', p: { name: 'Desk' } },
      { method: 'create', p: { name: 'Desk', wiki: 'read' } },
      { method: 'update', p: { name: 'Desk' } },
      { method: 'update', p: { wiki: 'none' } }
    ])
    // A null role says nothing, as null instructions do.
    await answer.get('updateAgent')!({ person, params: { id: 'a1', instructions: null, role: null }, now: 1 })
    expect(seen.pop()).toStrictEqual({ method: 'update', p: {} })
    // Not a string: the method's shape refuses it before the store hears of it.
    await expect(answer.get('updateAgent')!({ person, params: { id: 'a1', wiki: 1 }, now: 1 })).rejects.toThrow()
    expect(seen).toHaveLength(4)
  })
})

async function code(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (error) {
    if (error instanceof AgentRefusal) return error.code
    return `error: ${(error as Error).message}`
  }
  return 'ok'
}

describe.skipIf(!PROOF)('an agent’s wiki reading on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool
  const pools: Pool[] = []

  const server = async () => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const deliver = (out: ChatDelivery[]): void => {
      for (const d of out) heard.set(d.to, [...(heard.get(d.to) ?? []), d.event])
    }
    const wired = agentChat(pool, { revocations: revocationsOf(alpha), deliver })
    return { pool, heard, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool), ...wired }
  }
  let n = 0
  const newcomer = async (s: Awaited<ReturnType<typeof server>>): Promise<string> => {
    const { code: invite } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(invite, `Wiki person ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const wikiOf = async (id: string): Promise<string> => (await sql.query<{ wiki: string }>('SELECT wiki FROM agents WHERE id = $1', [id])).rows[0]!.wiki

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(mkdtempSync(join(tmpdir(), 'pg-agent-wiki-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('leaves every agent made before the migration off', async () => {
    const { pool, drop } = await scratchDatabase(alpha, sql)
    try {
      const all = loadMigrations()
      await migrate(pool, all.filter((m) => m.version < 27))
      await pool.query(`INSERT INTO agents (id, name, handle, instructions, created_at, updated_at) VALUES ('old', 'Old', 'old', '', 1, 1)`)
      await migrate(pool, all)
      expect((await pool.query('SELECT wiki FROM agents')).rows).toEqual([{ wiki: 'none' }])
      await expect(pool.query(`UPDATE agents SET wiki = 'write'`)).rejects.toThrow(/agents_wiki_check/)
    } finally {
      await drop()
    }
  }, 60_000)

  it('makes agents off unless asked, keeps it on an update that does not say it, refuses anything else and non-managers', async () => {
    const s = await server()
    const ana = await newcomer(s)
    const quiet = await s.agents.create(FIXTURE.owner, { name: 'Quiet', handle: 'quiet-wiki' })
    expect(quiet.wiki).toBe('none')
    expect(await wikiOf(quiet.id)).toBe('none')
    const reader = await s.agents.create(FIXTURE.owner, { name: 'Reader', handle: 'reader-wiki', wiki: 'read' })
    expect(reader.wiki).toBe('read')

    expect((await s.agents.update(FIXTURE.owner, reader.id, { name: 'Reader Two' })).wiki).toBe('read')
    expect(await wikiOf(reader.id)).toBe('read')
    for (const wrong of ['write', 'READ', null, 1, true, ''])
      expect(await code(s.agents.update(FIXTURE.owner, quiet.id, { wiki: wrong }))).toBe('invalid')
    expect(await code(s.agents.create(FIXTURE.owner, { name: 'Bad', handle: 'bad-wiki', wiki: 'write' }))).toBe('invalid')
    expect(await wikiOf(quiet.id)).toBe('none')

    expect(await code(s.agents.update(ana, quiet.id, { wiki: 'read' }))).toBe('not-allowed')
    expect(await code(s.agents.create(ana, { name: 'Sneaky', handle: 'sneaky-wiki', wiki: 'read' }))).toBe('not-allowed')
    expect(await wikiOf(quiet.id)).toBe('none')

    // Everyone who sees it hears the change after the commit, and its list and the opening say it.
    await s.chat.idle()
    s.heard.clear()
    await s.agents.update(FIXTURE.owner, quiet.id, { wiki: 'read' })
    await s.chat.idle()
    for (const who of [FIXTURE.owner, ana]) {
      const told = (s.heard.get(who) ?? []).flatMap((e) => (e.type === 'agent' && e.agent.id === quiet.id ? [e.agent.wiki] : []))
      expect(told).toEqual(['read'])
    }
    expect((await s.agents.list(ana)).find((a) => a.id === quiet.id)?.wiki).toBe('read')
    expect((await s.chat.snapshot({ id: ana })).agents.find((a) => a.id === quiet.id)?.wiki).toBe('read')
    expect((await s.chat.snapshot({ id: ana })).agents.find((a) => a.id === reader.id)?.wiki).toBe('read')

    // The audit names the field, never a value.
    const audit = (await sql.query<{ detail: string }>(`SELECT detail FROM activity WHERE kind = 'agent.updated' AND target = $1 ORDER BY at`, [quiet.id])).rows
    expect(audit.map((r) => JSON.parse(r.detail).fields)).toContainEqual(['wiki'])
  }, 60_000)

  it('waits for a reply being dispatched before a wiki change, and holds off the next until it commits', async () => {
    const s = await server()
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Gate', handle: 'gate-wiki' })
    // A dispatch holds the administration lock shared for its whole transaction (agent-replies.ts run).
    const dispatch = await sql.connect()
    try {
      await dispatch.query('BEGIN')
      await dispatch.query('SELECT pg_advisory_xact_lock_shared($1)', [ADMINISTRATION_LOCK])
      // A change that leaves the wiki alone shares the lock too, and goes on.
      expect((await s.agents.update(FIXTURE.owner, agent.id, { name: 'Gate Two' })).name).toBe('Gate Two')
      let done = false
      const change = s.agents.update(FIXTURE.owner, agent.id, { wiki: 'read' }).then((a) => ((done = true), a))
      await new Promise((r) => setTimeout(r, 300))
      expect(done).toBe(false)
      expect(await wikiOf(agent.id)).toBe('none')
      await dispatch.query('COMMIT')
      expect((await change).wiki).toBe('read')

      // While a wiki change holds the lock, the next dispatch waits for its commit and then reads the new value.
      const holder = await s.pool.connect()
      try {
        await holder.query('BEGIN')
        await holder.query('SELECT pg_advisory_xact_lock($1)', [ADMINISTRATION_LOCK])
        await holder.query(`UPDATE agents SET wiki = 'none' WHERE id = $1`, [agent.id])
        await dispatch.query('BEGIN')
        let read: string | undefined
        const next = dispatch
          .query('SELECT pg_advisory_xact_lock_shared($1)', [ADMINISTRATION_LOCK])
          .then(() => dispatch.query<{ wiki: string }>('SELECT wiki FROM agents WHERE id = $1', [agent.id]))
          .then((r) => (read = r.rows[0]!.wiki))
        await new Promise((r) => setTimeout(r, 300))
        expect(read).toBeUndefined()
        await holder.query('COMMIT')
        await next
        expect(read).toBe('none')
        await dispatch.query('COMMIT')
      } finally {
        holder.release()
      }
    } finally {
      await dispatch.query('ROLLBACK').catch(() => undefined)
      dispatch.release()
    }
  }, 60_000)
})
