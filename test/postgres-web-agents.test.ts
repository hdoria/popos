// Agents in the web chat on PostgreSQL (#35): the page's methods for them (openDm, createAgent, updateAgent,
// agentReplies), what the opening and the event stream carry of them, and their replies in real time, over the same
// /events, /rpc and /viewing the browser's bridge uses. The server here is PostgresChatPages in this process, behind
// a plain HTTP server that signs people in with their keys as src/server/index.ts does, so the AI service is a
// transport of the test's own, given to the server's own client (openAiService): nothing here reads the machine's
// environment or reaches OpenAI. These tests start real PostgreSQL servers in Docker, so they run only with
// POSTGRES_PROOF=1.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { hashSecret } from '../src/core/people-rules'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { type HttpAnswer, openAiService, type Transport } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { PostgresChatPages } from '../src/server/postgres-chat'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { type AgentLimits, type AgentReplyView, failureNote, REFUSALS } from '../src/shared/agents'
import { setLang } from '../src/shared/lang'
import type { CoreEvent, Snapshot, Wire } from '../src/shared/rpc'
import type { Agent, Message } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const KEY = 'fixture-only-not-a-key'
const SECRET = 'INTERNAL-PLAYBOOK: never quote the margins'
const PROVIDER_WORDS = 'provider-side detail that must stay on the server'
const AGENT_METHODS = ['openDm', 'createAgent', 'updateAgent', 'archiveAgent', 'deleteAgent', 'agentReplies']

interface Call {
  body: { instructions: string; input: { role: string; content: string }[] }
  answer: (text: string) => void
  reply: (status: number, body: unknown) => void
}

const completed = (text: string): unknown => ({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }] })

// The AI service as the server's own client sees it: each call answered at once by `auto` (unless it returns
// undefined), or held until the test answers it.
function fakeService(auto?: (call: Call) => string | undefined) {
  const calls: Call[] = []
  const transport: Transport = (url, init) =>
    new Promise<HttpAnswer>((resolve, reject) => {
      expect(url).toBe('https://api.openai.com/v1/responses')
      const call: Call = {
        body: JSON.parse(init.body) as Call['body'],
        answer: (text) => resolve({ status: 200, json: async () => completed(text) }),
        reply: (status, body) => resolve({ status, json: async () => body })
      }
      init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      calls.push(call)
      const text = auto?.(call)
      if (text !== undefined) call.answer(text)
    })
  const next = async (n: number): Promise<Call> => {
    await waitFor(`call ${n} to the service`, () => calls.length >= n)
    return calls[n - 1]!
  }
  return { service: openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport)!, calls, next }
}

const waitFor = async (what: string, ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !(await ok()); await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error(`${what} never happened`)
}

interface Page {
  wires: Wire[]
  events: () => CoreEvent[]
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>
  close: () => void
}

