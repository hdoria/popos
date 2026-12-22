// Teams of people on PostgreSQL (docs/postgres-teams.md): what they add to a member's selection wherever access is
// read, what leaving takes away, and who may change them. Real installations and the real queue; only the service
// that answers for agents is fake. Runs only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg, { type Pool } from 'pg'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { lockAdministration, PostgresAdministration } from '../src/core/postgres/administration'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresChannels } from '../src/core/postgres/channels'
import type { ChatDelivery } from '../src/core/postgres/chat'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { loadMigrations, migrate } from '../src/core/postgres/migrations'
import { type HttpAnswer, openAiService } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { PostgresRoutines } from '../src/core/postgres/routines'
import { PostgresTasks } from '../src/core/postgres/tasks'
import { PostgresTeams } from '../src/core/postgres/teams'
import { serveChannels } from '../src/server/postgres-channels'
import { PostgresChatPages } from '../src/server/postgres-chat'
import { servePeople } from '../src/server/postgres-people'
import { AdministrationRefusal } from '../src/shared/administration'
import type { Snapshot } from '../src/shared/rpc'
import type { TeamLosses, TeamView } from '../src/shared/teams'
import type { PersonAccess } from '../src/shared/types'
import { openPage, type Page, waitFor } from './helpers/postgres-page'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, scratchDatabase, startInstallation } from './helpers/postgres-proof'

const { owner } = FIXTURE
const picked = (agents: string[] = [], channels: string[] = []): PersonAccess => ({ mode: 'picked', sectors: [], agents, channels })
const none = { add: [], remove: [] }
const refused = (p: Promise<unknown>): Promise<string> =>
  p.then(() => 'done', (error: unknown) => (error instanceof AdministrationRefusal ? error.code : Promise.reject(error as Error)))

