// A person's pictures and PDFs sent to an agent on PostgreSQL (src/shared/agent-files.ts, docs/postgres-agents.md):
// off unless the person asks on that message, then only in their DM, only that message's pictures and PDFs, never an
// earlier message's or anyone else's, within the limits, and read again when the call starts, under the same checks
// as everything else it sends. The send's receipt tells it apart. The AI service is a transport of the test's own,
// through the server's own client: nothing reaches OpenAI. Files and people are made up. These tests start real
// PostgreSQL servers in Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { type HttpAnswer, openAiService, type Transport } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { answerRpc } from '../src/core/postgres/server-messages'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { L } from '../src/shared/lang'
import type { AgentLimits } from '../src/shared/agents'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const KEY = 'sk-test-not-a-real-key-0000'

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10, 0x20, 0x30])
const OLD_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x99, 0x98, 0x97])
const PDF = Buffer.from('%PDF-1.4 made-up invoice 0001')
const b64 = (b: Buffer): string => b.toString('base64')
const image = (name: string, data = PNG) => ({ name, mime: 'image/png', data: b64(data) })
const file = (name: string, data: Buffer) => ({ name, data: b64(data) })

interface Body {
  input: { role: string; content: string | { type: string; text?: string; image_url?: string; filename?: string; file_data?: string }[] }[]
}

function fakeService(): { service: NonNullable<ReturnType<typeof openAiService>>; bodies: Body[]; raw: string[] } {
  const bodies: Body[] = []
  const raw: string[] = []
  const transport: Transport = async (_url, init) => {
    raw.push(init.body)
    bodies.push(JSON.parse(init.body) as Body)
    return { status: 200, json: async () => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'seen' }] }] }) } satisfies HttpAnswer
  }
  return { service: openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport)!, bodies, raw }
}

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p
  } catch (error) {
    return (error as Error).message
  }
  return 'ok'
}

