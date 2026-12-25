// Suspending an account on PostgreSQL (docs/postgres-suspension.md): every way in closes at once, open pages included,
// nothing under way finishes with access, what is the person's stays, and only a new link opens the account again.
// The server's own pages, sign-in and pairing door over HTTP; only the service that answers for agents is fake.
// Runs only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { createServer, type IncomingMessage, request, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { hashSecret } from '../src/core/people-rules'
import { lockAdministration, PostgresAdministration, shareAdministration } from '../src/core/postgres/administration'
import { PostgresAgents } from '../src/core/postgres/agents'
import { PostgresChannels } from '../src/core/postgres/channels'
import { deviceIdOf } from '../src/core/postgres/devices'
import { ChannelSummaries } from '../src/core/postgres/channel-summaries'
import { DmSummaries } from '../src/core/postgres/dm-summaries'
import { DocumentQuestions } from '../src/core/postgres/document-questions'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { type HttpAnswer, openAiService } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { PostgresRoutines } from '../src/core/postgres/routines'
import { answerRpc, answerServer } from '../src/core/postgres/server-messages'
import { PostgresSkills } from '../src/core/postgres/skills'
import { PostgresTasks } from '../src/core/postgres/tasks'
import { PostgresTeams } from '../src/core/postgres/teams'
import { ThreadSummaries } from '../src/core/postgres/thread-summaries'
import { PostgresWiki } from '../src/core/postgres/wiki'
import { PostgresWikiChanges } from '../src/core/postgres/wiki-changes'
import { PostgresWikiCuration } from '../src/core/postgres/wiki-curation'
import { PostgresWikiSources } from '../src/core/postgres/wiki-sources'
import { Doors, signIn } from '../src/server/guard'
import { PairCodes } from '../src/server/pair-codes'
import { pairPost, type PairDoor } from '../src/server/pair-http'
import { serveChannels } from '../src/server/postgres-channels'
import { PostgresChatPages } from '../src/server/postgres-chat'
import { servePeople } from '../src/server/postgres-people'
import { serveTasks } from '../src/server/postgres-tasks'
import { serveTeamHistory } from '../src/server/postgres-team-history'
import { AdministrationRefusal, type Permission } from '../src/shared/administration'
import type { DocFolder } from '../src/shared/docs'
import type { PeopleAndRoles } from '../src/shared/people-view'
import type { CoreEvent, Snapshot } from '../src/shared/rpc'
import { TUCANO_SCHEME } from '../src/shared/identity'
import { type PairingLink, pairingLink } from '../src/shared/servers'
import type { ActivityEntry, PersonAccess } from '../src/shared/types'
import { openPage, type Page, waitFor } from './helpers/postgres-page'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner } = FIXTURE
const picked = (agents: string[] = [], channels: string[] = []): PersonAccess => ({ mode: 'picked', sectors: [], agents, channels })
const none = { add: [], remove: [] }
const b64 = (text: string): string => Buffer.from(text).toString('base64')
const refused = (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'done', (error: unknown) => (error instanceof AdministrationRefusal ? error.code : Promise.reject(error as Error)))
const fails = (p: Promise<unknown>): Promise<boolean> => p.then(() => false, () => true)

const editedBy = (people: string[]) => ({ people: Object.fromEntries(people.map((id) => [id, 'edit' as const])), agents: {} })
const arrival = (name: string) => ({ name: `${name}.txt`, data: b64(name), consent: true })

