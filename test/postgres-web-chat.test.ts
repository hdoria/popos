// The chat through the web server on PostgreSQL (#21): a page's event stream (/events), its calls (/rpc) and the
// conversation it has open (/viewing), as the browser's bridge uses them, against real PostgreSQL servers. A new
// installation opens on its owner and a general channel; two people talk in a closed channel, with two pages for
// one of them that close and come back, and the unread counts follow the same steps on the SQLite core. The
// installation's revocation registry is claimed at start and refused when it is missing, damaged or another's.
// These tests start real PostgreSQL servers in Docker and the server with tsx, so they run only with POSTGRES_PROOF=1.
import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Db } from '../src/core/db'
import parity from './fixtures/tucano-rpc.json'
import { hashSecret } from '../src/core/people'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { agentChat } from '../src/core/postgres/agent-chat'
import { RevocationLog } from '../src/core/postgres/revocations'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import { REFUSALS } from '../src/shared/agents'
import type { CoreEvent, Snapshot, Wire } from '../src/shared/rpc'
import type { Person } from '../src/shared/types'
import { Viewers } from '../src/server/people'
import { write } from './helpers/chat-baseline'
import { bootCore, type Client, type TestCore } from './helpers/core'
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  ensureRoot,
  ensureServer,
  FIXTURE,
  freePort,
  loadProof,
  prepareProof,
  type ProofInstallation,
  proofInstallation,
  startServer,
  stopServer
} from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const SERVER = join(REPO, 'src', 'server', 'index.ts')
const AT = 1_700_000_000_000
const ROOM = FIXTURE.closed

const url = (installation: ProofInstallation, role: 'admin' | 'app'): string => {
  const c = connection(installation, role)
  return `postgres://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`
}

function dataDir(serverKey: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'pg-chat-'))
  writeFileSync(join(dir, 'server.key'), serverKey, { mode: 0o600 })
  return dir
}

const sqliteFiles = (dir: string): string[] => readdirSync(dir, { recursive: true, encoding: 'utf8' }).filter((f) => /\.db(-wal|-shm)?$/.test(f))

interface Started {
  port: number
  output: () => string
  exited: Promise<number | null>
  stop: () => Promise<void>
}

async function serve(dir: string, settings: Record<string, string>, args: string[] = []): Promise<Started> {
  const port = await freePort()
  // Nothing of this machine's: no setting of its own, and no AI key the server could send anything with.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUCANO_') && !/^(OPENAI|GEMINI)_API_KEY$/.test(name)))
  const child: ChildProcess = spawn('npx', ['-y', 'tsx@4.23.16', SERVER, ...args], {
    cwd: REPO,
    env: { ...env, TUCANO_DATA: dir, TUCANO_HOST: '127.0.0.1', TUCANO_PORT: String(port), ...settings },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let out = ''
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
  child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)))
  const stop = async (): Promise<void> => {
    if (child.exitCode !== null || child.signalCode !== null) return
    process.kill(-child.pid!, 'SIGTERM')
    await exited
  }
  return { port, output: () => out, exited, stop }
}

async function outcome(server: Started): Promise<'listening' | number | null> {
  const until = Date.now() + 90_000
  let code: number | null | undefined
  void server.exited.then((c) => (code = c))
  for (;;) {
    if (/Tucano server: http/.test(server.output())) return 'listening'
    if (code !== undefined) return code
    if (Date.now() > until) throw new Error(`The server neither listened nor stopped:\n${server.output()}`)
    await new Promise((r) => setTimeout(r, 100))
  }
}

const waitFor = async (what: string, ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !(await ok()); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error(`${what} never happened`)
}

// One page as the bridge (src/server/index.ts, WEB) drives it: the event stream, then calls and the open
// conversation by the stream's id. Each call's answer comes back on the stream.
interface Page {
  id: string
  wires: Wire[]
  ended: () => boolean
  events: () => CoreEvent[]
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>
  view: (conversationId: string | null) => Promise<void>
  close: () => Promise<void>
}

const origin = (server: Started): string => `http://127.0.0.1:${server.port}`

