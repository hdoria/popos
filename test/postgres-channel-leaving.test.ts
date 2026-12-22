// Leaving a closed channel, passing it on, setting it aside and bringing it back on PostgreSQL, and a channel's fixed
// agents (docs/postgres-channels.md): the channel rules, decided in the
// database from the caller's id; whoever leaves is taken out as when the keeper takes them out (recorded in the
// revocation registry before the commit, dropped from their pages, refused from then on); a new keeper said in the
// channel; events only after the commit, only to who reads the channel then. These tests start real PostgreSQL
// servers in Docker, so they run only with POSTGRES_PROOF=1. The people, agents and names are made up.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresChannels } from '../src/core/postgres/channels'
import { type ChatDelivery, PostgresChat } from '../src/core/postgres/chat'
import { PostgresPeople } from '../src/core/postgres/people'
import type { RevocationLog } from '../src/core/postgres/revocations'
import type { PostgresChatPages } from '../src/server/postgres-chat'
import { serveChannels } from '../src/server/postgres-channels'
import { setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Conversation } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const NOT_AVAILABLE = "That channel isn't available to you."
const NOT_YOURS = 'Only whoever created the channel or an admin changes its name, topic, agents and settings.'
const SET_ASIDE = 'This group is set aside. Bring it back to write here.'

const why = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
  } catch (error) {
    return (error as Error).message
  }
  return 'ok'
}

