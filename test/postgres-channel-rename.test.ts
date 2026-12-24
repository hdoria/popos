// Renaming a channel on PostgreSQL (docs/postgres-channels.md): only whoever made it and, in one open to everyone,
// the admins, as the database says now; a closed channel's new name only for its people; a #name that gives away no
// closed channel; conversations between two people and DMs kept as they are; renames, changes of people and messages
// taking turns, with events only after the commit and only to whoever reads the channel at that commit; and the
// server serving renameChannel, setTopic and setThreads, whose preference is kept only on channels not between two
// people and saved with the name and topic in one edit. These tests start real PostgreSQL servers in Docker, so they run
// only with POSTGRES_PROOF=1. The people and names are made up.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresAgents } from '../src/core/postgres/agents'
import { PostgresChannels } from '../src/core/postgres/channels'
import { type ChatDelivery, PostgresChat } from '../src/core/postgres/chat'
import { PostgresPeople } from '../src/core/postgres/people'
import type { PostgresChatPages } from '../src/server/postgres-chat'
import { serveChannels } from '../src/server/postgres-channels'
import { setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Conversation } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const NOT_AVAILABLE = "That channel isn't available to you."
const NOT_YOURS = 'Only whoever created the channel or an admin changes its name, topic, agents and settings.'

const why = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (error) {
    return (error as Error).message
  }
  return 'ok'
}