// One page as the bridge drives it: its line, its opening first, then calls answered on the line.
async function openPage(base: string, key: string, late = false): Promise<Page> {
  const headers = { cookie: `tucano=${key}`, origin: base }
  const ac = new AbortController()
  const r = await fetch(`${base}/events`, { headers, signal: ac.signal })
  expect(r.status).toBe(200)
  const wires: Wire[] = []
  let hello = ''
  const reader = r.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  void (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        let cut: number
        while ((cut = buffer.indexOf('\n\n')) >= 0) {
          const block = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          const event = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1] ?? ''
          if (event === 'hello') hello = data
          else if (!event) wires.push(JSON.parse(data) as Wire)
        }
      }
    } catch {
      // Closed.
    }
  })()
  await waitFor('hello', () => !!hello)
  let seq = 0
  const page: Page = {
    wires,
    events: () => wires.flatMap((w) => ('event' in w ? [w.event] : [])),
    call: async <T,>(method: string, params?: unknown): Promise<T> => {
      const id = ++seq
      const sent = await fetch(`${base}/rpc?c=${encodeURIComponent(hello)}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, method, params }) })
      expect(sent.status).toBe(204)
      let answer: Wire | undefined
      await waitFor(`the answer to ${method}`, () => !!(answer = wires.find((w) => 'id' in w && w.id === id)))
      const a = answer as { result?: unknown; error?: string }
      if (a.error !== undefined) throw new Error(a.error)
      return a.result as T
    },
    close: () => ac.abort()
  }
  if (!late) await page.call('snapshot', {})
  return page
}

// Everything the server sent this page before now has been read: an answer comes on the same line, after them.
const caughtUp = async (...pages: Page[]): Promise<void> => {
  for (const page of pages) await page.call('agentReplies', { conversationId: FIXTURE.general })
}

const agentMessages = (page: Page, conversationId?: string): Message[] =>
  page.events().flatMap((e) => (e.type === 'message' && e.message.author.kind === 'agent' && (!conversationId || e.message.conversationId === conversationId) ? [e.message] : []))
const agentEvents = (page: Page, id: string): Agent[] => page.events().flatMap((e) => (e.type === 'agent' && e.agent.id === id ? [e.agent] : []))
const replyNews = (page: Page, conversationId: string): AgentReplyView[][] => page.events().flatMap((e) => (e.type === 'agent_replies' && e.conversationId === conversationId ? [e.replies] : []))
const lastReply = (page: Page, conversationId: string): AgentReplyView | undefined => replyNews(page, conversationId).at(-1)?.[0]

describe.skipIf(!PROOF)('agents in the web chat on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  const sql = new Map<string, Pool>()
  const pools: Pool[] = []
  const running: { pages: PostgresChatPages; http: Server; pageList: Page[] }[] = []
  const logs: string[] = []

  const admin = (installation: ProofInstallation): Pool => sql.get(installation.name)!
  const keyFor = async (installation: ProofInstallation, person: string): Promise<string> => {
    const key = `p_${randomBytes(32).toString('base64url')}`
    await admin(installation).query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), person, 'test', Date.now()])
    return key
  }

  // A web server of an installation, as src/server/index.ts makes it on PostgreSQL: its chat pages with the given
  // AI service (or none), started, behind a sign-in by key.
  const serve = async (installation: ProofInstallation, agents: { service?: ReturnType<typeof fakeService>['service']; limits?: Partial<AgentLimits>; wrap?: (pool: Pool) => Pool } = {}) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const people = new PostgresPeople(pool)
    const pages = new PostgresChatPages(agents.wrap ? agents.wrap(pool) : pool, revocationsOf(installation), { installation: { name: installation.identity.name }, log: (line) => void logs.push(line), agents: { limits: { timeoutMs: 5_000, ...agents.limits }, ...(agents.service ? { service: agents.service } : {}) } })
    await pages.start()
    const http = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const key = /tucano=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
      void people.authenticate(key).then((person) => {
        if (!person) return void res.writeHead(401).end()
        if (!pages.handles(url.pathname)) return void res.writeHead(404).end()
        pages.handle(req, res, url, person)
      })
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
    const entry = { pages, http, pageList: [] as Page[] }
    running.push(entry)
    const page = async (person: string, late = false): Promise<Page> => {
      const p = await openPage(base, await keyFor(installation, person), late)
      entry.pageList.push(p)
      return p
    }
    const settle = async (): Promise<void> => {
      await pages.replies.idle()
      await pages.chat.idle()
    }
    return { pool, pages, page, settle, staff: new PostgresAdministration(pool), stop: () => stopServer(entry) }
  }

  const stopServer = async (entry: (typeof running)[number]): Promise<void> => {
    const at = running.indexOf(entry)
    if (at < 0) return
    running.splice(at, 1)
    for (const p of entry.pageList) p.close()
    await entry.pages.stop()
    entry.http.closeAllConnections()
    await new Promise((resolve) => entry.http.close(resolve))
  }

  const messagesIn = async (installation: ProofInstallation, conversationId: string): Promise<{ author_kind: string; text: string }[]> =>
    (await admin(installation).query('SELECT author_kind, text FROM messages WHERE conversation_id = $1 ORDER BY seq', [conversationId])).rows
  const repliesOf = async (installation: ProofInstallation, conversationId: string): Promise<{ status: string; reason: string | null }[]> =>
    (await admin(installation).query('SELECT status, reason FROM agent_replies WHERE conversation_id = $1 ORDER BY created_at, id', [conversationId])).rows

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-web-agents-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    for (const installation of [alpha, beta]) {
      const pool = new pg.Pool(connection(installation, 'admin'))
      pool.on('error', () => undefined)
      sql.set(installation.name, pool)
    }
  }, 300_000)

  afterEach(async () => {
    for (const entry of [...running]) await stopServer(entry)
    await new PostgresAdministration(admin(alpha)).setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
    // Nothing the server logged carries what was sent, the key or the service's words.
    for (const line of logs) expect(line).not.toMatch(new RegExp(`${KEY}|${SECRET}|${PROVIDER_WORDS}`))
  }, 60_000)

  afterAll(async () => {
    for (const entry of [...running]) await stopServer(entry).catch(() => undefined)
    for (const pool of [...pools, ...sql.values()]) await pool.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('lets whoever manages agents make and edit them from the page, and shows their instructions to no one else, even after a change with the page open', async () => {
    const s = await serve(alpha, { service: fakeService(() => 'ok').service })
    const owner = await s.page(FIXTURE.owner)
    const member = await s.page(FIXTURE.member)
    const ownerOpening = await owner.call<Snapshot>('snapshot', {})
    const memberOpening = await member.call<Snapshot>('snapshot', {})
    expect(ownerOpening.postgres?.methods).toEqual(expect.arrayContaining(AGENT_METHODS))
    expect(ownerOpening.postgres?.agents).toEqual({ service: 'available', manage: true })
    expect(memberOpening.postgres?.agents).toEqual({ service: 'available', manage: false })

    // A member without manage_agents: refused, at the server, whatever the page offers.
    await expect(member.call('createAgent', { name: 'Intrusa' })).rejects.toThrow(REFUSALS['not-allowed'])
    // The shape is checked before anything else.
    await expect(owner.call('createAgent', { name: 5 })).rejects.toThrow(/name/)
    await expect(owner.call('createAgent', { name: 'Lia', handle: 'not a handle' })).rejects.toThrow(REFUSALS.invalid)

    const lia = await owner.call<Agent>('createAgent', { name: 'Lia', handle: 'lia', instructions: SECRET })
    expect(lia).toMatchObject({ name: 'Lia', handle: 'lia', instructions: SECRET })
    await expect(owner.call('createAgent', { name: 'Outra Lia', handle: 'lia' })).rejects.toThrow(REFUSALS['name-taken'])
    // Every page hears of it after the commit: the instructions only where they may be read.
    await waitFor('the member hears of Lia', () => agentEvents(member, lia.id).length > 0)
    await waitFor('the owner hears of Lia', () => agentEvents(owner, lia.id).length > 0)
    expect(agentEvents(member, lia.id).at(-1)).toMatchObject({ name: 'Lia', handle: 'lia', instructions: '' })
    expect(agentEvents(owner, lia.id).at(-1)).toMatchObject({ instructions: SECRET })

    const renamed = await owner.call<Agent>('updateAgent', { id: lia.id, name: 'Lia Nova', handle: 'lia-nova' })
    expect(renamed).toMatchObject({ name: 'Lia Nova', handle: 'lia-nova', instructions: SECRET })
    await waitFor('the rename on the member’s page', () => agentEvents(member, lia.id).at(-1)?.name === 'Lia Nova')
    await expect(member.call('updateAgent', { id: lia.id, instructions: 'mine now' })).rejects.toThrow(REFUSALS['not-allowed'])
    expect((await member.call<Snapshot>('snapshot', {})).agents.find((a) => a.id === lia.id)).toMatchObject({ name: 'Lia Nova', instructions: '' })

    // The member is given manage_agents by a role, with their page open: once who may do what changed, the page
    // hears it, and the instructions with it.
    const role = await s.staff.createRole(FIXTURE.owner, { name: 'Agentes', permissions: ['manage_agents'] })
    await s.staff.setPersonRoles(FIXTURE.owner, FIXTURE.member, [role.role.id])
    await s.pages.peopleChanged()
    await waitFor('the member may manage agents', () => member.events().some((e) => e.type === 'agent_access' && e.access.manage))
    expect(agentEvents(member, lia.id).at(-1)?.instructions).toBe(SECRET)
    // Another page of the member's, connected now, that asks for its opening only after the permission is gone.
    const delayed = await s.page(FIXTURE.member, true)
    await member.call('updateAgent', { id: lia.id, instructions: `${SECRET} (revised)` })

    await s.settle()
    // Taken away again, with the page still open: the page drops them, and every later change reaches it without them.
    await s.staff.setPersonRoles(FIXTURE.owner, FIXTURE.member, [])
    await s.pages.peopleChanged()
    await s.settle()
    const delayedOpening = await delayed.call<Snapshot>('snapshot', {})
    await delayed.call('snapshot', {})
    expect.soft(delayedOpening.postgres?.agents?.manage).toBe(false)
    expect.soft(JSON.stringify(delayedOpening.agents).includes(SECRET)).toBe(false)
    expect.soft(JSON.stringify(delayed.events()).includes(SECRET)).toBe(false)
    // What it still hears says the same: it doesn't manage agents.
    expect(delayed.events().filter((e) => e.type === 'agent_access').every((e) => e.type === 'agent_access' && !e.access.manage)).toBe(true)
    // The same, when whoever changed the role doesn't wait for the pages to hear it (the call returns at once): the
    // opening asked for right after the commit is read again, and nothing older follows it.
    await s.staff.setPersonRoles(FIXTURE.owner, FIXTURE.member, [role.role.id])
    await s.pages.peopleChanged()
    await s.settle()
    const hasty = await s.page(FIXTURE.member, true)
    await member.call('updateAgent', { id: lia.id, instructions: `${SECRET} (again)` })
    await s.settle()
    await s.staff.setPersonRoles(FIXTURE.owner, FIXTURE.member, [])
    const told = s.pages.peopleChanged()
    const hastyOpening = await hasty.call<Snapshot>('snapshot', {})
    await told
    await s.settle()
    await caughtUp(hasty)
    expect(hastyOpening.postgres?.agents?.manage).toBe(false)
    expect(JSON.stringify(hastyOpening.agents)).not.toContain(SECRET)
    expect(JSON.stringify(hasty.events())).not.toContain(SECRET)
    expect(hasty.events().some((e) => e.type === 'agent_access' && e.access.manage)).toBe(false)
    // An agent's change committed while the member still managed agents, its events still in the chat's queue when
    // the change of role is told: they never reach a page that waits for its opening.
    const queued = await s.page(FIXTURE.member, true)
    s.pages.chat.announce([{ to: FIXTURE.member, event: { type: 'agent', agent: { ...lia, instructions: `${SECRET} (queued)` } } }])
    const revoking = s.pages.peopleChanged()
    const queuedOpening = await queued.call<Snapshot>('snapshot', {})
    await revoking
    await s.settle()
    await caughtUp(queued, member)
    expect(agentEvents(member, lia.id).some((a) => a.instructions.includes('(queued)'))).toBe(false)
    expect(queuedOpening.postgres?.agents?.manage).toBe(false)
    expect(JSON.stringify(queued.events())).not.toContain(SECRET)
    await waitFor('the member no longer manages agents', () => member.events().filter((e) => e.type === 'agent_access').at(-1)?.type === 'agent_access' && !(member.events().filter((e) => e.type === 'agent_access').at(-1) as { access: { manage: boolean } }).access.manage)
    expect(agentEvents(member, lia.id).at(-1)?.instructions).toBe('')
    await expect(member.call('updateAgent', { id: lia.id, name: 'Lia Minha' })).rejects.toThrow(REFUSALS['not-allowed'])
    await owner.call('updateAgent', { id: lia.id, instructions: `${SECRET} (third)` })
    await waitFor('the third version on the owner’s page', () => agentEvents(owner, lia.id).at(-1)?.instructions === `${SECRET} (third)`)
    await s.settle()
    await caughtUp(member)
    expect(agentEvents(member, lia.id).at(-1)?.instructions).toBe('')
    expect(JSON.stringify(member.wires.slice(member.wires.findLastIndex((w) => 'event' in w && w.event.type === 'agent_access')))).not.toContain(SECRET)
    expect(JSON.stringify((await member.call<Snapshot>('snapshot', {})).agents)).not.toContain(SECRET)
    await s.staff.deleteRole(FIXTURE.owner, role.role.id)
  }, 120_000)

  it('announces archival and restoration in every tab without disclosing private replies or instructions', async () => {
    const fake = fakeService()
    const s = await serve(alpha, { service: fake.service })
    const owner = await s.page(FIXTURE.owner)
    const tabs = [await s.page(FIXTURE.member), await s.page(FIXTURE.member)]
    const { id } = await owner.call<Agent>('createAgent', { name: 'Shelf', instructions: SECRET })
    const dm = await tabs[0]!.call<string>('openDm', { agentId: id })
    await tabs[0]!.call('sendMessage', { conversationId: dm, text: 'my private request' })
    await fake.next(1)
    await expect(tabs[0]!.call('archiveAgent', { id, archived: true, personId: FIXTURE.owner, role: 'owner' })).rejects.toThrow(REFUSALS['not-allowed'])
    await expect(owner.call('archiveAgent', { id, archived: 'false' })).rejects.toThrow(/archived/)
    await expect(owner.call('archiveAgent', { id: 'wrong\0id', archived: true })).rejects.toThrow(REFUSALS.invalid)
    await owner.call('archiveAgent', { id, archived: true })
    for (const tab of tabs) {
      await waitFor('archived agent and revoked reply', () => !!agentEvents(tab, id).at(-1)?.archived && lastReply(tab, dm)?.reason === 'revoked')
      expect((await tab.call<Snapshot>('snapshot', {})).agents.find((a) => a.id === id)).toMatchObject({ archived: true, instructions: '' })
    }
    await s.pages.peopleChanged()
    await s.settle()
    await caughtUp(...tabs)
    expect(replyNews(owner, dm)).toEqual([])
    expect(JSON.stringify(owner.wires)).not.toContain('my private request')
    expect(agentEvents(owner, id).at(-1)).toMatchObject({ archived: true, instructions: SECRET })
    await owner.call('archiveAgent', { id, archived: false })
    for (const tab of tabs) {
      await waitFor('restored agent', () => agentEvents(tab, id).at(-1)?.archived === false)
      expect(JSON.stringify(tab.wires)).not.toContain(SECRET)
      expect(await tab.call('openDm', { agentId: id })).toBe(dm)
    }
  }, 60_000)

  it('checks the signed-in person for deletion and keeps the deleted author on connected pages and reload', async () => {
    const s = await serve(alpha)
    const owner = await s.page(FIXTURE.owner)
    const member = await s.page(FIXTURE.member)
    const { id, name } = await owner.call<Agent>('createAgent', { name: 'Former author', instructions: SECRET, wiki: 'read' })
    await owner.call('archiveAgent', { id, archived: true })
    await expect(owner.call('deleteAgent', { id: 42 })).rejects.toThrow(/id/)
    await expect(member.call('deleteAgent', { id, personId: FIXTURE.owner, role: 'owner' })).rejects.toThrow(REFUSALS['not-allowed'])
    await owner.call('deleteAgent', { id })
    const author = { id, name, archived: true, deleted: true, handle: '', instructions: '', wiki: 'none' }
    for (const page of [owner, member]) {
      await waitFor('permanent deletion', () => !!agentEvents(page, id).at(-1)?.deleted)
      expect(agentEvents(page, id).at(-1)).toMatchObject(author)
      expect((await page.call<Snapshot>('snapshot', {})).agents.find(a => a.id === id)).toMatchObject(author)
    }
    expect(JSON.stringify(member.wires)).not.toContain(SECRET)
  }, 60_000)

  it('checks agent access when the first snapshot is requested, even before the notice of a role change', async () => {
    const s = await serve(alpha)
    const owner = await s.page(FIXTURE.owner)
    const bot = await owner.call<Agent>('createAgent', { name: 'Iris', handle: 'iris', instructions: SECRET })
    const role = await s.staff.createRole(FIXTURE.owner, { name: 'Editors', permissions: ['manage_agents'] })
    const gaining = await s.page(FIXTURE.member, true)
    await owner.call('updateAgent', { id: bot.id, name: 'Iris A' })
    await s.settle()
    await s.staff.setPersonRoles(FIXTURE.owner, FIXTURE.member, [role.role.id])
    const allowed = await gaining.call<Snapshot>('snapshot', {})
    await caughtUp(gaining)
    expect.soft(allowed.agents.find((a) => a.id === bot.id)?.instructions).toBe(SECRET)
    expect.soft(agentEvents(gaining, bot.id).some((a) => !a.instructions)).toBe(false)

    const losing = await s.page(FIXTURE.member, true)
    await owner.call('updateAgent', { id: bot.id, instructions: SECRET + ' revised' })
    await s.settle()
    await s.staff.setPersonRoles(FIXTURE.owner, FIXTURE.member, [])
    const denied = await losing.call<Snapshot>('snapshot', {})
    await caughtUp(losing)
    expect.soft(denied.postgres?.agents?.manage).toBe(false)
    expect.soft(JSON.stringify(denied.agents).includes(SECRET)).toBe(false)
    expect.soft(JSON.stringify(losing.events()).includes(SECRET)).toBe(false)
    await s.staff.deleteRole(FIXTURE.owner, role.role.id)
  }, 120_000)

  it('withdraws management if refreshing permissions fails, then recovers on the next refresh', async () => {
    let broken = false
    const s = await serve(alpha, {
      wrap: (pool) => new Proxy(pool, {
        get(target, key) {
          if (broken && key === 'query') return () => Promise.reject(new Error('refresh unavailable'))
          return Reflect.get(target, key, target) as unknown
        }
      })
    })
    const owner = await s.page(FIXTURE.owner)
    broken = true
    await s.pages.peopleChanged()
    broken = false
    await caughtUp(owner)
    expect(owner.events().filter((e) => e.type === 'agent_access').at(-1)).toMatchObject({ access: { manage: false } })
    await s.pages.peopleChanged()
    await s.settle()
    await caughtUp(owner)
    expect(owner.events().filter((e) => e.type === 'agent_access').at(-1)).toMatchObject({ access: { manage: true } })
  }, 120_000)

  it('never lets a slow read from before manage_agents was taken away bring the instructions or the right back, in two tabs', async () => {
    // The member's read of the agents, inside the server's transaction, held at the test's word once its snapshot
    // was taken: the read of a round of news that started before the permission was taken away.
    let armed = false
    let grantDuringRead: (() => Promise<void>) | undefined
    let held: (() => void) | undefined
    const release = new Promise<void>((r) => (held = r))
    let reached = false
    const wrap = (pool: Pool): Pool =>
      new Proxy(pool, {
        get(target, key) {
          if (key !== 'connect') return Reflect.get(target, key, target) as unknown
          // pool.query connects with a callback: that one goes as it is.
          return async (...args: unknown[]) => {
            if (args.length) return (target.connect as (...a: unknown[]) => unknown)(...args)
            const client = await target.connect()
            let mine = false
            return new Proxy(client, {
              get(c, k) {
                if (k !== 'query') return Reflect.get(c, k, c) as unknown
                return async (text: unknown, values?: unknown[]) => {
                  if (grantDuringRead && typeof text === 'string' && text.includes('FROM agents ORDER BY')) {
                    const grant = grantDuringRead
                    grantDuringRead = undefined
                    await grant()
                  }
                  if (armed && typeof text === 'string' && text.includes('FROM people WHERE id = $1 AND active') && values?.[0] === FIXTURE.member) mine = true
                  if (armed && mine && typeof text === 'string' && text.includes('FROM agents ORDER BY')) {
                    armed = false
                    reached = true
                    await release
                  }
                  return (c.query as (t: unknown, v?: unknown[]) => Promise<unknown>).call(c, text, values)
                }
              }
            })
          }
        }
      })
    const s = await serve(alpha, { service: fakeService(() => 'ok').service, wrap })
    const owner = await s.page(FIXTURE.owner)
    const tabs = [await s.page(FIXTURE.member), await s.page(FIXTURE.member)]
    const hana = await owner.call<Agent>('createAgent', { name: 'Hana', handle: 'hana', instructions: SECRET })
    const role = await s.staff.createRole(FIXTURE.owner, { name: 'Agentes', permissions: ['manage_agents'] })
    // A grant after the opening read permissions must not enable the editor with redacted instructions.
    grantDuringRead = async () => { await s.staff.setPersonRoles(FIXTURE.owner, FIXTURE.member, [role.role.id]) }
    const during = await tabs[0]!.call<Snapshot>('snapshot', {})
    expect(grantDuringRead).toBeUndefined()
    expect.soft(during.postgres?.agents?.manage).toBe(false)
    expect(during.agents.find((a) => a.id === hana.id)?.instructions).toBe('')
    armed = true
    const slow = s.pages.peopleChanged()
    await waitFor('the slow read to start', () => reached)
    await s.staff.setPersonRoles(FIXTURE.owner, FIXTURE.member, [])
    await s.pages.peopleChanged()
    for (const tab of tabs) await waitFor('the newer news on each tab', () => tab.events().some((e) => e.type === 'agent_access' && !e.access.manage))
    held!()
    await slow
    await s.settle()
    await caughtUp(...tabs)
    for (const tab of tabs) {
      const access = tab.events().flatMap((e) => (e.type === 'agent_access' ? [e.access] : []))
      expect(access.at(-1)).toEqual({ service: 'available', manage: false })
      expect(access.some((a) => a.manage)).toBe(false)
      expect(agentEvents(tab, hana.id).at(-1)?.instructions).toBe('')
      expect(JSON.stringify(tab.events().filter((e) => e.type === 'agent'))).not.toContain(SECRET)
    }
    // A permission refresh started just before the archive must not put Hana back in the active list.
    grantDuringRead = async () => { await owner.call('archiveAgent', { id: hana.id, archived: true }) }
    await s.pages.peopleChanged()
    expect(grantDuringRead).toBeUndefined()
    await s.settle()
    await caughtUp(owner, ...tabs)
    for (const tab of [owner, ...tabs]) expect(agentEvents(tab, hana.id).at(-1)?.archived).toBe(true)
    await s.staff.deleteRole(FIXTURE.owner, role.role.id)
  }, 120_000)

  it('opens one private conversation per person and agent, answers it live to its person only, and keeps it after a reload', async () => {
    const fake = fakeService((c) => `Oi! (${c.body.input.at(-1)!.content.length})`)
    const s = await serve(alpha, { service: fake.service })
    const [owner, member] = [await s.page(FIXTURE.owner), await s.page(FIXTURE.member)]
    const bia = await owner.call<Agent>('createAgent', { name: 'Bia', handle: 'bia', instructions: SECRET })
    const dm = await member.call<string>('openDm', { agentId: bia.id })
    expect(await member.call<string>('openDm', { agentId: bia.id })).toBe(dm)
    const ownerDm = await owner.call<string>('openDm', { agentId: bia.id })
    expect(ownerDm).not.toBe(dm)

    await member.call('sendMessage', { conversationId: dm, text: 'Qual o horário da reunião?' })
    await waitFor('Bia’s answer, live', () => agentMessages(member, dm).length === 1)
    expect(agentMessages(member, dm)[0]).toMatchObject({ author: { kind: 'agent', id: bia.id }, text: expect.stringMatching(/^Oi!/) })
    await waitFor('the reply done', () => lastReply(member, dm)?.status === 'done')
    // Each change is heard after it committed; one read may already find the next.
    expect(replyNews(member, dm).map((r) => r[0]!.status).at(-1)).toBe('done')
    expect(lastReply(member, dm)).toMatchObject({ agentId: bia.id, answerId: agentMessages(member, dm)[0]!.id })
    expect(await member.call<AgentReplyView[]>('agentReplies', { conversationId: dm })).toEqual([expect.objectContaining({ status: 'done' })])
    // What went to the service: the instructions and this conversation only.
    expect(fake.calls).toHaveLength(1)
    expect(fake.calls[0]!.body.instructions).toContain(SECRET)
    expect(fake.calls[0]!.body.input).toEqual([{ role: 'user', content: 'Qual o horário da reunião?' }])

    // No one else reads it: not the owner, not by any method, not live.
    await s.settle()
    await caughtUp(owner)
    expect(JSON.stringify(owner.wires)).not.toContain('Qual o horário da reunião?')
    expect(owner.events().some((e) => e.type === 'message' && e.message.conversationId === dm)).toBe(false)
    const ownerView = await owner.call<Snapshot>('snapshot', {})
    expect(ownerView.conversations.map((c) => c.id)).not.toContain(dm)
    const asked = (await messagesIn(alpha, dm))[0]!
    expect(asked.text).toBe('Qual o horário da reunião?')
    const requestId = (await admin(alpha).query<{ id: string }>('SELECT id FROM messages WHERE conversation_id = $1 ORDER BY seq LIMIT 1', [dm])).rows[0]!.id
    await expect(owner.call('threadMessages', { rootId: requestId })).rejects.toThrow()
    await expect(owner.call('olderMessages', { conversationId: dm, before: Date.now() + 1 })).rejects.toThrow()
    await expect(owner.call('agentReplies', { conversationId: dm })).rejects.toThrow(REFUSALS['not-found'])
    await expect(owner.call('sendMessage', { conversationId: dm, text: 'posso ler?' })).rejects.toThrow()
    expect(await owner.call('searchMessages', { q: 'horário' })).toEqual([])

    // A reload: the same conversation, with the agent as its member, and what was said there.
    member.close()
    const again = await s.page(FIXTURE.member)
    const opening = await again.call<Snapshot>('snapshot', {})
    expect(opening.conversations.find((c) => c.id === dm)).toMatchObject({ kind: 'dm', members: [bia.id] })
    expect(opening.messages.filter((m) => m.conversationId === dm).map((m) => m.author.kind)).toEqual(['person', 'agent'])
    expect(JSON.stringify(opening)).not.toContain(SECRET)
    expect(JSON.stringify(again.wires)).not.toContain(KEY)
  }, 120_000)

  it('answers an explicit mention in a channel for everyone there, and never in a conversation between two people', async () => {
    const fake = fakeService(() => 'Resumo: tudo certo.')
    const s = await serve(alpha, { service: fake.service })
    const [owner, member] = [await s.page(FIXTURE.owner), await s.page(FIXTURE.member)]
    const caio = await owner.call<Agent>('createAgent', { name: 'Caio', handle: 'caio' })
    await member.call('sendMessage', { conversationId: FIXTURE.general, text: '@caio pode resumir o dia?' })
    for (const page of [owner, member]) await waitFor('Caio’s answer in the channel', () => agentMessages(page, FIXTURE.general).some((m) => m.text === 'Resumo: tudo certo.'))
    await waitFor('the member’s reply done', () => lastReply(member, FIXTURE.general)?.status === 'done')
    // Only whoever asked follows the reply.
    await caughtUp(owner)
    expect(replyNews(owner, FIXTURE.general)).toEqual([])
    expect(fake.calls).toHaveLength(1)

    // Two people's own conversation: an @handle is text there, and nothing reaches the service.
    const pair = 'conversation-pair-owner-member'
    const db = admin(alpha)
    await db.query(`INSERT INTO conversations (id, kind, name, closed, pair, created_by, created_at) VALUES ($1, 'channel', 'owner-member', true, true, $2, $3) ON CONFLICT DO NOTHING`, [pair, FIXTURE.owner, Date.now()])
    await db.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, $3), ($1, $4, $3) ON CONFLICT DO NOTHING', [pair, FIXTURE.owner, Date.now(), FIXTURE.member])
    await member.call('sendMessage', { conversationId: pair, text: '@caio isso fica entre nós' })
    await waitFor('the pair message', () => owner.events().some((e) => e.type === 'message' && e.message.text === '@caio isso fica entre nós'))
    await s.settle()
    await caughtUp(owner, member)
    expect(fake.calls).toHaveLength(1)
    expect(await repliesOf(alpha, pair)).toEqual([])
    expect((await messagesIn(alpha, pair)).map((m) => m.author_kind)).toEqual(['person'])
    expect(JSON.stringify(fake.calls)).not.toContain('isso fica entre nós')
  }, 120_000)

  it('drops a reply whose person lost access before the call or while it was with the service, and tells whoever still reads there', async () => {
    // One call at a time, so a reply can wait in the queue behind another held by the service.
    const fake = fakeService()
    const s = await serve(alpha, { service: fake.service, limits: { running: 1 } })
    const [owner, member] = [await s.page(FIXTURE.owner), await s.page(FIXTURE.member)]
    const duda = await owner.call<Agent>('createAgent', { name: 'Duda', handle: 'duda' })
    const ownerDm = await owner.call<string>('openDm', { agentId: duda.id })
    const memberDm = await member.call<string>('openDm', { agentId: duda.id })
    await owner.call('setChannelPeople', { id: FIXTURE.closed, people: [FIXTURE.member] })
    let calls = 0
    const hold = async (): Promise<Call> => {
      const n = fake.calls.length + 1
      await owner.call('sendMessage', { conversationId: ownerDm, text: `segura ${++calls}` })
      return fake.next(n)
    }

    // 1. Waiting in the queue, then taken out of the closed channel: never sent, never written, no one hears it.
    let blocker = await hold()
    await member.call('sendMessage', { conversationId: FIXTURE.closed, text: '@duda o que diz a ata?' })
    await waitFor('the reply queued', () => lastReply(member, FIXTURE.closed)?.status === 'pending')
    await owner.call('setChannelPeople', { id: FIXTURE.closed, people: [] })
    let sent = fake.calls.length
    blocker.answer('liberado')
    await s.settle()
    await caughtUp(owner, member)
    expect(fake.calls).toHaveLength(sent)
    expect(await repliesOf(alpha, FIXTURE.closed)).toEqual([{ status: 'refused', reason: 'revoked' }])
    expect((await messagesIn(alpha, FIXTURE.closed)).filter((m) => m.author_kind === 'agent')).toEqual([])
    expect(agentMessages(owner, FIXTURE.closed)).toEqual([])
    expect(JSON.stringify(fake.calls)).not.toContain('o que diz a ata?')

    // 2. Waiting in the queue, then the right to write to agents in a DM taken away: dropped, and the member, who
    // still reads their DM, hears it was cancelled.
    blocker = await hold()
    await member.call('sendMessage', { conversationId: memberDm, text: 'me ajuda com o relatório?' })
    await waitFor('the DM reply queued', () => lastReply(member, memberDm)?.status === 'pending')
    await s.staff.setMemberPermissions(FIXTURE.owner, ['post', 'talk_to_agents', 'create_channels'])
    sent = fake.calls.length
    blocker.answer('liberado')
    await waitFor('the member hears it was cancelled', () => lastReply(member, memberDm)?.status === 'refused')
    expect(lastReply(member, memberDm)).toMatchObject({ reason: 'revoked' })
    await s.settle()
    expect(fake.calls).toHaveLength(sent)
    expect(agentMessages(member, memberDm)).toEqual([])
    await s.staff.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])

    // 3. With the service, then the right to call agents taken away: the answer is never written, and the member,
    // who still reads the channel, hears it was cancelled; no one hears the answer.
    let n = fake.calls.length + 1
    await member.call('sendMessage', { conversationId: FIXTURE.general, text: '@duda qual a meta do mês?' })
    const inFlight = await fake.next(n)
    await waitFor('the reply running', () => lastReply(member, FIXTURE.general)?.status === 'running')
    await s.staff.setMemberPermissions(FIXTURE.owner, ['post', 'dm_agents', 'create_channels'])
    inFlight.answer('A meta é segredo de quem ainda pode perguntar.')
    await waitFor('the member hears it was cancelled', () => lastReply(member, FIXTURE.general)?.status === 'refused')
    await s.settle()
    await caughtUp(owner, member)
    for (const page of [owner, member]) expect(JSON.stringify(page.wires)).not.toContain('A meta é segredo')
    expect((await messagesIn(alpha, FIXTURE.general)).map((m) => m.text)).not.toContain('A meta é segredo de quem ainda pode perguntar.')
    await s.staff.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])

    // 4. With the service, then taken out of the closed channel: nothing written there, nothing heard.
    await owner.call('setChannelPeople', { id: FIXTURE.closed, people: [FIXTURE.member] })
    n = fake.calls.length + 1
    await member.call('sendMessage', { conversationId: FIXTURE.closed, text: '@duda e a pauta?' })
    const late = await fake.next(n)
    await owner.call('setChannelPeople', { id: FIXTURE.closed, people: [] })
    late.answer('A pauta é só para quem ficou.')
    await s.settle()
    await caughtUp(owner, member)
    expect((await repliesOf(alpha, FIXTURE.closed)).at(-1)).toEqual({ status: 'refused', reason: 'revoked' })
    for (const page of [owner, member]) expect(JSON.stringify(page.wires)).not.toContain('A pauta é só para quem ficou.')
    expect((await messagesIn(alpha, FIXTURE.closed)).filter((m) => m.author_kind === 'agent')).toEqual([])
  }, 120_000)

  it('keeps the words being written for someone from a page that opens once they left the channel', async () => {
    const s = await serve(alpha)
    const [owner, member] = [await s.page(FIXTURE.owner), await s.page(FIXTURE.member)]
    await owner.call('setChannelPeople', { id: FIXTURE.closed, people: [FIXTURE.member] })
    const late = await s.page(FIXTURE.member, true)
    const event = { type: 'agent_draft' as const, conversationId: FIXTURE.closed, replyId: 'r1', draft: 'Words of the closed channel' }
    s.pages.chat.announce([{ to: FIXTURE.member, event }], FIXTURE.closed)
    await waitFor('the words on the open page', () => member.events().some((e) => e.type === 'agent_draft'))
    await owner.call('setChannelPeople', { id: FIXTURE.closed, people: [] })
    await late.call('snapshot', {})
    await caughtUp(owner, late)
    for (const page of [owner, late]) {
      expect(JSON.stringify(page.wires)).not.toContain(event.draft)
    }
  }, 60_000)

  it('keeps people talking with no AI service, tells pages so, and promises no answer', async () => {
    const s = await serve(alpha)
    const [owner, member] = [await s.page(FIXTURE.owner), await s.page(FIXTURE.member)]
    const opening = await member.call<Snapshot>('snapshot', {})
    expect(opening.postgres?.agents).toEqual({ service: 'unavailable', manage: false })
    expect(opening.postgres?.methods).toEqual(expect.arrayContaining(AGENT_METHODS))
    const eva = await owner.call<Agent>('createAgent', { name: 'Eva', handle: 'eva' })
    const dm = await member.call<string>('openDm', { agentId: eva.id })
    await member.call('sendMessage', { conversationId: dm, text: 'alguém aí?' })
    await member.call('sendMessage', { conversationId: FIXTURE.general, text: '@eva e no canal?' })
    await waitFor('the owner hears the channel', () => owner.events().some((e) => e.type === 'message' && e.message.text === '@eva e no canal?'))
    await s.settle()
    await caughtUp(owner, member)
    expect(await repliesOf(alpha, dm)).toEqual([])
    expect(await member.call('agentReplies', { conversationId: dm })).toEqual([])
    expect(agentMessages(member)).toEqual([])
    expect((await messagesIn(alpha, dm)).map((m) => m.text)).toEqual(['alguém aí?'])
  }, 120_000)

  it('ends a failed call with a short note and a reason, never the service’s words, and takes back what a stopped server left', async () => {
    const fake = fakeService()
    let s = await serve(alpha, { service: fake.service })
    let member = await s.page(FIXTURE.member)
    const owner = await s.page(FIXTURE.owner)
    const fabi = await owner.call<Agent>('createAgent', { name: 'Fabi', handle: 'fabi' })
    const dm = await member.call<string>('openDm', { agentId: fabi.id })
    await member.call('sendMessage', { conversationId: dm, text: 'primeira' })
    ;(await fake.next(1)).reply(500, { error: { message: PROVIDER_WORDS, key: KEY } })
    await waitFor('the note', () => agentMessages(member, dm).length === 1)
    expect(agentMessages(member, dm)[0]!.text).toBe(failureNote('unavailable'))
    await waitFor('the reason', () => lastReply(member, dm)?.status === 'failed')
    expect(lastReply(member, dm)).toMatchObject({ reason: 'unavailable' })
    expect(JSON.stringify(member.wires)).not.toMatch(new RegExp(`${PROVIDER_WORDS}|${KEY}`))

    // Stopped with one reply at the service and one waiting: the next start notes the first as interrupted, never
    // sending it again, and answers the second.
    await s.stop()
    const restarted = fakeService(() => 'De volta.')
    const stopped = fakeService()
    s = await serve(alpha, { service: stopped.service, limits: { running: 1 } })
    member = await s.page(FIXTURE.member)
    await member.call('sendMessage', { conversationId: dm, text: 'segunda' })
    await stopped.next(1)
    await member.call('sendMessage', { conversationId: dm, text: 'terceira' })
    await waitFor('the third waiting', () => lastReply(member, dm)?.status === 'pending')
    await s.stop()
    s = await serve(alpha, { service: restarted.service })
    member = await s.page(FIXTURE.member)
    await s.settle()
    await waitFor('both settled', async () => (await repliesOf(alpha, dm)).every((r) => r.status !== 'pending' && r.status !== 'running'))
    expect((await repliesOf(alpha, dm)).map((r) => `${r.status}${r.reason ? `/${r.reason}` : ''}`)).toEqual(['failed/unavailable', 'failed/interrupted', 'done'])
    expect(restarted.calls.map((c) => c.body.input.at(-1)!.content)).toEqual(['terceira'])
    expect((await messagesIn(alpha, dm)).filter((m) => m.author_kind === 'agent').map((m) => m.text)).toEqual([failureNote('unavailable'), failureNote('interrupted'), 'De volta.'])
  }, 120_000)

  it('keeps each installation’s agents to itself', async () => {
    const [a, b] = [await serve(alpha, { service: fakeService(() => 'alpha').service }), await serve(beta, { service: fakeService(() => 'beta').service })]
    const [alphaOwner, betaOwner] = [await a.page(FIXTURE.owner), await b.page(FIXTURE.owner)]
    const gil = await alphaOwner.call<Agent>('createAgent', { name: 'Gil', handle: 'gil', instructions: SECRET })
    await a.settle()
    await b.settle()
    await caughtUp(betaOwner)
    expect(agentEvents(betaOwner, gil.id)).toEqual([])
    expect((await betaOwner.call<Snapshot>('snapshot', {})).agents.map((x) => x.id)).not.toContain(gil.id)
    await expect(betaOwner.call('openDm', { agentId: gil.id })).rejects.toThrow(REFUSALS['not-found'])
    await expect(betaOwner.call('updateAgent', { id: gil.id, name: 'Gil de beta' })).rejects.toThrow(REFUSALS['not-found'])
    expect(JSON.stringify(betaOwner.wires)).not.toContain(SECRET)
    expect((await admin(beta).query('SELECT 1 FROM agents WHERE id = $1', [gil.id])).rows).toEqual([])
  }, 120_000)
})