const said = (text: string): HttpAnswer => ({ status: 200, json: async () => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }) })
const calls = (name: string, args: unknown): HttpAnswer => ({
  status: 200,
  json: async () => ({ status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name, arguments: JSON.stringify(args), status: 'completed' }] })
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('suspended accounts on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool // the migration credentials, for looking from outside the application
  const stops: (() => Promise<void>)[] = []
  let n = 0

  const server = async () => {
    const pool = await startInstallation(alpha)
    let respond: () => HttpAnswer | Promise<HttpAnswer> = () => said('Noted.')
    let asked = 0
    let signal: AbortSignal | null | undefined
    const service = openAiService({ TUCANO_OPENAI_API_KEY: 'sk-test-not-a-real-key-0000' }, async (_url, init) => {
      asked++
      signal = init.signal
      return respond()
    })!
    const people = new PostgresPeople(pool)
    const pages = new PostgresChatPages(pool, revocationsOf(alpha), { installation: { name: 'Pomar' }, log: () => undefined, agents: { service } })
    const codes = new PairCodes(join(mkdtempSync(join(tmpdir(), 'pg-suspend-codes-')), 'pair-codes.json'))
    let base = ''
    const pairing = (person: string, minutes?: number, by?: string): PairingLink => {
      const { code, expiresAt } = codes.make(person, minutes, by)
      return { code, link: pairingLink({ origin: base, code }), phone: pairingLink({ origin: base, code }, TUCANO_SCHEME), browser: `${base}/?code=${code}`, expiresAt }
    }
    serveChannels(pages, pool)
    servePeople(pages, pool, pairing)
    serveTeamHistory(pages, pool)
    serveTasks(pages, pool)
    await pages.start()
    const doors = new Doors()
    const door: PairDoor = {
      base: '/', codes, doors,
      mint: async (person, label, madeAt, by) => {
        const answer = await answerServer(people, { type: 'device-key', person, label, madeAt, by })
        return answer?.type === 'device-key-result' ? answer.data.key : undefined
      },
      owner: () => 'Ana', nameOf: () => undefined
    }
    const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
      const url = new URL(req.url ?? '/', base)
      if (url.pathname === '/pair') return pairPost(door, req, res, '10.0.0.1')
      const cookie = /tucano=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
      const auth = await signIn({
        cookie, doors, ip: `10.0.0.${1 + (n % 200)}`,
        lookup: async (key) => {
          const answer = await answerServer(people, { type: 'auth', key })
          return answer?.type === 'auth-result' ? answer : undefined
        }
      })
      if (auth.status !== 'person') return void res.writeHead(auth.status === 'blocked' ? 429 : 401).end()
      if (hold) {
        held += 1
        await hold
      }
      pages.handle(req, res, url, auth.person, deviceIdOf(cookie))
    }
    // Set: requests wait here, already signed in, as one that raced a suspension does.
    let hold: Promise<void> | undefined
    let held = 0
    const http = createServer((req, res) => void serve(req, res).catch(() => res.writeHead(500).end()))
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`
    const opened: Page[] = []
    stops.push(async () => {
      for (const page of opened) page.close()
      await pages.stop()
      http.closeAllConnections()
      await new Promise((resolve) => http.close(resolve))
      await pool.end()
    })
    const keyOf = async (id: string): Promise<string> => (await people.deviceKey(id, 'test', Date.now(), Date.now()))!.key
    return {
      pool, people, pages, service, chat: pages.chat, replies: pages.replies, pairing, keyOf,
      admin: new PostgresAdministration(pool), teams: new PostgresTeams(pool), agents: new PostgresAgents(pool, pages.chat), channels: new PostgresChannels(pool, pages.chat),
      docs: new PostgresDocuments(pool), routines: new PostgresRoutines(pool), tasks: new PostgresTasks(pool),
      asked: () => asked,
      aborted: () => signal?.aborted === true,
      answering: (next: typeof respond) => void (respond = next),
      holding: (until?: Promise<void>) => void (hold = until),
      held: () => held,
      enter: async (key: string): Promise<Page> => {
        const page = await openPage(base, { cookie: `tucano=${key}` })
        opened.push(page)
        return page
      },
      get: async (key: string, path: string): Promise<number> => (await fetch(base + path, { headers: { cookie: `tucano=${key}`, origin: base } })).status,
      rpc: async (key: string, page: string, method: string, params: unknown): Promise<number> =>
        (await fetch(`${base}/rpc?c=${encodeURIComponent(page)}`, { method: 'POST', headers: { cookie: `tucano=${key}`, origin: base, 'content-type': 'application/json' }, body: JSON.stringify({ id: 1, method, params }) })).status,
      // A call whose body stops after its first bytes: the server has the request and waits for the rest.
      halfway: async (key: string, path: string, payload: unknown): Promise<() => Promise<number>> => {
        const text = JSON.stringify(payload)
        const url = new URL(path, base)
        const req = request({ host: url.hostname, port: url.port, path: url.pathname + url.search, method: 'POST', headers: { cookie: `tucano=${key}`, origin: base, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) } })
        const status = new Promise<number>((resolve, reject) => {
          req.on('response', (res) => { res.resume(); resolve(res.statusCode!) })
          req.on('error', reject)
        })
        status.catch(() => undefined)
        const arrived = new Promise<void>((resolve) => http.once('request', () => resolve()))
        req.write(text.slice(0, 20))
        await arrived
        await new Promise((r) => setTimeout(r, 200))
        return () => {
          req.end(text.slice(20))
          return status
        }
      },
      pair: async (code: string): Promise<string | undefined> => {
        const r = await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Telefone', platform: 'ios' }) })
        return r.status === 200 ? ((await r.json()) as { key: string }).key : undefined
      },
      settle: async () => {
        await pages.replies.idle()
        await pages.chat.idle()
      }
    }
  }
  type Server = Awaited<ReturnType<typeof server>>

  const newcomer = async (s: Server, access: PersonAccess | null = picked(), role: 'member' | 'admin' = 'member'): Promise<string> => {
    const { code } = await s.admin.createInvite(owner, { role, ...(access ? { access } : {}) })
    const out = await s.people.join(code, `Colega ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const agent = async (s: Server, name: string): Promise<string> => (await s.agents.create(owner, { name: `${name} ${++n}`, handle: `${name.toLowerCase()}-${n}` })).id
  const channel = (s: Server, name: string, agentIds: string[] = []): Promise<string> => s.channels.createChannel({ id: owner }, { name: `${name}-${++n}`, agentIds })
  const team = async (s: Server, name: string, gives: { agents?: string[]; channels?: string[] }, people: string[]): Promise<string> => {
    const { team: made } = await s.teams.createTeam(owner, { name: `${name} ${++n}` })
    await s.teams.setGrants(owner, made.id, { agents: { add: gives.agents ?? [], remove: [] }, channels: { add: gives.channels ?? [], remove: [] } })
    await s.teams.setPeople(owner, made.id, { add: people, remove: [] })
    return made.id
  }
  const sendFile = async (s: Server, who: string, conversationId: string, text: string, name: string): Promise<{ id: string }> => {
    await answerRpc(s.chat, { id: who }, 'sendMessage', { conversationId, text, files: [{ name, data: b64(text) }] })
    return one('SELECT id FROM messages WHERE conversation_id = $1 ORDER BY seq DESC LIMIT 1', [conversationId])
  }
  const role = async (s: Server, permissions: Permission[]): Promise<string> => (await s.admin.createRole(owner, { name: `Papel ${++n}`, permissions })).role.id
  const row = async (id: string) => (await sql.query('SELECT name, role, access, active, suspended_at IS NOT NULL AS suspended FROM people WHERE id = $1', [id])).rows[0]
  const one = async (text: string, values: unknown[]) => (await sql.query(text, values)).rows[0]
  // Two statements of one transaction with another between them: `work` runs while it holds what it took.
  const during = async (first: (c: PoolClient) => Promise<unknown>, work: () => Promise<void>): Promise<void> => {
    const c = await sql.connect()
    try {
      await c.query('BEGIN')
      await first(c)
      await work()
      await c.query('COMMIT')
    } finally {
      c.release()
    }
  }
  const isNamed = async (s: Server, viewer: string, id: string): Promise<boolean> => {
    const { former } = await s.chat.snapshot({ id: viewer })
    return former.some((p) => p.id === id)
  }
  // A team folder these people may change, and everyone may read with `everyone`.
  const folderFor = async (s: Server, people: string[], everyone?: 'view'): Promise<DocFolder> => {
    n += 1
    const { value } = await s.docs.saveFolder(owner, { parentId: null, name: `Pasta ${n}`, rule: '', access: { ...editedBy(people), everyone } })
    return value
  }
  const stillWaiting = async (p: Promise<unknown>, ms = 300): Promise<boolean> => (await Promise.race([p.then(() => 'ended', () => 'ended'), new Promise((r) => setTimeout(() => r('waiting'), ms))])) === 'waiting'

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(mkdtempSync(join(tmpdir(), 'pg-suspension-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterEach(async () => {
    for (const stop of stops.splice(0)) await stop()
  })

  afterAll(async () => {
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  // Someone with one of everything: what a suspension must close, and what it must keep.
  const equipped = async (s: Server) => {
    const bot = await agent(s, 'Redator')
    const [direct, shared] = [await channel(s, 'direto', [bot]), await channel(s, 'equipe')]
    const bia = await newcomer(s, picked([], [direct]))
    const recruiter = await role(s, ['invite_members'])
    await s.admin.setPersonRoles(owner, bia, [recruiter])
    const sales = await team(s, 'Vendas', { agents: [bot], channels: [shared] }, [bia])
    const dm = await s.agents.openDm(bia, bot)
    const sent = await sendFile(s, bia, direct, 'Proposta da Turmalina', 'proposta.txt')
    await s.settle()
    const attachment = (await one('SELECT id FROM message_attachments WHERE message_id = $1', [sent.id])).id as string
    const folder = (await s.docs.saveFolder(owner, { parentId: null, name: `Tabelas ${++n}`, rule: '', access: { people: {}, everyone: 'view', agents: {} } })).value
    const doc = await s.docs.add(owner, { folderId: folder.id, name: 'tabela.txt', data: b64('tabela') })
    const task = await s.tasks.save(bia, { title: 'Enviar proposta' })
    await s.routines.save(bia, { name: 'Resumo', prompt: 'Resuma', agentId: bot, conversationId: direct, schedule: { days: [1], time: '09:00', times: ['09:00'] }, enabled: true })
    return { bot, direct, shared, bia, recruiter, sales, dm: dm.id, sent, paths: [`/artifact/${attachment}/proposta.txt`, `/doc/${doc.id}/tabela.txt`], task }
  }

  it('closes every way in at once, stops what was under way, and keeps everything that is theirs', async () => {
    const s = await server()
    const b = await equipped(s)
    // Any admin limits invites to those with full access: seeing everything, she may invite.
    await s.admin.setPersonAccess(owner, b.bia, { mode: 'all', sectors: [], agents: [], channels: [] })
    const invite = await s.admin.createInvite(b.bia, { role: 'member' })
    await s.admin.setPersonAccess(owner, b.bia, picked([], [b.direct]))
    const open = await s.admin.createInvite(owner, { role: 'member' })
    const [key, other] = [await s.keyOf(b.bia), await s.keyOf(b.bia)]
    const [first, second, mine] = [await s.enter(key), await s.enter(other), await s.enter(await s.keyOf(owner))]
    const code = s.pairing(b.bia).code
    for (const path of b.paths) expect(await s.get(key, path), path).toBe(200)

    // One approval and one question waiting for her, and one reply being written.
    s.answering(() => calls('create_channel', { name: `plano-${n}` }))
    await s.chat.sendMessage({ id: b.bia }, { conversationId: b.dm, text: 'Abra um canal' })
    await s.settle()
    const proposal = (await s.replies.replies(b.bia, b.dm)).find((r) => r.proposal)!.proposal!
    const asker = await agent(s, 'Curioso')
    await s.admin.setPersonAccess(owner, b.bia, picked([asker], [b.direct]))
    const asking = await s.agents.openDm(b.bia, asker)
    s.answering(() => calls('ask_question', { question: 'Qual mês?', choices: ['Maio', 'Junho'] }))
    await s.chat.sendMessage({ id: b.bia }, { conversationId: asking.id, text: 'Faça o relatório' })
    await s.settle()
    expect((await one('SELECT status FROM agent_questions WHERE conversation_id = $1', [asking.id]))?.status).toBe('open')
    const busy = await agent(s, 'Lento')
    await s.admin.setPersonAccess(owner, b.bia, picked([busy, asker], [b.direct]))
    const slow = await s.agents.openDm(b.bia, busy)
    const before = s.asked()
    let finish!: (a: HttpAnswer) => void
    s.answering(() => new Promise<HttpAnswer>((resolve) => void (finish = resolve)))
    await s.chat.sendMessage({ id: b.bia }, { conversationId: slow.id, text: 'Escreva algo' })
    await waitFor('the call to the service', () => s.asked() === before + 1)
    // Changing her selection reopened her pages, so these are the ones open now.
    for (const page of [first, second]) page.close()
    const pages = [await s.enter(key), await s.enter(other)]
    const kept = { row: await row(b.bia), teams: (await s.teams.teams(owner)).find((t) => t.id === b.sales)!.people }

    await mine.call('suspendPerson', { id: b.bia })
    await waitFor('both of her pages to close', () => pages.every((p) => p.ended()))
    await waitFor('the call to the service to stop', () => s.aborted())
    finish(said('Texto que não pode sair'))
    await s.settle()

    // Sessions, device keys, the event line, calls, pictures of files and documents, pairing codes and invites.
    for (const k of [key, other]) {
      expect(await s.people.authenticate(k)).toBeUndefined()
      expect(await s.people.removedKey(k)).toBe(true)
      expect(await s.get(k, '/events')).toBe(401)
      expect(await s.rpc(k, pages[0]!.id, 'sendMessage', { conversationId: b.direct, text: 'De uma aba antiga' })).toBe(401)
      for (const path of b.paths) expect(await s.get(k, path), path).toBe(401)
    }
    expect((await one('SELECT count(*)::int AS n FROM person_keys WHERE person_id = $1', [b.bia])).n).toBe(0)
    expect(await s.pair(code)).toBeUndefined()
    expect(await s.people.deviceKey(b.bia, 'novo', Date.now(), Date.now())).toBeUndefined()
    expect(await s.people.join(invite.code, 'Entrou tarde')).toHaveProperty('error')
    expect(await s.people.join(open.code, `Entrou ${++n}`)).not.toHaveProperty('error')
    // A key that some other path left behind opens nothing either.
    const left = `p_${'b'.repeat(43)}`
    await sql.query("INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, 'sobra', 1)", [hashSecret(left), b.bia])
    expect(await s.people.authenticate(left)).toBeUndefined()
    expect(await s.get(left, '/events')).toBe(401)
    // The core refuses her by itself, whoever calls it.
    expect(await s.people.person(b.bia)).toBeUndefined()
    expect(await s.admin.access(b.bia)).toBeUndefined()
    for (const [what, call] of Object.entries({
      snapshot: () => s.chat.snapshot({ id: b.bia }),
      send: () => s.chat.sendMessage({ id: b.bia }, { conversationId: b.direct, text: 'oi' }),
      older: () => s.chat.olderMessages({ id: b.bia }, { conversationId: b.direct, before: Date.now() }),
      search: async () => { if (!(await s.chat.searchMessages({ id: b.bia }, { q: 'Turmalina' })).length) throw new Error('nothing') },
      attachment: async () => { if (!(await s.chat.attachmentFile({ id: b.bia }, b.paths[0]!.split('/')[2]!))) throw new Error('nothing') },
      document: async () => { if (!(await s.docs.file(b.bia, b.paths[1]!.split('/')[2]!))) throw new Error('nothing') },
      tree: () => s.docs.tree(b.bia),
      tasks: () => s.tasks.list(b.bia),
      routines: () => s.routines.list(b.bia),
      dm: () => s.agents.openDm(b.bia, b.bot),
      channel: () => s.channels.createChannel({ id: b.bia }, { name: `tarde-${++n}` }),
      teams: () => s.teams.teams(b.bia),
      name: () => s.admin.renameSelf(b.bia, { name: 'Outra' })
    })) expect(await fails(call()), what).toBe(true)

    // What was under way ended without a word of it anywhere.
    expect((await sql.query("SELECT 1 FROM messages WHERE text LIKE 'Texto que%'")).rowCount).toBe(0)
    expect((await sql.query("SELECT 1 FROM agent_replies WHERE requested_by = $1 AND status IN ('pending', 'running')", [b.bia])).rowCount).toBe(0)
    expect((await one('SELECT status FROM agent_replies WHERE conversation_id = $1', [slow.id])).status).toBe('cancelled')
    expect((await one('SELECT status FROM tool_approvals WHERE id = $1', [proposal.id])).status).toBe('expired')
    expect((await one('SELECT status FROM agent_questions WHERE conversation_id = $1', [asking.id])).status).toBe('expired')
    expect(await one('SELECT enabled, next_at FROM routines WHERE owner = $1', [b.bia])).toEqual({ enabled: false, next_at: null })

    // Everything of hers stays.
    expect(await row(b.bia)).toEqual({ ...kept.row, active: false, suspended: true })
    expect((await sql.query('SELECT person_id FROM team_people WHERE team_id = $1', [b.sales])).rows).toEqual(kept.teams.map((p) => ({ person_id: p.id })))
    expect((await sql.query('SELECT role_id FROM person_roles WHERE person_id = $1', [b.bia])).rows).toEqual([{ role_id: b.recruiter }])
    expect((await one('SELECT title FROM tasks WHERE id = $1', [b.task.id])).title).toBe('Enviar proposta')
    expect((await sql.query('SELECT 1 FROM conversations WHERE id = $1', [b.dm])).rowCount).toBe(1)

    // Nobody can pick her, and her old messages still say who wrote them.
    const now = await mine.call<Snapshot>('snapshot', {})
    expect(now.people.map((p) => p.id)).not.toContain(b.bia)
    expect(now.former).toContainEqual({ id: b.bia, name: kept.row.name })
    expect(now.messages.find((m) => m.id === b.sent.id)?.author).toMatchObject({ kind: 'person', id: b.bia })
    const view = await mine.call<PeopleAndRoles>('peopleAndRoles')
    expect(view.people.map((p) => p.id)).not.toContain(b.bia)
    expect(view.suspended).toContainEqual(expect.objectContaining({ id: b.bia, role: 'member', roles: [b.recruiter] }))
    const elsewhere = await team(s, 'Outra', {}, [])
    expect(await refused(s.teams.setPeople(owner, elsewhere, { add: [b.bia], remove: [] }))).toBe('not-found')
    // Left out, as an unknown person is.
    const closed = await s.channels.createChannel({ id: owner }, { name: `com-ela-${++n}`, people: [b.bia] })
    await s.chat.setChannelPeople({ id: owner }, { id: closed, people: [owner, b.bia] })
    expect((await sql.query('SELECT person_id FROM conversation_people WHERE conversation_id = $1', [closed])).rows).toEqual([{ person_id: owner }])
    expect(await fails(s.channels.openPair({ id: owner }, { personId: b.bia }))).toBe(true)
    // A member reads who wrote, and not that anyone is suspended.
    const reader = await s.enter(await s.keyOf(await newcomer(s, null)))
    expect(await reader.call<PeopleAndRoles>('peopleAndRoles')).not.toHaveProperty('suspended')
  }, 120_000)

  it('opens again only with a new link, with the access of now and the routines paused', async () => {
    const s = await server()
    const b = await equipped(s)
    const mine = await s.enter(await s.keyOf(owner))
    const key = await s.keyOf(b.bia)
    const old = s.pairing(b.bia).code
    await mine.call('suspendPerson', { id: b.bia })
    // Meanwhile: the team goes from her, another one gains something for the people already in it, and a role changes.
    const news = await channel(s, 'novidade')
    await s.teams.setGrants(owner, b.sales, { agents: none, channels: { add: [news], remove: [b.shared] } })
    await s.admin.updateRole(owner, b.recruiter, { permissions: ['manage_agents'] })
    const kept = s.pairing(b.bia).code

    const link = await mine.call<PairingLink>('reactivatePerson', { id: b.bia })
    expect(link.expiresAt - Date.now()).toBeGreaterThan(23 * 3_600_000)
    expect(link.browser).toContain(link.code)
    for (const code of [old, kept]) expect(await s.pair(code)).toBeUndefined()
    expect(await s.people.authenticate(key)).toBeUndefined()
    expect(await s.get(key, '/events')).toBe(401)

    const fresh = (await s.pair(link.code))!
    expect(await s.pair(link.code)).toBeUndefined()
    const page = await s.enter(fresh)
    const opening = await page.call<Snapshot>('snapshot', {})
    expect(opening.you).toBe(b.bia)
    const rooms = opening.conversations.map((c) => c.id)
    expect(rooms).toEqual(expect.arrayContaining([b.direct, news, b.dm]))
    expect(rooms).not.toContain(b.shared)
    expect((await s.admin.access(b.bia))?.permissions).toContain('manage_agents')
    expect((await s.admin.access(b.bia))?.permissions).not.toContain('invite_members')
    for (const path of b.paths) expect(await s.get(fresh, path), path).toBe(200)
    expect(await one('SELECT enabled FROM routines WHERE owner = $1', [b.bia])).toEqual({ enabled: false })
    await page.call('sendMessage', { conversationId: b.direct, text: 'Voltei' })
    // In the lists again, for everyone who was already looking.
    await waitFor('the owner’s page to hear of it', () => mine.events().some((e) => e.type === 'people' && e.people.some((p) => p.id === b.bia) && !e.former?.some((p) => p.id === b.bia)))

    const seen = (await mine.call<ActivityEntry[]>('activity', { kind: 'person' })).filter((e) => e.target === b.bia).map(({ kind, personId, detail }) => ({ kind, personId, detail }))
    expect(seen.filter((e) => /suspended|reactivated/.test(e.kind))).toEqual([
      { kind: 'person.reactivated', personId: owner, detail: undefined },
      { kind: 'person.suspended', personId: owner, detail: undefined }
    ])
  }, 90_000)

  it('lets nothing that began before finish after with access', async () => {
    const s = await server()
    const [room, bia] = [await channel(s, 'corrida'), await newcomer(s, null)]
    // A send in progress, holding what every send takes, finishes first: the suspension waits for it.
    await during(shareAdministration, async () => {
      const suspension = s.admin.suspendPerson(owner, bia)
      expect(await stillWaiting(suspension)).toBe(true)
      void suspension.catch(() => undefined)
    })
    await waitFor('the suspension', async () => (await row(bia)).suspended)
    expect(await fails(s.chat.sendMessage({ id: bia }, { conversationId: room, text: 'depois' }))).toBe(true)
    await s.admin.reactivatePerson(owner, bia)

    for (let round = 0; round < 8; round++) {
      let gone = false
      const suspension = s.admin.suspendPerson(owner, bia).then(() => void (gone = true))
      const sends = Array.from({ length: 6 }, async (_, i) => {
        await new Promise((r) => setTimeout(r, i))
        const late = gone
        return !(await fails(s.chat.sendMessage({ id: bia }, { conversationId: room, text: `rodada ${round} ${i}` }))) && late
      })
      const devices = Array.from({ length: 4 }, () => s.people.deviceKey(bia, 'corrida', Date.now(), Date.now()))
      await suspension
      expect(await Promise.all(sends)).not.toContain(true)
      // A device paired just before the suspension committed lost its key with the others.
      for (const device of await Promise.all(devices)) if (device) expect(await s.people.authenticate(device.key)).toBeUndefined()
      expect((await one('SELECT count(*)::int AS n FROM person_keys WHERE person_id = $1', [bia])).n).toBe(0)
      await s.admin.reactivatePerson(owner, bia)
    }

    // Pairing a device holds her row, and the suspension takes the key it wrote.
    const key = `p_${'a'.repeat(43)}`
    await during(async (c) => {
      await c.query('SELECT 1 FROM people WHERE id = $1 FOR SHARE', [bia])
      await c.query("INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, 'corrida', 1)", [key, bia])
    }, async () => {
      const suspension = s.admin.suspendPerson(owner, bia)
      expect(await stillWaiting(suspension)).toBe(true)
      void suspension.catch(() => undefined)
    })
    await waitFor('the suspension', async () => (await row(bia)).suspended)
    expect((await sql.query('SELECT 1 FROM person_keys WHERE hash = $1', [key])).rowCount).toBe(0)
    await s.admin.reactivatePerson(owner, bia)

    // Requests signed in before the suspension and served after it, even once the account is open again.
    const sent = await sendFile(s, bia, room, 'arquivo', 'a.txt')
    const file = `/artifact/${(await one('SELECT id FROM message_attachments WHERE message_id = $1', [sent.id])).id}/a.txt`
    for (const again of [false, true]) {
      const old = await s.keyOf(bia)
      const page = await s.enter(old)
      let release!: () => void
      s.holding(new Promise<void>((resolve) => void (release = resolve)))
      const before = s.held()
      const late = [s.get(old, file), s.get(old, '/events'), s.rpc(old, page.id, 'sendMessage', { conversationId: room, text: 'atrasada' })]
      await waitFor('the three requests to be signed in', () => s.held() === before + late.length)
      const owner_ = await s.keyOf(owner)
      s.holding()
      const boss = await s.enter(owner_)
      await boss.call('suspendPerson', { id: bia })
      if (again) await boss.call('reactivatePerson', { id: bia })
      release()
      expect(await Promise.all(late), again ? 'after the reactivation' : 'after the suspension').toEqual([401, 401, 401])
      if (!again) await boss.call('reactivatePerson', { id: bia })
    }
    expect((await sql.query("SELECT 1 FROM messages WHERE text = 'atrasada'")).rowCount).toBe(0)
  }, 120_000)

  it('refuses a call whose body was still arriving when the account was suspended, even once it is open again', async () => {
    const s = await server()
    const [room, bia] = [await channel(s, 'metade'), await newcomer(s, null)]
    const boss = await s.enter(await s.keyOf(owner))
    for (const again of [false, true]) {
      const key = await s.keyOf(bia)
      const page = await s.enter(key)
      const c = encodeURIComponent(page.id)
      const send = await s.halfway(key, `/rpc?c=${c}`, { id: 7, method: 'sendMessage', params: { conversationId: room, text: 'pela metade' } })
      const look = await s.halfway(key, `/viewing?c=${c}`, { conversationId: room, filler: 'x'.repeat(40) })
      await boss.call('suspendPerson', { id: bia })
      if (again) await boss.call('reactivatePerson', { id: bia })
      expect([await send(), await look()], again ? 'after the reactivation' : 'after the suspension').toEqual([401, 401])
      if (!again) await boss.call('reactivatePerson', { id: bia })
    }
    await s.settle()
    expect((await sql.query("SELECT 1 FROM messages WHERE text = 'pela metade'")).rowCount).toBe(0)
  }, 60_000)

  it('keeps nothing the AI service answers to a request from before the suspension, even once the account is open again', async () => {
    const s = await server()
    const bot = await agent(s, 'Demorado')
    const bia = await newcomer(s, null, 'admin')
    const room = await s.channels.createChannel({ id: bia }, { name: `longo-${++n}`, agentIds: [bot] })
    const dm = (await s.agents.openDm(bia, bot)).id
    const root = await sendFile(s, bia, room, 'Fechamos com a Turmalina', 'a.txt')
    await s.chat.sendMessage({ id: bia }, { conversationId: dm, text: 'Lembre disto' })
    await s.settle()
    const wiki = new PostgresWikiSources(s.pool)
    const note = await wiki.addNote(bia, { title: `Nota ${++n}`, text: 'A Turmalina assinou.' })
    const docs = new PostgresDocuments(s.pool, { service: s.service })
    const folder = (await docs.saveFolder(owner, { parentId: null, name: `Contratos ${++n}`, rule: '', access: { people: {}, everyone: 'view', agents: {} } })).value
    await docs.add(owner, { folderId: folder.id, name: 'contrato.txt', data: b64('contrato da turmalina') })
    const routine = await s.routines.save(bia, { name: 'Resumo', prompt: 'Resuma', agentId: bot, conversationId: room, schedule: { days: [1], time: '09:00', times: ['09:00'] }, enabled: true })
    const late = 'Texto atrasado'
    const work: Record<string, { ask: () => Promise<unknown>; answer?: string; kept: string; refused?: false }> = {
      'channel summary': { ask: () => new ChannelSummaries(s.pool, s.service).generate(bia, room, null), kept: `SELECT 1 FROM channel_summaries WHERE body LIKE '${late}%'` },
      'DM summary': { ask: () => new DmSummaries(s.pool, s.chat, s.service).generate(bia, dm), kept: `SELECT 1 FROM conversations WHERE summary LIKE '${late}%'` },
      'thread summary': { ask: () => new ThreadSummaries(s.pool, s.service).summarize(bia, root.id), kept: `SELECT 1 FROM messages WHERE thread_summary LIKE '${late}%'` },
      'wiki entry': { ask: () => new PostgresWikiCuration(s.pool, s.service).generate(bia, note.id), kept: 'SELECT 1 FROM wiki_changes' },
      'answer from documents': { ask: () => new DocumentQuestions(s.pool, s.service).ask(bia, { q: 'contrato turmalina', consent: true }), answer: JSON.stringify({ achou: true, resposta: `${late} [1]` }), kept: 'SELECT 1 WHERE false' },
      'suggestion for a file': {
        ask: () => docs.arrive(bia, { name: `chegou-${++n}.txt`, data: b64('aluguel'), consent: true }),
        answer: JSON.stringify({ resumo: late, nome: null, pasta: null, datas: [] }), kept: `SELECT 1 FROM document_arrivals WHERE note LIKE '${late}%'`
      },
      'agent reply': { ask: async () => { await s.chat.sendMessage({ id: bia }, { conversationId: dm, text: 'E agora?' }); await s.settle() }, kept: `SELECT 1 FROM messages WHERE text LIKE '${late}%'`, refused: false },
      routine: { ask: async () => { await s.chat.runRoutine({ id: bia }, routine.id); await s.settle() }, kept: `SELECT 1 FROM messages WHERE text LIKE '${late}%'`, refused: false }
    }
    const wrong: string[] = []
    for (const [what, { ask, answer = late, kept, refused: refuses = true }] of Object.entries(work)) {
      let finish!: (a: HttpAnswer) => void
      s.answering(() => new Promise<HttpAnswer>((resolve) => void (finish = resolve)))
      const before = s.asked()
      const asking = fails(ask())
      await waitFor(`the service to be asked for the ${what}`, () => s.asked() === before + 1)
      await s.admin.suspendPerson(owner, bia)
      await s.admin.reactivatePerson(owner, bia)
      s.answering(() => said('Noted.'))
      finish(said(answer))
      if ((await asking) !== refuses) wrong.push(`${what} answered`)
      if ((await sql.query(kept)).rowCount) wrong.push(`${what} kept`)
    }
    expect(wrong).toEqual([])
  }, 120_000)

  it('asks the AI service nothing about a file that arrived before the suspension, even once the account is open again', async () => {
    const s = await server()
    const bia = await newcomer(s, null, 'admin')
    const suspended = async (): Promise<void> => {
      await s.admin.suspendPerson(owner, bia)
      await s.admin.reactivatePerson(owner, bia)
    }
    // Once the file is kept, and before what goes of it is read.
    const docs = new PostgresDocuments(s.pool, { service: s.service })
    const keep: unknown = Reflect.get(docs, 'addFile')
    if (typeof keep !== 'function') {
      throw new TypeError('addFile no longer keeps an arrival')
    }
    Object.defineProperty(docs, 'addFile', { value: async (...given: unknown[]) => {
      const doc: unknown = await Reflect.apply(keep, docs, given)
      await suspended()
      return doc
    } })
    const before = s.asked()
    await expect(fails(docs.arrive(bia, arrival('primeiro')))).resolves.toBeTruthy()
    expect(s.asked()).toBe(before)
    // And while it waits for its turn at a service that asks once more before it goes (ReplyRequest.still).
    const may: (boolean | undefined)[] = []
    const waiting = new PostgresDocuments(s.pool, { service: {
      model: 'fake',
      reply: async ({ still }) => {
        may.push(await still?.())
        await suspended()
        may.push(await still?.())
        return { ok: false, reason: 'unavailable' }
      }
    } })
    await waiting.arrive(bia, arrival('segundo'))
    expect(may).toStrictEqual([true, false])
  }, 60_000)

  it('keeps no file or link still being read when the account was suspended, even once it is open again', async () => {
    const s = await server()
    const bia = await newcomer(s, null, 'admin')
    let reads = 0
    let release!: () => void
    const slow = async (): Promise<string> => {
      const wait = new Promise<void>((resolve) => void (release = resolve))
      reads++
      await wait
      return 'Texto atrasado'
    }
    const pdf = (text: string): string => b64(`%PDF-1.4 ${text}`)
    const docs = new PostgresDocuments(s.pool, { extract: slow })
    const wiki = new PostgresWikiSources(s.pool, { extract: slow, readLink: async () => ({ title: 'Pagina', text: await slow() }) })
    const folder = (await docs.saveFolder(owner, { parentId: null, name: `Plantas ${++n}`, rule: '', access: { people: {}, everyone: 'view', agents: {} } })).value
    const adding = docs.add(owner, { folderId: folder.id, name: 'planta.pdf', data: pdf('um') })
    await waitFor('the first read', () => reads === 1)
    release()
    const doc = await adding
    const count = async (): Promise<unknown> => one('SELECT (SELECT count(*) FROM documents) AS files, (SELECT max(version) FROM documents WHERE id = $1) AS version, (SELECT count(*) FROM wiki_sources) AS sources', [doc.id])
    const before = await count()
    const work: Record<string, () => Promise<unknown>> = {
      'a file': () => docs.add(bia, { folderId: folder.id, name: 'outra.pdf', data: pdf('dois') }),
      'a version': () => docs.addVersion(bia, { id: doc.id, expectedVersion: 1, folderId: folder.id, name: 'planta.pdf', data: pdf('tres') }),
      'a wiki file': () => wiki.addFile(bia, { name: 'nota.pdf', data: pdf('quatro') }),
      'a wiki link': () => wiki.addLink(bia, { url: 'https://example.com/obra' })
    }
    const answered: string[] = []
    for (const [what, ask] of Object.entries(work)) {
      const seen = reads
      const asking = fails(ask())
      await waitFor(`${what} to be read`, () => reads === seen + 1)
      await s.admin.suspendPerson(owner, bia)
      await s.admin.reactivatePerson(owner, bia)
      release()
      if (!(await asking)) answered.push(what)
    }
    expect(answered).toEqual([])
    expect(await count()).toEqual(before)
  }, 60_000)

  it('gives no file whose read was still going when the account was suspended', async () => {
    const s = await server()
    const [room, bia] = [await channel(s, 'leitura'), await newcomer(s, null)]
    const key = await s.keyOf(bia)
    const boss = await s.enter(await s.keyOf(owner))
    const sent = await sendFile(s, bia, room, 'arquivo', 'a.txt')
    const path = `/artifact/${(await one('SELECT id FROM message_attachments WHERE message_id = $1', [sent.id])).id}/a.txt`
    const read = s.chat.attachmentFile.bind(s.chat)
    let reading = false
    let release!: () => void
    const wait = new Promise<void>((resolve) => void (release = resolve))
    s.chat.attachmentFile = async (...args: Parameters<typeof read>) => {
      const file = await read(...args)
      reading = true
      await wait
      return file
    }
    const answer = s.get(key, path)
    await waitFor('the read', () => reading)
    await boss.call('suspendPerson', { id: bia })
    release()
    expect(await answer).toBe(401)
  }, 60_000)

  it('gives no document whose read was still going when the account was suspended', async () => {
    const s = await server()
    const b = await equipped(s)
    const key = await s.keyOf(b.bia)
    const boss = await s.enter(await s.keyOf(owner))
    const read = PostgresDocuments.prototype.file
    let reading = false
    let release!: () => void
    const wait = new Promise<void>((resolve) => void (release = resolve))
    const spy = vi.spyOn(PostgresDocuments.prototype, 'file').mockImplementation(async function (this: PostgresDocuments, ...args) {
      const file = await read.apply(this, args)
      reading = true
      await wait
      return file
    })
    try {
      const answer = s.get(key, b.paths[1]!)
      await waitFor('the read', () => reading)
      await boss.call('suspendPerson', { id: b.bia })
      release()
      expect(await answer).toBe(401)
    } finally {
      release()
      spy.mockRestore()
    }
  }, 60_000)

  it('ends the invites the person made, and reactivating brings none back', async () => {
    const s = await server()
    const bia = await newcomer(s, null)
    await s.admin.setPersonRoles(owner, bia, [await role(s, ['invite_members'])])
    const invite = await s.admin.createInvite(bia, { role: 'member' })
    const { invitesRevoked } = await s.admin.suspendPerson(owner, bia)
    expect(invitesRevoked).toHaveLength(1)
    await s.admin.reactivatePerson(owner, bia)
    expect((await s.admin.access(bia))?.permissions).toContain('invite_members')
    expect(await s.people.join(invite.code, 'Entrou tarde')).toHaveProperty('error')
  }, 60_000)

  it('is for whoever may remove that person, never oneself or the owner; only the owner and admins open it again', async () => {
    const s = await server()
    const [admin, other] = [await newcomer(s, null, 'admin'), await newcomer(s, null, 'admin')]
    const [ana, boss, builder, plain] = [await newcomer(s), await newcomer(s), await newcomer(s), await newcomer(s)]
    await s.admin.setPersonRoles(owner, boss, [await role(s, ['manage_members'])])
    await s.admin.setPersonRoles(owner, builder, [await role(s, ['manage_roles'])])
    const suspend = (by: string, id: string) => refused(s.admin.suspendPerson(by, id))
    const reactivate = (by: string, id: string) => refused(s.admin.reactivatePerson(by, id))
    // Opening an account hands over a link that signs in as that person: more than managing members gives.
    expect(await suspend(boss, ana)).toBe('done')
    for (const by of [boss, builder, plain]) expect(await reactivate(by, ana), by).toBe('not-allowed')
    const bossPage = await s.enter(await s.keyOf(boss))
    await expect(bossPage.call('reactivatePerson', { id: ana })).rejects.toThrow()
    expect((await row(ana)).suspended).toBe(true)
    expect(await reactivate(admin, ana)).toBe('done')

    // Every pair answers as a removal of the same person by the same actor would.
    for (const by of [owner, admin, boss, builder, plain, ana]) for (const id of [owner, admin, other, boss, builder, ana, 'missing']) {
      const now = await suspend(by, id)
      if (now === 'done') await s.admin.reactivatePerson(owner, id)
      const removal = await one("SELECT $1::text = $2::text AS self, (SELECT role FROM people WHERE id = $1) AS by, (SELECT role FROM people WHERE id = $2) AS target", [by, id])
      const may = !removal.self && !!removal.target && removal.target !== 'owner' && (removal.by === 'owner' || ([admin, boss].includes(by) && removal.target === 'member' && ![boss, builder].includes(id)))
      expect(now === 'done', `${by === owner ? 'owner' : by} suspends ${id}: ${now}`).toBe(may)
    }
    expect(await suspend(owner, owner)).not.toBe('done')
    expect(await suspend(admin, admin)).not.toBe('done')
    expect(await suspend(admin, other)).toBe('owner-only')
    expect(await suspend(plain, ana)).toBe('not-allowed')

    // A suspended admin is still the owner's alone to reactivate or remove.
    expect(await suspend(owner, other)).toBe('done')
    expect(await reactivate(admin, other)).toBe('owner-only')
    expect(await refused(s.admin.removePerson(admin, other))).toBe('owner-only')
    expect(await suspend(owner, other)).toBe('changed')
    // Suspended, they can do nothing, their own account included.
    expect(await reactivate(other, other)).toBe('not-allowed')
    expect(await suspend(other, ana)).toBe('not-allowed')
    expect(await reactivate(owner, other)).toBe('done')
    expect(await reactivate(owner, other)).toBe('changed')
    expect(await reactivate(owner, 'missing')).toBe('not-found')
    // The database itself refuses a suspended owner.
    await expect(sql.query('UPDATE people SET suspended_at = 1 WHERE id = $1', [owner])).rejects.toMatchObject({ code: '23514' })
    // Removing someone suspended ends the account as any removal does.
    await suspend(admin, ana)
    expect(await refused(s.admin.removePerson(admin, ana))).toBe('done')
    expect(await one('SELECT removed_at IS NOT NULL AS removed, suspended_at FROM people WHERE id = $1', [ana])).toEqual({ removed: true, suspended_at: null })
    expect(await reactivate(owner, ana)).toBe('not-found')
  }, 120_000)

  it('gives a link that stops working once whoever made it may no longer reactivate that person', async () => {
    const s = await server()
    const mine = await s.enter(await s.keyOf(owner))
    // Someone suspended, and the link an admin was given for them.
    const offered = async (): Promise<{ admin: string; id: string; code: string }> => {
      const [admin, id] = [await newcomer(s, null, 'admin'), await newcomer(s, null)]
      const page = await s.enter(await s.keyOf(admin))
      await page.call('suspendPerson', { id })
      return { admin, id, code: (await page.call<PairingLink>('reactivatePerson', { id })).code }
    }
    const good = await offered()
    expect(await s.pair(good.code)).toBeDefined()
    const changes: Record<string, (o: { admin: string; id: string }) => Promise<unknown>> = {
      suspended: (o) => mine.call('suspendPerson', { id: o.admin }),
      'suspended and reactivated': async (o) => { await mine.call('suspendPerson', { id: o.admin }); await mine.call('reactivatePerson', { id: o.admin }) },
      removed: (o) => mine.call('removePerson', { id: o.admin }),
      'no longer an admin': (o) => mine.call('setRole', { id: o.admin, role: 'member' }),
      'an admin over whom only the owner decides': (o) => mine.call('setRole', { id: o.id, role: 'admin' })
    }
    for (const [what, change] of Object.entries(changes)) {
      const o = await offered()
      await change(o)
      expect(await s.pair(o.code), what).toBeUndefined()
      expect((await one('SELECT count(*)::int AS n FROM person_keys WHERE person_id = $1', [o.id])).n, what).toBe(0)
    }
    // Decided in the transaction that writes the key: it waits for a demotion under way and then refuses.
    const o = await offered()
    let entering!: Promise<string | undefined>
    await during(async (c) => {
      await lockAdministration(c)
      await c.query("UPDATE people SET role = 'member' WHERE id = $1", [o.admin])
    }, async () => {
      entering = s.pair(o.code)
      expect(await stillWaiting(entering)).toBe(true)
    })
    expect(await entering).toBeUndefined()
  }, 120_000)

  it('leaves no older key or code behind when it opens an account again', async () => {
    const s = await server()
    const bia = await newcomer(s, null)
    await s.admin.suspendPerson(owner, bia)
    // A key some other path left behind while the account was suspended.
    const left = `p_${'c'.repeat(43)}`
    await sql.query("INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, 'sobra', 1)", [hashSecret(left), bia])
    // And a code made while the reactivation waits for its turn.
    let code = ''
    let open!: Promise<unknown>
    await during(shareAdministration, async () => {
      open = s.admin.reactivatePerson(owner, bia)
      expect(await stillWaiting(open)).toBe(true)
      code = s.pairing(bia).code
      await new Promise((resolve) => setTimeout(resolve, 20))
    })
    await open
    expect(await s.people.authenticate(left)).toBeUndefined()
    expect(await s.people.removedKey(left)).toBe(true)
    expect(await s.get(left, '/events')).toBe(401)
    expect(await s.pair(code)).toBeUndefined()
    expect(await s.pair(s.pairing(bia).code)).toBeDefined()
  }, 60_000)

  it('lets the last active person out of a closed channel, which waits for whoever is suspended', async () => {
    const s = await server()
    const [bia, caio] = [await newcomer(s, null), await newcomer(s, null)]
    const kept = await s.channels.createChannel({ id: bia }, { name: `espera-${++n}`, people: [bia, caio] })
    const own = await s.channels.createChannel({ id: caio }, { name: `guardado-${++n}`, people: [bia, caio] })
    await s.chat.sendMessage({ id: caio }, { conversationId: kept, text: 'Até logo' })
    await s.admin.suspendPerson(owner, bia)
    const page = await s.enter(await s.keyOf(caio))
    await page.call('snapshot', {})
    // Not the keeper: out for good, and the channel stays open for her.
    await page.call('leaveChannel', { id: kept })
    expect(await one('SELECT archived, created_by FROM conversations WHERE id = $1', [kept])).toEqual({ archived: false, created_by: bia })
    expect((await sql.query('SELECT person_id FROM conversation_people WHERE conversation_id = $1', [kept])).rows).toEqual([{ person_id: bia }])
    expect((await s.chat.snapshot({ id: caio })).conversations.map((c) => c.id)).not.toContain(kept)
    // The keeper, with nobody active to hand it to: set aside, as before, and still theirs to bring back.
    await page.call('leaveChannel', { id: own })
    expect((await one('SELECT archived FROM conversations WHERE id = $1', [own])).archived).toBe(true)
    expect((await s.chat.snapshot({ id: caio })).conversations.map((c) => c.id)).toContain(own)
    expect((await sql.query("SELECT text FROM messages WHERE conversation_id = ANY($1) AND author_kind = 'system'", [[kept, own]])).rows).toEqual([])
    await s.admin.reactivatePerson(owner, bia)
    const seen = await s.chat.snapshot({ id: bia })
    expect(seen.conversations.find((c) => c.id === kept)).toMatchObject({ people: [expect.objectContaining({ id: bia })] })
    expect(seen.messages.map((m) => m.text)).toContain('Até logo')
  }, 60_000)

  it('names who no longer has access only where they appear, without saying why', async () => {
    const s = await server()
    const [away, left, quiet, reader] = [await newcomer(s, null), await newcomer(s, null), await newcomer(s, null), await newcomer(s, null)]
    const open = await channel(s, 'aberto')
    const closed = await s.channels.createChannel({ id: owner }, { name: `fechado-${++n}`, people: [owner, quiet] })
    for (const id of [away, left]) await s.chat.sendMessage({ id }, { conversationId: open, text: 'Estive aqui' })
    await s.chat.sendMessage({ id: quiet }, { conversationId: closed, text: 'Só para nós' })
    const page = await s.enter(await s.keyOf(reader))
    const boss = await s.enter(await s.keyOf(owner))
    await page.call('snapshot', {})
    const named = (list: { id: string }[] | undefined): string[] => (list ?? []).map((p) => p.id).filter((id) => [away, left, quiet].includes(id)).sort()
    const told = (events: CoreEvent[]): string[] | undefined => events.flatMap((e) => (e.type === 'people' ? [named(e.former)] : [])).at(-1)
    await boss.call('suspendPerson', { id: away })
    await boss.call('removePerson', { id: left })
    await boss.call('suspendPerson', { id: quiet })
    await waitFor('the open page to hear their names', () => told(page.events())?.length === 2)
    expect(told(page.events())).toEqual([away, left].sort())
    const now = await page.call<Snapshot>('snapshot', {})
    expect(named(now.former)).toEqual([away, left].sort())
    for (const p of now.former!) expect(Object.keys(p).sort()).toEqual(['id', 'name'])
    expect(named((await boss.call<Snapshot>('snapshot', {})).former)).toEqual([away, left, quiet].sort())
    // Let into the closed channel, the reader reads what was said there, and by whom.
    await boss.call('setChannelPeople', { id: closed, people: [owner, reader] })
    await waitFor('the reader to hear the name', () => told(page.events())?.length === 3)
  }, 60_000)

  it('names them in a pair, the wiki and the files each reader has, and in a search', async () => {
    const s = await server()
    const [away, left, reader, other] = [await newcomer(s, null), await newcomer(s, null), await newcomer(s, null), await newcomer(s, null)]
    const gone = [away, left]
    const named = async (id: string): Promise<string[]> => (await s.chat.snapshot({ id })).former.map((p) => p.id).filter((p) => gone.includes(p)).sort()
    const lose = async (): Promise<void> => {
      await s.admin.suspendPerson(owner, away)
      await s.admin.removePerson(owner, left)
    }
    const share = async (level: 'view' | 'edit', people: string[]) =>
      (await s.docs.saveFolder(owner, { parentId: null, name: `Obras ${++n}`, rule: '', access: { people: Object.fromEntries(people.map((id) => [id, level])), agents: {} } })).value
    const folder = await share('edit', [away, left, reader])
    for (const id of gone) await s.docs.add(id, { folderId: folder.id, name: `planta-${++n}.txt`, data: b64(`planta ${n}`) })
    const pairs = []
    for (const id of gone) pairs.push(await s.channels.openPair({ id: other }, { personId: id }))
    const open = await channel(s, 'obra')
    for (const id of gone) await s.chat.sendMessage({ id }, { conversationId: open, text: `Alvenaria ${++n}` }, Date.now())
    const stored = async (): Promise<number> => (await sql.query('SELECT 1 FROM document_folder_access WHERE folder_id = $1 AND person_id = $2', [folder.id, away])).rowCount!
    await sql.query('DELETE FROM messages WHERE conversation_id = $1', [open])
    await lose()

    // The folder's files name them to whoever sees it, and the pairs to the other person in each.
    expect(await named(reader)).toEqual([...gone].sort())
    expect(await named(other)).toEqual([...gone].sort())
    expect(await named(await newcomer(s, null))).toEqual([])
    // A member is not shown a grant that says someone suspended is still here, and saving the folder keeps it.
    const shown = (await s.docs.tree(reader)).folders.find((f) => f.id === folder.id)!
    expect(Object.keys(shown.access!.people)).toEqual([reader])
    await s.docs.saveFolder(reader, { id: folder.id, parentId: null, name: `${folder.name} 2`, rule: '', access: shown.access })
    expect(await stored()).toBe(1)
    const whole = (await s.docs.tree(owner)).folders.find((f) => f.id === folder.id)!
    expect(Object.keys(whole.access!.people).sort()).toEqual([away, reader].sort())
  }, 90_000)

  it('names them in the wiki and in what a search finds', async () => {
    const s = await server()
    const [away, left, reader] = [await newcomer(s, null), await newcomer(s, null), await newcomer(s, null)]
    const open = await channel(s, 'busca')
    const wiki = new PostgresWiki(s.pool)
    for (const id of [away, left]) {
      await wiki.save(id, { title: `Pagina ${++n}`, body: 'Como fazemos' })
      await s.chat.sendMessage({ id }, { conversationId: open, text: 'Rejunte cinza' })
    }
    const names = (await sql.query<{ name: string }>('SELECT name FROM people WHERE id = ANY($1)', [[away, left]])).rows.map((p) => p.name).sort()
    await s.admin.suspendPerson(owner, away)
    await s.admin.removePerson(owner, left)
    // Both hits say who wrote, the same way.
    expect((await s.chat.searchMessages({ id: reader }, { q: 'rejunte' })).map((h) => h.author).sort()).toEqual(names)
    await sql.query('DELETE FROM messages WHERE conversation_id = $1', [open])
    expect((await s.chat.snapshot({ id: reader })).former.map((p) => p.name).filter((name) => names.includes(name)).sort()).toEqual(names)
  }, 60_000)

  it('names who wrote before the history limit only to the owner, who reads that far', async () => {
    const s = await server()
    const [away, admin, reader] = [await newcomer(s, null), await newcomer(s, null, 'admin'), await newcomer(s, null)]
    const open = await channel(s, 'antigo')
    await s.chat.sendMessage({ id: away }, { conversationId: open, text: 'Antes de todos' })
    await s.admin.suspendPerson(owner, away)
    const written = async (at: string): Promise<boolean[]> => {
      await sql.query(`UPDATE messages SET at = (SELECT min(created_at) FROM invites) ${at} WHERE conversation_id = $1`, [open])
      return await Promise.all([owner, admin, reader].map(async (id) => await isNamed(s, id, away)))
    }
    await expect(written('- 1')).resolves.toStrictEqual([true, false, false])
    await expect(written('+ 0')).resolves.toStrictEqual([true, true, true])
  }, 60_000)

  it('names who is in the private history of a file only to whoever that history is of', async () => {
    const s = await server()
    const [away, reader, other] = [await newcomer(s, null), await newcomer(s, null), await newcomer(s, null)]
    const folder = await folderFor(s, [], 'view')
    const doc = await s.docs.add(owner, { folderId: folder.id, name: 'planta.txt', data: b64('planta') })
    await sql.query("INSERT INTO document_events (document_id, at, action, detail, by_person, private_to) VALUES ($1, 1, 'renamed', 'planta.txt', $2, $3)", [doc.id, away, reader])
    await s.admin.suspendPerson(owner, away)
    const named = async (): Promise<boolean[]> => await Promise.all([reader, other, owner].map(async (id) => await isNamed(s, id, away)))
    await expect(named()).resolves.toStrictEqual([true, false, false])
    await sql.query('UPDATE document_events SET private_to = NULL WHERE by_person = $1', [away])
    await expect(named()).resolves.toStrictEqual([true, true, true])
  }, 60_000)

  it('names who proposed to the wiki, decided there or changed a skill only to the owner and admins', async () => {
    const s = await server()
    const [proposed, decided, skilled] = [await newcomer(s, null, 'admin'), await newcomer(s, null, 'admin'), await newcomer(s, null, 'admin')]
    const [admin, reader] = [await newcomer(s, null, 'admin'), await newcomer(s, null)]
    const wiki = new PostgresWikiChanges(s.pool)
    const change = await wiki.propose(proposed, { ops: [{ op: 'create', page: 'Só uma proposta', text: 'Como fazemos' }] })
    await wiki.refuseChange(decided, change.id)
    const skills = new PostgresSkills(s.pool)
    const recipe = { name: 'receita-da-suspensao', description: 'Como responder', body: 'Responda curto.', agents: [] }
    const skill = await skills.save(skilled, recipe)
    await skills.save(skilled, { ...recipe, id: skill.id, body: 'Responda longo.' }, skill.updatedAt)
    const gone = [proposed, decided, skilled]
    await Promise.all(gone.map(async (id) => await s.admin.suspendPerson(owner, id)))
    const named = async (viewer: string): Promise<boolean[]> => await Promise.all(gone.map(async (id) => await isNamed(s, viewer, id)))
    await expect(named(reader)).resolves.toStrictEqual([false, false, false])
    await expect(named(admin)).resolves.toStrictEqual([true, true, true])
  }, 60_000)

  it('names who no longer has access to an open page once a folder is shared with it', async () => {
    const s = await server()
    const [left, reader] = [await newcomer(s, null), await newcomer(s, null)]
    const boss = await s.enter(await s.keyOf(owner))
    const folder = await folderFor(s, [left])
    await s.docs.add(left, { folderId: folder.id, name: 'cofre.txt', data: b64('cofre') })
    await s.admin.removePerson(owner, left)
    const page = await s.enter(await s.keyOf(reader))
    await expect(isNamed(s, reader, left)).resolves.toBeFalsy()
    await boss.call('docFolderSave', { id: folder.id, parentId: null, name: folder.name, rule: '', access: { people: {}, everyone: 'view', agents: {} } })
    await waitFor('the open page to hear their name', () => page.events().some((e) => e.type === 'people' && (e.former ?? []).some((p) => p.id === left)))
  }, 60_000)

  it('says the same of a folder that names someone suspended as of one that names someone removed', async () => {
    const s = await server()
    const [away, left, reader, active] = [await newcomer(s, null), await newcomer(s, null), await newcomer(s, null), await newcomer(s, null)]
    const [named, unnamed] = [await folderFor(s, [away, left, reader]), await folderFor(s, [reader])]
    const audience = async (): Promise<(string | undefined)[]> => {
      const { folders } = await s.docs.tree(reader)
      return [named, unnamed].map(({ id }) => folders.find((f) => f.id === id)?.audience)
    }
    const whole = await audience()
    await s.admin.suspendPerson(owner, away)
    const without = await audience()
    expect(without.filter((digest, i) => digest === undefined || digest === whole[i])).toStrictEqual([])
    // What was offered while they were out reaches one more person once they are back.
    const doc = await s.docs.arrive(reader, { name: 'planta.txt', data: b64('planta') })
    const publish = async (digest: string | undefined): Promise<unknown> => await s.docs.move(reader, doc.id, named.id, undefined, Date.now(), { version: doc.version, audience: digest })
    await s.admin.reactivatePerson(owner, away)
    await expect(fails(publish(without[0]))).resolves.toBeTruthy()
    await expect(audience()).resolves.toStrictEqual(whole)
    await publish(whole[0])
    await s.admin.removePerson(owner, away)
    await expect(audience()).resolves.toStrictEqual(without)

    // Saving a folder with either of them in what the page sent: the same answer, and nothing kept of it.
    await s.admin.suspendPerson(owner, left)
    const save = async (by: string, folder: DocFolder, people: string[]): Promise<string[] | 'refused'> => {
      if (await fails(s.docs.saveFolder(by, { id: folder.id, parentId: null, name: folder.name, rule: `Para ${people.length}`, access: editedBy(people) }))) {
        return 'refused'
      }
      const { rows } = await sql.query<{ id: string }>('SELECT person_id AS id FROM document_folder_access WHERE folder_id = $1 ORDER BY person_id', [folder.id])
      return rows.map((g) => g.id)
    }
    await expect(save(reader, unnamed, [reader, away])).resolves.toStrictEqual([reader])
    await expect(save(reader, unnamed, [reader, left])).resolves.toStrictEqual([reader])
    await expect(save(reader, unnamed, [reader, active])).resolves.toBe('refused')
    // What the folder already gave them stays, whether the page sent it or not.
    const kept = [away, left, reader].toSorted()
    await expect(save(reader, named, [reader, left])).resolves.toStrictEqual(kept)
    await expect(save(reader, named, [reader])).resolves.toStrictEqual(kept)
    // Whoever shares folders sees them there, and still gives and takes.
    await expect(save(owner, unnamed, [reader, left])).resolves.toStrictEqual([left, reader].toSorted())
    await expect(save(owner, named, [reader])).resolves.toStrictEqual([reader])
  }, 90_000)

  it('tells the open pages when whoever goes had a routine on, however they go', async () => {
    const s = await server()
    const bot = await agent(s, 'Relator')
    const room = await channel(s, 'rotinas', [bot])
    const page = await s.enter(await s.keyOf(await newcomer(s, null)))
    const boss = await s.enter(await s.keyOf(owner))
    const heard = (): number => page.events().filter((e) => e.type === 'routines_changed').length
    // The one with nothing on goes first: had the pages been told of it too, there would be one more by the time they
    // hear who is still here without the other.
    const hears = async (how: string, go: (id: string) => Promise<unknown>): Promise<number> => {
      const before = heard()
      const [off, on] = [await newcomer(s, null), await newcomer(s, null)]
      const routine = { name: 'Resumo', prompt: 'Resuma', agentId: bot, conversationId: room, schedule: { days: [1], time: '09:00', times: ['09:00'] } }
      await s.routines.save(off, { ...routine, enabled: false })
      await s.routines.save(on, { ...routine, enabled: true })
      await go(off)
      const from = page.events().length
      await go(on)
      await waitFor(`the open page to hear of the routines of whoever was ${how}`, () => heard() > before && page.events().slice(from).some((e) => e.type === 'people' && !e.people.some((p) => p.id === on)))
      return heard() - before
    }
    await expect(hears('suspended', async (id) => await boss.call('suspendPerson', { id }))).resolves.toBe(1)
    await expect(hears('removed', async (id) => await boss.call('removePerson', { id }))).resolves.toBe(1)
    await expect(hears('gone on their own', async (id) => {
      const own = await s.enter(await s.keyOf(id))
      await own.call('leave')
    })).resolves.toBe(1)
  }, 60_000)

  it('keeps a closed channel and its keeper as they were, and gives nobody else the channel', async () => {
    const s = await server()
    const [bia, caio, davi] = [await newcomer(s, null), await newcomer(s, null), await newcomer(s, null)]
    const room = await s.channels.createChannel({ id: bia }, { name: `fechado-${++n}`, people: [bia, caio] })
    await s.admin.suspendPerson(owner, bia)
    expect((await one('SELECT created_by FROM conversations WHERE id = $1', [room])).created_by).toBe(bia)
    expect((await s.chat.snapshot({ id: owner })).conversations.map((c) => c.id)).not.toContain(room)
    expect((await s.chat.snapshot({ id: caio })).conversations.map((c) => c.id)).toContain(room)
    await s.chat.sendMessage({ id: caio }, { conversationId: room, text: 'Enquanto isso' })
    await s.chat.idle()
    // Someone who keeps another channel changes its people without dropping whoever is suspended.
    const mine = await s.channels.createChannel({ id: caio }, { name: `do-caio-${++n}`, people: [caio, davi] })
    await s.admin.suspendPerson(owner, davi)
    await s.chat.setChannelPeople({ id: caio }, { id: mine, people: [caio] })
    await s.admin.reactivatePerson(owner, bia)
    await s.admin.reactivatePerson(owner, davi)
    const seen = await s.chat.snapshot({ id: bia })
    expect(seen.conversations.find((c) => c.id === room)).toBeDefined()
    expect(seen.messages.map((m) => m.text)).toContain('Enquanto isso')
    expect((await s.chat.snapshot({ id: davi })).conversations.map((c) => c.id)).toContain(mine)
  }, 90_000)

  it('writes nothing when it fails halfway', async () => {
    const s = await server()
    const bia = await newcomer(s, null)
    const key = await s.keyOf(bia)
    await sql.query("ALTER TABLE activity ADD CONSTRAINT fail_suspension CHECK (kind NOT IN ('person.suspended', 'person.reactivated')) NOT VALID")
    try {
      await expect(s.admin.suspendPerson(owner, bia)).rejects.toMatchObject({ code: '23514' })
    } finally {
      await sql.query('ALTER TABLE activity DROP CONSTRAINT fail_suspension')
    }
    expect((await row(bia)).active).toBe(true)
    expect((await s.people.authenticate(key))?.id).toBe(bia)
  }, 60_000)
})
