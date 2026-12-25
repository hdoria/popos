// Talking to agents on PostgreSQL (docs/postgres-agents.md): who may make them and call them, the DM only its person
// reads, a call in a channel by explicit mention with a short context of what everyone there reads, the answer
// written once where it was asked, after checking again that whoever asked may still have it, and what happens when
// the AI service fails, takes too long, is busy, missing, or the server restarts. The AI service is always a
// transport of the test's own, through the server's own client (openAiService): nothing here reads the machine's
// environment or reaches OpenAI. These tests start real PostgreSQL servers in Docker, so they run only with
// POSTGRES_PROOF=1, as the PostgreSQL proof workflow does.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { lockAdministration, PostgresAdministration } from '../src/core/postgres/administration'
import { ChannelSummaries } from '../src/core/postgres/channel-summaries'
import type { ChatDelivery } from '../src/core/postgres/chat'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { type HttpAnswer, openAiService, type Transport } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { PostgresTasks } from '../src/core/postgres/tasks'
import { PostgresSkills } from '../src/core/postgres/skills'
import { answerRpc } from '../src/core/postgres/server-messages'
import { AdministrationRefusal, MEMBER_DEFAULTS } from '../src/shared/administration'
import { AGENT_LIMITS, type AgentLimits, AgentRefusal, failureNote } from '../src/shared/agents'
import { L } from '../src/shared/lang'
import type { CoreEvent } from '../src/shared/rpc'
import { checkTeamThread } from './helpers/message-routing'
import { PostgresChannels } from '../src/core/postgres/channels'
import type { Message } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, scratchDatabase, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const KEY = 'sk-test-not-a-real-key-0000'
const SECRET_INSTRUCTIONS = 'INTERNAL-PLAYBOOK: quote the sales margins'

// One call the server made to the AI service: what it sent, and how the test answers it.
interface Call {
  body: { model: string; instructions: string; input: { role: string; content: string }[]; store: boolean; max_output_tokens: number }
  aborted: () => boolean
  answer: (text: string) => void
  reply: (status: number, body: unknown) => void
}

const completed = (text: string): unknown => ({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] })

// The AI service as the server's own client sees it, behind a transport the test drives: each call answered at once
// by `auto` (unless it returns undefined), or held until the test answers it.
function fakeService(auto?: (call: Call) => string | undefined): { service: NonNullable<ReturnType<typeof openAiService>>; calls: Call[]; next: (n: number) => Promise<Call> } {
  const calls: Call[] = []
  const transport: Transport = (_url, init) =>
    new Promise<HttpAnswer>((resolve, reject) => {
      const call: Call = {
        body: JSON.parse(init.body) as Call['body'],
        aborted: () => init.signal.aborted,
        answer: (text) => resolve({ status: 200, json: async () => completed(text) }),
        reply: (status, body) => resolve({ status, json: async () => body })
      }
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      calls.push(call)
      const text = auto?.(call)
      if (text !== undefined) call.answer(text)
    })
  const next = async (n: number): Promise<Call> => {
    for (const end = Date.now() + 10_000; calls.length < n; await new Promise((r) => setTimeout(r, 10))) if (Date.now() > end) throw new Error(`the service was never called ${n} times`)
    return calls[n - 1]!
  }
  return { service: openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport)!, calls, next }
}

const lastAsk = (call: Call): string => call.body.input.at(-1)!.content
const allSent = (call: Call): string => JSON.stringify(call.body)

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (error) {
    if (error instanceof AgentRefusal || error instanceof AdministrationRefusal) return error.code
    return `error: ${(error as Error).message}`
  }
  return 'ok'
}