describe.skipIf(!PROOF)('renaming a channel on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool
  const pools: Pool[] = []

  // A server of the installation, and what each person heard, with whether each conversation event it heard was
  // committed with that name when it was heard.
  const server = async () => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const early: string[] = []
    const deliver = async (out: ChatDelivery[]): Promise<void> => {
      for (const d of out) {
        heard.set(d.to, [...(heard.get(d.to) ?? []), d.event])
        if (d.event.type !== 'conversation') continue
        const { id, name } = d.event.conversation
        // A name heard that the database doesn't have yet, nor ever had afterwards, would be an uncommitted one.
        if (!(await sql.query('SELECT 1 FROM conversations WHERE id = $1', [id])).rowCount) early.push(`${id} ${name}`)
      }
    }
    const chat = new PostgresChat(pool, { revocations: revocationsOf(alpha), deliver })
    return { pool, chat, channels: new PostgresChannels(pool, chat), people: new PostgresPeople(pool), admin: new PostgresAdministration(pool), heard, early }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server, name = `Pessoa ${++n}`): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const heardOf = (s: Server, who: string, id: string): Conversation[] => (s.heard.get(who) ?? []).flatMap((e) => (e.type === 'conversation' && e.conversation.id === id ? [e.conversation] : []))
  const threadsOf = async (id: string): Promise<boolean> => (await sql.query<{ threads: boolean }>('SELECT threads FROM conversations WHERE id = $1', [id])).rows[0]!.threads
  const nameOf = async (id: string): Promise<string> => (await sql.query<{ name: string }>('SELECT name FROM conversations WHERE id = $1', [id])).rows[0]!.name
  const opening = async (s: Server, who: string): Promise<string> => JSON.stringify(await s.chat.snapshot({ id: who }))

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-rename-')), 'proof')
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

  it('lets the maker and, in an open channel, the admins rename it, as the database says now; everyone who reads it hears after the commit', async () => {
    const s = await server()
    const [ana, bia, caio] = [await newcomer(s, 'Ana Ficticia'), await newcomer(s, 'Bia Ficticia'), await newcomer(s, 'Caio Ficticio')]
    await s.admin.setBaseRole(FIXTURE.owner, caio, 'admin')
    const open = await s.channels.createChannel({ id: ana }, { name: 'vendas' })
    await s.chat.idle()
    s.heard.clear()

    await s.channels.renameChannel({ id: ana }, { id: open, name: 'Vendas Sul' })
    await s.chat.idle()
    expect(await nameOf(open)).toBe('vendas-sul')
    for (const who of [FIXTURE.owner, FIXTURE.member, ana, bia, caio]) {
      expect(heardOf(s, who, open), who).toEqual([expect.objectContaining({ id: open, name: 'vendas-sul', createdBy: ana, unread: 0 })])
      expect(await opening(s, who), who).toContain('"vendas-sul"')
    }

    // An admin who didn't make it renames it; a member who didn't is refused, and nothing changes or is heard.
    await s.channels.renameChannel({ id: caio }, { id: open, name: 'vendas-sul-2026' })
    await s.chat.idle()
    s.heard.clear()
    expect(await why(s.channels.renameChannel({ id: bia }, { id: open, name: 'tomado' }))).toBe(NOT_YOURS)
    // The same name again changes nothing and tells no one.
    await s.channels.renameChannel({ id: ana }, { id: open, name: 'vendas-sul-2026' })
    await s.chat.idle()
    expect(await nameOf(open)).toBe('vendas-sul-2026')
    expect([...s.heard.values()].flat()).toEqual([])
    // Generate the #name from the label and preserve its internal spaces.
    await s.channels.renameChannel({ id: ana }, { id: open, name: '', label: 'Vendas  Sul Leste' })
    expect(await nameOf(open)).toBe('vendas-sul-leste')
    expect((await s.chat.snapshot({ id: ana })).conversations.find(c => c.id === open)?.label).toBe('Vendas  Sul Leste')
    expect(await why(s.channels.renameChannel({ id: ana }, { id: open, name: ' # ' }))).toBe('Give the channel a name.')

    // The admin demoted: refused from that commit on. The maker removed: refused as no longer here.
    await s.admin.setBaseRole(FIXTURE.owner, caio, 'member')
    expect(await why(s.channels.renameChannel({ id: caio }, { id: open, name: 'do-caio' }))).toBe(NOT_YOURS)
    expect(await why(s.channels.renameChannel({ id: 'person-never-here' }, { id: open, name: 'de-ninguem' }))).toBe('That person is no longer here.')
    expect(await nameOf(open)).toBe('vendas-sul-leste')
    expect(s.early).toEqual([])
  }, 120_000)

  it("keeps a closed channel's names to its people, gives away no closed channel by a #name, and keeps pairs and DMs as they are", async () => {
    const s = await server()
    const [dora, edu, fabi] = [await newcomer(s, 'Dora Ficticia'), await newcomer(s, 'Edu Ficticio'), await newcomer(s, 'Fabi Ficticia')]
    await s.admin.setBaseRole(FIXTURE.owner, fabi, 'admin')
    const closed = await s.channels.createChannel({ id: dora }, { name: 'conselho', people: [edu] })
    await s.chat.idle()
    s.heard.clear()

    // The owner and an admin outside it: refused as if it weren't there, and they hear nothing.
    const missing = await why(s.channels.renameChannel({ id: fabi }, { id: 'conversation-never-here', name: 'x' }))
    expect(missing).toBe(NOT_AVAILABLE)
    for (const who of [FIXTURE.owner, fabi]) expect(await why(s.channels.renameChannel({ id: who }, { id: closed, name: 'invadido' })), who).toBe(missing)
    // Edu reads it but didn't make it.
    expect(await why(s.channels.renameChannel({ id: edu }, { id: closed, name: 'do-edu' }))).toBe(NOT_YOURS)

    await s.channels.renameChannel({ id: dora }, { id: closed, name: 'conselho-secreto' })
    await s.chat.idle()
    expect(await nameOf(closed)).toBe('conselho-secreto')
    for (const who of [dora, edu]) expect(heardOf(s, who, closed).map((c) => c.name), who).toEqual(['conselho-secreto'])
    for (const who of [FIXTURE.owner, FIXTURE.member, fabi]) {
      expect(s.heard.get(who) ?? [], who).toEqual([])
      expect(await opening(s, who), who).not.toContain('conselho')
    }

    // An open channel asking for the closed one's #name: numbered, without a word, by whoever doesn't read it; refused
    // to whoever does, by hand, and numbered from a label.
    const open = await s.channels.createChannel({ id: fabi }, { name: 'geral-da-fabi' })
    await s.channels.renameChannel({ id: fabi }, { id: open, name: 'conselho-secreto' })
    expect(await nameOf(open)).toBe('conselho-secreto-2')
    const hers = await s.channels.createChannel({ id: dora }, { name: 'rascunho-da-dora' })
    expect(await why(s.channels.renameChannel({ id: dora }, { id: hers, name: 'conselho-secreto' }))).toBe("There's already a #conselho-secreto channel.")
    expect(await why(s.channels.renameChannel({ id: dora }, { id: hers, name: 'conselho-secreto', label: 'Comitê', topic: 'Draft' }))).toBe("There's already a #conselho-secreto channel.")
    expect((await s.chat.snapshot({ id: dora })).conversations.find(c => c.id === hers)).toMatchObject({ name: 'rascunho-da-dora' })
    expect(await opening(s, dora)).not.toContain('Comitê')
    await s.channels.renameChannel({ id: dora }, { id: hers, name: '', label: 'Conselho Secreto' })
    expect(await nameOf(hers)).toBe('conselho-secreto-3')
    // Its own name again: kept, not numbered against itself.
    await s.channels.renameChannel({ id: dora }, { id: hers, name: 'conselho-secreto-3' })
    expect(await nameOf(hers)).toBe('conselho-secreto-3')

    // A conversation between two people: its two are told it has nothing to change, anyone else that it isn't there.
    const pair = await s.channels.openPair({ id: dora }, { personId: edu })
    const pairName = await nameOf(pair)
    expect(await why(s.channels.renameChannel({ id: dora }, { id: pair, name: 'nosso-par', label: 'Dupla' }))).toBe(NOT_YOURS)
    expect(await why(s.channels.renameChannel({ id: edu }, { id: pair, name: 'nosso-par' }))).toBe(NOT_YOURS)
    expect(await why(s.channels.renameChannel({ id: FIXTURE.owner }, { id: pair, name: 'nosso-par' }))).toBe(NOT_AVAILABLE)
    expect(await nameOf(pair)).toBe(pairName)
    expect((await s.chat.snapshot({ id: dora })).conversations.find(c => c.id === pair)).toMatchObject({ name: 'Edu Ficticio', label: 'Edu Ficticio' })
    // Even the owner of a DM cannot give it a channel label.
    const agents = new PostgresAgents(s.pool, s.chat)
    const agent = await agents.create(FIXTURE.owner, { name: 'Pesquisa' })
    const dm = await agents.openDm(FIXTURE.owner, agent.id)
    expect(await why(s.channels.renameChannel({ id: FIXTURE.owner }, { id: dm.id, name: 'meu-dm', label: 'Pessoal' }))).toBe(NOT_AVAILABLE)
    const mine = (await s.chat.snapshot({ id: FIXTURE.owner })).conversations.find(c => c.id === dm.id)
    expect(mine).toMatchObject({ kind: 'dm', name: agent.id })
    expect(mine).not.toHaveProperty('label')
    expect(s.early).toEqual([])
  }, 120_000)

  it('takes turns with other renames, changes of people and messages, telling only whoever reads the channel at each commit', async () => {
    const s = await server()
    const t = await server()
    const [gil, hel, ivo] = [await newcomer(s, 'Gil Ficticio'), await newcomer(s, 'Hel Ficticia'), await newcomer(s, 'Ivo Ficticio')]

    // Two channels asking for one #name at once, from two servers, by makers who read both: one gets it.
    const [a, b] = [await s.channels.createChannel({ id: gil }, { name: 'canal-a' }), await t.channels.createChannel({ id: hel }, { name: 'canal-b' })]
    for (let round = 1; round <= 5; round++) {
      const name = `mesmo-nome-${round}x`
      const out = await Promise.all([s.channels.renameChannel({ id: gil }, { id: a, name }).then(() => 'ok', (e: Error) => e.message), t.channels.renameChannel({ id: hel }, { id: b, name }).then(() => 'ok', (e: Error) => e.message)])
      expect(out.sort(), name).toEqual([`There's already a #${name} channel.`, 'ok'])
      expect((await sql.query('SELECT count(*)::int AS n FROM conversations WHERE name = $1', [name])).rows[0].n, name).toBe(1)
    }

    // A closed channel renamed while its maker takes someone out and someone writes there, on the one server that runs
    // the installation, held at its row until the first change waits there, then let go in either order: whoever was taken out hears nothing of it after being told so, and
    // everyone else's last word on it is what the database holds.
    for (let round = 1; round <= 6; round++) {
      const room = await s.channels.createChannel({ id: gil }, { name: `sala-${round}`, people: [hel, ivo] })
      await s.chat.idle()
      s.heard.clear()
      const hold = await sql.connect()
      try {
        await hold.query('BEGIN')
        await hold.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [room])
        const calls = [
          () => s.channels.renameChannel({ id: gil }, { id: room, name: `sala-${round}-nova` }),
          () => s.chat.setChannelPeople({ id: gil }, { id: room, people: [hel] }),
          () => s.chat.sendMessage({ id: hel }, { conversationId: room, text: `recado ${round}` })
        ]
        const order = round % 2 ? calls : [...calls].reverse()
        const running = order.map((call) => call())
        const waiting = async (): Promise<number> =>
          (await sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`)).rows[0]!.n
        for (const end = Date.now() + 10_000; (await waiting()) < 1; await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('nothing waited for the row')
        await new Promise((r) => setTimeout(r, 100))
        await hold.query('COMMIT')
        await Promise.all(running)
      } finally {
        hold.release()
      }
      await s.chat.idle()
      const stored = await nameOf(room)
      expect(stored, `round ${round}`).toBe(`sala-${round}-nova`)
      const people = (await sql.query<{ person_id: string }>('SELECT person_id FROM conversation_people WHERE conversation_id = $1 ORDER BY person_id', [room])).rows.map((r) => r.person_id)
      expect(people).toEqual([gil, hel].sort())
      // Ivo: told he was taken out, and nothing of the room after that.
      const out = (s.heard.get(ivo) ?? []).findIndex((e) => e.type === 'conversation_removed' && e.id === room)
      expect(out, `round ${round}`).toBeGreaterThanOrEqual(0)
      expect((s.heard.get(ivo) ?? []).slice(out + 1).filter((e) => (e.type === 'conversation' && e.conversation.id === room) || (e.type === 'message' && e.message.conversationId === room)), `round ${round}`).toEqual([])
      // Gil and Hel: the last conversation event each server sent names the room as stored, with its people now.
      for (const who of [gil, hel]) {
        const last = heardOf(s, who, room).at(-1)
        expect(last?.name, `${who} round ${round}`).toBe(stored)
        expect(last?.people?.map((p) => p.id).sort(), `${who} round ${round}`).toEqual(people)
      }
    }
    expect([...s.early, ...t.early]).toEqual([])
  }, 180_000)

  const channelMethods = (s: Server) => {
    const answers = new Map<Method, (call: { person: { id: string }; params: unknown; now: number }) => Promise<unknown>>()
    const pages = { chat: s.chat, register: (m: Method, f: never) => void answers.set(m, f) } as unknown as PostgresChatPages
    serveChannels(pages, s.pool)
    return answers
  }

  it('changes only the label by RPC, once for each reader, and preserves it until explicitly cleared', async () => {
    const s = await server()
    const answers = channelMethods(s)
    const maker = await newcomer(s, 'Nora Ficticia')
    const reader = FIXTURE.member
    const call = (who: string, method: 'createChannel' | 'renameChannel', params: unknown) =>
      answers.get(method)!({ person: { id: who }, params, now: Date.now() })
    const name = 'pauta-mensal'
    const limit = 'Á'.repeat(200)
    const id = (await call(maker, 'createChannel', { name, label: limit, people: [reader], topic: 'Agenda' })) as string
    const channel = async (who: string) => (await s.chat.snapshot({ id: who })).conversations.find(c => c.id === id)
    await s.chat.idle()
    expect(await channel(reader)).toMatchObject({ name, label: limit, topic: 'Agenda' })
    s.heard.clear()

    for (const label of [7, limit + 'X']) {
      await expect(call(maker, 'createChannel', { name: 'invalid-label', label })).rejects.toThrow()
      await expect(call(maker, 'renameChannel', { id, name, label })).rejects.toThrow()
    }
    expect(await why(call(reader, 'renameChannel', { id, name, label: 'Outra' }))).toBe(NOT_YOURS)
    expect(await why(call(FIXTURE.owner, 'renameChannel', { id, name, label: 'Outra' }))).toBe(NOT_AVAILABLE)
    await s.chat.idle()
    expect([...s.heard.values()].flat()).toEqual([])
    expect((await channel(reader))!.label).toBe(limit)

    const label = 'Reunião  de Março'
    await call(maker, 'renameChannel', { id, name, label: `  ${label}  ` })
    await call(maker, 'renameChannel', { id, name, label })
    await s.chat.idle()
    expect([...s.heard.keys()].sort()).toEqual([maker, reader].sort())
    for (const who of [maker, reader]) {
      expect(heardOf(s, who, id)).toEqual([expect.objectContaining({ id, name, label, topic: 'Agenda' })])
      expect(await channel(who)).toMatchObject({ name, label, topic: 'Agenda' })
    }
    expect(await opening(s, FIXTURE.owner)).not.toContain(label)
    const renamed = 'pauta-revista'
    await call(maker, 'renameChannel', { id, name: renamed })
    expect(await channel(reader)).toMatchObject({ name: renamed, label })
    await call(maker, 'renameChannel', { id, name: renamed, label: limit })
    expect((await channel(reader))!.label).toBe(limit)
    await call(maker, 'renameChannel', { id, name: renamed, label: '' })
    await s.chat.idle()
    expect(await channel(reader)).not.toHaveProperty('label')
    expect(heardOf(s, reader, id).map(c => c.label)).toEqual([label, label, limit, undefined])
    expect(s.heard.has(FIXTURE.owner)).toBe(false)
  }, 120_000)

  it('serves renameChannel to signed-in pages, checks its params at the door, and checks the topic', async () => {
    const s = await server()
    const answers = channelMethods(s)
    expect([...answers.keys()].sort()).toEqual(['createChannel', 'deleteConversation', 'leaveChannel', 'openPair', 'passChannel', 'renameChannel', 'restoreChannel', 'setChannelAnswers', 'setChannelMembers', 'setThreads', 'setTopic'])
    const jon = await newcomer(s, 'Jon Ficticio')
    const id = (await answers.get('createChannel')!({ person: { id: jon }, params: { name: 'do-jon' }, now: Date.now() })) as string
    await answers.get('renameChannel')!({ person: { id: jon }, params: { id, name: 'do-jon-novo' }, now: Date.now() })
    expect(await nameOf(id)).toBe('do-jon-novo')
    expect(await why(answers.get('deleteConversation')!({ person: { id: jon }, params: { id: 7 }, now: Date.now() }))).not.toBe('ok')
    expect(await why(answers.get('setTopic')!({ person: { id: jon }, params: { id, topic: 7 }, now: Date.now() }))).not.toBe('ok')
    expect(await why(answers.get('renameChannel')!({ person: { id: jon }, params: { id, name: 7 }, now: Date.now() }))).not.toBe('ok')
    expect(await why(answers.get('renameChannel')!({ person: { id: jon }, params: { id, name: 'x'.repeat(201) }, now: Date.now() }))).not.toBe('ok')
    expect(await nameOf(id)).toBe('do-jon-novo')
    // Threads chosen when it is made, and switched through setThreads; a param of the wrong kind refused at the door.
    const threaded = (await answers.get('createChannel')!({ person: { id: jon }, params: { name: 'do-jon-fios', threads: true }, now: Date.now() })) as string
    expect(await threadsOf(threaded)).toBe(true)
    await answers.get('setThreads')!({ person: { id: jon }, params: { conversationId: threaded, on: false }, now: Date.now() })
    expect(await threadsOf(threaded)).toBe(false)
    expect(await why(answers.get('setThreads')!({ person: { id: jon }, params: { conversationId: threaded, on: 'yes' }, now: Date.now() }))).not.toBe('ok')
    expect(await threadsOf(threaded)).toBe(false)
  }, 120_000)

  it("keeps a channel's threads, saved with its name and topic, by whoever edits it, never on a pair", async () => {
    const s = await server()
    const [kai, lia, mel] = [await newcomer(s, 'Kai Ficticio'), await newcomer(s, 'Lia Ficticia'), await newcomer(s, 'Mel Ficticia')]
    await s.admin.setBaseRole(FIXTURE.owner, mel, 'admin')

    // Made without asking: off, and no event names it. Made asking: on, and everyone who reads it hears it on.
    const plain = await s.channels.createChannel({ id: kai }, { name: 'sem-fios' })
    expect(await threadsOf(plain)).toBe(false)
    s.heard.clear()
    const open = await s.channels.createChannel({ id: kai }, { name: 'com-fios', threads: true })
    await s.chat.idle()
    expect(await threadsOf(open)).toBe(true)
    for (const who of [FIXTURE.owner, kai, lia, mel]) expect(heardOf(s, who, open).at(-1)?.threads, who).toBe(true)
    expect(await opening(s, kai)).toContain('"threads":true')

    // Off and on again by its maker and by an admin; a member who didn't make it is refused and nothing is heard.
    s.heard.clear()
    await s.channels.setThreads({ id: kai }, { conversationId: open, on: false })
    await s.chat.idle()
    expect(await threadsOf(open)).toBe(false)
    for (const who of [kai, lia]) expect(heardOf(s, who, open).map((c) => c.threads), who).toEqual([undefined])
    await s.channels.setThreads({ id: mel }, { conversationId: open, on: true })
    expect(await threadsOf(open)).toBe(true)
    await s.chat.idle()
    s.heard.clear()
    expect(await why(s.channels.setThreads({ id: lia }, { conversationId: open, on: false }))).toBe(NOT_YOURS)
    // Asking for what it already is changes nothing and tells no one.
    await s.channels.setThreads({ id: kai }, { conversationId: open, on: true })
    await s.chat.idle()
    expect(await threadsOf(open)).toBe(true)
    expect([...s.heard.values()].flat()).toEqual([])

    // Name, label, topic and threads commit together and reach each reader in a single event.
    await s.channels.renameChannel({ id: kai }, { id: open, name: 'fios-novos', label: 'Novos Fios', topic: 'Conversas em fios', threads: false })
    await s.chat.idle()
    const row = (await sql.query<{ name: string; label: string | null; topic: string | null; threads: boolean }>('SELECT name, label, topic, threads FROM conversations WHERE id = $1', [open])).rows[0]
    expect(row).toEqual({ name: 'fios-novos', label: 'Novos Fios', topic: 'Conversas em fios', threads: false })
    for (const who of [kai, lia]) {
      const told = heardOf(s, who, open)
      expect(told, who).toHaveLength(1)
      expect(told[0], who).toMatchObject({ name: 'fios-novos', label: 'Novos Fios', topic: 'Conversas em fios' })
      expect(told[0]?.threads, who).toBeUndefined()
    }
    // The name kept, only threads changed: saved through the rename too. A refused name saves none of it.
    await s.channels.renameChannel({ id: kai }, { id: open, name: 'fios-novos', threads: true })
    expect(await threadsOf(open)).toBe(true)
    expect(await why(s.channels.renameChannel({ id: kai }, { id: open, name: 'sem-fios', label: '', topic: 'outro', threads: false }))).toBe("There's already a #sem-fios channel.")
    expect(await threadsOf(open)).toBe(true)
    expect((await s.chat.snapshot({ id: kai })).conversations.find(c => c.id === open)).toMatchObject({ name: 'fios-novos', label: 'Novos Fios', topic: 'Conversas em fios' })
    // A closed channel keeps it too, for its people only.
    const closed = await s.channels.createChannel({ id: kai }, { name: 'fios-fechados', threads: true, people: [lia] })
    expect(await threadsOf(closed)).toBe(true)

    // A pair: its two are told it has nothing to change, anyone else that it isn't there.
    const pair = await s.channels.openPair({ id: kai }, { personId: lia })
    for (const who of [kai, lia]) expect(await why(s.channels.setThreads({ id: who }, { conversationId: pair, on: true })), who).toBe(NOT_YOURS)
    expect(await why(s.channels.setThreads({ id: FIXTURE.owner }, { conversationId: pair, on: true }))).toBe(NOT_AVAILABLE)
    expect(await threadsOf(pair)).toBe(false)
    expect(await why(sql.query('UPDATE conversations SET threads = true WHERE id = $1', [pair]))).toContain('conversations_threads_check')
    expect(s.early).toEqual([])
  }, 120_000)
})