const said = (text: string): HttpAnswer => ({ status: 200, json: async () => ({ status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text }] }] }) })
const proposes = (name: string): HttpAnswer => ({
  status: 200,
  json: async () => ({ status: 'completed', output: [{ type: 'function_call', id: 'fc_1', call_id: 'call_1', name: 'create_channel', arguments: JSON.stringify({ name }), status: 'completed' }] })
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('teams of people on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let sql: Pool // the migration credentials, for looking from outside the application
  const pools: Pool[] = []
  const running: { stop: () => Promise<void> }[] = []

  const server = async (installation = alpha) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const heard: ChatDelivery[] = []
    let respond: () => HttpAnswer | Promise<HttpAnswer> = () => said('Noted.')
    let calls = 0
    const service = openAiService({ TUCANO_OPENAI_API_KEY: 'sk-test-not-a-real-key-0000' }, async () => {
      calls++
      return respond()
    })!
    const wired = agentChat(pool, { revocations: revocationsOf(installation), service, deliver: (out) => void heard.push(...out) })
    running.push(wired.replies)
    await wired.replies.start()
    const s = {
      ...wired, pool, heard,
      admin: new PostgresAdministration(pool), people: new PostgresPeople(pool), teams: new PostgresTeams(pool),
      channels: new PostgresChannels(pool, wired.chat), docs: new PostgresDocuments(pool), routines: new PostgresRoutines(pool), tasks: new PostgresTasks(pool),
      calls: () => calls,
      answering: (next: typeof respond) => void (respond = next),
      settle: async () => {
        await wired.replies.idle()
        await wired.chat.idle()
      }
    }
    return s
  }
  type Server = Awaited<ReturnType<typeof server>>

  let n = 0
  // Someone new, with nothing selected unless told otherwise.
  const newcomer = async (s: Server, access: PersonAccess | null = picked(), role: 'member' | 'admin' = 'member'): Promise<string> => {
    const { code } = await s.admin.createInvite(owner, { role, ...(access ? { access } : {}) })
    const out = await s.people.join(code, `Colega ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const agent = async (s: Server, name: string): Promise<string> => (await s.agents.create(owner, { name: `${name} ${++n}`, handle: `${name.toLowerCase()}-${n}` })).id
  const channel = (s: Server, name: string, agentIds: string[] = []): Promise<string> => s.channels.createChannel({ id: owner }, { name: `${name}-${++n}`, agentIds })
  const team = async (s: Server, name: string, gives: { agents?: string[]; channels?: string[] }, people: string[] = []): Promise<string> => {
    const { team: made } = await s.teams.createTeam(owner, { name: `${name} ${++n}` })
    await s.teams.setGrants(owner, made.id, { agents: { add: gives.agents ?? [], remove: [] }, channels: { add: gives.channels ?? [], remove: [] } })
    await s.teams.setPeople(owner, made.id, { add: people, remove: [] })
    return made.id
  }
  const opening = async (s: Server, id: string) => {
    const o = await s.chat.snapshot({ id })
    return { agents: o.agents.map((a) => a.id).sort(), conversations: o.conversations.map((c) => c.id).sort(), own: o.people.find((p) => p.id === id)?.access }
  }

  // The server's pages, over HTTP.
  const web = async () => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const people = new PostgresPeople(pool)
    const pages = new PostgresChatPages(pool, revocationsOf(alpha), { installation: { name: 'Pomar' }, log: () => undefined })
    servePeople(pages, pool)
    serveChannels(pages, pool)
    await pages.start()
    const http = createServer((req, res) => {
      const key = /tucano=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
      void people.authenticate(key).then((person) => (person ? pages.handle(req, res, new URL(req.url ?? '/', 'http://127.0.0.1'), person) : void res.writeHead(401).end()))
    })
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
    const opened: Page[] = []
    const enter = async (id: string): Promise<Page> => {
      const page = await openPage(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, { cookie: `tucano=${(await people.deviceKey(id, 'test'))!.key}` })
      opened.push(page)
      return page
    }
    const stop = async (): Promise<void> => {
      for (const page of opened) page.close()
      await pages.stop()
      http.closeAllConnections()
      await new Promise((resolve) => http.close(resolve))
    }
    return { pool, pages, enter, stop }
  }

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(mkdtempSync(join(tmpdir(), 'pg-teams-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterEach(async () => {
    for (const s of running.splice(0)) await s.stop()
    for (const pool of pools.splice(0)) await pool.end()
  })

  afterAll(async () => {
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('takes away with Vendas what only Vendas gave, and keeps what Operações gives too', async () => {
    const s = await server()
    const ana = await newcomer(s)
    const proposals = await agent(s, 'Propostas')
    const stock = await agent(s, 'Estoque')
    const general = await channel(s, 'geral', [proposals, stock])
    const deals = await channel(s, 'negocios')
    const vendas = await team(s, 'Vendas', { agents: [proposals], channels: [general, deals] }, [ana])
    const operacoes = await team(s, 'Operacoes', { agents: [stock], channels: [general] }, [ana])

    // What the teams give reaches each place that reads access.
    expect(await opening(s, ana)).toMatchObject({ agents: [proposals, stock].sort(), conversations: [general, deals].sort(), own: { mode: 'picked' } })
    expect((await opening(s, ana)).own?.channels.toSorted()).toEqual([general, deals].sort())
    const dm = await s.agents.openDm(ana, proposals)
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'Orçamento da Turmalina' })
    await s.chat.sendMessage({ id: owner }, { conversationId: deals, text: 'Turmalina fechou' })
    await s.settle()
    expect((await s.chat.searchMessages({ id: ana }, { q: 'Turmalina' })).map((h) => h.conversationId).sort()).toEqual([dm.id, deals].sort())
    const routine = { name: 'Resumo', prompt: 'Resuma os pedidos', agentId: proposals, conversationId: general, schedule: { days: [1], time: '09:00', times: ['09:00'] }, enabled: true }
    await s.routines.save(ana, routine)
    expect(await s.routines.list(ana)).toHaveLength(1)
    const task = await s.tasks.save(ana, { title: 'Enviar proposta', agentId: proposals })
    expect(task.agentId).toBe(proposals)
    const folder = (await s.docs.saveFolder(owner, { parentId: null, name: `Tabelas ${++n}`, rule: '', access: { people: {}, everyone: 'view', agents: { [proposals]: 'read' } } })).value
    const named = async (): Promise<string[]> => Object.keys((await s.docs.tree(ana)).folders.find((f) => f.id === folder.id)?.access?.agents ?? {})
    expect(await named()).toEqual([proposals])
    s.answering(() => proposes(`plano-${n}`))
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'Abra um canal para isso' })
    await s.settle()
    const proposal = (await s.replies.replies(ana, dm.id)).find((r) => r.proposal)!.proposal!
    s.answering(() => said('Noted.'))

    expect(await s.teams.effectiveAccess(owner, ana)).toEqual({
      personId: ana,
      agents: [
        { id: proposals, origins: [{ from: 'team', id: vendas, name: expect.stringContaining('Vendas') }] },
        { id: stock, origins: [{ from: 'team', id: operacoes, name: expect.stringContaining('Operacoes') }] }
      ],
      channels: [
        { id: general, origins: [expect.objectContaining({ id: operacoes }), expect.objectContaining({ id: vendas })] },
        { id: deals, origins: [expect.objectContaining({ id: vendas })] }
      ]
    })

    const left = await s.teams.setPeople(owner, vendas, { add: [], remove: [ana] })
    expect(left).toEqual({ notices: [{ type: 'person-changed', id: ana }], reopen: [ana], invitesRevoked: [] })

    expect(await opening(s, ana)).toMatchObject({ agents: [stock], conversations: [general] })
    expect((await s.teams.effectiveAccess(ana, ana)).channels).toEqual([{ id: general, origins: [expect.objectContaining({ from: 'team', id: operacoes })] }])
    expect(await s.chat.searchMessages({ id: ana }, { q: 'Turmalina' })).toEqual([])
    await expect(s.agents.openDm(ana, proposals)).rejects.toMatchObject({ code: 'not-found' })
    for (const conversationId of [dm.id, deals]) {
      await expect(s.chat.sendMessage({ id: ana }, { conversationId, text: 'De uma aba antiga' })).rejects.toBeInstanceOf(Refusal)
      await expect(s.chat.olderMessages({ id: ana }, { conversationId, before: Date.now() })).rejects.toBeInstanceOf(Refusal)
    }
    expect(await s.routines.list(ana)).toEqual([])
    await expect(s.routines.save(ana, routine)).rejects.toBeInstanceOf(Refusal)
    expect((await s.tasks.list(ana)).find((t) => t.id === task.id)).not.toHaveProperty('agentId')
    expect(await named()).toEqual([])
    expect(await s.tools.decide(ana, proposal.id, 'approved')).toMatchObject({ status: 'revoked', result: 'not_run' })
    expect((await sql.query('SELECT 1 FROM conversations WHERE name = $1', [proposal.channelName])).rowCount).toBe(0)
    // Named in the channel both teams gave, the agent Vendas gave doesn't answer them.
    const { handle } = (await sql.query('SELECT handle FROM agents WHERE id = $1', [proposals])).rows[0]
    const before = s.calls()
    await s.chat.sendMessage({ id: ana }, { conversationId: general, text: `@${handle} oi` })
    s.heard.length = 0
    await s.chat.sendMessage({ id: owner }, { conversationId: deals, text: 'Depois da saída' })
    await s.chat.sendMessage({ id: owner }, { conversationId: general, text: 'Para todos' })
    await s.settle()
    expect(s.calls()).toBe(before)
    expect(s.heard.flatMap((d) => (d.to === ana && d.event.type === 'message' ? [d.event.message.text] : []))).toEqual(['Para todos'])
  }, 90_000)

  it('drops a reply still being written when its person leaves the team that gave the agent', async () => {
    const s = await server()
    const ana = await newcomer(s)
    const bot = await agent(s, 'Redator')
    const id = await team(s, 'Textos', { agents: [bot] }, [ana])
    const dm = await s.agents.openDm(ana, bot)
    let finish!: (a: HttpAnswer) => void
    s.answering(() => new Promise<HttpAnswer>((resolve) => void (finish = resolve)))
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'Escreva algo' })
    await waitFor('the call to the service', () => s.calls() === 1)
    await s.teams.setPeople(owner, id, { add: [], remove: [ana] })
    finish(said('Texto que não pode sair'))
    await s.settle()
    expect((await sql.query("SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' AND text LIKE 'Texto que%'", [dm.id])).rows).toEqual([])
    expect((await sql.query('SELECT status FROM agent_replies WHERE conversation_id = $1', [dm.id])).rows).toEqual([{ status: 'refused' }])
  }, 60_000)

  it('only adds: the owner, admins and members on everything see the same in a team as out of it', async () => {
    const s = await server()
    const everyone = await newcomer(s, null)
    const admin = await newcomer(s, null, 'admin')
    const bot = await agent(s, 'Extra')
    const before = [await opening(s, everyone), await opening(s, admin)]
    const { team: made } = await s.teams.createTeam(owner, { name: `Todos ${++n}` })
    await s.teams.setGrants(owner, made.id, { agents: { add: [bot], remove: [] }, channels: none })
    expect(await s.teams.setPeople(owner, made.id, { add: [everyone, admin], remove: [] })).toEqual({ notices: [], reopen: [], invitesRevoked: [] })
    expect([await opening(s, everyone), await opening(s, admin)]).toEqual(before)
    const from = async (id: string) => (await s.teams.effectiveAccess(owner, id)).agents.find((a) => a.id === bot)?.origins.map((o) => o.from)
    expect(await from(everyone)).toEqual(['all', 'team'])
    expect(await from(admin)).toEqual(['role', 'team'])
    expect(await from(owner)).toEqual(['role'])
  }, 60_000)

  it('keeps the selection made for a person apart from what teams add', async () => {
    const s = await server()
    const bot = await agent(s, 'Direto')
    const room = await channel(s, 'direto')
    const other = await channel(s, 'da-equipe')
    const ana = await newcomer(s, picked([bot], [room]))
    const id = await team(s, 'Mista', { agents: [bot], channels: [room, other] }, [ana])
    // Whoever edits reads and sends back the selection alone, so saving it never turns a team's grant into a direct one.
    expect((await s.chat.snapshot({ id: owner })).people.find((p) => p.id === ana)?.access).toEqual(picked([bot], [room]))
    expect((await s.teams.effectiveAccess(owner, ana)).agents).toEqual([{ id: bot, origins: [{ from: 'direct' }, expect.objectContaining({ from: 'team', id })] }])
    await s.admin.setPersonAccess(owner, ana, picked([], [room]), Date.now(), picked([bot], [room]))
    expect((await opening(s, ana)).agents).toEqual([bot])
    // A channel they make joins their own selection, and stays when the team goes.
    const mine = await s.channels.createChannel({ id: ana }, { name: `meu-${++n}` })
    await s.teams.deleteTeam(owner, id)
    expect(await opening(s, ana)).toMatchObject({ agents: [], conversations: [room, mine].sort() })
    expect((await sql.query('SELECT access FROM people WHERE id = $1', [ana])).rows[0].access).toEqual(picked([], [room, mine]))
  }, 60_000)

  it('tells admins alone what each member sees with their teams, beside the selection they edit', async () => {
    const s = await server()
    const [bot, room, other] = [await agent(s, 'Somado'), await channel(s, 'somado'), await channel(s, 'so-direto')]
    const [ana, bia, caio] = [await newcomer(s, picked([], [other])), await newcomer(s, picked([bot], [room])), await newcomer(s, null)]
    const admin = await newcomer(s, null, 'admin')
    const id = await team(s, 'Soma', { agents: [bot], channels: [room] }, [ana, bia, caio])
    const entries = async (reader: string) => new Map((await s.chat.snapshot({ id: reader })).people.map((p) => [p.id, p]))
    for (const reader of [owner, admin]) {
      const seen = await entries(reader)
      expect(seen.get(ana)?.access).toEqual(picked([], [other]))
      expect(seen.get(ana)?.sees).toMatchObject({ mode: 'picked', agents: [bot] })
      expect(seen.get(ana)?.sees?.channels.toSorted()).toEqual([room, other].sort())
      // Nothing added: their own selection already has it, or no one limited them.
      for (const none of [bia, caio, admin, owner]) expect(seen.get(none)?.sees).toBeUndefined()
    }
    const mine = await entries(ana)
    expect([...mine.values()].filter((p) => p.sees)).toEqual([])
    expect(mine.get(bia)).not.toHaveProperty('access')
    // It names no closed channel, and goes when the team does.
    await s.chat.setChannelPeople({ id: owner }, { id: room, people: [] })
    expect((await entries(owner)).get(ana)?.sees).toEqual(picked([bot], [other]))
    await s.teams.deleteTeam(owner, id)
    expect((await entries(owner)).get(ana)?.sees).toBeUndefined()
  }, 60_000)

  it('takes a grant back at once, from whoever has it from nowhere else', async () => {
    const s = await server()
    const bot = await agent(s, 'Emprestado')
    const room = await channel(s, 'emprestado')
    const [ana, bia, caio] = [await newcomer(s), await newcomer(s, picked([bot], [room])), await newcomer(s)]
    const id = await team(s, 'Um', { agents: [bot], channels: [room] }, [ana, bia, caio])
    await team(s, 'Dois', { agents: [bot], channels: [room] }, [caio])
    expect((await s.teams.setGrants(owner, id, { agents: { add: [], remove: [bot] }, channels: none })).reopen).toEqual([ana])
    expect(await opening(s, ana)).toMatchObject({ agents: [], conversations: [room] })
    expect((await s.teams.setGrants(owner, id, { agents: none, channels: { add: [], remove: [room] } })).reopen).toEqual([ana])
    expect(await opening(s, ana)).toMatchObject({ agents: [], conversations: [] })
    await expect(s.chat.sendMessage({ id: ana }, { conversationId: room, text: 'De uma aba antiga' })).rejects.toBeInstanceOf(Refusal)
    for (const other of [bia, caio]) expect(await opening(s, other)).toMatchObject({ agents: [bot], conversations: [room] })
  }, 60_000)

  it('never opens a closed channel, a pair or a DM, and stops when a channel closes or an agent is archived', async () => {
    const s = await server()
    const ana = await newcomer(s)
    const bot = await agent(s, 'Pausado')
    const room = await channel(s, 'obra')
    const kept = await channel(s, 'outro')
    const id = await team(s, 'Obras', { agents: [bot], channels: [room, kept] }, [ana])
    const dm = await s.agents.openDm(owner, bot)
    const pair = await s.channels.openPair({ id: owner }, { personId: FIXTURE.member })
    const hidden = await s.channels.createChannel({ id: FIXTURE.member }, { name: `privado-${++n}`, people: [] })
    for (const bad of [dm.id, pair, hidden, FIXTURE.closed, 'missing', bot]) {
      expect(await refused(s.teams.setGrants(owner, id, { agents: none, channels: { add: [bad], remove: [] } }))).toBe('invalid')
    }
    expect(await refused(s.teams.setGrants(owner, id, { agents: { add: ['missing'], remove: [] }, channels: none }))).toBe('invalid')

    // Closing: gone for whoever only the team let in, without a trace in any view, and back if it opens again.
    s.heard.length = 0
    await s.chat.setChannelPeople({ id: owner }, { id: room, people: [] })
    await s.chat.idle()
    expect(s.heard.filter((d) => d.to === ana && (d.event.type === 'conversation_removed' || d.event.type === 'conversation')).map((d) => d.event.type)).toEqual(['conversation_removed'])
    expect((await opening(s, ana)).conversations).toEqual([kept])
    // The one source everything reads leaves it out by itself, whatever each reader checks after.
    expect((await sql.query('SELECT effective_access(id, access) AS now FROM people WHERE id = $1', [ana])).rows[0].now.channels).toEqual([kept])
    const views = [await s.teams.teams(owner), await s.teams.effectiveAccess(owner, ana), await s.teams.effectiveAccess(ana, ana), (await opening(s, ana)).own]
    expect(JSON.stringify(views)).not.toContain(room)
    s.heard.length = 0
    await s.chat.setChannelPeople({ id: owner }, { id: room, people: null })
    await s.chat.idle()
    expect(s.heard.some((d) => d.to === ana && d.event.type === 'conversation' && d.event.conversation.id === room)).toBe(true)
    expect((await opening(s, ana)).conversations).toEqual([room, kept].sort())

    const mine = await s.agents.openDm(ana, bot)
    expect(await s.agents.archive(owner, bot, true)).toEqual([ana])
    expect(await opening(s, ana)).toMatchObject({ agents: [], conversations: [room, kept].sort() })
    expect((await s.teams.teams(owner)).find((t) => t.id === id)?.agents).toEqual([])
    expect(await s.agents.archive(owner, bot, false)).toEqual([ana])
    expect((await opening(s, ana)).conversations).toContain(mine.id)
    await s.agents.archive(owner, bot, true)
    await s.agents.delete(owner, bot)
    expect((await sql.query('SELECT 1 FROM team_agents WHERE agent_id = $1', [bot])).rowCount).toBe(0)
    s.heard.length = 0
    await s.channels.deleteConversation({ id: owner }, { id: kept })
    await s.chat.idle()
    expect(s.heard.some((d) => d.to === ana && d.event.type === 'conversation_removed' && d.event.id === kept)).toBe(true)
    expect((await sql.query('SELECT 1 FROM team_channels WHERE conversation_id = $1', [kept])).rowCount).toBe(0)
    expect(await opening(s, ana)).toMatchObject({ agents: [], conversations: [room] })
  }, 90_000)

  it('gives a manager their team’s people and nothing else', async () => {
    const s = await server()
    const [lead, other, ana, bia] = [await newcomer(s), await newcomer(s), await newcomer(s), await newcomer(s)]
    const admin = await newcomer(s, null, 'admin')
    const bot = await agent(s, 'Vendedor')
    const secret = await agent(s, 'Financeiro')
    const id = await team(s, 'Comercial', { agents: [bot] })
    const elsewhere = await team(s, 'Financas', { agents: [secret] }, [bia])
    await s.teams.setManagers(owner, id, { add: [lead, other], remove: [] })
    const role = (await s.admin.createRole(owner, { name: `Gestao ${++n}`, permissions: ['manage_members'] })).role
    const boss = await newcomer(s)
    await s.admin.setPersonRoles(owner, boss, [role.id])
    const builder = await newcomer(s)
    await s.admin.setPersonRoles(owner, builder, [(await s.admin.createRole(owner, { name: `Agentes ${++n}`, permissions: ['manage_agents'] })).role.id])

    expect(await s.teams.canManageTeam(lead, id)).toBe(true)
    expect(await s.teams.canManageTeam(lead, elsewhere)).toBe(false)
    expect(await s.teams.canManageTeam(admin, id)).toBe(true)
    expect(await s.teams.canManageTeam(boss, id)).toBe(false)
    expect(await s.teams.canManageTeam(owner, 'missing')).toBe(false)
    expect((await s.teams.teams(lead)).map((t) => [t.id, t.right])).toEqual([[id, 'people']])
    expect(await s.teams.teams(ana)).toEqual([])
    expect((await s.teams.teams(boss)).every((t) => t.right === 'read')).toBe(true)

    expect((await s.teams.setPeople(lead, id, { add: [ana], remove: [] })).reopen).toEqual([ana])
    expect((await opening(s, ana)).agents).toEqual([bot])
    const permissions = async (who: string) => (await s.admin.access(who))?.permissions
    expect(await permissions(lead)).toEqual(await permissions(ana))

    const people = (add: string[], remove: string[] = [], where = id, who = lead) => refused(s.teams.setPeople(who, where, { add, remove }))
    expect(await people([owner])).toBe('owner-target')
    expect(await people([admin])).toBe('owner-only')
    expect(await people([boss])).toBe('owner-only')
    // They would read and change the agent's instructions, which the manager may not even see.
    expect(await people([builder])).toBe('not-allowed')
    expect(await people([], [other])).toBe('not-allowed')
    expect(await people(['missing'])).toBe('not-found')
    expect(await people([lead], [], elsewhere)).toBe('not-allowed')
    expect(await people([ana], [], 'missing')).toBe('not-allowed')
    expect(await people([ana], [], elsewhere, ana)).toBe('not-allowed')
    expect(await people([bia], [ana, other])).toBe('not-allowed')
    expect((await opening(s, bia)).agents).toEqual([secret]) // all or nothing
    for (const attempt of [
      () => s.teams.setGrants(lead, id, { agents: { add: [secret], remove: [] }, channels: none }),
      () => s.teams.setManagers(lead, id, { add: [ana], remove: [] }),
      () => s.teams.setManagers(lead, id, { add: [], remove: [other] }),
      () => s.teams.createTeam(lead, { name: 'Minha' }),
      () => s.teams.renameTeam(lead, id, { name: 'Minha', seen: 'x' }),
      () => s.teams.deleteTeam(lead, id),
      () => s.teams.setGrants(boss, id, { agents: { add: [secret], remove: [] }, channels: none }),
      () => s.admin.createInvite(lead, { role: 'member' }),
      () => s.admin.setPersonAccess(lead, ana, picked([secret])),
      () => s.admin.removePerson(lead, ana)
    ]) expect(await refused(attempt())).toBe('not-allowed')

    // What a manager reads of someone is only what their team gives.
    await s.admin.setPersonAccess(owner, ana, picked([secret]))
    await s.teams.setPeople(owner, elsewhere, { add: [ana], remove: [] })
    expect(await s.teams.effectiveAccess(lead, ana)).toEqual({ personId: ana, agents: [{ id: bot, origins: [expect.objectContaining({ from: 'team', id })] }], channels: [] })
    expect((await s.teams.effectiveAccess(boss, ana)).agents).toHaveLength(2)
    expect(await refused(s.teams.effectiveAccess(lead, bia))).toBe('not-allowed')
    expect(await refused(s.teams.effectiveAccess(lead, 'missing'))).toBe('not-allowed')
    expect(await refused(s.teams.effectiveAccess(ana, bia))).toBe('not-allowed')
    expect(await refused(s.teams.effectiveAccess(owner, 'missing'))).toBe('not-found')

    // They may leave, which ends their managing: only an admin puts them back.
    expect((await s.teams.setPeople(lead, id, { add: [], remove: [lead] })).reopen).toEqual([lead])
    expect(await people([lead])).toBe('not-allowed')
    // Promoted, they manage every team; a member again, none until someone says so, but still in it.
    await s.admin.setBaseRole(owner, other, 'admin')
    expect((await s.teams.teams(owner)).find((t) => t.id === id)?.people).toContainEqual({ id: other, manager: false })
    await s.admin.setBaseRole(owner, other, 'member')
    expect(await s.teams.canManageTeam(other, id)).toBe(false)
    expect((await opening(s, other)).agents).toEqual([bot])
    // An admin no longer in charge loses teams with everything else, at their next request.
    await s.admin.setBaseRole(owner, admin, 'member')
    expect(await refused(s.teams.deleteTeam(admin, id))).toBe('not-allowed')
  }, 120_000)

  it('ends every team of someone removed, and starts from nothing if they come back', async () => {
    const s = await server()
    const ana = await newcomer(s)
    const lead = await newcomer(s)
    const bot = await agent(s, 'Saida')
    const id = await team(s, 'Saidas', { agents: [bot] }, [ana])
    await s.teams.setManagers(owner, id, { add: [lead], remove: [] })
    await s.admin.removePerson(owner, ana)
    await s.admin.leave(lead)
    expect((await sql.query('SELECT 1 FROM team_people WHERE team_id = $1', [id])).rowCount).toBe(0)
    expect(await refused(s.teams.setPeople(owner, id, { add: [ana], remove: [] }))).toBe('not-found')
    expect(await refused(s.teams.teams(lead))).toBe('not-allowed')
    expect((await opening(s, await newcomer(s))).agents).toEqual([])
    // Out and in again, twice: the team's access follows, and asking twice changes nothing.
    const bia = await newcomer(s)
    for (let i = 0; i < 2; i++) {
      expect((await s.teams.setPeople(owner, id, { add: [bia], remove: [] })).reopen).toEqual([bia])
      expect((await s.teams.setPeople(owner, id, { add: [bia], remove: [] })).reopen).toEqual([])
      expect((await opening(s, bia)).agents).toEqual([bot])
      expect((await s.teams.setPeople(owner, id, { add: [], remove: [bia] })).reopen).toEqual([bia])
      expect((await opening(s, bia)).agents).toEqual([])
    }
  }, 60_000)

  it('names a team once whatever its case, and refuses an edit of a name that changed', async () => {
    const s = await server()
    const name = `Logística ${++n}`
    const { team: made } = await s.teams.createTeam(owner, { name: `  ${name} ` })
    expect(made).toMatchObject({ name, people: [], agents: [], channels: [], right: 'edit' })
    expect(await refused(s.teams.createTeam(owner, { name: name.toUpperCase() }))).toBe('name-taken')
    expect(await refused(s.teams.createTeam(owner, { name: ' ' }))).toBe('invalid')
    expect(await refused(s.teams.createTeam(owner, { name: 'x'.repeat(61) }))).toBe('name-long')
    expect(await refused(s.teams.renameTeam(owner, made.id, { name: 'Outra', seen: 'antigo' }))).toBe('changed')
    expect((await s.teams.renameTeam(owner, made.id, { name: name.toUpperCase(), seen: name })).team.name).toBe(name.toUpperCase())
    const both = await Promise.allSettled([1, 2].map(() => s.teams.createTeam(owner, { name: `Dupla ${n}` })))
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected'])
  }, 60_000)

  it('records who did what in ids and counts, and never the names or what was given', async () => {
    const s = await server()
    const ana = await newcomer(s)
    const bot = await agent(s, 'Registro')
    const room = await channel(s, 'registro')
    const id = await team(s, 'Sigilo', { agents: [bot], channels: [room] }, [ana])
    await s.teams.setManagers(owner, id, { add: [ana], remove: [] })
    await s.teams.deleteTeam(owner, id)
    const rows = (await s.admin.audit(owner)).filter((e) => e.target === id).reverse()
    expect(rows.map(({ kind, actor, detail }) => ({ kind, actor, detail }))).toEqual([
      { kind: 'team.created', actor: owner, detail: undefined },
      { kind: 'team.grants', actor: owner, detail: { agents: { added: 1, removed: 0 }, channels: { added: 1, removed: 0 } } },
      { kind: 'team.people', actor: owner, detail: { added: [ana], removed: [] } },
      { kind: 'team.managers', actor: owner, detail: { added: [ana], removed: [] } },
      { kind: 'team.deleted', actor: owner, detail: { people: 1 } }
    ])
    for (const word of ['Sigilo', bot, room]) expect(JSON.stringify(rows)).not.toContain(word)
  }, 60_000)

  it('writes nothing when a change fails halfway, and lets no message through after a leave committed', async () => {
    const s = await server()
    const ana = await newcomer(s)
    const room = await channel(s, 'corrida')
    const id = await team(s, 'Corrida', { channels: [room] }, [ana])
    await sql.query("ALTER TABLE activity ADD CONSTRAINT fail_teams CHECK (kind NOT LIKE 'team.%') NOT VALID")
    try {
      await expect(s.teams.setPeople(owner, id, { add: [], remove: [ana] })).rejects.toMatchObject({ code: '23514' })
      await expect(s.teams.deleteTeam(owner, id)).rejects.toMatchObject({ code: '23514' })
      await expect(s.teams.setGrants(owner, id, { agents: none, channels: { add: [], remove: [room] } })).rejects.toMatchObject({ code: '23514' })
    } finally {
      await sql.query('ALTER TABLE activity DROP CONSTRAINT fail_teams')
    }
    expect((await opening(s, ana)).conversations).toEqual([room])

    for (let round = 0; round < 8; round++) {
      let gone = false
      const leave = s.teams.setPeople(owner, id, { add: [], remove: [ana] }).then(() => void (gone = true))
      const sends = Array.from({ length: 6 }, async (_, i) => {
        await new Promise((r) => setTimeout(r, i))
        const late = gone
        const sent = await s.chat.sendMessage({ id: ana }, { conversationId: room, text: `rodada ${round} ${i}` }).then(() => true, (e: unknown) => { expect(e).toBeInstanceOf(Refusal); return false })
        return late && sent
      })
      await leave
      expect(await Promise.all(sends)).not.toContain(true)
      await expect(s.chat.sendMessage({ id: ana }, { conversationId: room, text: 'depois' })).rejects.toBeInstanceOf(Refusal)
      await s.teams.setPeople(owner, id, { add: [ana], remove: [] })
    }
  }, 90_000)

  it('names the same pinned agents in the event of a send as in the opening', async () => {
    const s = await server()
    const [given, own, hidden] = [await agent(s, 'Dado'), await agent(s, 'Proprio'), await agent(s, 'Oculto')]
    const room = await channel(s, 'fixados', [given, own, hidden])
    const ana = await newcomer(s, picked([own]))
    await team(s, 'Fixados', { agents: [given], channels: [room] }, [ana])
    const before = (await s.chat.snapshot({ id: ana })).conversations.find((c) => c.id === room)!.members
    expect(before.toSorted()).toEqual([given, own].sort())
    s.heard.length = 0
    await s.chat.sendMessage({ id: owner }, { conversationId: room, text: 'Bom dia' })
    const told = s.heard.flatMap((d) => (d.to === ana && d.event.type === 'conversation' ? [d.event.conversation] : []))
    expect(told.length).toBeGreaterThan(0)
    for (const c of told) expect(c.members).toEqual(before)
    await s.settle()
  }, 60_000)

  it('tells a member who has the agent through a team of its answer in their own conversation', async () => {
    const s = await server()
    const bot = await agent(s, 'Resposta')
    const ana = await newcomer(s)
    await team(s, 'Resposta', { agents: [bot] }, [ana])
    const dm = await s.agents.openDm(ana, bot)
    await s.chat.sendMessage({ id: ana }, { conversationId: dm.id, text: 'Oi' })
    await s.settle()
    const heard = s.heard.filter((d) => d.to === ana).map((d) => d.event)
    expect(heard.some((e) => JSON.stringify(e).includes('Noted.'))).toBe(true)
    expect((await s.chat.snapshot({ id: ana })).conversations.find((c) => c.id === dm.id)!.unread).toBe(1)
  }, 60_000)

  it('says the same in effectiveAccess as the database enforces, over many mixes', async () => {
    const s = await server()
    const bots = [await agent(s, 'M'), await agent(s, 'N'), await agent(s, 'O')]
    const rooms = [await channel(s, 'm', bots), await channel(s, 'n', bots.slice(0, 1)), await channel(s, 'o')]
    const teams = [await team(s, 'M', {}), await team(s, 'N', {}), await team(s, 'O', {})]
    const people = [await newcomer(s), await newcomer(s), await newcomer(s)]
    let seed = 7
    const some = <T,>(xs: T[]): T[] => xs.filter(() => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 < 0.5)
    const split = (xs: string[]) => {
      const add = some(xs)
      return { add, remove: xs.filter((x) => !add.includes(x)) }
    }
    for (let round = 0; round < 12; round++) {
      for (const p of people) await s.admin.setPersonAccess(owner, p, picked(some(bots), some(rooms)))
      for (const t of teams) {
        await s.teams.setPeople(owner, t, split(people))
        await s.teams.setGrants(owner, t, { agents: split(bots), channels: split(rooms) })
      }
      for (const p of people) {
        const shown = await s.teams.effectiveAccess(owner, p)
        const seen = await opening(s, p)
        expect(shown.agents.map((a) => a.id).sort()).toEqual(seen.agents)
        expect(shown.channels.map((c) => c.id).sort()).toEqual(seen.conversations)
      }
      // Who loses what without a team, against what the database says when that team is really deleted.
      const now = async (db: { query: Pool['query'] }) =>
        new Map((await db.query<{ id: string; a: string[]; c: string[] }>("SELECT id, effective_access(id, access)->'agents' AS a, effective_access(id, access)->'channels' AS c FROM people WHERE id = ANY($1)", [people])).rows.map((r) => [r.id, r]))
      const db = await sql.connect()
      try {
        for (const t of teams) {
          await db.query('BEGIN')
          const before = await now(db)
          await db.query('DELETE FROM teams WHERE id = $1', [t])
          const after = await now(db)
          await db.query('ROLLBACK')
          const gone = (id: string, kind: 'a' | 'c'): string[] => before.get(id)![kind].filter((x) => !after.get(id)![kind].includes(x))
          const count = (ids: string[], kind: 'a' | 'c') => ids.map((id) => ({ id, people: people.filter((p) => gone(p, kind).includes(id)).length })).filter((x) => x.people)
          const lost = await s.teams.losses(owner, t)
          expect(lost).toEqual({ people: people.filter((p) => gone(p, 'a').length + gone(p, 'c').length).sort(), agents: count(bots, 'a'), channels: count(rooms, 'c') })
          for (const p of people) {
            expect(await s.teams.losses(owner, t, { people: [p], agents: bots.slice(0, 1), channels: [] })).toMatchObject({ people: gone(p, 'a').includes(bots[0]!) ? [p] : [], channels: [] })
          }
        }
      } finally {
        db.release()
      }
      // What a send reads of everyone about one conversation, whatever that conversation is now.
      if (round === 6) {
        // Given by a team alone, so only what holds for teams decides.
        await sql.query('UPDATE conversations SET closed = true WHERE id = $1', [rooms[0]])
        await sql.query('UPDATE agents SET archived_at = 1 WHERE id = $1', [bots[0]])
        await sql.query('UPDATE people SET access = $2 WHERE id = $1', [people[1], JSON.stringify(picked())])
        await s.teams.setPeople(owner, teams[0]!, { add: [people[1]!], remove: [] })
        await sql.query('INSERT INTO team_channels (team_id, conversation_id, granted_at) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING', [teams[0], rooms[0]])
        await sql.query('INSERT INTO team_agents (team_id, agent_id, granted_at) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING', [teams[0], bots[0]])
      }
      if (round === 9) await sql.query("UPDATE people SET access = '{\"mode\":\"picked\",\"channels\":\"m\"}' WHERE id = $1", [people[0]])
      const { rows } = await sql.query<{ alike: boolean; pinned: boolean; bare: boolean }>(
        `SELECT coalesce(effective_access(p.id, p.access)->'channels' ? c.id AND jsonb_typeof(effective_access(p.id, p.access)->'channels') = 'array', false) = (access_in(p.id, p.access, c.id)->'channels' ? c.id) AS alike,
           ARRAY(SELECT jsonb_array_elements_text(access_in(p.id, p.access, c.id)->'agents') ORDER BY 1)
             = ARRAY(SELECT a FROM unnest(c.agent_ids) a WHERE jsonb_typeof(effective_access(p.id, p.access)->'agents') = 'array' AND effective_access(p.id, p.access)->'agents' ? a ORDER BY 1) AS pinned,
           access_in(p.id, p.access, c.id)->'channels' <@ jsonb_build_array(c.id) AS bare
         FROM people p CROSS JOIN conversations c WHERE p.id = ANY($1)`, [people])
      expect(rows.length).toBeGreaterThan(8)
      expect(rows.every((r) => r.alike && r.pinned && r.bare)).toBe(true)
      if (round === 6) {
        await sql.query('UPDATE conversations SET closed = false WHERE id = $1', [rooms[0]])
        await sql.query('UPDATE agents SET archived_at = NULL WHERE id = $1', [bots[0]])
      }
      if (round === 9) await sql.query('UPDATE people SET access = $2 WHERE id = $1', [people[0], JSON.stringify(picked())])
    }
    // Everyone else keeps the stored value, as from effective_access.
    expect((await sql.query("SELECT access_in(id, NULL, 'x') IS NULL AND access_in(id, '{\"mode\":\"all\"}', 'x') = '{\"mode\":\"all\"}' AS kept FROM people LIMIT 1")).rows[0].kept).toBe(true)
  }, 120_000)

  it('waits for another change of who may do what', async () => {
    const s = await server()
    const ana = await newcomer(s)
    const id = await team(s, 'Espera', {})
    const other = await sql.connect()
    try {
      await other.query('BEGIN')
      await lockAdministration(other)
      let done = false
      const change = s.teams.setPeople(owner, id, { add: [ana], remove: [] }).then(() => (done = true))
      await new Promise((resolve) => setTimeout(resolve, 300))
      expect(done).toBe(false)
      await other.query('COMMIT')
      await change
    } finally {
      other.release()
    }
  }, 60_000)

  it('takes many people and grants at once, and says when there are too many', async () => {
    const s = await server()
    await sql.query("INSERT INTO teams (id, name, created_at, updated_at) SELECT 'full-' || i, 'Cheia ' || i, 1, 1 FROM generate_series(1, 100 - (SELECT count(*)::int FROM teams) - 1) i")
    await s.teams.createTeam(owner, { name: 'A centésima' })
    expect(await refused(s.teams.createTeam(owner, { name: 'Mais uma' }))).toBe('limit')
    await sql.query("DELETE FROM teams WHERE id LIKE 'full-%' OR name = 'A centésima'")
    const id = await team(s, 'Muitos', {})
    const bots = Array.from({ length: 150 }, (_, i) => `bulk-agent-${i}`)
    await sql.query('INSERT INTO agents (id, name, handle, created_at, updated_at) SELECT x, x, x, 1, 1 FROM unnest($1::text[]) AS x', [bots])
    await s.teams.setGrants(owner, id, { agents: { add: bots, remove: [] }, channels: none })
    expect((await sql.query('SELECT 1 FROM team_agents WHERE team_id = $1', [id])).rowCount).toBe(150)
    expect(await refused(s.teams.setPeople(owner, id, { add: Array.from({ length: 1_001 }, (_, i) => `p${i}`), remove: [] }))).toBe('limit')
    await sql.query('DELETE FROM agents WHERE id = ANY($1)', [bots])
  }, 60_000)

  it('leaves an installation upgraded from before teams, and another one, as they were', async () => {
    const scratch = await scratchDatabase(alpha, sql)
    try {
      const all = loadMigrations()
      const before = all.filter((m) => m.version < 53)
      await migrate(scratch.pool, before)
      const stored = [null, picked(['bot'], ['room', 'closed']), { mode: 'picked', sectors: [], agents: null, channels: 'room' }, 'null', { mode: 'other' }, []]
      for (const [i, access] of stored.entries()) {
        await scratch.pool.query("INSERT INTO people (id, name, role, access, created_at) VALUES ($1, $1, 'member', $2::jsonb, 1)", [`p${i}`, access === null ? null : access === 'null' ? 'null' : JSON.stringify(access)])
      }
      await migrate(scratch.pool, all)
      const { rows } = await scratch.pool.query('SELECT id, access IS NOT DISTINCT FROM effective_access(id, access) AS same FROM people')
      expect(rows).toHaveLength(stored.length)
      expect(rows.every((r) => r.same)).toBe(true)
    } finally {
      await scratch.drop()
    }
    const [here, there] = [await server(), await server(beta)]
    const bot = await agent(here, 'Local')
    const id = await team(here, 'Local', { agents: [bot] })
    expect(await there.teams.teams(owner)).toEqual([])
    expect(await refused(there.teams.setPeople(owner, id, { add: [FIXTURE.member], remove: [] }))).toBe('not-found')
    const theirs = await team(there, 'Local', {})
    expect(await refused(there.teams.setGrants(owner, theirs, { agents: { add: [bot], remove: [] }, channels: none }))).toBe('invalid')
  }, 90_000)

  it('says who loses what only to whoever may change the team, and never of someone who sees everything', async () => {
    const s = await server()
    const bot = await agent(s, 'Perda')
    const room = await channel(s, 'perda')
    const [ana, all, boss] = [await newcomer(s), await newcomer(s, null), await newcomer(s, null, 'admin')]
    const id = await team(s, 'Perdas', { agents: [bot], channels: [room] }, [ana, all, boss])
    await s.teams.setManagers(owner, id, { add: [ana], remove: [] })
    const lost = { people: [ana], agents: [{ id: bot, people: 1 }], channels: [{ id: room, people: 1 }] }
    expect(await s.teams.losses(owner, id)).toEqual(lost)
    expect(await s.teams.losses(boss, id)).toEqual(lost)
    expect(await s.teams.losses(owner, id, { people: [all, boss, 'missing'] })).toEqual({ people: [], agents: [], channels: [] })
    expect(await refused(s.teams.losses(ana, id))).toBe('not-allowed')
    expect(await refused(s.teams.losses(all, id))).toBe('not-allowed')
    expect(await refused(s.teams.losses(owner, 'missing'))).toBe('not-found')
    expect(await refused(s.teams.losses(owner, id, { people: [''] }))).toBe('invalid')
    const many = (count: number) => Array.from({ length: count }, (_, i) => `x${i}`)
    expect(await s.teams.losses(owner, id, { people: many(1_000) })).toEqual({ people: [], agents: [], channels: [] })
    for (const only of ['people', 'agents', 'channels']) expect(await refused(s.teams.losses(owner, id, { [only]: many(1_001) })), only).toBe('invalid')
    // An administrator keeps the selection from before, which counts for nothing; a list that isn't one gives nothing.
    await sql.query(`UPDATE people SET role = 'admin' WHERE id = $1`, [ana])
    expect(await s.teams.losses(owner, id)).toEqual({ people: [], agents: [], channels: [] })
    await sql.query(`UPDATE people SET role = 'member', access = jsonb_build_object('mode', 'picked', 'agents', $2::text, 'channels', $3::text) WHERE id = $1`, [ana, bot, room])
    expect(await s.teams.losses(owner, id)).toEqual(lost)
    // Only what is active and open now.
    await s.agents.archive(owner, bot, true)
    expect(await s.teams.losses(owner, id)).toEqual({ ...lost, agents: [] })
    await s.chat.setChannelPeople({ id: owner }, { id: room, people: [] })
    expect(await s.teams.losses(owner, id)).toEqual({ people: [], agents: [], channels: [] })
    await s.chat.setChannelPeople({ id: owner }, { id: room, people: null })
    await s.agents.archive(owner, bot, false)
    expect(await s.teams.losses(owner, id)).toEqual(lost)
  }, 60_000)

  it('reopens only the pages of whoever gained or lost something, over /rpc and /events', async () => {
    const { enter, stop } = await web()
    try {
      const s = await server()
      const [ana, bia] = [await newcomer(s), await newcomer(s)]
      const boss = await enter(owner)
      const bot = await boss.call<{ id: string }>('createAgent', { name: `Web ${++n}`, handle: `web-${n}` })
      const made = await boss.call<TeamView>('saveTeam', { name: `Web ${n}` })
      await expect(boss.call('saveTeam', { id: made.id, name: 'Sem o nome lido' })).rejects.toThrow()
      const grants = { id: made.id, addAgents: [bot.id], removeAgents: [], addChannels: [], removeChannels: [] }
      await boss.call('setTeamGrants', grants)
      const [a, b] = [await enter(ana), await enter(bia)]
      await boss.call('setTeamPeople', { id: made.id, add: [ana], remove: [] })
      await waitFor('her page to reopen', () => a.ended())
      const again = await enter(ana)
      expect((await again.call<Snapshot>('snapshot')).agents.map((x) => x.id)).toEqual([bot.id])
      expect((await again.call<{ agents: unknown[] }>('effectiveAccess', { personId: ana })).agents).toHaveLength(1)
      // The page tells a manager's limits by this code, never by the words.
      await expect(again.call('setTeamGrants', grants)).rejects.toMatchObject({ code: 'not-allowed' })
      await expect(again.call('setTeamPeople', { id: made.id, add: [bia], remove: [] })).rejects.toThrow()
      // An agent archived or restored, a channel closed, opened again or deleted: the admin's page hears what each
      // person sees now, and is told the truth about who loses what.
      const room = await boss.call<string>('createChannel', { name: `web-${++n}` })
      const other = await boss.call<{ id: string }>('createAgent', { name: `Web ${++n}`, handle: `web-${n}` })
      await boss.call('setTeamGrants', { id: made.id, addAgents: [other.id], removeAgents: [], addChannels: [room], removeChannels: [] })
      const lead = await newcomer(s, null)
      await boss.call('setTeamManagers', { id: made.id, add: [lead], remove: [] })
      const manager = await enter(lead)
      const now = async (what: string, change: () => Promise<unknown>, agents: string[], channels: string[]): Promise<void> => {
        const from = boss.events().length
        await change()
        await waitFor(`the people after ${what}`, () => boss.events().slice(from).some((e) => e.type === 'people' &&
          [e.people.find((p) => p.id === ana)?.sees ?? { agents: [], channels: [] }].every((x) => String([...x.agents].sort()) === String([...agents].sort()) && String(x.channels) === String(channels))))
        const lost = await boss.call<TeamLosses>('teamLosses', { id: made.id })
        expect([lost.agents.map((a) => a.id).sort(), lost.channels.map((c) => c.id)], what).toEqual([[...agents].sort(), channels])
        expect((await boss.call<TeamView[]>('teams')).find((t) => t.id === made.id), what).toMatchObject({ channels })
      }
      await now('archiving', () => boss.call('archiveAgent', { id: other.id, archived: true }), [bot.id], [room])
      // A call's answer comes after the events sent before it, on the same stream.
      const heard = async (page: Page): Promise<number> => (await page.call('snapshot'), page.events().filter((e) => e.type === 'people').length)
      const [plain, leading] = [await heard(b), await heard(manager)]
      await now('restoring', () => boss.call('archiveAgent', { id: other.id, archived: false }), [bot.id, other.id], [room])
      await now('closing', () => boss.call('setChannelPeople', { id: room, people: [] }), [bot.id, other.id], [])
      await now('opening', () => boss.call('setChannelPeople', { id: room, people: null }), [bot.id, other.id], [room])
      await now('deleting a channel', () => boss.call('deleteConversation', { id: room }), [bot.id, other.id], [])
      await now('archiving for good', () => boss.call('archiveAgent', { id: other.id, archived: true }), [bot.id], [])
      await now('deleting an agent', () => boss.call('deleteAgent', { id: other.id }), [bot.id], [])
      // The other six changes: news for the team's manager too, and nothing for a page that reads no team.
      expect([await heard(b) - plain, await heard(manager) - leading]).toEqual([0, 6])
      await expect(b.call('teamLosses', { id: made.id })).rejects.toThrow()
      const hers = await enter(ana)
      // Archiving is seen the same way by whoever only a team lets see the agent.
      await boss.call('archiveAgent', { id: bot.id, archived: true })
      await waitFor('her newer page to reopen too', () => hers.ended())
      await boss.call('archiveAgent', { id: bot.id, archived: false })
      const last = await enter(ana)
      await boss.call('deleteTeam', { id: made.id })
      await waitFor('her page to reopen without the team', () => last.ended())
      expect((await (await enter(ana)).call<Snapshot>('snapshot')).agents).toEqual([])
      // Everyone else keeps their page, and hears that the people changed.
      expect([b.ended(), boss.ended()]).toEqual([false, false])
      await waitFor('the news', () => b.events().some((e) => e.type === 'people'))
    } finally {
      await stop()
    }
  }, 90_000)
  it('sends the news of teams in order, after any other under way, and again after one that failed', async () => {
    const { pool, pages, enter, stop } = await web()
    // Holds the next query with these words until it is let go, then runs it or fails it.
    const query = pool.query.bind(pool) as (...args: unknown[]) => Promise<unknown>
    const holding: { words: string; reached: () => void; let: Promise<boolean> }[] = []
    pool.query = (async (...args: unknown[]) => {
      const at = holding.findIndex((h) => typeof args[0] === 'string' && args[0].includes(h.words))
      const held = at < 0 ? undefined : holding.splice(at, 1)[0]
      if (!held) return query(...args)
      // What it reads is from before it was held, as an answer slow to arrive.
      const answer = await query(...args)
      held.reached()
      if (!(await held.let)) throw new Error('The connection dropped')
      return answer
    }) as typeof pool.query
    const hold = (words: string) => {
      let go!: (ok: boolean) => void
      let reached!: () => void
      const there = new Promise<void>((resolve) => (reached = resolve))
      holding.push({ words, reached, let: new Promise((resolve) => (go = resolve)) })
      return { there, go }
    }
    const [READERS, ROSTER] = ['SELECT DISTINCT person_id', 'effective_access(id, access)']
    const pause = () => new Promise((resolve) => setTimeout(resolve, 300))
    try {
      const s = await server()
      const ana = await newcomer(s)
      const [one, two] = [await agent(s, 'Ordem'), await agent(s, 'Ordem')]
      await team(s, 'Ordem', { agents: [one, two] }, [ana])
      const boss = await enter(owner)
      const archive = (id: string, archived: boolean) => boss.call('archiveAgent', { id, archived })
      const seen = () => boss.events().flatMap((e) => (e.type === 'people' ? [e.people.find((p) => p.id === ana)!] : [])).at(-1)
      const sees = () => [...(seen()?.sees?.agents ?? [])].sort()
      const both = [one, two].sort()

      // A read of someone's access began before the change and answers after it: the news of the change comes last.
      const slow = hold(ROSTER)
      const access = pages.peopleChanged()
      await slow.there
      await archive(one, true)
      await pause()
      slow.go(true)
      await access
      await waitFor('the change after the older read', () => String(sees()) === two)
      await pause()
      expect(sees()).toEqual([two])

      // A failed read sends nothing, and the next change is still told.
      const broken = hold(READERS)
      await archive(one, false)
      await broken.there
      broken.go(false)
      await pause()
      expect(sees()).toEqual([two])
      await archive(two, true)
      await waitFor('the change after the one that failed', () => String(sees()) === one)

      // A picture changed while the news is being read isn't undone by it.
      const reading = hold(READERS)
      await archive(two, false)
      await reading.there
      await pause()
      await sql.query(`UPDATE people SET picture = 'novo' WHERE id = $1`, [ana])
      await pages.pictureChanged(ana)
      reading.go(true)
      await waitFor('the last change', () => String(sees()) === String(both))
      expect(seen()).toMatchObject({ picture: 'novo' })
    } finally {
      await stop()
    }
  }, 60_000)
})