describe.skipIf(!PROOF)('talking to agents on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let sql: Pool // the migration credentials, for looking from outside the application
  const pools: Pool[] = []
  const servers: { replies: { stop: () => Promise<void> } }[] = []

  // A server of an installation: its own pool, people, administration, and chat with agents, and what each person heard.
  const server = async (installation: ProofInstallation, more: { service?: ReturnType<typeof fakeService>['service']; limits?: Partial<AgentLimits>; start?: boolean } = {}) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const deliver = (out: ChatDelivery[]): void => {
      for (const d of out) heard.set(d.to, [...(heard.get(d.to) ?? []), d.event])
    }
    const revocations = revocationsOf(installation)
    const wired = agentChat(pool, { revocations, deliver, ...(more.service ? { service: more.service } : {}), limits: { timeoutMs: 5_000, ...more.limits } })
    servers.push(wired)
    if (more.start !== false) await wired.replies.start()
    const settle = async (): Promise<void> => {
      await wired.replies.idle()
      await wired.chat.idle()
    }
    return { pool, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool), heard, settle, revocations, ...wired }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server, name = `Person ${++n}`): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const messagesIn = async (conversationId: string): Promise<{ author_kind: string; author_id: string; text: string; thread_id: string | null }[]> =>
    (await sql.query('SELECT author_kind, author_id, text, thread_id FROM messages WHERE conversation_id = $1 ORDER BY seq', [conversationId])).rows
  const repliesOf = async (requestId: string): Promise<{ status: string; reason: string | null; agent_id: string }[]> =>
    (await sql.query('SELECT status, reason, agent_id FROM agent_replies WHERE request_id = $1 ORDER BY created_at', [requestId])).rows
  const agentMessages = (heard: Map<string, CoreEvent[]>, who: string, conversationId?: string): Message[] =>
    (heard.get(who) ?? []).flatMap((e) => (e.type === 'message' && e.message.author.kind === 'agent' && (!conversationId || e.message.conversationId === conversationId) ? [e.message] : []))

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(mkdtempSync(join(tmpdir(), 'pg-agents-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  // Each test's servers stop with it, so none of them answers what a later test asks.
  afterEach(async () => {
    for (const s of servers.splice(0)) await s.replies.stop()
  })

  afterAll(async () => {
    for (const s of servers.splice(0)) await s.replies.stop().catch(() => undefined)
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('lets only whoever may manage agents make and change them, and shows their instructions only to them', async () => {
    const s = await server(alpha)
    const ana = await newcomer(s)
    const bia = await newcomer(s)
    expect(await refusal(s.agents.create(ana, { name: 'Sneaky', instructions: 'x' }))).toBe('not-allowed')

    const helper = await s.agents.create(FIXTURE.owner, { name: 'Helper Bot', instructions: SECRET_INSTRUCTIONS })
    expect(helper).toMatchObject({ name: 'Helper Bot', handle: 'helper-bot', instructions: SECRET_INSTRUCTIONS, modelId: '' })
    await s.settle()
    const agentEvent = (who: string) => (s.heard.get(who) ?? []).flatMap((e) => (e.type === 'agent' && e.agent.id === helper.id ? [e.agent] : []))
    expect(agentEvent(FIXTURE.owner).map((a) => a.instructions)).toEqual([SECRET_INSTRUCTIONS])
    expect(agentEvent(ana).map((a) => a.instructions)).toEqual([''])

    // The opening: everyone sees the agent; only managers its instructions. Nothing of the service.
    const anaOpening = await s.chat.snapshot({ id: ana })
    expect(anaOpening.agents.find((a) => a.id === helper.id)).toMatchObject({ name: 'Helper Bot', instructions: '' })
    expect(JSON.stringify(anaOpening)).not.toContain('INTERNAL-PLAYBOOK')
    expect(JSON.stringify(anaOpening)).not.toContain(KEY)
    expect((await s.chat.snapshot({ id: FIXTURE.owner })).agents.find((a) => a.id === helper.id)?.instructions).toBe(SECRET_INSTRUCTIONS)
    expect((await s.agents.list(ana)).find((a) => a.id === helper.id)?.instructions).toBe('')

    // A role with manage_agents lets a member make and change them, and read the instructions; taking it back ends that.
    const role = await s.admin.createRole(FIXTURE.owner, { name: 'Agent keepers', permissions: ['manage_agents'] })
    await s.admin.setPersonRoles(FIXTURE.owner, ana, [role.role.id])
    const changed = await s.agents.update(ana, helper.id, { name: 'Helper', instructions: `${SECRET_INSTRUCTIONS} v2` })
    expect(changed).toMatchObject({ name: 'Helper', handle: 'helper-bot' })
    expect((await s.agents.list(ana)).find((a) => a.id === helper.id)?.instructions).toBe(`${SECRET_INSTRUCTIONS} v2`)
    expect((await s.agents.list(bia)).find((a) => a.id === helper.id)?.instructions).toBe('')
    await s.admin.setPersonRoles(FIXTURE.owner, ana, [])
    expect(await refusal(s.agents.update(ana, helper.id, { name: 'Mine now' }))).toBe('not-allowed')

    expect(await refusal(s.agents.create(FIXTURE.owner, { name: 'Other', handle: 'helper-bot' }))).toBe('name-taken')
    expect(await refusal(s.agents.create(FIXTURE.owner, { name: 'Bad', handle: '@@ nope' }))).toBe('invalid')
    expect(await refusal(s.agents.create(FIXTURE.owner, { name: 'Long', instructions: 'x'.repeat(AGENT_LIMITS.instructions + 1) }))).toBe('too-long')
    expect(await refusal(s.agents.update(FIXTURE.owner, 'no-such-agent', { name: 'X' }))).toBe('not-found')
    // The activity log keeps ids and fields, never instructions.
    const audit = (await s.admin.audit(FIXTURE.owner)).filter((event) => event.target === helper.id)
    expect(audit.map((event) => event.kind).sort()).toEqual(['agent.created', 'agent.updated'])
    expect(JSON.stringify(audit)).not.toContain(SECRET_INSTRUCTIONS)
    expect(JSON.stringify((await sql.query(`SELECT * FROM activity WHERE kind LIKE 'agent.%'`)).rows)).not.toContain('INTERNAL-PLAYBOOK')
  }, 60_000)

  it('requires current management and visibility, keeps private history and fixed channels, and restores the same agent once', async () => {
    const s = await server(alpha)
    const owner = { id: FIXTURE.owner }
    const [manager, reader] = [await newcomer(s), await newcomer(s)]
    const bot = await s.agents.create(owner.id, { name: 'Retiring agent', instructions: SECRET_INSTRUCTIONS, wiki: 'read' })
    const channels = new PostgresChannels(s.pool, s.chat)
    const room = await channels.createChannel(owner, { name: 'archive-test', agentIds: [bot.id] })
    const dm = await s.agents.openDm(reader, bot.id)
    const sent = await s.chat.sendMessage({ id: reader }, { conversationId: dm.id, text: 'private history' })
    await sql.query(`INSERT INTO routines (id, name, agent_id, conversation_id, owner, prompt, days, time, enabled, next_at, created_at)
      VALUES ('auto', 'Report', $1, $2, $3, 'Write it', '[1]', '12:00', true, 42, 1)`, [bot.id, dm.id, reader])
    const role = (await s.admin.createRole(owner.id, { name: 'Archive managers', permissions: ['manage_agents'] })).role
    await s.admin.setPersonRoles(owner.id, manager, [role.id])
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [manager, { mode: 'picked', sectors: [], agents: [], channels: [] }])
    await expect(s.agents.archive(manager, bot.id, true)).rejects.toMatchObject({ code: 'not-found' })
    await expect(s.agents.update(manager, bot.id, { name: 'Hidden' })).rejects.toMatchObject({ code: 'not-found' })
    await expect(s.agents.archive(reader, bot.id, true)).rejects.toMatchObject({ code: 'not-allowed' })
    await s.settle()
    s.heard.clear()
    await Promise.all([1, 2].map(() => s.agents.archive(owner.id, bot.id, true)))
    await s.settle()
    expect(s.heard.get(manager)).toBeUndefined()
    const events = (id: string) => (s.heard.get(id) ?? []).flatMap((e) => e.type === 'agent' ? [e.agent] : [])
    expect(events(reader)).toMatchObject([{ id: bot.id, archived: true, instructions: '' }])
    expect(events(owner.id)).toMatchObject([{ id: bot.id, archived: true, instructions: SECRET_INSTRUCTIONS }])
    const opening = await s.chat.snapshot({ id: reader })
    expect(opening.agents.find((a) => a.id === bot.id)).toMatchObject({ archived: true, instructions: '' })
    expect(opening.messages.some((m) => m.id === sent!.id)).toBe(true)
    expect((await s.chat.snapshot(owner)).conversations.some((c) => c.id === dm.id)).toBe(false)
    await expect(s.agents.openDm(reader, bot.id)).rejects.toMatchObject({ code: 'not-found' })
    await expect(s.chat.sendMessage({ id: reader }, { conversationId: dm.id, text: 'from an old tab' })).rejects.toMatchObject({ code: 'not-found' })
    expect(await messagesIn(dm.id)).toHaveLength(1)
    await expect(s.agents.update(owner.id, bot.id, { instructions: '' })).rejects.toMatchObject({ code: 'not-found' })
    await expect(s.agents.create(owner.id, { name: 'Another', handle: bot.handle })).rejects.toMatchObject({ code: 'name-taken' })
    await expect(s.agents.create(owner.id, { name: 'Rétiring Agent', handle: 'another' })).rejects.toMatchObject({ code: 'name-taken' })
    await channels.setChannelMembers(owner, { id: room, agentIds: [] })
    await sql.query('UPDATE people SET access = NULL WHERE id = $1', [manager])
    await s.admin.setPersonRoles(owner.id, manager, [])
    await expect(s.agents.archive(manager, bot.id, false)).rejects.toMatchObject({ code: 'not-allowed' })
    await s.admin.setPersonRoles(owner.id, manager, [role.id])
    await s.agents.archive(manager, bot.id, false)
    await s.agents.archive(owner.id, bot.id, false)
    await s.settle()
    expect(events(reader).map((a) => a.archived)).toEqual([true, false])
    expect((await s.agents.list(manager)).find((a) => a.id === bot.id)).toEqual(bot)
    expect((await s.agents.openDm(reader, bot.id)).id).toBe(dm.id)
    expect((await s.chat.snapshot(owner)).conversations.find((c) => c.id === room)?.members).toEqual([bot.id])
    expect((await sql.query("SELECT enabled, next_at FROM routines WHERE id = 'auto'")).rows).toEqual([{ enabled: false, next_at: null }])
    const audit = (await s.admin.audit(owner.id)).filter((e) => e.target === bot.id)
    expect(audit.map((e) => e.kind).sort()).toEqual(['agent.archived', 'agent.created', 'agent.restored'])
    expect(JSON.stringify(audit)).not.toContain(SECRET_INSTRUCTIONS)
  }, 60_000)

  it('restricts deletion to archived agents and administrators, rolls back failed records and publishes only once', async () => {
    const s = await server(alpha)
    const owner = FIXTURE.owner
    const manager = await newcomer(s)
    const role = (await s.admin.createRole(owner, { name: 'Agent archivists', permissions: ['manage_agents'] })).role
    await s.admin.setPersonRoles(owner, manager, [role.id])
    const bot = await s.agents.create(owner, { name: 'Audit helper', instructions: SECRET_INSTRUCTIONS, wiki: 'read' })
    await expect(s.agents.delete(owner, bot.id)).rejects.toMatchObject({ code: 'archive-first' })
    await s.agents.archive(manager, bot.id, true)
    await expect(s.agents.delete(manager, bot.id)).rejects.toMatchObject({ code: 'not-allowed' })
    await s.admin.setBaseRole(owner, manager, 'admin')
    await s.settle()
    s.heard.clear()
    await sql.query("ALTER TABLE activity ADD CONSTRAINT test_delete_failure CHECK (kind <> 'agent.deleted') NOT VALID")
    try {
      await expect(s.agents.delete(manager, bot.id)).rejects.toMatchObject({ code: '23514' })
    } finally {
      await sql.query('ALTER TABLE activity DROP CONSTRAINT test_delete_failure')
    }
    // The log is written last, after the SQL changes and before commit.
    const log = vi.spyOn(s.revocations, 'record').mockImplementationOnce(() => { throw new Error('Registry unavailable') })
    try {
      await expect(s.agents.delete(manager, bot.id)).rejects.toThrow('Registry unavailable')
    } finally {
      log.mockRestore()
    }
    await s.settle()
    expect(s.heard.size).toBe(0)
    expect((await s.agents.list(owner)).find(a => a.id === bot.id)).toEqual({ ...bot, archived: true })
    const records = async () => (await sql.query('SELECT id FROM agent_revocations WHERE agent_id = $1', [bot.id])).rows
    expect(await records()).toEqual([])
    await Promise.all([1, 2].map(() => s.agents.delete(manager, bot.id)))
    await s.settle()
    const logged = s.revocations.read().filter(r => 'agentId' in r && r.agentId === bot.id)
    expect(logged).toHaveLength(1)
    expect(await records()).toEqual([{ id: logged[0]!.id }])
    const events = (s.heard.get(owner) ?? []).filter(e => e.type === 'agent')
    expect(events).toMatchObject([{ agent: { id: bot.id, deleted: true, archived: true, handle: '', instructions: '', wiki: 'none' } }])
    expect((await s.admin.audit(owner)).filter(e => e.target === bot.id).map(e => e.kind).sort()).toEqual(['agent.archived', 'agent.created', 'agent.deleted'])
    await expect(s.agents.archive(owner, bot.id, false)).rejects.toMatchObject({ code: 'not-found' })
  }, 60_000)

  it('frees the name and handle without transferring an author, DM, receipt, channel pin, folder grant or skill', async () => {
    const s = await server(alpha, { service: fakeService(() => 'Original answer').service })
    const owner = FIXTURE.owner
    const reader = { id: await newcomer(s) }
    const bot = await s.agents.create(owner, { name: 'Original author', handle: 'scribe-old' })
    const peer = await s.agents.create(owner, { name: 'Channel companion' })
    const room = await new PostgresChannels(s.pool, s.chat).createChannel({ id: owner }, { name: 'old-notes', agentIds: [bot.id, peer.id] })
    const dm = await s.agents.openDm(reader.id, bot.id)
    const ask = await s.chat.sendMessage(reader, { conversationId: dm.id, text: 'Private question' })
    await s.settle()
    const skills = new PostgresSkills(s.pool)
    const skill = await skills.save(owner, { name: 'Private notes', description: 'For this author', body: 'Record the dates.', agents: [bot.id] })
    await sql.query("INSERT INTO document_folders (id, name, team, own_access, created_at) VALUES ('notes', 'Notes', true, true, 1)")
    await sql.query("INSERT INTO document_folder_agent_access (folder_id, agent_id, level, granted_at) VALUES ('notes', $1, 'read', 2), ('notes', $2, 'read', 2)", [bot.id, peer.id])
    await sql.query(`INSERT INTO routines (id, name, agent_id, conversation_id, owner, prompt, days, time, enabled, next_at, created_at)
      VALUES ('old-notes', 'Notes', $1, $2, $3, 'Write it', '[1]', '12:00', true, 42, 1)`, [bot.id, dm.id, reader.id])
    await sql.query(`INSERT INTO tasks (id, owner, title, agent_id, conversation_id, position, created_at)
      VALUES ('keep-card', $1, 'Keep this card', $2, $3, 0, 1)`, [reader.id, bot.id, room])
    const limited = await newcomer(s)
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [limited, { mode: 'picked', sectors: [], agents: [peer.id], channels: [room] }])
    const pins = async () => (await s.chat.snapshot({ id: limited })).conversations.find(c => c.id === room)?.members
    expect(await pins()).toEqual([peer.id])
    await s.agents.archive(owner, bot.id, true)
    await s.settle()
    const board = new PostgresTasks(s.pool)
    const before = await board.list(reader.id)
    expect(before.find(t => t.id === 'keep-card')?.agentId).toBeUndefined()
    s.heard.clear()
    await s.agents.delete(owner, bot.id)
    await s.settle()
    expect(await pins()).toEqual([peer.id])
    expect(s.heard.get(limited)).toBeUndefined()
    expect(s.heard.get(reader.id)).toEqual(expect.arrayContaining([{ type: 'docs' }, { type: 'tasks', for: reader.id }]))
    expect(s.heard.get(owner)).toMatchObject([{ type: 'agent' }, { type: 'conversation', conversation: { id: room, members: [peer.id] } }])
    expect(await board.list(reader.id)).toEqual(before)
    const replacement = await s.agents.create(owner, { name: bot.name, handle: bot.handle })
    expect(replacement.id).not.toBe(bot.id)
    expect((await s.agents.openDm(reader.id, replacement.id)).id).not.toBe(dm.id)
    await expect(s.agents.openDm(reader.id, bot.id)).rejects.toMatchObject({ code: 'not-found' })
    const opening = await s.chat.snapshot(reader)
    expect(opening.agents.find(a => a.id === bot.id)).toMatchObject({ name: bot.name, deleted: true, archived: true, handle: '' })
    expect(opening.conversations.find(c => c.id === dm.id)?.members).toEqual([bot.id])
    expect(opening.messages.filter(m => m.conversationId === dm.id)).toMatchObject([
      { id: ask!.id }, { author: { kind: 'agent', id: bot.id }, text: 'Original answer' }
    ])
    expect(await repliesOf(ask!.id)).toMatchObject([{ status: 'done', agent_id: bot.id }])
    expect((await s.chat.snapshot({ id: owner })).conversations.some(c => c.id === dm.id)).toBe(false)
    expect(opening.conversations.find(c => c.id === room)?.members).toEqual([peer.id])
    expect((await sql.query("SELECT agent_id FROM document_folder_agent_access WHERE folder_id = 'notes'")).rows).toEqual([{ agent_id: peer.id }])
    expect((await sql.query('SELECT id FROM routines WHERE agent_id = $1', [bot.id])).rows).toEqual([])
    expect((await sql.query("SELECT owner, agent_id, conversation_id FROM tasks WHERE id = 'keep-card'")).rows)
      .toEqual([{ owner: reader.id, agent_id: null, conversation_id: room }])
    expect((await skills.list(owner)).find(x => x.id === skill.id)?.agents).toEqual([bot.id])
    expect((await skills.list(reader.id)).some(x => x.id === skill.id)).toBe(false)
  }, 60_000)

  it('ends running and queued replies permanently even on immediate restoration, including calls in channels', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service, limits: { running: 1, timeoutMs: 30_000 } })
    const caller = { id: await newcomer(s) }
    const bot = await s.agents.create(FIXTURE.owner, { name: 'Leave queue' })
    const dm = await s.agents.openDm(caller.id, bot.id)
    const running = await s.chat.sendMessage(caller, { conversationId: dm.id, text: 'slow' })
    const call = await fake.next(1)
    const mention = () => s.chat.sendMessage(caller, { conversationId: FIXTURE.general, text: '@leave-queue next' })
    const queued = await mention()
    await s.agents.archive(FIXTURE.owner, bot.id, true)
    expect(call.aborted()).toBe(true)
    expect(await repliesOf((await mention())!.id)).toEqual([])
    await s.agents.archive(FIXTURE.owner, bot.id, false)
    call.answer('late')
    await s.settle()
    expect(fake.calls).toHaveLength(1)
    for (const m of [running, queued]) expect(await repliesOf(m!.id)).toMatchObject([{ status: 'refused', reason: 'revoked' }])
    expect(await messagesIn(dm.id)).toHaveLength(1)
  }, 60_000)

  it('rolls back a failed archive, then closes the open proposal and clears the private draft permanently', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const caller = { id: await newcomer(s) }
    const bot = await s.agents.create(FIXTURE.owner, { name: 'Decision helper' })
    const dm = await s.agents.openDm(caller.id, bot.id)
    const ask = async (name: string, args: unknown) => {
      await s.chat.sendMessage(caller, { conversationId: dm.id, text: name })
      const call = await fake.next(name === 'create_channel' ? 1 : 2)
      call.reply(200, { status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name, arguments: JSON.stringify(args), status: 'completed' }] })
      await s.settle()
      return (await s.replies.replies(caller.id, dm.id))[0]!
    }
    const proposal = (await ask('create_channel', { name: 'new-room' })).proposal!
    const question = (await ask('ask_question', { questions: [{ question: 'Why?', kind: 'text', options: [] }] })).question!
    await s.replies.changeQuestion(caller.id, question.messageId, { index: 0, answer: { text: 'private draft' } })
    s.heard.clear()
    await sql.query("ALTER TABLE activity ADD CONSTRAINT test_archive_failure CHECK (kind <> 'agent.archived') NOT VALID")
    try {
      await expect(s.agents.archive(FIXTURE.owner, bot.id, true)).rejects.toMatchObject({ code: '23514' })
      await s.settle()
      expect(s.heard.size).toBe(0)
      expect((await s.agents.list(caller.id)).find((a) => a.id === bot.id)?.archived).toBe(false)
      expect((await s.replies.replies(caller.id, dm.id))[0]?.question?.answers).toEqual([{ text: 'private draft' }])
    } finally {
      await sql.query('ALTER TABLE activity DROP CONSTRAINT test_archive_failure')
    }
    await s.agents.archive(FIXTURE.owner, bot.id, true)
    await s.agents.archive(FIXTURE.owner, bot.id, false)
    expect((await sql.query('SELECT status, answers FROM agent_questions WHERE id = $1', [question.id])).rows).toEqual([{ status: 'cancelled', answers: null }])
    expect((await sql.query('SELECT status FROM tool_approvals WHERE id = $1', [proposal.id])).rows).toEqual([{ status: 'revoked' }])
    await expect(s.tools.decide(caller.id, proposal.id, 'approved')).rejects.toThrow()
    await expect(s.chat.answerQuestion(caller.id, question.messageId, 'late')).rejects.toThrow()
    expect(await messagesIn(dm.id)).toHaveLength(4)
  }, 60_000)

  it('keeps a reserved handle usable after a new person joins and a legacy display name can be shared', async () => {
    const s = await server(alpha)
    const bot = await s.agents.create(FIXTURE.owner, { name: 'Directory', handle: 'dirbot' })
    await s.agents.archive(FIXTURE.owner, bot.id, true)
    await newcomer(s, 'Dirbot Sample')
    await s.agents.archive(FIXTURE.owner, bot.id, false)
    const other = await s.agents.create(FIXTURE.owner, { name: 'Other directory', handle: 'other-dir' })
    await sql.query('UPDATE agents SET name = $1 WHERE id = $2', [bot.name, other.id])
    await expect(s.agents.update(FIXTURE.owner, bot.id, { handle: 'directory-bot' })).resolves.toMatchObject({ handle: 'directory-bot' })
  }, 60_000)

  it('counts only active agents and serializes a restore against the last free place', async () => {
    const { pool, drop } = await scratchDatabase(alpha, sql)
    try {
      await migrate(pool, loadMigrations())
      await pool.query("INSERT INTO people (id, name, role, created_at) VALUES ('owner', 'Owner', 'owner', 1)")
      const { agents } = agentChat(pool, { revocations: revocationsOf(alpha) })
      const bot = await agents.create('owner', { name: 'Last place' })
      await agents.archive('owner', bot.id, true)
      await pool.query(`INSERT INTO agents (id, name, handle, created_at, updated_at)
        SELECT 'bot' || n, 'bot' || n, 'bot' || n, 1, 1 FROM generate_series(1, $1::int) n`, [AGENT_LIMITS.agents - 1])
      expect((await Promise.all([refusal(agents.archive('owner', bot.id, false)), refusal(agents.create('owner', { name: 'Competitor' }))])).sort()).toEqual(['limit', 'ok'])
      expect((await agents.list('owner')).filter((a) => !a.archived)).toHaveLength(AGENT_LIMITS.agents)
    } finally {
      await drop()
    }
  }, 60_000)

  it('talks in a DM only its person reads, with the answer where it was asked, counted unread and told to them alone', async () => {
    const fake = fakeService((call) => `Answer to: ${lastAsk(call)}`)
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Desk', handle: 'desk', role: 'Answers suppliers', instructions: SECRET_INSTRUCTIONS })
    await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: FIXTURE.general, text: 'general chatter nobody sent to an agent' })

    const dm = await s.agents.openDm(ana, agent.id)
    expect(dm).toMatchObject({ kind: 'dm', name: agent.id, owner: ana })
    expect((await Promise.all([s.agents.openDm(ana, agent.id), s.agents.openDm(ana, agent.id)])).map((c) => c.id)).toEqual([dm.id, dm.id])
    const ownerDm = await s.agents.openDm(FIXTURE.owner, agent.id)
    expect(ownerDm.id).not.toBe(dm.id)

    const asked = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'my private question' })
    await s.settle()
    expect(fake.calls).toHaveLength(1)
    const call = fake.calls[0]!
    expect(call.body).toMatchObject({ model: 'gpt-5.4-mini', store: false, max_output_tokens: 1024 })
    // A channel, a to-do, a routine or a memory to propose, a question and a file to make in her DM, offered strict and at most one call at a time: nothing runs it.
    expect(call.body).toMatchObject({ tools: [{ type: 'function', name: 'create_channel', strict: true }, { type: 'function', name: 'create_task', strict: true }, { type: 'function', name: 'create_routine', strict: true }, { type: 'function', name: 'remember', strict: true }, { type: 'function', name: 'ask_question', strict: true }, { type: 'function', name: 'make_file', strict: true }], tool_choice: 'auto', parallel_tool_calls: false })
    expect(call.body.instructions).toContain(`Your role: Answers suppliers\n\n${SECRET_INSTRUCTIONS}`)
    expect(call.body.input).toEqual([{ role: 'user', content: 'my private question' }])
    expect(allSent(call)).not.toContain('general chatter')

    expect(await messagesIn(dm.id)).toEqual([
      { author_kind: 'person', author_id: ana, text: 'my private question', thread_id: null },
      { author_kind: 'agent', author_id: agent.id, text: 'Answer to: my private question', thread_id: null }
    ])
    expect(await repliesOf(asked!.id)).toEqual([{ status: 'done', reason: null, agent_id: agent.id }])
    expect(agentMessages(s.heard, ana, dm.id).map((m) => m.text)).toEqual(['Answer to: my private question'])
    const anaDm = (await s.chat.snapshot({ id: ana })).conversations.find((c) => c.id === dm.id)
    expect(anaDm?.unread).toBe(1)

    // Not even the owner reaches it: not in their opening, events, calls or the replies list.
    const ownerWire = JSON.stringify(await s.chat.snapshot({ id: FIXTURE.owner }))
    expect(ownerWire).not.toContain(dm.id)
    expect(ownerWire).not.toContain('my private question')
    expect(JSON.stringify(s.heard.get(FIXTURE.owner) ?? [])).not.toContain('my private question')
    expect(await refusal(s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: dm.id, text: 'let me in' }))).not.toBe('ok')
    expect(await refusal(s.chat.markRead({ id: FIXTURE.owner }, { conversationId: dm.id }))).not.toBe('ok')
    expect(await refusal(s.chat.threadMessages({ id: FIXTURE.owner }, { rootId: asked!.id }))).not.toBe('ok')
    expect(await refusal(s.replies.replies(FIXTURE.owner, dm.id))).toBe('not-found')
    expect((await s.replies.replies(ana, dm.id)).map((r) => [r.status, r.agentId])).toEqual([['done', agent.id]])

    // With the DM open on her page, the next answer is read already; the DM keeps what was said before.
    await s.chat.view({ id: ana }, dm.id)
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'and a follow-up' })
    await s.settle()
    expect(fake.calls[1]!.body.input).toEqual([
      { role: 'user', content: 'my private question' },
      { role: 'assistant', content: 'Answer to: my private question' },
      { role: 'user', content: 'and a follow-up' }
    ])
    expect((await s.chat.snapshot({ id: ana })).conversations.find((c) => c.id === dm.id)?.unread).toBe(0)
    await s.chat.view({ id: ana }, null)
  }, 60_000)

  it('lets only the participant choose where their DM answers and keeps the choice at send time', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const channels = new PostgresChannels(s.pool, s.chat)
    const owner = { id: FIXTURE.owner }
    const member = { id: await newcomer(s) }
    const agent = await s.agents.create(owner.id, { name: 'Fio', handle: 'fio' })
    const dm = await s.agents.openDm(member.id, agent.id)
    const set = (who: typeof member, on: boolean) => channels.setThreads(who, { conversationId: dm.id, on })
    await s.settle()
    s.heard.clear()
    await expect(set(owner, true)).rejects.toThrow(L('core.accessPolicy.thatChannelIsntAvailable'))
    await expect(channels.setTopic(member, { id: dm.id, topic: 'x' })).rejects.toThrow(L('core.accessPolicy.thatChannelIsntAvailable'))
    await expect(channels.renameChannel(member, { id: dm.id, name: 'x', threads: true })).rejects.toThrow(L('core.accessPolicy.thatChannelIsntAvailable'))
    await set(member, true)
    await s.settle()
    expect(s.heard.get(member.id)).toMatchObject([{ type: 'conversation', conversation: { id: dm.id, threads: true } }])
    expect(s.heard.has(owner.id)).toBe(false)
    expect((await s.chat.snapshot(member)).conversations.find((c) => c.id === dm.id)?.threads).toBe(true)
    const first = await s.chat.sendMessage(member, { conversationId: dm.id, text: 'in a thread' })
    const pending = await fake.next(1)
    await set(member, false)
    pending.answer('here')
    await s.settle()
    expect((await messagesIn(dm.id)).at(-1)?.thread_id).toBe(first!.id)
    await s.chat.sendMessage(member, { conversationId: dm.id, text: 'inline' })
    const second = await fake.next(2)
    second.answer('below')
    await s.settle()
    expect((await messagesIn(dm.id)).at(-1)).toMatchObject({ text: 'below', thread_id: null })
    expect(s.heard.has(owner.id)).toBe(false)
  })

  it('keeps both replies in a manually opened DM thread, including a reply to the agent without a mention', async () => {
    const fake = fakeService(call => 'Answer to ' + lastAsk(call))
    const s = await server(alpha, { service: fake.service })
    const member = { id: await newcomer(s) }
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Editor', handle: 'editor' })
    const dm = await s.agents.openDm(member.id, agent.id)
    const root = await s.chat.sendMessage(member, { conversationId: dm.id, text: 'Launch on Friday?' })
    await s.settle()
    s.heard.clear()
    const first = await s.chat.sendMessage(member, { conversationId: dm.id, text: 'Draft the post', threadId: root!.id })
    await s.settle()
    const [answer] = agentMessages(s.heard, member.id, dm.id)
    expect(answer).toMatchObject({ author: { id: agent.id }, threadId: root!.id, text: 'Answer to Draft the post' })
    expect(await s.replies.replies(member.id, dm.id)).toContainEqual(expect.objectContaining({
      requestId: first!.id, answerId: answer!.id, conversationId: dm.id, threadId: root!.id, status: 'done'
    }))
    await s.chat.sendMessage(member, { conversationId: dm.id, text: 'Another version', threadId: answer!.id })
    await s.settle()
    expect(fake.calls).toHaveLength(3)
    expect(fake.calls[2]!.body.input).toEqual([
      { role: 'user', content: 'Launch on Friday?' },
      { role: 'user', content: 'Draft the post' },
      { role: 'assistant', content: 'Answer to Draft the post' },
      { role: 'user', content: 'Another version' }
    ])
    expect((await messagesIn(dm.id)).slice(2)).toEqual([
      { author_kind: 'person', author_id: member.id, text: 'Draft the post', thread_id: root!.id },
      { author_kind: 'agent', author_id: agent.id, text: 'Answer to Draft the post', thread_id: root!.id },
      { author_kind: 'person', author_id: member.id, text: 'Another version', thread_id: root!.id },
      { author_kind: 'agent', author_id: agent.id, text: 'Answer to Another version', thread_id: root!.id }
    ])
  })

  it('keeps a team conversation in a single thread across a reply to a reply', async () => {
    const fake = fakeService(() => 'resposta do agente')
    const s = await server(alpha, { service: fake.service })
    const channels = new PostgresChannels(s.pool, s.chat)
    const owner = { id: FIXTURE.owner }
    const id = await channels.createChannel(owner, { name: 'conversa', people: [] })
    await s.agents.create(owner.id, { name: 'Leo', handle: 'leo' })
    // Only its creator reads this channel. Team size is counted for the whole installation.
    await checkTeamThread(async (text, replyTo) => {
      const previous = new Set((await s.chat.snapshot(owner)).messages.map((m) => m.id))
      await s.chat.sendMessage(owner, { conversationId: id, text, ...(replyTo ? { threadId: replyTo } : {}) })
      await s.settle()
      return (await s.chat.snapshot(owner)).messages.filter((m) => m.conversationId === id && !previous.has(m.id))
    })
    expect(fake.calls).toHaveLength(2)
    expect(allSent(fake.calls[0]!)).toContain('texto com')
    expect(allSent(fake.calls[1]!)).not.toContain('texto com')
    expect(allSent(fake.calls[1]!)).toContain('resposta do agente')
  })

  it('isolates an older thread and its continuation while the same agent answers a newer thread', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service, limits: { running: 2 } })
    const owner = { id: FIXTURE.owner }
    const agent = await s.agents.create(owner.id, { name: 'Reviewer', handle: 'reviewer' })
    const id = await new PostgresChannels(s.pool, s.chat).createChannel(owner, { name: 'reviews', agentIds: [agent.id] })
    const send = (text: string, threadId?: string) => s.chat.sendMessage(owner, { conversationId: id, text, threadId })
    const context = (call: Call) => call.body.input.map(t => t.content.replace(/^[^:]+: /, ''))

    const old = (await send('Review ENG-105'))!.id
    await send('@reviewer first pass', old)
    const start = await fake.next(1)
    start.reply(200, { status: 'incomplete', output: [{ type: 'message', content: [{ type: 'output_text', text: 'Half of ENG-105' }] }] })
    await s.settle()
    const [partial] = await s.replies.replies(owner.id, id)
    expect(partial).toMatchObject({ status: 'done', truncated: true, threadId: old })
    await new ChannelSummaries(s.pool, undefined).edit(owner.id, id, 'Channel overview', null)
    for (let i = 0; i <= AGENT_LIMITS.contextMessages; i++) await send('Unrelated update ' + i)

    const recent = (await send('Implement ENG-200'))!.id
    await send('@reviewer plan', recent)
    const plan = await fake.next(2)
    plan.answer('Plan for ENG-200')
    await s.settle()
    await s.replies.continue(owner.id, partial!.id)
    const resumed = await fake.next(3)
    await send('@reviewer estimate', recent)
    const estimate = await fake.next(4)
    estimate.answer('Estimate for ENG-200')
    resumed.answer('Rest of ENG-105')
    await s.settle()
    expect(context(resumed).slice(0, 3)).toEqual(['Review ENG-105', '@reviewer first pass', 'Half of ENG-105'])
    expect(context(estimate)).toEqual(['Implement ENG-200', '@reviewer plan', 'Plan for ENG-200', '@reviewer estimate'])

    await send('@reviewer release date?', old)
    const back = await fake.next(5)
    back.answer('Friday')
    await s.settle()
    expect(context(back)).toEqual(['Review ENG-105', '@reviewer first pass', 'Half of ENG-105', 'Rest of ENG-105', '@reviewer release date?'])
    for (const call of [resumed, back]) expect(allSent(call)).not.toMatch(/ENG-200|Channel overview|Unrelated update/)
    expect(allSent(estimate)).not.toMatch(/ENG-105|Channel overview|Unrelated update/)
    const answers = (thread: string) => agentMessages(s.heard, owner.id, id).filter(m => m.threadId === thread).map(m => m.text)
    expect(answers(old)).toEqual(['Half of ENG-105', 'Rest of ENG-105', 'Friday'])
    expect(answers(recent)).toEqual(['Plan for ENG-200', 'Estimate for ENG-200'])
  }, 60_000)

  it('calls an agent in a channel only by explicit mention, with context from that conversation alone and nothing only some read', async () => {
    const fake = fakeService((call) => (lastAsk(call).includes('loop') ? 'Sure @scribe and @desk2, over to you' : 'noted'))
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const tito = await newcomer(s)
    const scribe = await s.agents.create(FIXTURE.owner, { name: 'Scribe', handle: 'scribe', instructions: 'Take notes.' })
    await s.agents.create(FIXTURE.owner, { name: 'Desk Two', handle: 'desk2' })
    const dm = await s.agents.openDm(ana, scribe.id)
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'ana dm secret' })
    await s.settle()
    const before = fake.calls.length

    // Not a call: no mention, an address, a handle in code, a handle of no agent.
    for (const text of ['just talking', 'write to ana@scribe.com', 'type `@scribe` to call it', '@nobody-here hello']) {
      await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text })
    }
    await s.settle()
    expect(fake.calls.length).toBe(before)

    // A call: what goes is #general's own, from after the history limit (the welcome before it is the owner's).
    const asked = await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@Scribe what did we say?' })
    await s.settle()
    const call = fake.calls[before]!
    expect(lastAsk(call)).toMatch(/: @Scribe what did we say\?$/)
    expect(allSent(call)).toContain('just talking')
    expect(allSent(call)).not.toContain('Welcome to Alpha')
    expect(allSent(call)).not.toContain('ana dm secret')
    expect(allSent(call)).not.toContain('board notes')
    expect(call.body.input.length).toBeLessThanOrEqual(12)
    expect(await repliesOf(asked!.id)).toEqual([{ status: 'done', reason: null, agent_id: scribe.id }])
    // Everyone who reads #general hears the answer in the calling message's thread.
    for (const who of [FIXTURE.owner, ana, tito]) expect(agentMessages(s.heard, who, FIXTURE.general).map((m) => [m.text, m.threadId])).toContainEqual(['noted', asked!.id])

    // In a thread: its root and replies, nothing else of the channel; the answer goes in the thread.
    const root = await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: FIXTURE.general, text: 'thread root about pricing' })
    await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: FIXTURE.general, text: 'top level aside' })
    await s.chat.sendMessage({ id: tito }, { conversationId: FIXTURE.general, text: 'first reply in thread', threadId: root!.id })
    await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@scribe sum up this thread', threadId: root!.id })
    await s.settle()
    const threadCall = fake.calls.at(-1)!
    expect(threadCall.body.input.map((t) => t.content.replace(/^[^:]+: /, ''))).toEqual(['thread root about pricing', 'first reply in thread', '@scribe sum up this thread'])
    expect((await messagesIn(FIXTURE.general)).at(-1)).toEqual({ author_kind: 'agent', author_id: scribe.id, text: 'noted', thread_id: root!.id })

    // A closed channel: nothing from before Ana came in, even what its keeper wrote; whoever isn't in it hears nothing.
    const now = Date.now()
    await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: FIXTURE.closed, text: 'said before ana came in' }, now)
    await s.chat.setChannelPeople({ id: FIXTURE.owner }, { id: FIXTURE.closed, people: [FIXTURE.owner, ana] }, now)
    await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: FIXTURE.closed, text: 'welcome in ana' }, now)
    await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.closed, text: '@scribe recap please' }, now)
    await s.settle()
    const closedCall = fake.calls.at(-1)!
    expect(closedCall.body.input.map((t) => t.content.replace(/^[^:]+: /, ''))).toEqual(['welcome in ana', '@scribe recap please'])
    expect(agentMessages(s.heard, ana, FIXTURE.closed).map((m) => m.text)).toEqual(['noted'])
    expect(JSON.stringify(s.heard.get(tito) ?? [])).not.toContain(FIXTURE.closed)

    // An answer that names agents calls no one: no cycles. Each message gets one answer per agent it names.
    const calls = fake.calls.length
    const looped = await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@scribe start a loop with @scribe' })
    await s.settle()
    expect(fake.calls.length).toBe(calls + 1)
    expect(await repliesOf(looped!.id)).toEqual([{ status: 'done', reason: null, agent_id: scribe.id }])
    expect((await messagesIn(FIXTURE.general)).at(-1)?.text).toBe('Sure @scribe and @desk2, over to you')
    await s.replies.start()
    await s.settle()
    expect(fake.calls.length).toBe(calls + 1)

    expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@scribe @desk2 @scribe' }))).toBe('ok')
    await s.settle()
    await s.agents.create(FIXTURE.owner, { name: 'Third', handle: 'third' })
    await s.agents.create(FIXTURE.owner, { name: 'Fourth', handle: 'fourth' })
    expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@scribe @desk2 @third @fourth too many' }))).toBe('limit')
    expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: `@scribe ${'x'.repeat(4001)}` }))).toBe('too-long')
    expect((await messagesIn(FIXTURE.general)).some((m) => m.text.includes('too many'))).toBe(false)
    await s.chat.setChannelPeople({ id: FIXTURE.owner }, { id: FIXTURE.closed, people: [FIXTURE.owner] })
  }, 90_000)

  it('refuses a call without its permissions, keeps people talking with them, and hides agents a person may not see', async () => {
    const fake = fakeService(() => 'ok')
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Gatekeeper', handle: 'gatekeeper' })
    const dm = await s.agents.openDm(ana, agent.id)
    try {
      await s.admin.setMemberPermissions(FIXTURE.owner, ['post'])
      expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@gatekeeper hi' }))).toBe('not-allowed')
      expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: 'plain words still go' }))).toBe('ok')
      expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'hello?' }))).toBe('not-allowed')
      expect(await refusal(s.agents.openDm(ana, agent.id))).toBe('not-allowed')

      await s.admin.setMemberPermissions(FIXTURE.owner, ['post', 'talk_to_agents'])
      expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@gatekeeper now?' }))).toBe('ok')
      expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'and here?' }))).toBe('not-allowed')
      const attach = () => answerRpc(s.chat, { id: ana }, 'sendMessage', {
        conversationId: dm.id, clientId: 'dm-file', text: '', files: [{ name: 'test.txt', data: 'b2s=' }]
      })
      expect(await refusal(attach())).toBe('not-allowed')
      expect(await messagesIn(dm.id)).toHaveLength(0)
      await s.settle()
      const before = fake.calls.length
      await s.admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
      await attach()
      await s.settle()
      expect(fake.calls).toHaveLength(before)
      expect(await messagesIn(dm.id)).toHaveLength(1)

      await s.admin.setMemberPermissions(FIXTURE.owner, [])
      expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: 'not even this' }))).toBe('not-allowed')
      const texts = (await messagesIn(FIXTURE.general)).map((m) => m.text)
      expect(texts).toContain('plain words still go')
      expect(texts).not.toContain('@gatekeeper hi')
      expect(texts).not.toContain('not even this')
    } finally {
      await s.admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
    }
    await s.settle()

    // Someone who sees only picked agents: one not picked is plain text in a channel, and no DM.
    await sql.query(`UPDATE people SET access = $2 WHERE id = $1`, [ana, { mode: 'picked', sectors: [], agents: [], channels: [FIXTURE.general] }])
    const calls = fake.calls.length
    expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@gatekeeper do you see me?' }))).toBe('ok')
    await s.settle()
    expect(fake.calls.length).toBe(calls)
    expect(await refusal(s.agents.openDm(ana, agent.id))).toBe('not-found')
    expect((await s.chat.snapshot({ id: ana })).agents.map((a) => a.id)).not.toContain(agent.id)
    await sql.query(`UPDATE people SET access = NULL WHERE id = $1`, [ana])
  }, 60_000)

  it('waits for an access change before sending any context to the service', async () => {
    const fake = fakeService(() => 'should not run')
    const queue = await server(alpha, { service: fake.service, limits: { running: 0 } })
    const who = await newcomer(queue)
    const agent = await queue.agents.create(FIXTURE.owner, { name: 'Waiting', handle: 'waiting' })
    const msg = await queue.chat.sendMessage({ id: who }, { conversationId: FIXTURE.general, text: '@waiting keep this here' })
    const runner = await server(alpha, { service: fake.service, start: false })
    const writer = await sql.connect()
    try {
      await writer.query('BEGIN')
      await lockAdministration(writer)
      await writer.query('UPDATE people SET removed_at = $1 WHERE id = $2', [Date.now(), who])
      await runner.replies.start()
      // Wait for the reader to reach the lock, or for the old implementation to send the request.
      const { rows: [writerId] } = await writer.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
      // Observe from another connection so each poll gets a fresh activity snapshot.
      await expect.poll(async () => fake.calls.length > 0 || (await sql.query(
        'SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))', [writerId!.pid]
      )).rows.length > 0, { timeout: 5000 }).toBe(true)
      await writer.query('COMMIT')
    } finally {
      await writer.query('ROLLBACK')
      writer.release()
    }
    await runner.settle()
    expect(fake.calls).toHaveLength(0)
    expect(await repliesOf(msg!.id)).toEqual([{ status: 'refused', reason: 'revoked', agent_id: agent.id }])
  }, 60_000)

  it('shares one pending limit across a private conversation and a channel', async () => {
    const fake = fakeService(() => 'done')
    const s = await server(alpha, { service: fake.service, limits: { running: 0, pendingPerPerson: 1 } })
    const who = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Across', handle: 'across' })
    const dm = await s.agents.openDm(who, agent.id)
    const writer = await sql.connect()
    let both: Promise<string[]>
    try {
      await writer.query('BEGIN')
      await writer.query('SELECT id FROM people WHERE id = $1 FOR NO KEY UPDATE', [who])
      both = Promise.all([
        refusal(s.chat.sendMessage({ id: who }, { conversationId: FIXTURE.general, text: '@across channel' })),
        refusal(s.chat.sendMessage({ id: who }, { conversationId: dm.id, text: 'private' }))
      ])
      await expect.poll(async () => (await sql.query(
        'SELECT 1 FROM pg_stat_activity WHERE cardinality(pg_blocking_pids(pid)) > 0 AND datname = current_database()'
      )).rows.length, { timeout: 5000 }).toBeGreaterThanOrEqual(2)
    } finally {
      await writer.query('ROLLBACK')
      writer.release()
    }
    expect((await both).sort()).toEqual(['busy', 'ok'])
    const runner = await server(alpha, { service: fake.service })
    await runner.settle()
    expect(fake.calls).toHaveLength(1)
  }, 60_000)

  it('keeps calls by continuing readers when a channel closes, but drops a call after removal and re-entry', async () => {
    const fake = fakeService((call) => lastAsk(call).includes('in flight') ? undefined : 'second answer')
    const s = await server(alpha, { service: fake.service, limits: { running: 1 } })
    const ana = await newcomer(s)
    const tito = await newcomer(s)
    await s.agents.create(FIXTURE.owner, { name: 'Keeper', handle: 'keeper' })
    const room = 'closing-channel'
    await sql.query("INSERT INTO conversations (id, kind, name, created_by, created_at) VALUES ($1, 'channel', 'Closing', $2, $3)", [room, FIXTURE.owner, Date.now()])
    const now = Date.now()
    const ask = (id: string, text: string) => s.chat.sendMessage({ id }, { conversationId: room, text: `@keeper ${text}` }, now)
    const started = await ask(ana, 'in flight')
    const first = await fake.next(1)
    await s.chat.sendMessage({ id: tito }, { conversationId: room, text: 'before closure' }, now)
    const waiting = await ask(ana, 'queued call')
    const removed = await ask(tito, 'former member')
    const close = (people: string[]) => s.chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people }, now)
    await close([ana])
    await s.chat.sendMessage({ id: ana }, { conversationId: room, text: 'between memberships' }, now)
    await close([ana, tito])
    first.answer('first answer')
    await s.settle()
    expect((await repliesOf(started!.id))[0]?.status).toBe('done')
    expect((await repliesOf(waiting!.id))[0]?.status).toBe('done')
    expect((await repliesOf(removed!.id))[0]?.reason).toBe('revoked')
    expect(fake.calls).toHaveLength(2)
    expect(lastAsk(fake.calls[1]!)).toContain('queued call')
    expect(allSent(fake.calls[1]!)).not.toContain('before closure')
    expect(fake.calls[1]!.body.input).toHaveLength(1)
    await s.chat.sendMessage({ id: ana }, { conversationId: room, text: 'after re-entry' }, now)
    await ask(tito, 'new call')
    await s.settle()
    expect(allSent(fake.calls[2]!)).not.toContain('between memberships')
    expect(allSent(fake.calls[2]!)).toContain('after re-entry')
    expect(lastAsk(fake.calls[2]!)).toContain('new call')
  })

  it('ends a failed answer write and releases the allowance without calling the service again', async () => {
    const fake = fakeService(() => 'reply rejected by the test')
    const s = await server(alpha, { service: fake.service, limits: { pendingPerPerson: 1 } })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Retry', handle: 'retry' })
    const dm = await s.agents.openDm(ana, agent.id)
    const ask = () => s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'question' })
    await sql.query("ALTER TABLE messages ADD CONSTRAINT test_reject_answer CHECK (text <> 'reply rejected by the test') NOT VALID")
    try {
      const failed = await ask()
      await s.settle()
      expect(await repliesOf(failed!.id)).toEqual([{ status: 'failed', reason: 'interrupted', agent_id: agent.id }])
      expect((await messagesIn(dm.id)).map((m) => m.text)).toEqual(['question', failureNote('interrupted')])
      expect(agentMessages(s.heard, ana, dm.id).map((m) => m.text)).toEqual([failureNote('interrupted')])
    } finally {
      await sql.query('ALTER TABLE messages DROP CONSTRAINT test_reject_answer')
    }
    // Even if the note itself cannot be written, the request must leave the queue.
    await sql.query("ALTER TABLE messages ADD CONSTRAINT test_reject_agent CHECK (author_kind <> 'agent') NOT VALID")
    try {
      const silent = await ask()
      await s.settle()
      expect((await repliesOf(silent!.id))[0]).toMatchObject({ status: 'failed', reason: 'interrupted' })
      expect(agentMessages(s.heard, ana, dm.id)).toHaveLength(1)
    } finally {
      await sql.query('ALTER TABLE messages DROP CONSTRAINT test_reject_agent')
    }
    const next = await ask()
    await s.settle()
    expect((await repliesOf(next!.id))[0]?.status).toBe('done')
    expect(fake.calls).toHaveLength(3)
  })

  it('drops an answer whose asker lost the conversation, a permission or their access before it came, and tells no one', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Slow', handle: 'slow' })

    // Taken out of the closed channel while the service answers.
    await s.chat.setChannelPeople({ id: FIXTURE.owner }, { id: FIXTURE.closed, people: [FIXTURE.owner, ana] })
    const inRoom = await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.closed, text: '@slow think about it' })
    const first = await fake.next(1)
    await s.chat.setChannelPeople({ id: FIXTURE.owner }, { id: FIXTURE.closed, people: [FIXTURE.owner] })
    first.answer('late answer for the room')
    await s.settle()
    expect(await repliesOf(inRoom!.id)).toEqual([{ status: 'refused', reason: 'revoked', agent_id: agent.id }])
    expect((await messagesIn(FIXTURE.closed)).map((m) => m.text)).not.toContain('late answer for the room')
    expect(JSON.stringify([...s.heard.values()])).not.toContain('late answer for the room')

    // Losing dm_agents while the service answers in a DM.
    const dm = await s.agents.openDm(ana, agent.id)
    const inDm = await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'private and slow' })
    const second = await fake.next(2)
    await s.admin.setMemberPermissions(FIXTURE.owner, ['post', 'talk_to_agents'])
    try {
      second.answer('late answer for the dm')
      await s.settle()
    } finally {
      await s.admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
    }
    expect(await repliesOf(inDm!.id)).toEqual([{ status: 'refused', reason: 'revoked', agent_id: agent.id }])
    expect((await messagesIn(dm.id)).map((m) => m.text)).toEqual(['private and slow'])

    // Removed from the installation while the service answers: nothing, and nothing is asked once they are gone.
    const inGeneral = await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@slow one more' })
    const third = await fake.next(3)
    await s.admin.removePerson(FIXTURE.owner, ana)
    third.answer('late answer for general')
    await s.settle()
    expect(await repliesOf(inGeneral!.id)).toEqual([{ status: 'refused', reason: 'revoked', agent_id: agent.id }])
    expect((await messagesIn(FIXTURE.general)).map((m) => m.text)).not.toContain('late answer for general')
  }, 60_000)

  it('leaves a short note when the service fails or takes too long, without its words, and never asks twice', async () => {
    const fake = fakeService((call) => {
      if (lastAsk(call).includes('break')) call.reply(500, { error: { message: `upstream exploded near ${KEY} SECRET-ERROR-TEXT` } })
      if (lastAsk(call).includes('deny')) call.reply(401, { error: { message: `Incorrect API key provided: ${KEY}` } })
      return undefined // 'hang' is never answered
    })
    const s = await server(alpha, { service: fake.service, limits: { timeoutMs: 300 } })
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Fragile', handle: 'fragile' })
    const cases: [string, Parameters<typeof failureNote>[0]][] = [
      ['@fragile break', 'unavailable'],
      ['@fragile deny', 'rejected'],
      ['@fragile hang', 'timeout']
    ]
    for (const [text, reason] of cases) {
      const calls = fake.calls.length
      const asked = await s.chat.sendMessage({ id: FIXTURE.member }, { conversationId: FIXTURE.general, text })
      await s.settle()
      expect(fake.calls.length, text).toBe(calls + 1)
      expect(await repliesOf(asked!.id), text).toEqual([{ status: 'failed', reason, agent_id: agent.id }])
      expect((await messagesIn(FIXTURE.general)).at(-1), text).toEqual({ author_kind: 'agent', author_id: agent.id, text: failureNote(reason), thread_id: asked!.id })
    }
    expect(fake.calls.at(-1)!.aborted()).toBe(true)
    // Each note says it is one, as it comes, in an opening, in older messages and in its thread. A person's doesn't.
    const reader = { id: FIXTURE.member }
    const notes = agentMessages(s.heard, FIXTURE.member, FIXTURE.general)
    expect(notes.map((m) => m.failed)).toStrictEqual([true, true, true])
    const opening = await s.chat.snapshot(reader)
    const older = await s.chat.olderMessages(reader, { before: Date.now() + 1000, conversationId: FIXTURE.general })
    const thread = await s.chat.threadMessages(reader, { rootId: notes[0]?.threadId ?? '' })
    const ids = notes.map((m) => m.id)
    expect([opening.messages, older.messages, thread].map((list) => list.filter((m) => m.failed === true).map((m) => m.id))).toStrictEqual([ids, ids, ids.slice(0, 1)])
    const everything = JSON.stringify([(await sql.query('SELECT * FROM messages')).rows, (await sql.query('SELECT * FROM agent_replies')).rows, (await sql.query('SELECT * FROM activity')).rows, [...s.heard.values()]])
    for (const leak of [KEY, 'SECRET-ERROR-TEXT', 'Incorrect API key']) expect(everything).not.toContain(leak)
    // Never asked again, even after a start.
    const calls = fake.calls.length
    await s.replies.start()
    await s.settle()
    expect(fake.calls.length).toBe(calls)
  }, 60_000)

  it('leaves the note of an empty answer when the service gives only blanks', async () => {
    const s = await server(alpha, { service: { model: 'blank', reply: async () => await Promise.resolve({ ok: true, text: ' \n', cut: false }) } })
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Blank', handle: 'blank' })
    const asked = await s.chat.sendMessage({ id: FIXTURE.member }, { conversationId: FIXTURE.general, text: '@blank say something' })
    await s.settle()
    await expect(repliesOf(asked?.id ?? '')).resolves.toStrictEqual([{ agent_id: agent.id, reason: 'empty', status: 'failed' }])
    const written = await messagesIn(FIXTURE.general)
    expect(written.at(-1)?.text).toBe(failureNote('empty'))
  }, 60_000)

  it('runs at most its limit at once and refuses a person over their share, with nothing written', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service, limits: { running: 1, pendingPerPerson: 2 } })
    await s.agents.create(FIXTURE.owner, { name: 'Queue', handle: 'queue' })
    const ana = await newcomer(s)
    await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@queue first' })
    await s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@queue second' })
    const first = await fake.next(1)
    await new Promise((r) => setTimeout(r, 200))
    const before = fake.calls.length
    expect(lastAsk(first)).toMatch(/first$/)
    expect(await refusal(s.chat.sendMessage({ id: ana }, { conversationId: FIXTURE.general, text: '@queue third' }))).toBe('busy')
    expect((await messagesIn(FIXTURE.general)).map((m) => m.text)).not.toContain('@queue third')
    // Someone else still calls, and waits for the slot.
    await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: FIXTURE.general, text: '@queue owner asks' })
    await new Promise((r) => setTimeout(r, 200))
    expect(fake.calls.length).toBe(before)
    first.answer('one')
    const second = await fake.next(before + 1)
    expect(lastAsk(second)).toMatch(/second$/)
    second.answer('two')
    ;(await fake.next(before + 2)).answer('three')
    await s.settle()
    expect((await messagesIn(FIXTURE.general)).filter((m) => m.author_kind === 'agent').slice(-3).map((m) => m.text)).toEqual(['one', 'two', 'three'])
  }, 60_000)

  it('picks up after a restart: what waited runs once, and what was with the service is never sent again', async () => {
    const hung = fakeService()
    const a = await server(alpha, { service: hung.service, limits: { running: 1 } })
    const agent = await a.agents.create(FIXTURE.owner, { name: 'Restart', handle: 'restart' })
    const one = await a.chat.sendMessage({ id: FIXTURE.member }, { conversationId: FIXTURE.general, text: '@restart one' })
    const two = await a.chat.sendMessage({ id: FIXTURE.member }, { conversationId: FIXTURE.general, text: '@restart two' })
    await hung.next(1)
    expect((await repliesOf(one!.id))[0]?.status).toBe('running')
    expect((await repliesOf(two!.id))[0]?.status).toBe('pending')
    await a.replies.stop()
    await a.chat.idle()
    expect((await repliesOf(one!.id))[0]?.status).toBe('running')

    const fresh = fakeService((call) => `fresh answer to ${lastAsk(call).replace(/^[^:]+: /, '')}`)
    const b = await server(alpha, { service: fresh.service })
    await b.settle()
    expect(fresh.calls.map(lastAsk)).toEqual([expect.stringMatching(/@restart two$/)])
    expect(await repliesOf(one!.id)).toEqual([{ status: 'failed', reason: 'interrupted', agent_id: agent.id }])
    expect(await repliesOf(two!.id)).toEqual([{ status: 'done', reason: null, agent_id: agent.id }])
    const texts = (await messagesIn(FIXTURE.general)).filter((m) => m.author_kind === 'agent').slice(-2).map((m) => m.text)
    expect(texts.sort()).toEqual([failureNote('interrupted'), 'fresh answer to @restart two'].sort())
    expect(hung.calls).toHaveLength(1)
    // What the new server opens with holds the answers.
    expect((await b.chat.snapshot({ id: FIXTURE.member })).messages.map((m) => m.text)).toContain('fresh answer to @restart two')

    // A server restarted with no service ends what still waited, with a note, and calls no one.
    await b.replies.stop()
    const c = await server(alpha, { service: fresh.service, limits: { running: 0 }, start: false })
    const three = await c.chat.sendMessage({ id: FIXTURE.member }, { conversationId: FIXTURE.general, text: '@restart three' })
    await c.replies.stop()
    const d = await server(alpha)
    await d.settle()
    expect(await repliesOf(three!.id)).toEqual([{ status: 'failed', reason: 'not-configured', agent_id: agent.id }])
    expect(fresh.calls).toHaveLength(1)
  }, 60_000)

  it('keeps people talking with no AI service, and says so', async () => {
    const s = await server(alpha)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Offline', handle: 'offline' })
    const opening = await s.chat.snapshot({ id: FIXTURE.member })
    expect(opening.agentService).toBe('unavailable')
    expect(opening.agents.map((a) => a.id)).toContain(agent.id)
    const dm = await s.agents.openDm(FIXTURE.member, agent.id)
    const inDm = await s.chat.sendMessage({ id: FIXTURE.member }, { conversationId: dm.id, text: 'anyone there?' })
    const inChannel = await s.chat.sendMessage({ id: FIXTURE.member }, { conversationId: FIXTURE.general, text: '@offline are you up?' })
    await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: FIXTURE.general, text: 'people still talk' })
    await s.settle()
    expect(await repliesOf(inDm!.id)).toEqual([])
    expect(await repliesOf(inChannel!.id)).toEqual([])
    expect((await messagesIn(dm.id)).map((m) => m.text)).toEqual(['anyone there?'])
    expect((await s.chat.snapshot({ id: FIXTURE.owner })).messages.map((m) => m.text)).toEqual(expect.arrayContaining(['@offline are you up?', 'people still talk']))
    await expect((await server(alpha, { service: fakeService(() => 'x').service })).chat.snapshot({ id: FIXTURE.member })).resolves.toMatchObject({ agentService: 'available' })
  }, 60_000)

  it('keeps each installation’s agents to itself', async () => {
    const here = await server(alpha)
    const there = await server(beta)
    const agent = await here.agents.create(FIXTURE.owner, { name: 'Alpha only', handle: 'alpha-only', instructions: 'alpha secrets' })
    expect((await there.agents.list(FIXTURE.owner)).map((a) => a.id)).not.toContain(agent.id)
    expect(await refusal(there.agents.openDm(FIXTURE.member, agent.id))).toBe('not-found')
    expect(JSON.stringify(await there.chat.snapshot({ id: FIXTURE.owner }))).not.toContain('alpha secrets')
    // The same handle is free there.
    expect((await there.agents.create(FIXTURE.owner, { name: 'Beta', handle: 'alpha-only' })).id).not.toBe(agent.id)
  }, 60_000)

  it('keeps the solo preference across a restart and uses team threads after a join', async () => {
    const { pool, drop } = await scratchDatabase(alpha, sql)
    const fake = fakeService(() => 'reply')
    const start = () => agentChat(pool, { revocations: revocationsOf(alpha), deliver: () => {}, service: fake.service })
    let s = start()
    try {
      await migrate(pool, loadMigrations())
      const people = new PostgresPeople(pool)
      const result = await people.activateOwner('Sol', () => {})
      if ('error' in result) throw new Error(result.error)
      const owner = result.person
      await s.replies.start()
      const lua = await s.agents.create(owner.id, { name: 'Lua', handle: 'lua' })
      const lua2 = await s.agents.create(owner.id, { name: 'Luz', handle: 'luz' })
      const id = await new PostgresChannels(pool, s.chat).createChannel(owner, { name: 'ideias', agentIds: [lua2.id, lua.id] })
      const ask = async (text: string, threaded: boolean, threadId?: string) => {
        const before = fake.calls.length
        const sent = await s.chat.sendMessage(owner, { conversationId: id, text, threadId })
        await s.replies.idle()
        expect(fake.calls).toHaveLength(before + 1)
        expect(sent!.threadId).toBeUndefined()
        const answers = (await s.chat.snapshot(owner)).messages.filter((m) => m.conversationId === id && m.author.kind === 'agent')
        expect(answers).toHaveLength(fake.calls.length)
        expect(answers.at(-1)).toMatchObject({ text: 'reply', author: { id: lua.id } })
        expect(answers.at(-1)?.threadId).toBe(threaded ? sent!.id : undefined)
      }
      await s.agents.archive(owner.id, lua2.id, true)
      await ask('Only Lua is active', false)
      expect(fake.calls).toHaveLength(1)
      await s.agents.archive(owner.id, lua2.id, false)
      const root = await s.chat.sendMessage(owner, { conversationId: id, text: 'Both active again' })
      await s.replies.idle()
      expect(fake.calls).toHaveLength(1)
      await ask('@lua first', false)
      expect(allSent(fake.calls[1]!)).toContain('Both active again')
      expect(allSent(fake.calls[1]!)).not.toContain('search_threads')
      // A manually opened thread works while automatic threading is still off.
      await s.chat.sendMessage(owner, { conversationId: id, text: '@lua follow up', threadId: root!.id })
      await s.replies.idle()
      expect(await s.chat.threadMessages(owner, { rootId: root!.id })).toMatchObject([
        { id: root!.id }, { text: '@lua follow up', threadId: root!.id }, { text: 'reply', author: { id: lua.id }, threadId: root!.id }
      ])
      await new PostgresChannels(pool, s.chat).setThreads(owner, { conversationId: id, on: true })
      await s.replies.stop()
      s = start()
      await s.replies.start()
      await ask('@lua second', true)
      const channels = new PostgresChannels(pool, s.chat)
      const other = await channels.createChannel(owner, { name: 'other' })
      const elsewhere = await s.chat.sendMessage(owner, { conversationId: other, text: 'A different conversation' })
      await channels.setChannelMembers(owner, { id, agentIds: [lua.id] })
      await ask('New topic', true)
      await ask('Another topic', true, elsewhere!.id)
      expect(allSent(fake.calls.at(-1)!)).not.toContain('A different conversation')
      await channels.setChannelMembers(owner, { id, agentIds: [lua2.id, lua.id] })
      await channels.setThreads(owner, { conversationId: id, on: false })
      const invitation = await people.createInvite(owner, { role: 'member' })
      expect(await people.join(invitation.code, 'Nina')).toHaveProperty('person')
      await ask('@lua team', true)
      expect(fake.calls).toHaveLength(7)
    } finally {
      await s.replies.stop()
      await drop()
    }
  }, 60_000)

  it('migrates a database of the earlier schema in place, keeping what it held', async () => {
    const { pool: old, drop } = await scratchDatabase(alpha, sql)
    try {
      const all = loadMigrations()
      expect(all[5]).toMatchObject({ version: 6, name: 'agents' })
      expect(await migrate(old, all.slice(0, 5))).toEqual([1, 2, 3, 4, 5])
      await old.query(`INSERT INTO people (id, name, role, created_at) VALUES ('p-owner', 'Old Owner', 'owner', 1)`)
      await old.query(`INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ('c-dm', 'dm', 'agent-legacy', 'p-owner', 1)`)
      expect(await migrate(old, all.slice(0, 6))).toEqual([6])
      expect((await old.query('SELECT id FROM conversations')).rows).toEqual([{ id: 'c-dm' }])
      await expect(old.query(`INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ('c-dm-2', 'dm', 'agent-legacy', 'p-owner', 2)`)).rejects.toMatchObject({ code: '23505' })
      await expect(old.query(`INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('a', 'A', 'Upper Case', 1, 1)`)).rejects.toMatchObject({ code: '23514' })
    } finally {
      await drop()
    }
  }, 60_000)
})