describe.skipIf(!PROOF)('leaving, passing on and setting aside a closed channel on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let sql: Pool
  const pools: Pool[] = []

  // A server of the installation and what each person heard, in order.
  const server = async (revocations?: RevocationLog) => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const deliver = (out: ChatDelivery[]): void => {
      for (const d of out) heard.set(d.to, [...(heard.get(d.to) ?? []), d.event])
    }
    const chat = new PostgresChat(pool, { revocations: revocations ?? revocationsOf(alpha), deliver })
    return { pool, chat, channels: new PostgresChannels(pool, chat), people: new PostgresPeople(pool), admin: new PostgresAdministration(pool), heard }
  }
  type Server = Awaited<ReturnType<typeof server>>
  let n = 0
  const newcomer = async (s: Server, name = `Pessoa ${++n}`): Promise<string> => {
    const { code } = await s.admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await s.people.join(code, name)
    if ('error' in out) throw new Error(out.error)
    return out.person.id
  }
  // What a person heard of one conversation: `conversation` with its keeper and people, `removed`, or a line said there.
  const heardOf = (s: Server, who: string, id: string): string[] =>
    (s.heard.get(who) ?? []).flatMap((e) => {
      if (e.type === 'conversation' && e.conversation.id === id) return [`conversation keeper=${e.conversation.createdBy} people=${(e.conversation.people ?? []).map((p) => p.id).sort().join(',')}${e.conversation.archived ? ' archived' : ''}`]
      if (e.type === 'conversation_removed' && e.id === id) return ['removed']
      if (e.type === 'message' && e.message.conversationId === id) return [`${e.message.author.kind}: ${e.message.text}`]
      return []
    })
  const row = async (id: string) =>
    (await sql.query<{ created_by: string; kept_at: string | null; archived: boolean; closed: boolean; agent_ids: string[] }>('SELECT created_by, kept_at, archived, closed, agent_ids FROM conversations WHERE id = $1', [id])).rows[0]!
  const peopleIn = async (id: string): Promise<string[]> => (await sql.query<{ person_id: string }>('SELECT person_id FROM conversation_people WHERE conversation_id = $1 ORDER BY person_id', [id])).rows.map((r) => r.person_id)
  const revocations = async (id: string): Promise<number> => (await sql.query('SELECT 1 FROM channel_revocations WHERE conversation_id = $1', [id])).rowCount ?? 0
  const openingHas = async (s: Server, who: string, id: string): Promise<Conversation | undefined> => (await s.chat.snapshot({ id: who })).conversations.find((c) => c.id === id)

  beforeAll(async () => {
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-leaving-')), 'proof')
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

  it('refreshes the group when a reader leaves the team and announces only a change of keeper', async () => {
    const s = await server()
    const [a, b] = [await newcomer(s), await newcomer(s)]
    const [noa, eva] = [await newcomer(s, 'Noa Ficticia'), await newcomer(s, 'Eva Ficticia')]
    // The first active reader joined the group earlier but sorts last by id.
    const [first, last, name]: [string, string, string] = noa > eva ? [noa, eva, 'Noa Ficticia'] : [eva, noa, 'Eva Ficticia']
    const now = Date.now()
    const id = await s.channels.createChannel({ id: a }, { name: 'sucessao', people: [b] }, now)
    await s.chat.setChannelPeople({ id: a }, { id, people: [b, first] }, now + 1)
    await s.chat.setChannelPeople({ id: a }, { id, people: [b, first, last] }, now + 2)
    await s.chat.idle()
    s.heard.clear()

    const left = await s.admin.removePerson(FIXTURE.owner, b, now + 3)
    expect(left.changedChannels).toEqual([id])
    expect(left.keeperMessages?.[id]).toBeUndefined()
    await s.chat.refreshChannel(id, left.keeperMessages?.[id])
    await s.chat.idle()
    const active = [a, first, last]
    expect([...s.heard.keys()].sort()).toEqual([...active].sort())
    for (const who of active) {
      expect(heardOf(s, who, id)).toEqual([`conversation keeper=${a} people=${[...active].sort().join(',')}`])
      expect((await openingHas(s, who, id))?.people?.map(p => p.id)).toEqual(active)
    }
    expect((await sql.query('SELECT 1 FROM messages WHERE conversation_id = $1', [id])).rowCount).toBe(0)
    expect(await why(s.channels.passChannel({ id: a }, { id, to: b }))).toBe("Pick someone who's in the group.")
    expect(await why(s.channels.leaveChannel({ id: a }, { id, to: b }))).toBe('Before leaving, pick who looks after the group.')

    s.heard.clear()
    const changes = await s.admin.removePerson(FIXTURE.owner, a, now + 4)
    expect(changes.changedChannels).toEqual([id])
    expect(changes.keeperMessages).toEqual({ [id]: expect.any(String) })
    const messageId = changes.keeperMessages?.[id]
    const line = { id: messageId, author: { kind: 'system' }, text: expect.stringContaining(name) }
    // The line belongs to the committed history even before the server refreshes the channel.
    expect((await s.chat.snapshot({ id: first })).messages.filter(m => m.conversationId === id)).toMatchObject([line])
    await s.chat.refreshChannel(id, messageId)
    await s.chat.idle()
    expect([...s.heard.keys()].sort()).toEqual([first, last].sort())
    for (const who of [first, last]) {
      const room = await openingHas(s, who, id)
      expect(room).toMatchObject({ createdBy: first, keptAt: now + 4, unread: 0 })
      expect(room?.people?.map(p => p.id)).toEqual([first, last])
      expect(heardOf(s, who, id).sort()).toEqual([`conversation keeper=${first} people=${[first, last].sort().join(',')}`, expect.stringContaining(name)])
      expect(s.heard.get(who)?.flatMap(e => e.type === 'message' ? [e.message] : [])).toMatchObject([line])
    }
    await s.channels.renameChannel({ id: first }, { id, name: 'continuidade' })
    expect((await row(id)).created_by).toBe(first)
  }, 120_000)

  it('never adds an outsider or announces a successor when the last reader leaves the installation', async () => {
    const s = await server()
    const maker = await newcomer(s)
    const id = await s.channels.createChannel({ id: maker }, { name: 'sem-leitores', people: [] })
    await s.chat.idle()
    s.heard.clear()
    const changes = await s.admin.leave(maker)
    expect(changes.keeperMessages).toBeUndefined()
    await s.chat.refreshChannel(id)
    await s.chat.idle()
    expect(s.heard.size).toBe(0)
    expect(await openingHas(s, FIXTURE.owner, id)).toBeUndefined()
    expect((await sql.query('SELECT 1 FROM messages WHERE conversation_id = $1', [id])).rowCount).toBe(0)
  })

  it('sends a delayed keeper announcement only to readers still present who had joined before it was written', async () => {
    const s = await server()
    const [maker, next, leaving, late] = [await newcomer(s), await newcomer(s), await newcomer(s), await newcomer(s)]
    const now = Date.now()
    const id = await s.channels.createChannel({ id: maker }, { name: 'aviso-atrasado', people: [next] }, now)
    await s.chat.setChannelPeople({ id: maker }, { id, people: [next, leaving] }, now + 1)
    const changes = await s.admin.removePerson(FIXTURE.owner, maker, now + 2)
    expect(changes.keeperMessages?.[id]).toEqual(expect.any(String))
    // Same millisecond, later transaction. The new reader gets the group, but not the earlier announcement.
    await s.chat.setChannelPeople({ id: next }, { id, people: [late] }, now + 2)
    await s.chat.idle()
    s.heard.clear()
    await s.chat.refreshChannel(id, changes.keeperMessages?.[id])
    await s.chat.idle()
    const update = `conversation keeper=${next} people=${[next, late].sort().join(',')}`
    expect(heardOf(s, late, id)).toEqual([update])
    expect(heardOf(s, next, id)).toContain(update)
    expect(s.heard.get(next)?.flatMap(e => e.type === 'message' ? [e.message.id] : [])).toEqual([changes.keeperMessages?.[id]])
    for (const who of [leaving, maker, FIXTURE.owner]) expect(heardOf(s, who, id)).toEqual([])
  }, 120_000)

  it('skips a live announcement dated before the reader joined even when the sequence is later', async () => {
    const s = await server()
    const [maker, next, recent] = [await newcomer(s), await newcomer(s), await newcomer(s)]
    const now = Date.now()
    const id = await s.channels.createChannel({ id: maker }, { name: 'relogios', people: [next] }, now)
    await s.chat.setChannelPeople({ id: maker }, { id, people: [next, recent] }, now + 5)
    const changes = await s.admin.removePerson(FIXTURE.owner, maker, now + 1)
    await s.chat.idle()
    s.heard.clear()
    await s.chat.refreshChannel(id, changes.keeperMessages?.[id])
    await s.chat.idle()
    expect(heardOf(s, next, id).some(e => e.startsWith('system:'))).toBe(true)
    expect(heardOf(s, recent, id)).toEqual([expect.stringContaining(`conversation keeper=${next}`)])
  })

  it('takes out whoever leaves as a revocation: recorded, removed from their pages, refused from then on', async () => {
    const s = await server()
    const [ana, bia, caio] = [await newcomer(s, 'Ana Ficticia'), await newcomer(s, 'Bia Ficticia'), await newcomer(s, 'Caio Ficticio')]
    const room = await s.channels.createChannel({ id: ana }, { name: 'conselho', people: [bia, caio] })
    await s.chat.sendMessage({ id: bia }, { conversationId: room, text: 'antes de sair' })
    await s.chat.view({ id: bia }, room)
    await s.chat.idle()
    s.heard.clear()
    const left: string[] = []
    s.chat.onLeave((person, conversation) => left.push(`${person} ${conversation}`))

    await s.channels.leaveChannel({ id: bia }, { id: room })
    await s.chat.idle()
    expect(await peopleIn(room)).toEqual([ana, caio].sort())
    expect(await revocations(room)).toBe(1)
    expect(left).toEqual([`${bia} ${room}`])
    expect(heardOf(s, bia, room)).toEqual(['removed'])
    for (const who of [ana, caio]) expect(heardOf(s, who, room), who).toEqual([`conversation keeper=${ana} people=${[ana, caio].sort().join(',')}`])
    // No one outside hears of it, the owner and the admins included.
    expect(heardOf(s, FIXTURE.owner, room)).toEqual([])
    expect(await openingHas(s, bia, room)).toBeUndefined()
    expect(await why(s.chat.sendMessage({ id: bia }, { conversationId: room, text: 'depois' }))).not.toBe('ok')
    expect(await why(s.chat.olderMessages({ id: bia }, { conversationId: room, before: Date.now() }))).not.toBe('ok')
    // What is written now is never counted for her, also when she had it open.
    await s.chat.sendMessage({ id: caio }, { conversationId: room, text: 'sem a Bia' })
    expect((await sql.query('SELECT 1 FROM unread u JOIN messages m ON m.id = u.message_id WHERE u.person_id = $1 AND m.conversation_id = $2', [bia, room])).rowCount).toBe(0)
    // Leaving again, or a channel she never read, or one that isn't there: the same answer, nothing written.
    for (const id of [room, FIXTURE.closed, 'conversation-never-here', FIXTURE.general]) expect(await why(s.channels.leaveChannel({ id: bia }, { id })), id).toBe("You can only leave a closed group you're in.")
    expect(await revocations(room)).toBe(1)
  }, 120_000)

  it('asks its keeper who looks after it next, says so in the channel, and hands over the right to change it', async () => {
    const s = await server()
    const [dora, edu, fabi] = [await newcomer(s, 'Dora Ficticia'), await newcomer(s, 'Edu Ficticio'), await newcomer(s, 'Fabi Ficticia')]
    const room = await s.channels.createChannel({ id: dora }, { name: 'diretoria', people: [edu, fabi] })
    await s.chat.idle()
    s.heard.clear()

    expect(await why(s.channels.leaveChannel({ id: dora }, { id: room }))).toBe('Before leaving, pick who looks after the group.')
    expect(await why(s.channels.leaveChannel({ id: dora }, { id: room, to: FIXTURE.owner }))).toBe('Before leaving, pick who looks after the group.')
    await s.chat.idle()
    expect([...s.heard.values()].flat()).toEqual([])
    expect(await peopleIn(room)).toEqual([dora, edu, fabi].sort())

    await s.channels.leaveChannel({ id: dora }, { id: room, to: fabi }, 1_800_000_000_000)
    await s.chat.idle()
    const line = 'system: Dora Ficticia left the group. Fabi Ficticia looks after it now.'
    expect(heardOf(s, dora, room)).toEqual([line, 'removed'])
    for (const who of [edu, fabi]) expect(heardOf(s, who, room), who).toEqual([line, `conversation keeper=${fabi} people=${[edu, fabi].sort().join(',')}`])
    expect(await row(room)).toMatchObject({ created_by: fabi, kept_at: '1800000000000' })
    expect((await s.chat.snapshot({ id: fabi })).conversations.find((c) => c.id === room)).toMatchObject({ createdBy: fabi, keptAt: 1_800_000_000_000 })
    // The line is no one's unread.
    expect((await sql.query(`SELECT 1 FROM unread u JOIN messages m ON m.id = u.message_id WHERE m.conversation_id = $1 AND m.author_kind = 'system'`, [room])).rowCount).toBe(0)
    // The new keeper changes it; the old one, outside it now, hears it isn't there.
    await s.channels.renameChannel({ id: fabi }, { id: room, name: 'diretoria-nova' })
    expect(await why(s.channels.renameChannel({ id: dora }, { id: room, name: 'da-dora' }))).toBe(NOT_AVAILABLE)
    expect(await why(s.channels.renameChannel({ id: edu }, { id: room, name: 'do-edu' }))).toBe(NOT_YOURS)
  }, 120_000)

  it('passes a closed channel on only by its keeper, to someone in it, said only to its people', async () => {
    const s = await server()
    const [gil, hel, ivo, jade] = [await newcomer(s, 'Gil Ficticio'), await newcomer(s, 'Hel Ficticia'), await newcomer(s, 'Ivo Ficticio'), await newcomer(s, 'Jade Ficticia')]
    await s.admin.setBaseRole(FIXTURE.owner, jade, 'admin')
    const room = await s.channels.createChannel({ id: gil }, { name: 'projeto-x', people: [hel, ivo] })
    await s.chat.idle()
    s.heard.clear()

    expect(await why(s.channels.passChannel({ id: hel }, { id: room, to: ivo }))).toBe(NOT_YOURS)
    expect(await why(s.channels.passChannel({ id: gil }, { id: room, to: gil }))).toBe("Pick someone who's in the group.")
    expect(await why(s.channels.passChannel({ id: gil }, { id: room, to: jade }))).toBe("Pick someone who's in the group.")
    // Outside it, an admin or the owner: as if it weren't there, the same as an id that isn't.
    for (const who of [jade, FIXTURE.owner]) expect(await why(s.channels.passChannel({ id: who }, { id: room, to: hel })), who).toBe(NOT_AVAILABLE)
    expect(await why(s.channels.passChannel({ id: jade }, { id: 'conversation-never-here', to: hel }))).toBe(NOT_AVAILABLE)
    await s.chat.idle()
    expect([...s.heard.values()].flat()).toEqual([])

    await s.channels.passChannel({ id: gil }, { id: room, to: hel })
    await s.chat.idle()
    const line = 'system: Hel Ficticia looks after this group now.'
    for (const who of [gil, hel, ivo]) expect(heardOf(s, who, room), who).toEqual([line, `conversation keeper=${hel} people=${[gil, hel, ivo].sort().join(',')}`])
    for (const who of [jade, FIXTURE.owner]) expect(heardOf(s, who, room), who).toEqual([])
    expect(await peopleIn(room)).toEqual([gil, hel, ivo].sort())
    // Recorded, so a restored copy doesn't make Gil its keeper again.
    expect(await revocations(room)).toBe(1)
    // Gil stays in it, no longer its keeper.
    expect(await why(s.channels.passChannel({ id: gil }, { id: room, to: ivo }))).toBe(NOT_YOURS)
    // An open channel passes nothing and tells no one.
    const open = await s.channels.createChannel({ id: gil }, { name: 'aberto-do-gil' })
    await s.chat.idle()
    s.heard.clear()
    await s.channels.passChannel({ id: gil }, { id: open, to: hel })
    await s.chat.idle()
    expect([...s.heard.values()].flat()).toEqual([])
    expect((await row(open)).created_by).toBe(gil)
  }, 120_000)

  it('sets a channel aside when its last person leaves; only they bring it back, and nothing is written meanwhile', async () => {
    const s = await server()
    const [kai, lia] = [await newcomer(s, 'Kai Ficticio'), await newcomer(s, 'Lia Ficticia')]
    const room = await s.channels.createChannel({ id: kai }, { name: 'notas-do-kai', people: [] })
    await s.chat.sendMessage({ id: kai }, { conversationId: room, text: 'rascunho' })
    await s.chat.idle()
    s.heard.clear()

    await s.channels.leaveChannel({ id: kai }, { id: room })
    await s.chat.idle()
    expect(await row(room)).toMatchObject({ archived: true, closed: true })
    expect(await peopleIn(room)).toEqual([kai])
    expect(await revocations(room)).toBe(0)
    expect(heardOf(s, kai, room)).toEqual([`conversation keeper=${kai} people=${kai} archived`])
    expect(await openingHas(s, kai, room)).toMatchObject({ archived: true })
    expect(await openingHas(s, lia, room)).toBeUndefined()
    // Set aside: no message, no opening it to everyone; leaving again changes nothing and tells no one.
    expect(await why(s.chat.sendMessage({ id: kai }, { conversationId: room, text: 'mais' }))).toBe(SET_ASIDE)
    expect(await why(s.chat.setChannelPeople({ id: kai }, { id: room, people: null }))).toBe(SET_ASIDE)
    s.heard.clear()
    await s.channels.leaveChannel({ id: kai }, { id: room })
    // Someone else, the owner, or an id that isn't there: nothing, and no word.
    expect(await why(s.chat.setChannelPeople({ id: kai }, { id: room, people: [lia] }))).toBe(SET_ASIDE)
    for (const who of [lia, FIXTURE.owner]) await s.channels.restoreChannel({ id: who }, { id: room })
    await s.channels.restoreChannel({ id: kai }, { id: 'conversation-never-here' })
    await s.chat.idle()
    expect([...s.heard.values()].flat()).toEqual([])
    expect((await row(room)).archived).toBe(true)

    await s.channels.restoreChannel({ id: kai }, { id: room })
    await s.chat.idle()
    expect((await row(room)).archived).toBe(false)
    expect(heardOf(s, kai, room)).toEqual([`conversation keeper=${kai} people=${kai}`])
    expect(heardOf(s, lia, room)).toEqual([])
    expect(await why(s.chat.sendMessage({ id: kai }, { conversationId: room, text: 'de volta' }))).toBe('ok')
    // Bringing back one that wasn't set aside: nothing.
    s.heard.clear()
    await s.channels.restoreChannel({ id: kai }, { id: room })
    await s.chat.idle()
    expect([...s.heard.values()].flat()).toEqual([])
  }, 120_000)

  it('leaves nothing behind when the registry refuses, and takes turns with messages and changes of people', async () => {
    const s = await server()
    const [mel, nina, otto] = [await newcomer(s, 'Mel Ficticia'), await newcomer(s, 'Nina Ficticia'), await newcomer(s, 'Otto Ficticio')]
    const room = await s.channels.createChannel({ id: mel }, { name: 'turnos', people: [nina, otto] })
    await s.chat.idle()

    // A registry that isn't this installation's: refused, rolled back, no one hears anything.
    const real = revocationsOf(alpha)
    const other = { identity: real.identity, registry: 'not-this-installations', path: '/nowhere', record: () => undefined } as unknown as RevocationLog
    const t = await server(other)
    t.heard.clear()
    expect(await why(new PostgresChannels(t.pool, t.chat).leaveChannel({ id: mel }, { id: room, to: otto }))).toMatch(/not this installation's/)
    await t.chat.idle()
    expect([...t.heard.values()].flat()).toEqual([])
    expect(await peopleIn(room)).toEqual([mel, nina, otto].sort())
    expect(await row(room)).toMatchObject({ created_by: mel, kept_at: null })
    expect((await sql.query(`SELECT 1 FROM messages WHERE conversation_id = $1 AND author_kind = 'system'`, [room])).rowCount).toBe(0)

    // Nina sends while she leaves: either the message went first, and she heard it before the removal, or it was
    // refused. Nothing reaches her after the removal.
    s.heard.clear()
    const [sent] = await Promise.all([why(s.chat.sendMessage({ id: nina }, { conversationId: room, text: 'na porta' })), s.channels.leaveChannel({ id: nina }, { id: room })])
    await s.chat.idle()
    const hers = heardOf(s, nina, room)
    expect(hers.at(-1)).toBe('removed')
    expect(hers.filter((e) => e.startsWith('person:'))).toEqual(sent === 'ok' ? ['person: na porta'] : [])
    // Mel takes Otto out while Otto leaves: one of them takes him out, once.
    await Promise.all([why(s.chat.setChannelPeople({ id: mel }, { id: room, people: [] })), why(s.channels.leaveChannel({ id: otto }, { id: room }))])
    await s.chat.idle()
    expect(await peopleIn(room)).toEqual([mel])
    expect(heardOf(s, otto, room).filter((e) => e === 'removed')).toEqual(['removed'])
    expect(await revocations(room)).toBe(2)
  }, 120_000)

  it("fixes a channel's agents: only those its editor sees and not set aside, keeping the ones they don't see", async () => {
    const s = await server()
    const [pia, rui] = [await newcomer(s, 'Pia Ficticia'), await newcomer(s, 'Rui Ficticio')]
    for (const [id, archived] of [['agente-alfa', null], ['agente-beta', null], ['agente-velho', 1]] as const) {
      await sql.query('INSERT INTO agents (id, name, handle, created_at, updated_at, archived_at) VALUES ($1, $1, $1, 1, 1, $2) ON CONFLICT DO NOTHING', [id, archived])
    }
    const room = await s.channels.createChannel({ id: pia }, { name: 'com-agentes', agentIds: ['agente-alfa', 'agente-velho', 'agente-nenhum'] })
    expect((await row(room)).agent_ids).toEqual(['agente-alfa'])
    expect(await openingHas(s, rui, room)).toMatchObject({ members: ['agente-alfa'] })

    await s.channels.setChannelMembers({ id: pia }, { id: room, agentIds: ['agente-beta', 'agente-alfa'] })
    expect((await row(room)).agent_ids).toEqual(['agente-beta', 'agente-alfa'])
    expect(await why(s.channels.setChannelMembers({ id: rui }, { id: room, agentIds: [] }))).toBe(NOT_YOURS)
    // Shown only agente-alfa, Pia leaves agente-beta where it is whatever she sends.
    await sql.query(`UPDATE people SET access = '{"mode":"picked","sectors":[],"agents":["agente-alfa"],"channels":[]}'::jsonb WHERE id = $1`, [pia])
    await sql.query(`UPDATE people SET access = jsonb_set(access, '{channels}', to_jsonb(ARRAY[$2::text])) WHERE id = $1`, [pia, room])
    expect(await openingHas(s, pia, room)).toMatchObject({ members: ['agente-alfa'] })
    await s.chat.idle()
    s.heard.clear()
    await s.channels.setChannelMembers({ id: pia }, { id: room, agentIds: ['agente-beta'] })
    await s.chat.idle()
    expect((await row(room)).agent_ids).toEqual(['agente-beta'])
    expect(s.heard.get(pia)).toMatchObject([{ type: 'conversation', conversation: { members: [] } }])
    expect(s.heard.get(rui)).toMatchObject([{ type: 'conversation', conversation: { members: ['agente-beta'] } }])
    // Unchanged: no event.
    await s.chat.idle()
    s.heard.clear()
    await s.channels.setChannelMembers({ id: pia }, { id: room, agentIds: [] })
    await s.chat.idle()
    expect([...s.heard.values()].flat()).toEqual([])
    // Never on a pair or a DM.
    const pair = await s.channels.openPair({ id: pia }, { personId: rui })
    expect(await why(s.channels.setChannelMembers({ id: pia }, { id: pair, agentIds: ['agente-alfa'] }))).toBe(NOT_YOURS)
    expect((await row(pair)).agent_ids).toEqual([])
  }, 120_000)

  it('serves leaving, passing, bringing back and fixed agents to signed-in pages, checking params at the door', async () => {
    const s = await server()
    const answers = new Map<Method, (call: { person: { id: string }; params: unknown; now: number }) => Promise<unknown>>()
    const pages = { chat: s.chat, register: (m: Method, f: never) => void answers.set(m, f) } as unknown as PostgresChatPages
    serveChannels(pages, s.pool)
    for (const m of ['leaveChannel', 'passChannel', 'restoreChannel', 'setChannelMembers'] as Method[]) expect(answers.has(m), m).toBe(true)
    const [sol, tom] = [await newcomer(s, 'Sol Ficticia'), await newcomer(s, 'Tom Ficticio')]
    const call = (m: Method, who: string, params: unknown) => answers.get(m)!({ person: { id: who }, params, now: Date.now() })
    const room = (await call('createChannel', sol, { name: 'pelas-paginas', people: [tom] })) as string
    expect(await why(call('passChannel', sol, { id: room }))).not.toBe('ok')
    expect(await why(call('leaveChannel', sol, { id: room, to: 7 }))).not.toBe('ok')
    expect(await why(call('restoreChannel', sol, {}))).not.toBe('ok')
    expect(await why(call('setChannelMembers', sol, { id: room, agentIds: 'agente-alfa' }))).not.toBe('ok')
    await call('passChannel', sol, { id: room, to: tom })
    expect((await row(room)).created_by).toBe(tom)
    await call('leaveChannel', tom, { id: room, to: sol })
    expect(await peopleIn(room)).toEqual([sol])
    await call('leaveChannel', sol, { id: room })
    expect((await row(room)).archived).toBe(true)
    await call('restoreChannel', sol, { id: room })
    expect((await row(room)).archived).toBe(false)
  }, 120_000)
})
