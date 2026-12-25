// A person's pictures and PDFs sent to an agent on PostgreSQL (src/shared/agent-files.ts, docs/postgres-agents.md):
// off unless the person asks on that message, then only to the agents it calls, only that message's pictures and PDFs,
// never an earlier message's or anyone else's, within the limits, and read again when the call starts, under the same
// checks as everything else it sends. In a channel, only while everyone who reads the answer can open them. The send's receipt tells it apart. The AI service is a transport of the test's own,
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
import { PostgresChannels } from '../src/core/postgres/channels'
import type { AiServices } from '../src/core/postgres/ai-services'
import { FILES_RULE } from '../src/core/postgres/files-note'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { type HttpAnswer, openAiService, type Transport } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { answerRpc } from '../src/core/postgres/server-messages'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { L } from '../src/shared/lang'
import type { AgentLimits } from '../src/shared/agents'
import { waitFor } from './helpers/postgres-page'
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
  instructions: string
  tools?: { name: string }[]
  input: { role: string; content: string | { type: string; text?: string; image_url?: string; filename?: string; file_data?: string }[] }[]
}

function fakeService(during: () => Promise<void> = async () => {}): { service: NonNullable<ReturnType<typeof openAiService>>; bodies: Body[]; raw: string[] } {
  const bodies: Body[] = []
  const raw: string[] = []
  const transport: Transport = async (_url, init) => {
    raw.push(init.body)
    bodies.push(JSON.parse(init.body) as Body)
    await during()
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

  const server = async (installation: ProofInstallation, more: { service?: ReturnType<typeof fakeService>['service'] | AiServices; limits?: Partial<AgentLimits>; start?: boolean } = {}) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const wired = agentChat(pool, { revocations: revocationsOf(installation), ...(more.service ? { service: more.service } : {}), limits: { timeoutMs: 5_000, ...more.limits } })
    servers.push(wired)
    if (more.start !== false) await wired.replies.start()
    const settle = async (): Promise<void> => {
      await wired.replies.idle()
      await wired.chat.idle()
    }
    return { pool, people: new PostgresPeople(pool), admin: new PostgresAdministration(pool), channels: new PostgresChannels(pool, wired.chat), settle, ...wired }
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
  const repliesIn = async (conversationId: string): Promise<{ status: string; reason: string | null; shares_files: boolean }[]> => {
    const { rows } = await sql.query<{ status: string; reason: string | null; shares_files: boolean }>('SELECT status, reason, shares_files FROM agent_replies WHERE conversation_id = $1', [conversationId])
    return rows
  }
  const stopLast = async (): Promise<void> => {
    await servers.pop()?.replies.stop()
  }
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

  it('sends no file unless the person asks, and then only this message’s pictures and PDFs', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Reader', handle: 'reader' })
    const dm = await s.agents.openDm(ana, agent.id)

    // Off by default: the picture stays in the chat, and the agent gets the words and that there was one.
    await send(s, ana, { conversationId: dm.id, text: 'an old picture, just for the record', images: [image('old.png', OLD_PNG)] })
    await s.settle()
    expect(fake.bodies[0]!.input.at(-1)).toEqual({ role: 'user', content: "an old picture, just for the record\n[Came with this message, and you can't open: 1 picture]" })
    expect(fake.bodies[0]!.instructions).toContain(FILES_RULE)
    expect(fake.raw[0]).not.toContain(b64(OLD_PNG))
    expect((await replyOf(await lastRequest(dm.id)))?.shares_files).toBe(false)

    // Asked: the picture and the PDF go, on the calling turn; the text file stays; the earlier picture never goes.
    await send(s, ana, { conversationId: dm.id, text: 'what do these say?', images: [image('photo.png')], files: [file('invoice.pdf', PDF), file('notes.txt', Buffer.from('plain notes'))], shareFiles: true, clientId: 'send-1' })
    await s.settle()
    const asked = await lastRequest(dm.id)
    expect(await replyOf(asked)).toEqual({ status: 'done', reason: null, shares_files: true })
    const body = fake.bodies[1]!
    // What a file says is never offered to be kept in the agent's memory: only what a person wrote is.
    expect(fake.bodies.map((b) => b.tools?.some((t) => t.name === 'remember'))).toStrictEqual([true, false])
    const turn = body.input.at(-1)!
    expect(turn.role).toBe('user')
    expect(turn.content).toEqual([
      { type: 'input_text', text: "what do these say?\n[Came with this message, and you can't open: 1 text file]" },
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

    // The next message, without asking, sends none of them again. Those it read, it isn't told it can't open.
    await send(s, ana, { conversationId: dm.id, text: 'thanks' })
    await s.settle()
    expect(fake.bodies[2]!.input.map((t) => t.content)).toContain("what do these say?\n[Came with this message, and you can't open: 1 text file]")
    expect(fake.raw[2]).not.toContain(b64(PNG))
    expect(fake.raw[2]).not.toContain(b64(PDF))
  }, 60_000)

  it('tells an agent of the files it was to get when that call failed, and never of the ones it read, in another attempt', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Again', handle: 'again' })
    const dm = await s.agents.openDm(ana, agent.id)
    await send(s, ana, { conversationId: dm.id, text: 'read this', files: [file('invoice.pdf', PDF)], shareFiles: true })
    await s.settle()
    const request = await lastRequest(dm.id)
    const { rows: [first] } = await sql.query<{ id: string }>('SELECT id FROM agent_replies WHERE request_id = $1', [request])

    // The answer was cut: it goes on from what it read.
    await sql.query('UPDATE agent_replies SET truncated = true WHERE id = $1', [first!.id])
    await s.replies.continue(ana, first!.id)
    await s.settle()
    expect(fake.raw).toHaveLength(2)
    expect(fake.raw[1]).toContain('read this')
    expect(fake.raw[1]).not.toContain("can't open")

    // No answer came of the call that had the file: the next attempt goes without it, and says so.
    await sql.query('DELETE FROM agent_replies WHERE parent_reply_id = $1', [first!.id])
    await sql.query("UPDATE agent_replies SET status = 'failed', reason = 'unavailable', truncated = false WHERE id = $1", [first!.id])
    await s.replies.retry(ana, first!.id)
    await s.settle()
    expect(fake.raw).toHaveLength(3)
    expect(fake.raw[2]).not.toContain(b64(PDF))
    expect(fake.bodies[2]!.input.map((t) => t.content)).toContain("read this\n[Came with this message, and you can't open: 1 PDF]")
  }, 60_000)

  it('tells the agent how many files of each kind came with a message in a channel, and never their names', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    await s.agents.create(FIXTURE.owner, { name: 'Clerk', handle: 'clerk' })
    const conversationId = await s.channels.createChannel({ id: FIXTURE.owner }, { name: 'files-told', people: [ana] })
    const person = await s.people.person(ana)

    // Nothing to tell: neither the line nor the rule.
    await send(s, ana, { conversationId, text: '@clerk hello' })
    await s.settle()
    expect(fake.raw[0]).not.toContain("can't open")

    // Files on their own call no agent, and the next one that is called hears of them.
    await send(s, ana, { conversationId, text: '', images: [image('secret plan.png'), image('another.png')], files: [file('invoice.pdf', PDF), file('table.csv', Buffer.from('a,b\n1,2'))] })
    await s.settle()
    expect(fake.raw).toHaveLength(1)
    await send(s, ana, { conversationId, text: '@clerk what does it say?', files: [file('notes.txt', Buffer.from('plain notes'))] })
    await s.settle()
    expect(fake.bodies[1]!.instructions).toContain(FILES_RULE)
    expect(fake.bodies[1]!.input.slice(-2)).toStrictEqual([
      { role: 'user', content: `${person!.name}: [Came with this message, and you can't open: 2 pictures, 1 PDF, 1 CSV file]` },
      { role: 'user', content: `${person!.name}: @clerk what does it say?\n[Came with this message, and you can't open: 1 text file]` }
    ])
    for (const kept of ['secret plan', 'another.png', 'invoice', 'table.csv', 'notes.txt', 'plain notes', b64(PNG), b64(PDF)]) {
      expect(fake.raw[1]).not.toContain(kept)
    }
  }, 60_000)

  it('refuses the choice with no agent called, without words, with nothing to send, or over the limits, writing nothing', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Strict', handle: 'strict' })
    const dm = await s.agents.openDm(ana, agent.id)
    const inGeneral = await count(FIXTURE.general)
    const inDm = await count(dm.id)
    const pair = await s.channels.openPair({ id: ana }, { personId: FIXTURE.owner })

    expect(await refusal(send(s, ana, { conversationId: FIXTURE.general, text: 'look, all', images: [image('a.png')], shareFiles: true }))).toBe(L('core.postgresAgentFiles.notCalled'))
    expect(await refusal(send(s, ana, { conversationId: FIXTURE.general, text: '', images: [image('a.png')], shareFiles: true }))).toBe(L('core.postgresAgentFiles.notCalled'))
    await expect(refusal(send(s, ana, { conversationId: FIXTURE.general, text: '@strict read this', files: [file('notes.txt', Buffer.from('x'))], shareFiles: true }))).resolves.toBe(L('core.postgresAgentFiles.nothing'))
    expect(await refusal(send(s, ana, { conversationId: dm.id, text: '', images: [image('a.png')], shareFiles: true }))).toBe(L('core.postgresAgentFiles.needsText'))
    expect(await refusal(send(s, ana, { conversationId: dm.id, text: 'read this', files: [file('notes.txt', Buffer.from('x'))], shareFiles: true }))).toBe(L('core.postgresAgentFiles.nothing'))
    expect(await refusal(send(s, ana, { conversationId: dm.id, text: 'read these', images: [image('1.png'), image('2.png'), image('3.png'), image('4.png')], shareFiles: true }))).toBe(L('core.postgresAgentFiles.tooMany', { max: 3 }))
    // Between two people, not even an agent's @ calls it.
    await expect(refusal(send(s, ana, { conversationId: pair, text: '@strict look', images: [image('a.png')], shareFiles: true }))).resolves.toBe(L('core.postgresAgentFiles.notCalled'))
    await s.settle()
    await expect(count(pair)).resolves.toBe(0)
    expect(await count(FIXTURE.general)).toBe(inGeneral)
    expect(await count(dm.id)).toBe(inDm)
    expect(fake.bodies).toHaveLength(0)
  }, 60_000)

  it('sends them in a channel to every agent the message calls, and never with a later call', async () => {
    const fake = fakeService()
    const s = await server(alpha, { service: fake.service })
    const ana = await newcomer(s)
    const bia = await newcomer(s)
    await s.agents.create(FIXTURE.owner, { name: 'One', handle: 'one' })
    await s.agents.create(FIXTURE.owner, { name: 'Two', handle: 'two' })
    await s.agents.create(FIXTURE.owner, { name: 'Three', handle: 'three' })
    const conversationId = await s.channels.createChannel({ id: FIXTURE.owner }, { name: 'files-shared', people: [ana, bia] })
    await send(s, ana, { conversationId, text: '@one @two what do these say?', images: [image('photo.png')], files: [file('invoice.pdf', PDF)], shareFiles: true })
    await s.settle()
    const answered = { status: 'done', reason: null, shares_files: true }
    await expect(repliesIn(conversationId)).resolves.toStrictEqual([answered, answered])
    expect(fake.bodies).toHaveLength(2)
    const person = await s.people.person(ana)
    for (const body of fake.bodies) {
      expect(body.input.at(-1)!.content).toStrictEqual([
        { type: 'input_text', text: `${person!.name}: @one @two what do these say?` },
        { type: 'input_image', image_url: `data:image/png;base64,${b64(PNG)}`, detail: 'auto' },
        { type: 'input_file', filename: 'document-2.pdf', file_data: `data:application/pdf;base64,${b64(PDF)}` }
      ])
    }

    // Someone else calls one that got them and one that didn't: neither gets them now, and only the second is told.
    await send(s, bia, { conversationId, text: '@one and you?' })
    await send(s, bia, { conversationId, text: '@three and you?' })
    await s.settle()
    expect(fake.raw).toHaveLength(4)
    for (const raw of fake.raw.slice(2)) {
      expect(raw).not.toContain(b64(PNG))
      expect(raw).not.toContain(b64(PDF))
    }
    expect(fake.raw.slice(2).filter((raw) => raw.includes("can't open: 1 picture, 1 PDF]"))).toHaveLength(1)
  }, 60_000)

  it('refuses the message for all when one of the agents it calls does not take its files', async () => {
    const fake = fakeService()
    const textOnly = { ...fakeService().service, takes: { images: false, pdfs: false } }
    const services: AiServices = {
      offers: async () => true,
      resolve: async (_db, choice) => (choice === null ? fake.service : textOnly),
      spent: async () => {},
      state: () => 'available'
    }
    const s = await server(alpha, { service: services })
    const ana = await newcomer(s)
    await s.agents.create(FIXTURE.owner, { name: 'Sees', handle: 'sees' })
    const blind = await s.agents.create(FIXTURE.owner, { name: 'Text Only', handle: 'text-only' })
    await sql.query("UPDATE agents SET ai_provider = 'deepseek', ai_model = 'made-up' WHERE id = $1", [blind.id])
    const conversationId = await s.channels.createChannel({ id: FIXTURE.owner }, { name: 'files-one-cannot', people: [ana] })
    const share = async (text: string): Promise<string> => await refusal(send(s, ana, { conversationId, text, files: [file('invoice.pdf', PDF)], shareFiles: true }))
    await expect(share('@sees @text-only look')).resolves.toBe(L('core.ai.filesUnsupported', { name: 'Text Only' }))
    await expect(share('@text-only @sees look')).resolves.toBe(L('core.ai.filesUnsupported', { name: 'Text Only' }))
    await s.settle()
    await expect(count(conversationId)).resolves.toBe(0)
    expect(fake.bodies).toHaveLength(0)
    // Called alone, the one that takes them answers.
    await expect(share('@sees look')).resolves.toBe('ok')
    await s.settle()
    expect(fake.raw[0]).toContain(b64(PDF))
  }, 60_000)

  it('sends and publishes nothing in a closed channel once someone there cannot open the files', async () => {
    const fake = fakeService()
    const queue = await server(alpha, { service: fake.service, limits: { running: 0 } })
    const ana = await newcomer(queue)
    const bia = await newcomer(queue)
    const late = await newcomer(queue)
    await queue.agents.create(FIXTURE.owner, { name: 'Closed', handle: 'closed' })
    const conversationId = await queue.channels.createChannel({ id: FIXTURE.owner }, { name: 'files-closed', people: [ana, bia] })
    const share = async (s: Server, text: string): Promise<string> => {
      await send(s, ana, { conversationId, text: `@closed ${text}`, images: [image('a.png')], shareFiles: true })
      return await lastRequest(conversationId)
    }

    // Someone left before the call: whoever stayed reads the message, and it goes.
    const kept = await share(queue, 'someone leaves')
    await queue.chat.setChannelPeople({ id: FIXTURE.owner }, { id: conversationId, people: [FIXTURE.owner, ana] })
    const first = await server(alpha, { service: fake.service })
    await first.settle()
    await expect(replyOf(kept)).resolves.toStrictEqual({ status: 'done', reason: null, shares_files: true })
    expect(fake.bodies).toHaveLength(1)
    await stopLast()

    // Someone came in before the call: they would read the answer, and not the message. Nothing leaves.
    const before = await share(queue, 'someone comes in')
    await queue.chat.setChannelPeople({ id: FIXTURE.owner }, { id: conversationId, people: [FIXTURE.owner, ana, late] })
    const second = await server(alpha, { service: fake.service })
    await second.settle()
    await expect(replyOf(before)).resolves.toStrictEqual({ status: 'refused', reason: 'revoked', shares_files: true })
    expect(fake.bodies).toHaveLength(1)
    await stopLast()

    // Someone came in while the agent answered: the answer isn't published.
    const answering = fakeService(async () => {
      await queue.chat.setChannelPeople({ id: FIXTURE.owner }, { id: conversationId, people: [FIXTURE.owner, ana, late, bia] })
    })
    const third = await server(alpha, { service: answering.service })
    const during = await share(third, 'someone comes in now')
    await third.settle()
    expect(answering.bodies).toHaveLength(1)
    await expect(replyOf(during)).resolves.toStrictEqual({ status: 'refused', reason: 'revoked', shares_files: true })

    // From here on everyone there reads the next message, so its files go.
    const next = await server(alpha, { service: fake.service })
    const after = await share(next, 'all of us now')
    await next.settle()
    await expect(replyOf(after)).resolves.toStrictEqual({ status: 'done', reason: null, shares_files: true })
  }, 90_000)

  it('counts someone suspended among those who read the channel, and not someone removed', async () => {
    const fake = fakeService()
    const queue = await server(alpha, { service: fake.service, limits: { running: 0 } })
    const ana = await newcomer(queue)
    const away = await newcomer(queue)
    const gone = await newcomer(queue)
    await queue.agents.create(FIXTURE.owner, { name: 'Waiting', handle: 'waiting' })
    const conversationId = await queue.channels.createChannel({ id: FIXTURE.owner }, { name: 'files-suspended', people: [ana] })
    const share = async (): Promise<string> => {
      await send(queue, ana, { conversationId, text: '@waiting look', images: [image('a.png')], shareFiles: true })
      return await lastRequest(conversationId)
    }

    // Came in after the message and is only suspended: they come back to read the answer, and never see the file.
    const held = await share()
    await queue.chat.setChannelPeople({ id: FIXTURE.owner }, { id: conversationId, people: [FIXTURE.owner, ana, away] })
    await queue.admin.suspendPerson(FIXTURE.owner, away)
    const first = await server(alpha, { service: fake.service })
    await first.settle()
    await expect(replyOf(held)).resolves.toStrictEqual({ status: 'refused', reason: 'revoked', shares_files: true })
    expect(fake.bodies).toHaveLength(0)
    await stopLast()

    // Came in after the message too, and was removed: nobody is left to read the answer without the file.
    const sent = await share()
    await queue.chat.setChannelPeople({ id: FIXTURE.owner }, { id: conversationId, people: [FIXTURE.owner, ana, away, gone] })
    await queue.admin.removePerson(FIXTURE.owner, gone)
    const second = await server(alpha, { service: fake.service })
    await second.settle()
    await expect(replyOf(sent)).resolves.toStrictEqual({ status: 'done', reason: null, shares_files: true })
    expect(fake.bodies).toHaveLength(1)
  }, 90_000)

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

  it('answers a message sent while the file of the one before was still being read', async () => {
    const turns: (() => void)[] = []
    const sent: string[] = []
    // As with a subscription: what waited for its turn is checked again before it goes.
    const service: ReturnType<typeof fakeService>['service'] = {
      model: 'fake',
      reply: async (request) => {
        await new Promise<void>((resolve) => {
          turns.push(resolve)
        })
        if (request.still && !(await request.still())) {
          return { ok: false, reason: 'unavailable' }
        }
        sent.push(JSON.stringify(request.input))
        return { cut: false, ok: true, text: 'Read' }
      }
    }
    const s = await server(alpha, { service, limits: { running: 2, timeoutMs: 30_000 } })
    const ana = await newcomer(s)
    const agent = await s.agents.create(FIXTURE.owner, { name: 'Both', handle: 'both' })
    const dm = await s.agents.openDm(ana, agent.id)
    await send(s, ana, { conversationId: dm.id, text: 'read this', files: [file('invoice.pdf', PDF)], shareFiles: true })
    const first = await lastRequest(dm.id)
    await waitFor('the first call', () => turns.length === 1)
    await send(s, ana, { conversationId: dm.id, text: 'and tell me the day' })
    const second = await lastRequest(dm.id)
    await waitFor('the second call', () => turns.length === 2)

    // The file went with its answer by now, but the second one was told that it can't open it, and goes on as told.
    turns[0]?.()
    await waitFor('the first answer', async () => {
      const reply = await replyOf(first)
      return reply?.status === 'done'
    })
    turns[1]?.()
    await s.settle()
    await expect(replyOf(second)).resolves.toStrictEqual({ status: 'done', reason: null, shares_files: false })
    expect(sent).toHaveLength(2)
    expect(sent[0]).toContain('"files"')
    expect(sent[1]).toContain("can't open: 1 PDF")
    expect(sent[1]).not.toContain('"files"')
  }, 60_000)

  it('defaults to no sharing and can run migrations again', async () => {
    const migrations = loadMigrations()
    expect(migrations[9]).toMatchObject({ version: 10, name: 'agent_reply_files' })
    const { rows } = await sql.query("SELECT column_default, is_nullable FROM information_schema.columns WHERE table_name = 'agent_replies' AND column_name = 'shares_files'")
    expect(rows).toEqual([{ column_default: 'false', is_nullable: 'NO' }])
    // Applying again changes nothing.
    await migrate(sql, migrations)
  }, 60_000)
})