// As the bridge does, a page asks for its opening first; `late` leaves that to the test.
async function openPage(server: Started, key: string, hear: (e: CoreEvent) => void = () => undefined, late = false): Promise<Page> {
  const base = origin(server)
  const headers = { cookie: `tucano=${key}`, origin: base }
  const ac = new AbortController()
  const r = await fetch(`${base}/events`, { headers, signal: ac.signal })
  if (r.status !== 200) throw new Error(`/events answered ${r.status}`)
  expect(r.headers.get('content-type')).toBe('text/event-stream')
  const wires: Wire[] = []
  let hello = ''
  const reader = r.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let ended = false
  const reading = (async () => {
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
          else if (!event) {
            const wire = JSON.parse(data) as Wire
            wires.push(wire)
            if ('event' in wire) hear(wire.event)
          }
        }
      }
    } catch {
      // Aborted: the page closed.
    } finally {
      ended = true
    }
  })()
  await waitFor('hello', () => !!hello)
  let seq = 0
  const page: Page = {
    id: hello,
    ended: () => ended,
    wires,
    events: () => wires.flatMap((w) => ('event' in w ? [w.event] : [])),
    call: async <T,>(method: string, params?: unknown): Promise<T> => {
      const id = ++seq
      const sent = await fetch(`${base}/rpc?c=${encodeURIComponent(hello)}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, method, params }) })
      if (sent.status !== 204) throw new Error(`/rpc answered ${sent.status}`)
      let answer: Wire | undefined
      await waitFor(`the answer to ${method}`, () => !!(answer = wires.find((w) => 'id' in w && w.id === id)), 20_000)
      const a = answer as { result?: unknown; error?: string }
      if (a.error !== undefined) throw new Error(a.error)
      return a.result as T
    },
    view: async (conversationId) => {
      const r = await fetch(`${base}/viewing?c=${encodeURIComponent(hello)}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ conversationId }) })
      expect(r.status).toBe(204)
    },
    close: async () => {
      ac.abort()
      await reading
      // Gone from the server once its id opens nothing more.
      await waitFor('the page to close', async () => (await fetch(`${base}/rpc?c=${encodeURIComponent(hello)}`, { method: 'POST', headers, body: '{}' })).status === 410)
    }
  }
  if (!late) await page.call('snapshot', {})
  return page
}

const SNAPSHOT_KEYS = ['settings', 'agents', 'conversations', 'messages', 'connectors', 'approvals', 'memories', 'artifacts', 'computers', 'browsers', 'routines', 'skills', 'platform', 'packaged', 'isolatedComputers', 'people', 'you', 'inbox'] as const

// The steps both stores take, with whose unread count of the room each one reads: the room is closed to the owner
// and the member, the member has two pages (one on the room, the other on the general channel), they close one by
// one, and a third comes back.
interface Side {
  owner: string
  member: string
  general: string
  ownerPage: { call: <T = unknown>(method: string, params?: unknown) => Promise<T> }
  memberPage: () => Promise<{ call: <T = unknown>(method: string, params?: unknown) => Promise<T>; view: (c: string | null) => Promise<void>; close: () => Promise<void>; events: () => CoreEvent[] }>
  send: (text: string) => Promise<void>
}

async function roteiro(side: Side): Promise<Record<string, number>> {
  const unread = async (page: { call: <T>(m: string, p?: unknown) => Promise<T> }): Promise<number> => (await page.call<Snapshot>('snapshot', {})).conversations.find((c) => c.id === ROOM)?.unread ?? -1
  const out: Record<string, number> = {}
  const first = await side.memberPage()
  const second = await side.memberPage()
  out['before'] = await unread(first)
  await side.ownerPage.call('setChannelPeople', { id: ROOM, people: [side.member] })
  out['let in'] = await unread(first)
  await first.view(ROOM)
  await second.view(side.general)
  await side.send('first note')
  out['second page on general'] = await unread(first)
  await second.close()
  // The room is open on the page left: what it had is read once that takes effect.
  const settle = async (label: string, want: number): Promise<void> => {
    for (const end = Date.now() + 5_000; ; await new Promise((r) => setTimeout(r, 50))) {
      out[label] = await unread(first)
      if (out[label] === want || Date.now() > end) return
    }
  }
  await settle('second page closed', 0)
  await side.send('second note')
  out['room open'] = await unread(first)
  await first.close()
  await side.send('third note')
  const third = await side.memberPage()
  out['all closed, back'] = await unread(third)
  await third.view(ROOM)
  out['back on the room'] = await unread(third)
  await third.close()
  return out
}