describe.skipIf(!PROOF)('pictures and PDFs sent to an agent on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool
  const pools: Pool[] = []
  const servers: { replies: { stop: () => Promise<void> } }[] = []

  const server = async (installation: ProofInstallation, more: { service?: ReturnType<typeof fakeService>['service']; limits?: Partial<AgentLimits>; start?: boolean } = {}) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const wired = agentChat(pool, { revocations: revocationsOf(installation), ...(more.service ? { service: more.service } : {}), limits: { timeoutMs: 5_000, ...more.limits } })
    servers.push(wired)
    if (more.start !== false) await wired.replies.start()
    const settle = async (): Promise<void> => {
      await wired.replies.idle()
      await wired.chat.idle()
    }
    return { pool, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool), settle, ...wired }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(code, `Person ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const count = async (conversationId: string): Promise<number> => Number((await sql.query('SELECT count(*) AS n FROM messages WHERE conversation_id = $1', [conversationId])).rows[0].n)
  const replyOf = async (requestId: string): Promise<{ status: string; reason: string | null; shares_files: boolean } | undefined> =>
    (await sql.query('SELECT status, reason, shares_files FROM agent_replies WHERE request_id = $1', [requestId])).rows[0]
  const lastRequest = async (conversationId: string): Promise<string> =>
    (await sql.query("SELECT id FROM messages WHERE conversation_id = $1 AND author_kind = 'person' ORDER BY seq DESC LIMIT 1", [conversationId])).rows[0].id
  const send = (s: Server, who: string, params: Record<string, unknown>) => answerRpc(s.chat, { id: who }, 'sendMessage', params)

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(mkdtempSync(join(tmpdir(), 'pg-agent-files-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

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

  it('sends nothing but text unless the person asks, and then only this message’s pictures and PDFs', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Reader', handle: 'reader' })
    const dm = await s.agents.openDm(ana, agent.id)

    // Off by default: the picture stays in the chat, the agent gets the words alone.
    await send(s, ana, { conversationId: dm.id, text: 'an old picture, just for the record', images: [image('old.png', OLD_PNG)] })
    await s.settle()
    expect(fake.bodies[0]!.input.at(-1)).toEqual({ role: 'user', content: 'an old picture, just for the record' })
    expect(fake.raw[0]).not.toContain(b64(OLD_PNG))
    expect((await replyOf(await lastRequest(dm.id)))?.shares_files).toBe(false)

    // Asked: the picture and the PDF go, on the calling turn; the text file stays; the earlier picture never goes.
    await send(s, ana, { conversationId: dm.id, text: 'what do these say?', images: [image('photo.png')], files: [file('invoice.pdf', PDF), file('notes.txt', Buffer.from('plain notes'))], shareFiles: true, clientId: 'send-1' })
    await s.settle()
    const asked = await lastRequest(dm.id)
    expect(await replyOf(asked)).toEqual({ status: 'done', reason: null, shares_files: true })
    const body = fake.bodies[1]!
    const turn = body.input.at(-1)!
    expect(turn.role).toBe('user')
    expect(turn.content).toEqual([
      { type: 'input_text', text: 'what do these say?' },
      { type: 'input_image', image_url: `data:image/png;base64,${b64(PNG)}`, detail: 'auto' },
      { type: 'input_file', filename: 'document-2.pdf', file_data: `data:application/pdf;base64,${b64(PDF)}` }
    ])
    // Every earlier turn is text only.
    expect(body.input.slice(0, -1).every((t) => typeof t.content === 'string')).toBe(true)
    expect(fake.raw[1]).not.toContain(b64(OLD_PNG))
    expect(fake.raw[1]).not.toContain(b64(Buffer.from('plain notes')))

    // The same send asked again writes and asks nothing more; the same id without the choice is another send.
    await send(s, ana, { conversationId: dm.id, text: 'what do these say?', images: [image('photo.png')], files: [file('invoice.pdf', PDF), file('notes.txt', Buffer.from('plain notes'))], shareFiles: true, clientId: 'send-1' })
    await s.settle()
    expect(fake.bodies).toHaveLength(2)
    expect(await refusal(send(s, ana, { conversationId: dm.id, text: 'what do these say?', images: [image('photo.png')], files: [file('invoice.pdf', PDF), file('notes.txt', Buffer.from('plain notes'))], clientId: 'send-1' }))).toBe(L('core.postgresChat.sendConflict'))

    // The next message, without asking, sends none of them again.
    await send(s, ana, { conversationId: dm.id, text: 'thanks' })
    await s.settle()
    expect(fake.raw[2]).not.toContain(b64(PNG))
    expect(fake.raw[2]).not.toContain(b64(PDF))
  }, 60_000)

  it('refuses the choice outside a DM, without words, with nothing to send, or over the limits, writing nothing', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Strict', handle: 'strict' })
    const dm = await s.agents.openDm(ana, agent.id)
    const inGeneral = await count(FIXTURE.general)
    const inDm = await count(dm.id)

    expect(await refusal(send(s, ana, { conversationId: FIXTURE.general, text: '@strict look', images: [image('a.png')], shareFiles: true }))).toBe(L('core.postgresAgentFiles.dmOnly'))
    expect(await refusal(send(s, ana, { conversationId: FIXTURE.general, text: '', images: [image('a.png')], shareFiles: true }))).toBe(L('core.postgresAgentFiles.dmOnly'))
    expect(await refusal(send(s, ana, { conversationId: dm.id, text: '', images: [image('a.png')], shareFiles: true }))).toBe(L('core.postgresAgentFiles.needsText'))
    expect(await refusal(send(s, ana, { conversationId: dm.id, text: 'read this', files: [file('notes.txt', Buffer.from('x'))], shareFiles: true }))).toBe(L('core.postgresAgentFiles.nothing'))
    expect(await refusal(send(s, ana, { conversationId: dm.id, text: 'read these', images: [image('1.png'), image('2.png'), image('3.png'), image('4.png')], shareFiles: true }))).toBe(L('core.postgresAgentFiles.tooMany', { max: 3 }))
    await s.settle()
    expect(await count(FIXTURE.general)).toBe(inGeneral)
    expect(await count(dm.id)).toBe(inDm)
    expect(fake.bodies).toHaveLength(0)
  }, 60_000)

  it('reads the files again when the call starts, and sends nothing once access or the files changed', async () => {
    const fake = fakeService()
    const queue = await server(alpha, { service: fake.service, limits: { running: 0 } })
    const ana = await newcomer(queue)
    const agent = await queue.agents.create(FIXTURE.owner, { name: 'Later', handle: 'later' })
    const dm = await queue.agents.openDm(ana, agent.id)

    // Lost dm_agents before the call started: nothing leaves.
    await send(queue, ana, { conversationId: dm.id, text: 'first', images: [image('a.png')], shareFiles: true })
    const first = await lastRequest(dm.id)
    await queue.admin.setMemberPermissions(FIXTURE.owner, ['post', 'talk_to_agents'])
    try {
      const runner = await server(alpha, { service: fake.service })
      await runner.settle()
    } finally {
      await queue.admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
    }
    expect(await replyOf(first)).toEqual({ status: 'refused', reason: 'revoked', shares_files: true })
    expect(fake.bodies).toHaveLength(0)
    for (const s of servers.splice(1)) await s.replies.stop()

    // The message's files are no longer what was checked: nothing leaves either.
    await send(queue, ana, { conversationId: dm.id, text: 'second', images: [image('b.png')], shareFiles: true })
    const second = await lastRequest(dm.id)
    await sql.query('DELETE FROM message_attachments WHERE message_id = $1', [second])
    const runner = await server(alpha, { service: fake.service })
    await runner.settle()
    expect(await replyOf(second)).toEqual({ status: 'refused', reason: 'revoked', shares_files: true })
    expect(fake.bodies).toHaveLength(0)
  }, 60_000)

  it('adds the column to a database of the earlier schema, off for the replies it held', async () => {
    const migrations = loadMigrations()
    expect(migrations.at(-1)).toMatchObject({ version: 10, name: 'agent_reply_files' })
    const { rows } = await sql.query("SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'agent_replies' AND column_name = 'shares_files'")
    expect(rows).toEqual([{ column_default: 'false', is_nullable: 'NO' }])
    // Applying again changes nothing.
    await migrate(sql, migrations)
  }, 60_000)
})
