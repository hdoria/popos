// Making channels and conversations between two people on PostgreSQL (docs/postgres-channels.md): an open channel
// everyone hears of, a closed one only its people do, a #name that gives away no closed channel, a pair that is the
// same one from either side at once and only its two read, permissions read from the database, events only after a
// commit, a removed person refused, each installation apart from the other, and the same conversations after a
// restart. The AI service, where agents are wired, is a stub of the test's own that fails if called: nothing here
// reaches OpenAI. These tests start real PostgreSQL servers in Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { agentChat } from '../src/core/postgres/agent-chat'
import { CHANNEL_NAMES_LOCK, PostgresChannels } from '../src/core/postgres/channels'
import { type ChatDelivery, PostgresChat } from '../src/core/postgres/chat'
import { openAiService } from '../src/core/postgres/openai-responses'
import { PostgresPeople } from '../src/core/postgres/people'
import { AdministrationRefusal, MEMBER_DEFAULTS } from '../src/shared/administration'
import { setLang } from '../src/shared/lang'
import type { CoreEvent } from '../src/shared/rpc'
import type { Conversation } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

const why = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (error) {
    return error instanceof AdministrationRefusal ? `${error.code}: ${error.message}` : (error as Error).message
  }
  return 'ok'
}

describe.skipIf(!PROOF)('channels and conversations between two people on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let sql: Pool // migration credentials: looking from outside the application, and breaking a write on purpose
  const pools: Pool[] = []

  // A server of an installation: its pool, chat, channels, people and administration, and what each person heard,
  // with whether each conversation it heard of was already committed when it heard.
  const server = async (installation: ProofInstallation) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const early: string[] = []
    const deliver = async (out: ChatDelivery[]): Promise<void> => {
      for (const d of out) {
        heard.set(d.to, [...(heard.get(d.to) ?? []), d.event])
        if (d.event.type === 'conversation' && !(await sql.query('SELECT 1 FROM conversations WHERE id = $1', [d.event.conversation.id])).rowCount) early.push(d.event.conversation.id)
      }
    }
    const chat = new PostgresChat(pool, { revocations: revocationsOf(installation), deliver })
    return { pool, chat, channels: new PostgresChannels(pool, chat), people: new PostgresPeople(pool), admin: new PostgresAdministration(pool), heard, early }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server, name = `Person ${++n}`): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  const heardOf = (s: Server, who: string, id: string): Conversation[] => (s.heard.get(who) ?? []).flatMap((e) => (e.type === 'conversation' && e.conversation.id === id ? [e.conversation] : []))
  const heardText = (s: Server, who: string, text: string): boolean => (s.heard.get(who) ?? []).some((e) => e.type === 'message' && e.message.text === text)
  const opened = async (s: Server, who: string): Promise<{ ids: string[]; texts: string[]; conversations: Conversation[] }> => {
    const o = await s.chat.snapshot({ id: who })
    return { ids: o.conversations.map((c) => c.id), texts: o.messages.map((m) => m.text), conversations: o.conversations }
  }

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-channels-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await sql?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('makes an open channel everyone hears of and a closed one only its people do, after the commit, whatever their role', async () => {
    const s = await server(alpha)
    const [ana, bia, caio] = [await newcomer(s, 'Ana Ficticia'), await newcomer(s, 'Bia Ficticia'), await newcomer(s, 'Caio Ficticio')]
    await s.admin.setBaseRole(FIXTURE.owner, caio, 'admin')

    const open = await s.channels.createChannel({ id: ana }, { name: 'Vendas Norte' })
    await s.chat.idle()
    expect((await sql.query('SELECT kind, name, closed, pair, created_by FROM conversations WHERE id = $1', [open])).rows).toEqual([{ kind: 'channel', name: 'vendas-norte', closed: false, pair: false, created_by: ana }])
    for (const who of [FIXTURE.owner, FIXTURE.member, ana, bia, caio]) {
      expect(heardOf(s, who, open), who).toEqual([expect.objectContaining({ id: open, kind: 'channel', name: 'vendas-norte', createdBy: ana, unread: 0 })])
      expect((await opened(s, who)).ids, who).toContain(open)
    }

    // Closed: its maker and the people picked; an id no one here has, and one of the other installation, are left out.
    const label = 'Gestão e Finanças'
    const closed = await s.channels.createChannel({ id: ana }, { name: 'diretoria', label: `  ${label}  `, people: [bia, 'person-never-here', 'person-of-another-installation'] })
    await s.chat.idle()
    expect((await sql.query('SELECT person_id FROM conversation_people WHERE conversation_id = $1 ORDER BY person_id', [closed])).rows.map((r) => r.person_id)).toEqual([ana, bia].sort())
    for (const who of [ana, bia]) {
      expect(heardOf(s, who, closed), who).toEqual([expect.objectContaining({ id: closed, name: 'diretoria', label, people: expect.arrayContaining([expect.objectContaining({ id: ana }), expect.objectContaining({ id: bia })]) })])
      expect((await opened(s, who)).conversations.find(c => c.id === closed), who).toMatchObject({ name: 'diretoria', label })
    }
    // The owner and an admin outside it: not its name, not its messages, not a search hit, not an event.
    await s.chat.sendMessage({ id: bia }, { conversationId: closed, text: 'Pauta reservada da diretoria' })
    await s.chat.idle()
    expect(heardText(s, ana, 'Pauta reservada da diretoria')).toBe(true)
    for (const who of [FIXTURE.owner, caio, FIXTURE.member]) {
      expect(heardOf(s, who, closed), who).toEqual([])
      expect(heardText(s, who, 'Pauta reservada da diretoria'), who).toBe(false)
      const o = await opened(s, who)
      expect(o.ids, who).not.toContain(closed)
      expect(JSON.stringify(o), who).not.toContain('diretoria')
      expect(JSON.stringify(o), who).not.toContain(label)
      expect(JSON.stringify(s.heard.get(who) ?? []), who).not.toContain(label)
      expect(await s.chat.searchMessages({ id: who }, { q: 'reservada' }), who).toEqual([])
      expect(await why(s.chat.olderMessages({ id: who }, { conversationId: closed, before: Date.now() + 1 })), who).not.toBe('ok')
      expect(await why(s.chat.sendMessage({ id: who }, { conversationId: closed, text: 'entrando' })), who).not.toBe('ok')
    }
    expect(s.early).toEqual([])

    // A #name the person reads is refused; one only a closed channel they don't read has gets a number, without a word.
    expect(await why(s.channels.createChannel({ id: ana }, { name: 'diretoria' }))).toBe("There's already a #diretoria channel.")
    expect(await why(s.channels.createChannel({ id: bia }, { name: 'vendas-norte' }))).toBe("There's already a #vendas-norte channel.")
    expect(await why(s.channels.createChannel({ id: bia }, { name: 'vendas-norte', label: 'A filial' }))).toBe("There's already a #vendas-norte channel.")
    const other = await s.channels.createChannel({ id: caio }, { name: 'diretoria' })
    expect((await sql.query('SELECT name FROM conversations WHERE id = $1', [other])).rows[0].name).toBe('diretoria-2')
    // Made from a typed label: numbered, never refused. With neither, refused.
    const labeled = await s.channels.createChannel({ id: bia }, { name: '', label: 'Vendas Norte' })
    expect((await sql.query('SELECT name FROM conversations WHERE id = $1', [labeled])).rows[0].name).toBe('vendas-norte-2')
    expect((await opened(s, bia)).conversations.find(c => c.id === labeled)).toMatchObject({ name: 'vendas-norte-2', label: 'Vendas Norte' })
    expect(await why(s.channels.createChannel({ id: bia }, { name: '  ' }))).toBe('Give the channel a name.')

    // Two people asking for the same #name at once: one channel, and the other is told it exists.
    for (let round = 1; round <= 5; round++) {
      const name = `ao-mesmo-tempo-${round}x`
      const asked = await Promise.all([ana, bia, caio, FIXTURE.member].map((who) => s.channels.createChannel({ id: who }, { name }).catch((e: Error) => e.message)))
      expect(asked.filter((x) => x === `There's already a #${name} channel.`), name).toHaveLength(3)
      expect((await sql.query('SELECT count(*)::int AS n FROM conversations WHERE name = $1', [name])).rows[0].n, name).toBe(1)
    }

    // Someone who sees only the channels picked for them sees the open one they make, as on SQLite.
    const dani = await newcomer(s, 'Dani Ficticia')
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [dani, { mode: 'picked', sectors: [], agents: [], channels: [] }])
    const hers = await s.channels.createChannel({ id: dani }, { name: 'so-dela' })
    await s.chat.idle()
    expect((await opened(s, dani)).ids).toEqual([hers])
    expect(heardOf(s, dani, hers)).toHaveLength(1)
    expect((await opened(s, FIXTURE.owner)).ids).toContain(hers)
  }, 120_000)

  it('keeps a restricted maker on the channels they make, closed ones opened later and several made at once', async () => {
    const s = await server(alpha)
    const eli = await newcomer(s, 'Eli Ficticio')
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [eli, { mode: 'picked', sectors: [], agents: [], channels: [] }])
    const granted = async (): Promise<string[]> => (await sql.query<{ channels: string[] }>(`SELECT access->'channels' AS channels FROM people WHERE id = $1`, [eli])).rows[0]!.channels
    // Closed to Eli alone, then opened to everyone: Eli still reads it, as the rest of the team now does.
    const alone = await s.channels.createChannel({ id: eli }, { name: 'so-do-eli', people: [] })
    await s.chat.setChannelPeople({ id: eli }, { id: alone, people: null })
    expect((await sql.query('SELECT closed FROM conversations WHERE id = $1', [alone])).rows[0].closed).toBe(false)
    expect((await opened(s, eli)).ids).toContain(alone)
    expect((await opened(s, FIXTURE.member)).ids).toContain(alone)
    // Several at once, open and closed, from two servers: every one of them stays Eli's.
    const t = await server(alpha)
    const made = await Promise.all([
      s.channels.createChannel({ id: eli }, { name: 'eli-a' }),
      t.channels.createChannel({ id: eli }, { name: 'eli-b', people: [] }),
      s.channels.createChannel({ id: eli }, { name: 'eli-c' }),
      t.channels.createChannel({ id: eli }, { name: 'eli-d', people: [FIXTURE.member] })
    ])
    expect((await granted()).sort()).toEqual([alone, ...made].sort())
    expect((await opened(s, eli)).ids).toEqual(expect.arrayContaining([alone, ...made]))
    // Someone who sees everything gets no list of picked channels.
    const ida = await newcomer(s, 'Ida Ficticia')
    await s.channels.createChannel({ id: ida }, { name: 'da-ida', people: [] })
    expect((await sql.query('SELECT access FROM people WHERE id = $1', [ida])).rows[0].access).toBeNull()
  }, 120_000)

  it('refuses the second of two same-name channels a restricted maker asks for at once, reading them after the name lock', async () => {
    const s = await server(alpha)
    const ugo = await newcomer(s, 'Ugo Ficticio')
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [ugo, { mode: 'picked', sectors: [], agents: [], channels: [] }])
    // Hold the names lock until both requests are waiting, then let them proceed one at a time.
    const hold = await sql.connect()
    try {
      await hold.query('SELECT pg_advisory_lock($1)', [CHANNEL_NAMES_LOCK])
      const asked = [0, 1].map(() => s.channels.createChannel({ id: ugo }, { name: 'mesmo-nome' }).catch((e: Error) => e.message))
      const waiting = async (): Promise<number> => (await sql.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND objid = $1::bigint % 4294967296`, [CHANNEL_NAMES_LOCK])).rows[0]!.n
      for (const end = Date.now() + 10_000; (await waiting()) < 2; await new Promise((r) => setTimeout(r, 20))) if (Date.now() > end) throw new Error('the two requests never waited for the names')
      await hold.query('SELECT pg_advisory_unlock($1)', [CHANNEL_NAMES_LOCK])
      const out = await Promise.all(asked)
      expect(out.filter((x) => x === "There's already a #mesmo-nome channel.")).toHaveLength(1)
    } finally {
      await hold.query('SELECT pg_advisory_unlock_all()')
      hold.release()
    }
    expect((await sql.query(`SELECT name FROM conversations WHERE name LIKE 'mesmo-nome%' ORDER BY name`)).rows.map((r) => r.name)).toEqual(['mesmo-nome'])
  }, 120_000)

  it('reads create_channels and post from the database, whatever a page offers, and keeps reading when post goes', async () => {
    const s = await server(alpha)
    const eva = await newcomer(s, 'Eva Ficticia')
    const room = await s.channels.createChannel({ id: eva }, { name: 'da-eva' })
    await s.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'Antes da troca de regras' })
    const before = (await sql.query('SELECT count(*)::int AS n FROM conversations')).rows[0].n
    try {
      await s.admin.setMemberPermissions(FIXTURE.owner, MEMBER_DEFAULTS.filter((p) => p !== 'create_channels' && p !== 'post'))
      // What came before is still being delivered: let it arrive, then listen.
      await s.chat.idle()
      s.heard.clear()
      expect(await why(s.channels.createChannel({ id: eva }, { name: 'sem-permissao' }))).toBe("You can't create channels. Ask whoever runs this installation.")
      expect(await why(s.channels.createChannel({ id: eva }, { name: 'fechado', people: [FIXTURE.member] }))).toMatch(/can't create channels/)
      expect(await why(s.chat.sendMessage({ id: eva }, { conversationId: room, text: 'sem post' }))).toBe("not-allowed: You can't send messages. Ask whoever runs this installation.")
      // A new conversation with someone needs post too; nothing is made.
      expect(await why(s.channels.openPair({ id: eva }, { personId: FIXTURE.member }))).toBe("You can't send messages. Ask whoever runs this installation.")
      expect((await sql.query('SELECT count(*)::int AS n FROM conversations')).rows[0].n).toBe(before)
      await s.chat.idle()
      expect([...s.heard.values()].flat()).toEqual([])
      // What she reads, she still reads.
      expect((await opened(s, eva)).texts).toContain('Antes da troca de regras')
      expect((await s.chat.olderMessages({ id: eva }, { conversationId: room, before: Date.now() + 1 })).messages.map((m) => m.text)).toContain('Antes da troca de regras')
      // A role that gives create_channels back, and the admins, who have everything.
      const { role } = await s.admin.createRole(FIXTURE.owner, { name: 'Abre canais', permissions: ['create_channels'] })
      await s.admin.setPersonRoles(FIXTURE.owner, eva, [role.id])
      expect(await why(s.channels.createChannel({ id: eva }, { name: 'com-papel' }))).toBe('ok')
      await s.admin.setPersonRoles(FIXTURE.owner, eva, [])
      expect(await why(s.channels.createChannel({ id: eva }, { name: 'sem-papel' }))).toMatch(/can't create channels/)
      await s.admin.deleteRole(FIXTURE.owner, role.id)
      // A pair that exists opens without post: reading isn't writing.
      await s.admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
      const pair = await s.channels.openPair({ id: eva }, { personId: FIXTURE.member })
      await s.admin.setMemberPermissions(FIXTURE.owner, MEMBER_DEFAULTS.filter((p) => p !== 'post'))
      expect(await s.channels.openPair({ id: eva }, { personId: FIXTURE.member })).toBe(pair)
      expect(await why(s.chat.sendMessage({ id: eva }, { conversationId: pair, text: 'oi' }))).toMatch(/^not-allowed/)
    } finally {
      await s.admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
    }
  }, 120_000)

  it('opens one conversation per two people, from either side and at once, that only the two of them read', async () => {
    const [s, t] = [await server(alpha), await server(alpha)]
    const people = [await newcomer(s, 'Fabi Ficticia'), await newcomer(s, 'Gui Ficticio'), await newcomer(s, 'Hana Ficticia'), await newcomer(s, 'Igor Ficticio')]
    const [fabi, gui, hana] = people as [string, string, string, string]
    const caio = await newcomer(s, 'Admin Ficticio')
    await s.admin.setBaseRole(FIXTURE.owner, caio, 'admin')
    // Each pair asked for four times at once, two from each side, through two servers.
    for (const [a, b] of [[fabi, gui], [gui, hana], [hana, fabi], [people[3]!, FIXTURE.owner]] as const) {
      const ids = await Promise.all([s.channels.openPair({ id: a }, { personId: b }), t.channels.openPair({ id: b }, { personId: a }), t.channels.openPair({ id: a }, { personId: b }), s.channels.openPair({ id: b }, { personId: a })])
      expect(new Set(ids).size, `${a} ${b}`).toBe(1)
      const rows = (await sql.query('SELECT id, kind, closed, pair FROM conversations WHERE pair AND name = $1', [`pair-${[a, b].sort().join('-')}`])).rows
      expect(rows).toEqual([{ id: ids[0], kind: 'channel', closed: true, pair: true }])
      expect((await sql.query('SELECT person_id FROM conversation_people WHERE conversation_id = $1 ORDER BY person_id', [ids[0]])).rows.map((r) => r.person_id)).toEqual([a, b].sort())
    }
    await Promise.all([s.chat.idle(), t.chat.idle()])
    const pair = await s.channels.openPair({ id: fabi }, { personId: gui })
    // Each of the two hears of it once, named after the other; the opening says the same.
    for (const [who, other] of [[fabi, 'Gui Ficticio'], [gui, 'Fabi Ficticia']] as const) {
      const told = [...heardOf(s, who, pair), ...heardOf(t, who, pair)]
      expect(told, who).toEqual([expect.objectContaining({ id: pair, kind: 'channel', pair: true, name: other, label: other })])
      expect((await opened(s, who)).conversations.find((c) => c.id === pair), who).toMatchObject({ pair: true, name: other })
    }
    await s.chat.sendMessage({ id: fabi }, { conversationId: pair, text: 'So entre nos dois' })
    await s.chat.idle()
    expect(heardText(s, gui, 'So entre nos dois')).toBe(true)
    // No one else: not the owner, not an admin, not a third person, by opening, page, thread, search or event.
    for (const who of [FIXTURE.owner, caio, hana]) {
      expect(heardOf(s, who, pair), who).toEqual([])
      expect(heardText(s, who, 'So entre nos dois'), who).toBe(false)
      expect((await opened(s, who)).ids, who).not.toContain(pair)
      expect(await s.chat.searchMessages({ id: who }, { q: 'entre nos' }), who).toEqual([])
      expect(await why(s.chat.olderMessages({ id: who }, { conversationId: pair, before: Date.now() + 1 })), who).not.toBe('ok')
      const root = (await sql.query('SELECT id FROM messages WHERE conversation_id = $1', [pair])).rows[0].id as string
      expect(await why(s.chat.threadMessages({ id: who }, { rootId: root })), who).not.toBe('ok')
      expect(await why(s.chat.sendMessage({ id: who }, { conversationId: pair, text: 'posso entrar?' })), who).not.toBe('ok')
      expect(await why(s.chat.markRead({ id: who }, { conversationId: pair })), who).not.toBe('ok')
    }
    // Who reads a pair doesn't change: not by its two, not by the owner.
    for (const who of [fabi, FIXTURE.owner]) await s.chat.setChannelPeople({ id: who }, { id: pair, people: [fabi, gui, FIXTURE.owner, caio] })
    await s.chat.setChannelPeople({ id: fabi }, { id: pair, people: null })
    expect((await sql.query('SELECT person_id FROM conversation_people WHERE conversation_id = $1 ORDER BY person_id', [pair])).rows.map((r) => r.person_id)).toEqual([fabi, gui].sort())
    expect((await sql.query('SELECT closed, pair FROM conversations WHERE id = $1', [pair])).rows[0]).toEqual({ closed: true, pair: true })
    // Oneself, someone never here: refused alike.
    expect(await why(s.channels.openPair({ id: fabi }, { personId: fabi }))).toBe("That person isn't here any more.")
    expect(await why(s.channels.openPair({ id: fabi }, { personId: 'person-never-here' }))).toBe("That person isn't here any more.")
    expect(s.early).toEqual([])
    expect(t.early).toEqual([])
  }, 120_000)

  it('refuses a removed person on either side, and their writing, and keeps the conversation for whoever stays', async () => {
    const s = await server(alpha)
    const [joana, leo] = [await newcomer(s, 'Joana Ficticia'), await newcomer(s, 'Leo Ficticio')]
    const pair = await s.channels.openPair({ id: joana }, { personId: leo })
    const room = await s.channels.createChannel({ id: leo }, { name: 'do-leo', people: [joana] })
    await s.chat.sendMessage({ id: leo }, { conversationId: pair, text: 'Antes de sair' })
    await s.admin.removePerson(FIXTURE.owner, leo)
    expect(await why(s.channels.openPair({ id: joana }, { personId: leo }))).toBe("That person isn't here any more.")
    expect(await why(s.channels.openPair({ id: leo }, { personId: joana }))).toBe('That person is no longer here.')
    expect(await why(s.channels.createChannel({ id: leo }, { name: 'depois-de-sair' }))).toBe('That person is no longer here.')
    expect(await why(s.chat.sendMessage({ id: leo }, { conversationId: pair, text: 'ainda aqui' }))).toBe('That person is no longer here.')
    expect(await why(s.chat.sendMessage({ id: leo }, { conversationId: room, text: 'ainda aqui' }))).toBe('That person is no longer here.')
    // A new channel can't take someone removed in.
    const later = await s.channels.createChannel({ id: joana }, { name: 'sem-o-leo', people: [leo] })
    expect((await sql.query('SELECT person_id FROM conversation_people WHERE conversation_id = $1', [later])).rows.map((r) => r.person_id)).toEqual([joana])
    // What was said stays Joana's to read.
    const o = await opened(s, joana)
    expect(o.ids).toEqual(expect.arrayContaining([pair, room]))
    expect(o.texts).toContain('Antes de sair')
    expect((await sql.query(`SELECT count(*)::int AS n FROM messages WHERE text = 'ainda aqui'`)).rows[0].n).toBe(0)
  }, 120_000)

  it('says nothing of a change that failed to commit', async () => {
    const s = await server(alpha)
    const [maya, nico] = [await newcomer(s, 'Maya Ficticia'), await newcomer(s, 'Nico Ficticio')]
    await sql.query(`CREATE FUNCTION test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused by the test'; END $$`)
    await sql.query(`CREATE TRIGGER test_refuse BEFORE INSERT ON conversation_people FOR EACH ROW WHEN (NEW.person_id = '${nico}') EXECUTE FUNCTION test_refuse()`)
    try {
      // What came before is still being delivered: let it arrive, then listen.
      await s.chat.idle()
      s.heard.clear()
      const count = async (): Promise<number> => (await sql.query('SELECT count(*)::int AS n FROM conversations')).rows[0].n
      const before = await count()
      await expect(s.channels.openPair({ id: maya }, { personId: nico })).rejects.toThrow(/refused by the test/)
      await expect(s.channels.createChannel({ id: maya }, { name: 'com-o-nico', label: 'Reunião com Nico', people: [nico] })).rejects.toThrow(/refused by the test/)
      await s.chat.idle()
      expect(await count()).toBe(before)
      expect([...s.heard.values()].flat()).toEqual([])
    } finally {
      await sql.query('DROP TRIGGER test_refuse ON conversation_people')
      await sql.query('DROP FUNCTION test_refuse()')
    }
    // Once writing works again, the same calls make them, and are heard.
    const pair = await s.channels.openPair({ id: maya }, { personId: nico })
    await s.chat.idle()
    expect(heardOf(s, nico, pair)).toHaveLength(1)
  }, 120_000)

  it('keeps each installation to its own, and comes back the same after a restart', async () => {
    const a = await server(alpha)
    const b = await server(beta)
    const alphaBefore = await opened(b, FIXTURE.owner)
    const closed = await a.channels.createChannel({ id: FIXTURE.owner }, { name: 'so-na-alpha', label: 'Só na Alpha', people: [FIXTURE.member] })
    const alphaPair = await a.channels.openPair({ id: FIXTURE.member }, { personId: FIXTURE.owner })
    // Beta, with the same people's ids, knows nothing of them, and its own pair is another one.
    expect(await opened(b, FIXTURE.owner)).toEqual(alphaBefore)
    expect(JSON.stringify(await opened(b, FIXTURE.member))).not.toContain('so-na-alpha')
    expect(JSON.stringify(await opened(b, FIXTURE.member))).not.toContain('Só na Alpha')
    const betaPair = await b.channels.openPair({ id: FIXTURE.owner }, { personId: FIXTURE.member })
    expect(betaPair).not.toBe(alphaPair)
    const betaSql = new pg.Pool(connection(beta, 'admin'))
    try {
      expect((await betaSql.query('SELECT count(*)::int AS n FROM conversations WHERE id = ANY($1)', [[closed, alphaPair]])).rows[0].n).toBe(0)
    } finally {
      await betaSql.end()
    }
    // Another server of alpha, as after a restart: the same channel and pair, and opening the pair again is the same.
    const again = await server(alpha)
    expect((await opened(again, FIXTURE.member)).ids).toEqual(expect.arrayContaining([closed, alphaPair]))
    expect((await opened(again, FIXTURE.member)).conversations.find(c => c.id === closed)).toMatchObject({ name: 'so-na-alpha', label: 'Só na Alpha' })
    expect(await again.channels.openPair({ id: FIXTURE.owner }, { personId: FIXTURE.member })).toBe(alphaPair)
  }, 120_000)

  it('calls no agent from a conversation between two people, where agents are wired: an @handle there is text', async () => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    let called = 0
    const service = openAiService({ TUCANO_OPENAI_API_KEY: 'sk-test-not-a-real-key-0000' }, () => {
      called++
      return Promise.reject(new Error('no AI service in this test'))
    })!
    const wired = agentChat(pool, { revocations: revocationsOf(alpha), service })
    await wired.replies.start()
    try {
      const agent = await wired.agents.create(FIXTURE.owner, { name: 'Lia', handle: 'lia' })
      const channels = new PostgresChannels(pool, wired.chat)
      const pair = await channels.openPair({ id: FIXTURE.member }, { personId: FIXTURE.owner })
      const sent = await wired.chat.sendMessage({ id: FIXTURE.member }, { conversationId: pair, text: '@lia pode resumir?' })
      await wired.replies.idle()
      await wired.chat.idle()
      expect(sent?.text).toBe('@lia pode resumir?')
      expect((await sql.query('SELECT count(*)::int AS n FROM agent_replies WHERE request_id = $1', [sent!.id])).rows[0].n).toBe(0)
      expect((await sql.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND author_kind = 'agent'`, [pair])).rows[0].n).toBe(0)
      expect(called).toBe(0)
      // In a channel made here, the same @ does call it: the agents domain is the one deciding.
      const room = await channels.createChannel({ id: FIXTURE.member }, { name: 'com-a-lia' })
      const asked = await wired.chat.sendMessage({ id: FIXTURE.member }, { conversationId: room, text: '@lia pode resumir?' })
      await wired.replies.idle()
      expect((await sql.query('SELECT agent_id FROM agent_replies WHERE request_id = $1', [asked!.id])).rows).toEqual([{ agent_id: agent.id }])
    } finally {
      await wired.replies.stop()
    }
  }, 120_000)

  it('only lets an administrator delete an open channel and the current keeper delete a closed one, even when archived', async () => {
    const s = await server(alpha)
    const maker = { id: await newcomer(s) }
    const keeper = { id: await newcomer(s) }
    const admin = { id: await newcomer(s) }
    const owner = { id: FIXTURE.owner }
    await s.admin.setBaseRole(owner.id, admin.id, 'admin')
    const pair = await s.channels.openPair(owner, { personId: maker.id })
    for (const who of [owner, maker]) await expect(s.channels.deleteConversation(who, { id: pair })).rejects.toThrow(/two people/)
    const open = await s.channels.createChannel(maker, { name: 'open for removal' })
    await expect(s.channels.deleteConversation(maker, { id: open })).rejects.toThrow(/admin/i)
    expect((await opened(s, maker.id)).ids).toContain(open)
    await s.channels.deleteConversation(admin, { id: open })
    expect((await opened(s, maker.id)).ids).not.toContain(open)

    const id = await s.channels.createChannel(maker, { name: 'private notes', people: [admin.id, keeper.id] })
    await s.channels.passChannel(maker, { id, to: keeper.id })
    await s.channels.deleteConversation(owner, { id })
    for (const who of [maker, admin]) await expect(s.channels.deleteConversation(who, { id })).rejects.toThrow()
    expect((await opened(s, keeper.id)).ids).toContain(id)
    await s.chat.idle()
    s.heard.clear()
    await s.channels.deleteConversation(keeper, { id })
    await s.chat.idle()
    expect([...s.heard.keys()].sort()).toEqual([maker.id, admin.id, keeper.id].sort())
    for (const [to, events] of s.heard) expect(events).toEqual([{ type: 'conversation_removed', id, for: to }])
    const log = (await sql.query("SELECT person_id, detail FROM activity WHERE target = $1 AND kind = 'channel.deleted'", [id])).rows
    expect(log).toEqual([{ person_id: keeper.id, detail: JSON.stringify({ closed: true }) }])
    expect((await opened(s, maker.id)).ids).toContain(pair)

    const solo = await s.channels.createChannel(keeper, { name: 'archive for removal', people: [] })
    await s.channels.leaveChannel(keeper, { id: solo })
    expect((await opened(s, keeper.id)).conversations.find((c) => c.id === solo)?.archived).toBe(true)
    await s.channels.deleteConversation(keeper, { id: solo })
    expect((await opened(s, keeper.id)).ids).not.toContain(solo)
  }, 90_000)
})