describe.skipIf(!PROOF)('the chat on the web server on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let fresh: ProofInstallation
  let registries = ''
  const running: Started[] = []
  const pools: pg.Pool[] = []

  const settingsOf = (installation: ProofInstallation, more: Record<string, string> = {}): Record<string, string> => ({
    TUCANO_DATABASE_URL: url(installation, 'app'),
    TUCANO_DATABASE_MIGRATION_URL: url(installation, 'admin'),
    TUCANO_INSTALLATION_ID: installation.identity.id,
    TUCANO_INSTALLATION_NAME: installation.identity.name,
    ...more
  })
  const start = async (dir: string, settings: Record<string, string>): Promise<{ server: Started; result: 'listening' | number | null }> => {
    const server = await serve(dir, settings)
    running.push(server)
    return { server, result: await outcome(server) }
  }
  const listening = async (dir: string, settings: Record<string, string>): Promise<Started> => {
    const { server, result } = await start(dir, settings)
    expect(result, server.output()).toBe('listening')
    return server
  }
  const run = async (dir: string, settings: Record<string, string>, args: string[]): Promise<{ code: number | null; out: string }> => {
    const child = await serve(dir, settings, args)
    running.push(child)
    return { code: await child.exited, out: child.output() }
  }
  const admin = (installation: ProofInstallation): pg.Pool => {
    const pool = new pg.Pool(connection(installation, 'admin'))
    pool.on('error', () => undefined)
    pools.push(pool)
    return pool
  }
  const keyFor = async (installation: ProofInstallation, person: string): Promise<string> => {
    const key = `p_${randomBytes(32).toString('base64url')}`
    await admin(installation).query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), person, 'test', Date.now()])
    return key
  }

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-chat-proof-')), 'proof')
    mkdirSync(root)
    registries = defaultRevocations(root)
    await prepareProof(root, registries)
    ;[alpha] = loadProof(root) as [ProofInstallation]
    const { path, id } = ensureRoot(root)
    fresh = proofInstallation(path, id, 'empty', { id: randomUUID(), port: await freePort() }, { adminPassword: randomBytes(24).toString('hex'), appPassword: '', serverKey: randomBytes(32).toString('base64') })
    await ensureServer(fresh)
  }, 300_000)

  afterAll(async () => {
    for (const server of running) await server.stop()
    await Promise.all(pools.map((p) => p.end()))
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(registries)
  }, 120_000)

  it('opens a new installation on its owner and a general channel, with everything else empty, and claims its registry once', async () => {
    const settings = { TUCANO_DATABASE_URL: url(fresh, 'admin'), TUCANO_INSTALLATION_ID: fresh.identity.id, TUCANO_INSTALLATION_NAME: 'Empresa Ficticia' }
    const dir = dataDir(fresh.secrets.serverKey)
    const owner = await run(dir, settings, ['owner', 'Ana Ficticia'])
    expect(owner.code, owner.out).toBe(0)
    // The registry: next to the data directory by default, never in it, and named by the database.
    const defaultDir = `${dir}-revocations`
    const file = RevocationLog.fileIn(defaultDir, fresh.identity.id)
    expect(existsSync(file)).toBe(true)
    const named = (await admin(fresh).query<{ registry: string }>('SELECT registry FROM meta.revocation_registry')).rows
    expect(named).toHaveLength(1)
    expect(RevocationLog.open(defaultDir, { ...fresh.identity, name: 'Empresa Ficticia' }).registry).toBe(named[0]!.registry)

    const key = readFileSync(join(dir, 'owner.key'), 'utf8').trim()
    let server = await listening(dir, settings)
    // Signed in, the app's own page and its files come from this server.
    const app = await fetch(`${origin(server)}/`, { headers: { cookie: `tucano=${key}` } })
    expect(app.status).toBe(200)
    expect(await app.text()).toContain('tucano-web.js')
    expect((await fetch(`${origin(server)}/tucano-web.js`, { headers: { cookie: `tucano=${key}` } })).status).toBe(200)

    const page = await openPage(server, key)
    const snap = await page.call<Snapshot>('snapshot', {})
    for (const k of SNAPSHOT_KEYS) expect(snap, k).toHaveProperty(k)
    const ownerId = snap.you
    expect(snap.people).toEqual([expect.objectContaining({ id: ownerId, name: 'Ana Ficticia', role: 'owner' })])
    expect(snap.settings.workspaceName).toBe('Ana Ficticia')
    expect(snap.settings.workspaceLabel).toBe('Empresa Ficticia')
    expect(snap.settings.onboarding).toEqual({ done: true })
    // Capabilities of the built server. Removing or adding a handler requires updating the parity inventory.
    expect(snap.postgres?.methods).toEqual([...parity.sameName, ...parity.forkOnly].sort())
    // No AI key in this server's environment: agents don't answer, and the opening says so.
    expect(snap.postgres?.agents).toEqual({ service: 'unavailable', manage: true })
    expect(snap.postgres?.methods).not.toContain('deleteConversation')
    expect(snap.conversations).toEqual([expect.objectContaining({ kind: 'channel', name: expect.stringMatching(/^(geral|general)$/), unread: 0 })])
    expect(snap.messages).toEqual([])
    for (const empty of ['agents', 'connectors', 'approvals', 'memories', 'artifacts', 'computers', 'browsers', 'routines', 'skills'] as const) expect(snap[empty], empty).toEqual([])
    expect(snap.inbox).toEqual({ approvals: [], questions: [] })
    expect(snap.needsName).toBeFalsy()

    // What isn't on PostgreSQL yet is refused, said plainly, and never reaches SQLite.
    await expect(page.call('deleteConversation', { id: snap.conversations[0]!.id })).rejects.toThrow(/deleteConversation is not available on PostgreSQL yet/)
    await expect(page.call('inbox')).rejects.toThrow(/not available on PostgreSQL yet/)

    // Talking there: the message reaches the page after its commit.
    const general = snap.conversations[0]!.id
    await page.call('sendMessage', { conversationId: general, text: 'Primeira mensagem' })
    await waitFor('the message', () => page.events().some((e) => e.type === 'message' && e.message.text === 'Primeira mensagem'))
    expect((await page.call<Snapshot>('snapshot', {})).messages.map((m) => m.text)).toEqual(['Primeira mensagem'])
    await page.close()
    await server.stop()

    // Started again: the same registry, nothing new.
    server = await listening(dir, settings)
    expect(((await (await openPage(server, key)).call<Snapshot>('snapshot', {})).conversations).map((c) => c.id)).toEqual([general])
    await server.stop()
    expect(readdirSync(defaultDir)).toEqual([`${fresh.identity.id}.revocations.jsonl`])

    // A registry missing, damaged, another installation's, or inside the data directory: the server refuses to start.
    const refused = async (more: Record<string, string>, why: RegExp): Promise<void> => {
      const { server: s, result } = await start(dir, { ...settings, ...more })
      expect(result, s.output()).toBe(1)
      expect(s.output()).toMatch(why)
      expect(s.output()).not.toContain(fresh.secrets.adminPassword)
    }
    const empty = mkdtempSync(join(tmpdir(), 'pg-chat-registry-'))
    await refused({ TUCANO_REVOCATIONS: empty }, /revocation registry/)
    expect(readdirSync(empty)).toEqual([])
    const damaged = mkdtempSync(join(tmpdir(), 'pg-chat-registry-'))
    writeFileSync(RevocationLog.fileIn(damaged, fresh.identity.id), readFileSync(file, 'utf8').slice(0, -3))
    await refused({ TUCANO_REVOCATIONS: damaged }, /revocation registry/)
    const foreign = mkdtempSync(join(tmpdir(), 'pg-chat-registry-'))
    copyFileSync(RevocationLog.fileIn(registries, alpha.identity.id), RevocationLog.fileIn(foreign, fresh.identity.id))
    await refused({ TUCANO_REVOCATIONS: foreign }, /revocation registry/)
    await refused({ TUCANO_REVOCATIONS: join(dir, 'revocations') }, /TUCANO_REVOCATIONS/)
    expect(sqliteFiles(dir)).toEqual([])
    for (const d of [empty, damaged, foreign, defaultDir]) discardRevocations(d)
  }, 600_000)

  it('checks agent permissions on an open page even without an AI service', async () => {
    const beta = loadProof(root).find((i) => i.name === 'beta')!
    const db = admin(beta)
    const staff = new PostgresAdministration(db)
    const { agents } = agentChat(db, { revocations: RevocationLog.open(registries, beta.identity) })
    const bot = await agents.create(FIXTURE.owner, { name: 'Lia', handle: 'lia' })
    const dm = await agents.openDm(FIXTURE.member, bot.id)
    const server = await listening(dataDir(beta.secrets.serverKey), settingsOf(beta, { TUCANO_REVOCATIONS: registries, TUCANO_LOCALE: 'en' }))
    const page = await openPage(server, await keyFor(beta, FIXTURE.member))
    const send = (conversationId: string, text: string) => page.call('sendMessage', { conversationId, text })
    try {
      await send(dm.id, 'Before the change')
      await staff.setMemberPermissions(FIXTURE.owner, ['post', 'talk_to_agents'])
      await expect(send(dm.id, 'Blocked direct message')).rejects.toThrow(REFUSALS['not-allowed'])
      await staff.setMemberPermissions(FIXTURE.owner, ['post', 'dm_agents'])
      await expect(send(FIXTURE.general, '@lia blocked mention')).rejects.toThrow(REFUSALS['not-allowed'])
      const plain = 'The example uses `@lia`'
      await send(FIXTURE.general, plain)
      await waitFor('the ordinary message', () => page.events().some((e) => e.type === 'message' && e.message.text === plain))
      const snap = await page.call<Snapshot>('snapshot', {})
      const stored = await db.query<{ text: string }>('SELECT text FROM messages WHERE conversation_id = ANY($1)', [[dm.id, FIXTURE.general]])
      const delivered = page.events().flatMap((e) => (e.type === 'message' ? [e.message.text] : []))
      for (const texts of [snap.messages.map((m) => m.text), delivered, stored.rows.map((m) => m.text)]) {
        expect(texts).toContain('Before the change')
        expect(texts).toContain(plain)
        expect(texts).not.toContain('Blocked direct message')
        expect(texts).not.toContain('@lia blocked mention')
      }
      expect((await db.query('SELECT 1 FROM agent_replies')).rows).toEqual([])
    } finally {
      await staff.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
      await page.close()
      await server.stop()
    }
  }, 120_000)

  describe('two people in a closed channel', () => {
    let core: TestCore

    beforeAll(async () => {
      // The SQLite core with the same channels, ids and first notes, for the same steps.
      core = await bootCore({
        server: true,
        prepare: (dir) => {
          const db = new Db(join(dir, 'tucano.db'))
          try {
            db.setSettings({ language: 'en' })
            db.createConversation({ id: FIXTURE.general, kind: 'channel', name: 'alpha-general', members: [] })
            db.createConversation({ id: ROOM, kind: 'channel', name: 'alpha-board', members: [], people: [] })
            write(db, { id: FIXTURE.secret, conversationId: ROOM, text: 'Alpha board notes', at: AT + 2, author: { kind: 'person', id: db.ownerId() } })
          } finally {
            db.close()
          }
        }
      })
    }, 60_000)

    it('carries messages, counts and open conversations over the event stream, as on SQLite, and says no more than it should', async () => {
      // SQLite: the core's ports, and the server's own Viewers deciding what a closed page leaves open.
      const sqliteOwner = core.connect()
      const ownerId = (await sqliteOwner.call<{ you: string }>('snapshot')).you
      const { code } = await sqliteOwner.call<{ code: string }>('createInvite', { role: 'member' })
      const memberId = (await core.ask<{ data: { person: Person } }>({ type: 'join', code, name: 'Member of Alpha', lang: 'en' }, 'join-result')).data.person.id
      const viewers = new Viewers()
      const tell = (person: string, conversationId: string | null): void => core.tell({ type: 'viewing', person, conversationId })
      const sqliteSent = (text: string): Promise<void> => waitFor(`"${text}" on SQLite`, () => (ownerClient as Client).events.some((e) => e.type === 'message' && e.message.text === text))
      const ownerClient: Client = sqliteOwner
      const sqlite = await roteiro({
        owner: ownerId,
        member: memberId,
        general: FIXTURE.general,
        ownerPage: sqliteOwner,
        memberPage: async () => {
          const stream = randomUUID()
          const client = core.connect(memberId)
          return {
            call: client.call,
            events: () => client.events,
            view: async (c) => tell(memberId, viewers.set(stream, memberId, c)),
            close: async () => {
              const left = viewers.drop(stream)
              if (left) tell(left.person, left.conversation)
            }
          }
        },
        send: async (text) => {
          await sqliteOwner.call('sendMessage', { conversationId: ROOM, text })
          await sqliteSent(text)
        }
      })

      // PostgreSQL, through the server.
      const db = admin(alpha)
      const dir = dataDir(alpha.secrets.serverKey)
      const server = await listening(dir, settingsOf(alpha, { TUCANO_REVOCATIONS: registries }))
      const [ownerKey, memberKey] = [await keyFor(alpha, FIXTURE.owner), await keyFor(alpha, FIXTURE.member)]
      let onMessage: (e: Extract<CoreEvent, { type: 'message' }>) => void = () => undefined
      const ownerPage = await openPage(server, ownerKey, (e) => e.type === 'message' && onMessage(e))
      const memberPages: Page[] = []
      // Each event about a message arrives once the message is in the database.
      const committed: boolean[] = []
      const postgres = await roteiro({
        owner: FIXTURE.owner,
        member: FIXTURE.member,
        general: FIXTURE.general,
        ownerPage,
        memberPage: async () => {
          const p = await openPage(server, memberKey)
          memberPages.push(p)
          return { call: p.call, view: p.view, close: p.close, events: p.events }
        },
        send: async (text) => {
          // Checked the moment the event is heard: it never comes before the commit.
          const heard = new Promise<boolean>((resolve) => (onMessage = (e) => void (e.message.text === text && resolve(db.query('SELECT 1 FROM messages WHERE id = $1', [e.message.id]).then((r) => r.rowCount === 1)))))
          await ownerPage.call('sendMessage', { conversationId: ROOM, text })
          committed.push(await heard)
        }
      })

      expect(postgres).toEqual(sqlite)
      expect(postgres).toMatchObject({ before: -1, 'second page on general': 1, 'second page closed': 0, 'room open': 0, 'all closed, back': 1, 'back on the room': 0 })
      expect(committed.length).toBeGreaterThan(0)
      expect(committed.every(Boolean)).toBe(true)

      // Both of the member's first pages heard the first note live; the third, opened later, only what came after.
      const [first, second, third] = memberPages as [Page, Page, Page]
      const heard = (p: Page): string[] => p.events().flatMap((e) => (e.type === 'message' && e.message.conversationId === ROOM ? [e.message.text] : []))
      expect(heard(first)).toEqual(['first note', 'second note'])
      expect(heard(second)).toEqual(['first note'])
      expect(heard(third)).toEqual([])

      // Even a malformed first call must release the held events on this line.
      const malformed = await openPage(server, memberKey, undefined, true)
      await expect(malformed.call('snapshot', [])).rejects.toThrow()
      const page = await ownerPage.call<{ messages: { id: string; text: string }[] }>('olderMessages', { conversationId: ROOM, before: Date.now() + 1 })
      const note = page.messages.find((m) => m.text === 'first note')!
      expect(await ownerPage.call('threadMessages', { rootId: note.id })).toContainEqual(expect.objectContaining({ id: note.id }))
      expect(await ownerPage.call('searchMessages', { conversationId: ROOM, q: 'first note' })).toContainEqual(expect.objectContaining({ messageId: note.id }))

      // The bridge's first answer is the opening. What commits before the page asks for it
      // is in it or follows it, never lost and never before it.
      const fresh = await openPage(server, memberKey, undefined, true)
      await ownerPage.call('sendMessage', { conversationId: ROOM, text: 'between the line and the opening' })
      await new Promise((r) => setTimeout(r, 150))
      const opening = await fresh.call<Snapshot>('snapshot', {})
      expect(fresh.wires[0]).toMatchObject({ id: 1 })
      const inOpening = opening.messages.some((m) => m.text === 'between the line and the opening')
      await waitFor('the note in the opening or after it', () => inOpening || fresh.events().some((e) => e.type === 'message' && e.message.text === 'between the line and the opening'))
      await waitFor('delivery after a malformed opening', () => malformed.events().some((e) => e.type === 'message' && e.message.text === 'between the line and the opening'), 3000)
      await malformed.close()
      await fresh.close()

      // A page of the member's, open, hears the owner live; the owner takes the member out and the page hears that.
      const member = await openPage(server, memberKey)
      // Another, connected before the removal, that asks for its opening only after it: nothing of the room.
      const pending = await openPage(server, memberKey, undefined, true)
      await ownerPage.call('sendMessage', { conversationId: ROOM, text: 'live note' })
      await waitFor('the live note', () => member.events().some((e) => e.type === 'message' && e.message.text === 'live note'))
      await new Promise((r) => setTimeout(r, 175))
      const before = RevocationLog.open(registries, alpha.identity).read().length
      await ownerPage.call('setChannelPeople', { id: ROOM, people: [] })
      await waitFor('the removal', () => member.events().some((e) => e.type === 'conversation_removed' && e.id === ROOM))
      expect(RevocationLog.open(registries, alpha.identity).read()).toHaveLength(before + 1)
      const late = await pending.call<Snapshot>('snapshot', {})
      expect(late.conversations.map((c) => c.id)).not.toContain(ROOM)
      expect(late.messages.filter((m) => m.conversationId === ROOM)).toEqual([])
      await waitFor('the removal on the late page', () => pending.events().some((e) => e.type === 'conversation_removed' && e.id === ROOM))
      expect(JSON.stringify(pending.wires)).not.toContain('live note')
      expect(pending.wires[0]).toMatchObject({ id: 1 })
      await pending.close()
      await expect(member.call('sendMessage', { conversationId: ROOM, text: 'still here?' })).rejects.toThrow(/./)
      expect((await member.call<Snapshot>('snapshot', {})).conversations.map((c) => c.id)).not.toContain(ROOM)
      await ownerPage.call('sendMessage', { conversationId: ROOM, text: 'after the member left' })
      await waitFor('the owner hears it', () => ownerPage.events().some((e) => e.type === 'message' && e.message.text === 'after the member left'))
      expect(member.events().some((e) => e.type === 'message' && e.message.text === 'after the member left')).toBe(false)

      // Someone else's stream opens nothing; another site's page gets nothing; a body past the limit is refused.
      const headers = (key: string): Record<string, string> => ({ cookie: `tucano=${key}`, origin: origin(server), 'content-type': 'application/json' })
      const rpc = (key: string, c: string, body: string, more: Record<string, string> = {}): Promise<Response> => fetch(`${origin(server)}/rpc?c=${encodeURIComponent(c)}`, { method: 'POST', headers: { ...headers(key), ...more }, body })
      expect((await rpc(memberKey, ownerPage.id, JSON.stringify({ id: 1, method: 'snapshot', params: {} }))).status).toBe(410)
      expect((await fetch(`${origin(server)}/viewing?c=${ownerPage.id}`, { method: 'POST', headers: headers(memberKey), body: '{"conversationId":null}' })).status).toBe(410)
      expect((await rpc(ownerKey, ownerPage.id, '{}', { origin: 'https://elsewhere.example' })).status).toBe(403)
      expect((await fetch(`${origin(server)}/events`, { headers: { ...headers(ownerKey), origin: 'https://elsewhere.example' } })).status).toBe(403)
      expect((await rpc(ownerKey, ownerPage.id, 'not json')).status).toBe(400)
      // Past RPC_MAX_BODY (8 MB of text and the base64 of a message's files, src/server/postgres-chat.ts).
      expect((await rpc(ownerKey, ownerPage.id, JSON.stringify({ id: 9, method: 'sendMessage', params: { conversationId: ROOM, text: 'x'.repeat(23 * 1024 * 1024) } }))).status).toBe(413)
      expect((await fetch(`${origin(server)}/viewing?c=${ownerPage.id}`, { method: 'POST', headers: headers(ownerKey), body: 'x'.repeat(8 * 1024) })).status).toBe(413)
      // Signed out, nothing.
      expect((await fetch(`${origin(server)}/events`)).status).toBe(401)

      // The database down: a page hears that it could not answer, never the database's own words.
      await stopServer(alpha)
      try {
        const error = await ownerPage.call('snapshot', {}).then(
          () => '',
          (e: Error) => e.message
        )
        expect(error).not.toBe('')
        expect(error).not.toMatch(/ECONN|SELECT|postgres|password|chat_app|127\.0\.0\.1|revocation/i)
      } finally {
        await startServer(alpha)
      }
      await expect(server.exited).resolves.toBe(1)
      const recovered = await listening(dir, settingsOf(alpha, { TUCANO_REVOCATIONS: registries }))
      const reconnected = await openPage(recovered, ownerKey)
      expect((await reconnected.call<Snapshot>('snapshot', {})).you).toBe(FIXTURE.owner)
      await reconnected.close()
      await recovered.stop()
      expect(sqliteFiles(dir)).toEqual([])
      await waitFor('both old streams to end', () => member.ended() && ownerPage.ended())
    }, 600_000)
  })

  it('keeps matching ids separate and enforces channel and account removal across web restarts', async () => {
    const beta = loadProof(root)[1]!
    const otherReader = randomUUID()
    await admin(beta).query("INSERT INTO people (id, name, role, created_at) VALUES ($1, 'Clara Example', 'member', $2)", [otherReader, AT])
    const site = async (db: ProofInstallation) => {
      const dir = dataDir(db.secrets.serverKey)
      const boot = () => listening(dir, settingsOf(db, { TUCANO_REVOCATIONS: registries, TUCANO_LOCALE: 'en' }))
      return { boot, key: await keyFor(db, FIXTURE.owner) }
    }
    const a = await site(alpha)
    const b = await site(beta)
    const memberKey = await keyFor(beta, FIXTURE.member)
    const readerKey = await keyFor(beta, otherReader)
    const signedOut = async (server: Started, key: string): Promise<void> => {
      for (const path of ['/session', '/events']) {
        const result = await fetch(origin(server) + path, { headers: { cookie: `tucano=${key}` } })
        await result.body?.cancel()
        expect(result.status, path).toBe(401)
      }
    }
    const foreignPage = async (server: Started, key: string, foreign: Page): Promise<void> => {
      const headers = { cookie: `tucano=${key}`, origin: origin(server), 'content-type': 'application/json' }
      for (const [path, body] of [['rpc', { id: 9, method: 'snapshot', params: {} }], ['viewing', { conversationId: ROOM }]] as const) {
        const r = await fetch(`${origin(server)}/${path}?c=${foreign.id}`, { method: 'POST', headers, body: JSON.stringify(body) })
        expect(r.status, path).toBe(410)
      }
    }
    const q = 'privateboard'
    for (const round of ['initial', 'restart']) {
      const left = await a.boot()
      const right = await b.boot()
      const alphaOwner = await openPage(left, a.key)
      const owner = await openPage(right, b.key)
      for (const [page, name] of [[alphaOwner, 'alpha'], [owner, 'beta']] as const) {
        const snap = await page.call<Snapshot>('snapshot')
        expect(snap.you).toBe(FIXTURE.owner)
        expect(snap.conversations.find((c) => c.id === ROOM)?.name).toBe(`${name}-board`)
      }
      await signedOut(left, b.key)
      await signedOut(right, a.key)
      await foreignPage(left, a.key, owner)
      await foreignPage(right, b.key, alphaOwner)
      if (round === 'initial') await owner.call('setChannelPeople', { id: ROOM, people: [FIXTURE.member, otherReader] })
      const reader = await openPage(right, readerKey)
      const reconnect = round === 'restart'
      const member = [await openPage(right, memberKey, undefined, reconnect), await openPage(right, memberKey, undefined, reconnect)]
      if (reconnect) {
        for (const page of member) {
          const first = await page.call<Snapshot>('snapshot', {})
          expect(first.conversations.some((c) => c.id === ROOM)).toBe(false)
          expect(first.messages.some((m) => m.conversationId === ROOM)).toBe(false)
        }
      }
      if (round === 'initial') {
        await owner.call('sendMessage', { conversationId: ROOM, text: q })
        for (const page of member) {
          await waitFor('the note before removal', () => page.events().some((e) => e.type === 'message' && e.message.text === q))
          expect(await page.call('searchMessages', { q })).toHaveLength(1)
        }
        await owner.call('setChannelPeople', { id: ROOM, people: [otherReader] })
        for (const page of member) await waitFor('channel removal', () => page.events().some((e) => e.type === 'conversation_removed' && e.id === ROOM))
      }
      // Include events released alongside the first snapshot after reconnecting.
      const before = member.map((p) => reconnect ? 0 : p.events().findIndex((e) => e.type === 'conversation_removed' && e.id === ROOM) + 1)
      const text = `${q} ${round}`
      await owner.call('sendMessage', { conversationId: ROOM, text })
      await waitFor('the remaining reader', () => reader.events().some((e) => e.type === 'message' && e.message.text === text))
      for (const [index, page] of member.entries()) {
        const denied = /belongs to someone else/
        await expect(page.call('olderMessages', { conversationId: ROOM, before: Date.now() + 1 })).rejects.toThrow(denied)
        await expect(page.call('threadMessages', { rootId: FIXTURE.secret })).rejects.toThrow(denied)
        await expect(page.call('sendMessage', { conversationId: ROOM, text: 'not a member' })).rejects.toThrow(denied)
        await expect(page.call('markRead', { conversationId: ROOM })).rejects.toThrow(denied)
        expect(await page.call('searchMessages', { conversationId: ROOM, q })).toEqual([])
        expect(await page.call('searchMessages', { q })).toEqual([])
        const snap = await page.call<Snapshot>('snapshot')
        expect(snap.conversations.some((c) => c.id === ROOM)).toBe(false)
        expect(snap.messages.some((m) => m.conversationId === ROOM)).toBe(false)
        expect(page.events().slice(before[index])).toEqual([])
      }
      expect(await alphaOwner.call('searchMessages', { q })).toEqual([])
      expect(JSON.stringify(alphaOwner.events())).not.toContain(q)
      if (round === 'restart') {
        await owner.call('removePerson', { id: FIXTURE.member })
        await waitFor('both event streams to end', () => member.every((p) => p.ended()))
        await signedOut(right, memberKey)
      } else await Promise.all(member.map((p) => p.close()))
      await Promise.all([alphaOwner.close(), owner.close(), reader.close()])
      await Promise.all([left.stop(), right.stop()])
    }
    const again = await b.boot()
    await signedOut(again, memberKey)
    const reader = await openPage(again, readerKey)
    expect(await reader.call('searchMessages', { conversationId: ROOM, q })).toHaveLength(3)
    await reader.close()
    await again.stop()
  }, 300_000)
})
