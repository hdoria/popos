// Real installations, application credentials and chat events. No model service is started.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresAgents } from '../src/core/postgres/agents'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat, type ChatDelivery } from '../src/core/postgres/chat'
import { PostgresPeople } from '../src/core/postgres/people'
import { Refusal } from '../src/core/postgres/refusal'
import { EVERYTHING } from '../src/shared/access'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import type { PersonAccess } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member, general, closed } = FIXTURE
const picked = (agents: string[] = [], channels: string[] = []): PersonAccess => ({ mode: 'picked', sectors: [], agents, channels })

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('member access, invitations and conversations on PostgreSQL', () => {
  let root = ''
  let pool: pg.Pool
  let sql: pg.Pool
  let admin: PostgresAdministration
  let people: PostgresPeople
  let chat: PostgresChat
  let agents: PostgresAgents
  let channels: PostgresChannels
  let selected: string
  let outside: string
  let room: string
  const delivered: ChatDelivery[] = []

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'pg-member-access-'))
    await prepareProof(root)
    const [alpha] = loadProof(root)
    pool = await startInstallation(alpha!)
    sql = new pg.Pool(connection(alpha!, 'admin'))
    sql.on('error', () => undefined)
    admin = new PostgresAdministration(pool)
    people = new PostgresPeople(pool)
    chat = new PostgresChat(pool, { revocations: revocationsOf(alpha!), deliver: (batch) => void delivered.push(...batch) })
    agents = new PostgresAgents(pool, chat)
    channels = new PostgresChannels(pool, chat)
    selected = (await agents.create(owner, { name: 'Opal' })).id
    outside = (await agents.create(owner, { name: 'Amber' })).id
    room = await channels.createChannel({ id: owner }, { name: 'finance', agentIds: [selected, outside] })
  }, 300_000)

  afterAll(async () => {
    await chat?.idle()
    await Promise.all([pool?.end(), sql?.end()])
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  let n = 0
  async function accept(code: string) {
    const joined = await people.join(code, `Guest ${++n}`)
    if ('error' in joined) throw new Error(joined.error)
    return joined
  }
  const newcomer = async (role: 'member' | 'admin' = 'member') => (await accept((await admin.createInvite(owner, { role })).code)).person
  const notices = (id: string) => ({ notices: [{ type: 'person-changed', id }], reopenFor: id, invitesRevoked: [] })
  const ids = async (id: string) => (await people.snapshot({ id })).conversations.map((c) => c.id)

  it('checks grants against this installation even when people share ids across installations', async () => {
    const beta = await startInstallation(loadProof(root)[1]!)
    try {
      const access = picked([selected], [room])
      const there = new PostgresAdministration(beta)
      await expect(there.setPersonAccess(owner, member, access)).rejects.toMatchObject({ code: 'invalid' })
      await expect(there.createInvite(owner, { role: 'member', access })).rejects.toMatchObject({ code: 'invalid' })
      await there.setPersonAccess(owner, member, picked())
      expect((await new PostgresPeople(beta).snapshot({ id: member })).conversations).toEqual([])
      expect(await ids(member)).toContain(general)
    } finally {
      await beta.end()
    }
  }, 60_000)

  it('preserves a selection from invite through renewal, join, authentication and opening', async () => {
    const access = picked([selected], [room])
    const maker = await newcomer('admin')
    const first = await admin.createInvite(maker.id, { role: 'member', access })
    expect(await people.inviteInfo(first.code)).toMatchObject({ access: 'picked' })
    for (const page of [await people.inviteInfo(first.code), await admin.invites(maker.id)]) {
      for (const id of [selected, room]) expect(JSON.stringify(page)).not.toContain(id)
    }
    const renewed = await admin.renewInvite(owner, first.id)
    expect(renewed.invitesRevoked).toEqual([first.id])
    expect(await people.inviteOpen(first.code)).toBe(false)
    const { person, key, invite } = await accept(renewed.code)
    expect(invite.access).toEqual(access)
    expect(person.access).toEqual(access)
    expect(await new PostgresPeople(pool).authenticate(key)).toMatchObject({ id: person.id, access })
    const snapshot = await chat.snapshot(person)
    expect(snapshot.agents.map((a) => a.id)).toEqual([selected])
    expect(snapshot.conversations).toMatchObject([{ id: room, members: [selected] }])
    expect(snapshot.people.find((p) => p.id === person.id)?.access).toEqual(access)
    expect((await people.snapshot({ id: member })).people.find((p) => p.id === person.id)).not.toHaveProperty('access')
    expect(await agents.openDm(person.id, selected)).toMatchObject({ name: selected })
    await expect(agents.openDm(person.id, outside)).rejects.toMatchObject({ code: 'not-found' })
    const blank = await accept((await people.createInvite({ id: owner }, { role: 'member', access: picked() })).code)
    expect(await ids(blank.person.id)).toEqual([])
    expect((await people.snapshot(blank.person)).agents).toEqual([])
  }, 60_000)

  it('keeps a malformed channel list out of every profile without breaking other readers', async () => {
    const target = await newcomer()
    for (const malformed of [null, room]) {
      await sql.query('UPDATE people SET access = $2 WHERE id = $1', [target.id, { ...picked(), channels: malformed }])
      expect(await ids(owner)).toContain(room)
      expect(await ids(target.id)).not.toContain(room)
    }
    const mine = await channels.createChannel(target, { name: 'channel-after-repair' })
    expect((await people.person(target.id))?.access).toEqual(picked([], [mine]))
  }, 60_000)

  it('refuses malformed grants, unavailable agents and private conversations without writing', async () => {
    const target = await newcomer()
    const manager = await newcomer('admin')
    const dm = await agents.openDm(owner, selected)
    const pair = await channels.openPair({ id: owner }, { personId: member })
    const hidden = await channels.createChannel({ id: member }, { name: 'private', people: [] })
    const archived = (await agents.create(owner, { name: 'Slate' })).id
    await agents.archive(owner, archived, true)
    const before = await admin.invites(owner)
    for (const access of [
      null, { mode: 'other' }, { mode: 'picked' }, { ...picked(), sectors: [selected] }, { ...EVERYTHING, agents: [selected] },
      picked([archived]), picked([selected, 'missing']), picked([], [room, 'missing']), picked([], [closed]), picked([], [hidden]),
      picked([], [dm.id]), picked([], [pair])
    ] as PersonAccess[]) {
      await expect(admin.setPersonAccess(owner, target.id, access)).rejects.toMatchObject({ code: 'invalid' })
      await expect(admin.createInvite(owner, { role: 'member', access })).rejects.toMatchObject({ code: 'invalid' })
    }
    await expect(admin.createInvite(owner, { role: 'admin', access: picked() })).rejects.toMatchObject({ code: 'invalid' })
    await expect(admin.setPersonAccess(owner, target.id, undefined as never)).rejects.toMatchObject({ code: 'invalid' })
    await expect(admin.setPersonAccess(owner, target.id, picked(), Date.now(), null as never)).rejects.toMatchObject({ code: 'invalid' })
    await expect(admin.setPersonAccess(owner, manager.id, picked())).rejects.toMatchObject({ code: 'invalid' })
    await expect(admin.setPersonAccess(manager.id, owner, picked())).rejects.toMatchObject({ code: 'owner-target' })
    await expect(admin.setPersonAccess(manager.id, manager.id, picked())).rejects.toMatchObject({ code: 'self' })
    expect(await admin.invites(owner)).toEqual(before)
    expect(await people.person(target.id)).not.toHaveProperty('access')
    await admin.removePerson(owner, target.id)
    await expect(admin.setPersonAccess(owner, target.id, picked())).rejects.toMatchObject({ code: 'not-found' })
    await expect(admin.setPersonAccess(target.id, member, picked())).rejects.toMatchObject({ code: 'not-allowed' })
  }, 60_000)

  it('cuts off chat, search, DMs and new deliveries while preserving explicit participation', async () => {
    const manager = await newcomer('admin')
    const target = await newcomer()
    const { id } = target
    const dm = await agents.openDm(id, outside)
    const query = { q: 'Sunstone' }
    await chat.sendMessage(target, { conversationId: dm.id, text: 'Sunstone' })
    expect(await chat.searchMessages(target, query)).toMatchObject([{ where: 'Amber', author: target.name }])
    expect(await chat.searchMessages(manager, query)).toEqual([])
    const pair = await channels.openPair(target, { personId: member })
    const group = await channels.createChannel({ id: member }, { name: 'editorial', people: [id] })
    const message = await chat.sendMessage({ id: owner }, { conversationId: room, text: 'Chrysanthemum before' })
    expect(await chat.searchMessages(target, { q: 'Chrysanthemum' })).toHaveLength(1)
    const next = picked([selected], [general])
    expect(await admin.setPersonAccess(manager.id, id, next, Date.now(), EVERYTHING)).toEqual(notices(id))
    expect(await admin.setPersonAccess(manager.id, id, next)).toEqual({ notices: [], invitesRevoked: [] })
    const changes = (await admin.audit(owner)).filter((e) => e.kind === 'person.access' && e.target === id)
    expect(changes).toMatchObject([{ actor: manager.id, target: id, detail: { mode: 'picked', agents: 1, channels: 1 } }])
    for (const grant of [selected, general, group, pair, dm.id]) expect(JSON.stringify(changes)).not.toContain(grant)
    expect((await ids(id)).sort()).toEqual([general, group, pair].sort())
    expect(await chat.searchMessages(target, { q: 'Chrysanthemum' })).toEqual([])
    expect(await chat.searchMessages(target, query)).toEqual([])
    await expect(chat.threadMessages(target, { rootId: message!.id })).rejects.toBeInstanceOf(Refusal)
    for (const conversationId of [room, dm.id]) {
      await expect(chat.sendMessage(target, { conversationId, text: 'Stale tab' })).rejects.toBeInstanceOf(Refusal)
      await expect(chat.markRead(target, { conversationId })).rejects.toBeInstanceOf(Refusal)
      await expect(chat.olderMessages(target, { conversationId, before: Date.now() })).rejects.toBeInstanceOf(Refusal)
    }
    await chat.idle()
    delivered.length = 0
    await chat.sendMessage({ id: owner }, { conversationId: room, text: 'Chrysanthemum after' })
    await chat.sendMessage({ id: owner }, { conversationId: general, text: 'Still allowed' })
    await chat.idle()
    expect(delivered.flatMap((d) => d.to === id && d.event.type === 'message' ? [d.event.message.text] : [])).toEqual(['Still allowed'])
    expect(await admin.setPersonAccess(owner, id, EVERYTHING, Date.now(), next)).toEqual(notices(id))
    expect(await ids(id)).toEqual(expect.arrayContaining([room, dm.id]))
    expect(await ids(id)).not.toContain(closed)
    expect(await people.person(id)).not.toHaveProperty('access')
  }, 60_000)

  it('blocks scope changes and alternate accounts through delegated roles, including a concurrent invitation', async () => {
    const manager = await newcomer('admin')
    const { id } = await newcomer()
    const { role } = await admin.createRole(owner, { name: 'Delegates', permissions: ['manage_members', 'manage_roles', 'invite_members'] })
    await admin.setPersonRoles(owner, id, [role.id])
    await expect(admin.setPersonAccess(manager.id, id, picked())).rejects.toMatchObject({ code: 'owner-only' })
    await expect(admin.setPersonAccess(id, member, picked())).rejects.toMatchObject({ code: 'not-allowed' })
    const scoped = await admin.createInvite(owner, { role: 'member', access: picked([selected]) })
    const normal = await admin.createInvite(owner, { role: 'member' })
    const delegated = await admin.invites(id)
    expect(delegated.find((i) => i.id === scoped.id)).toHaveProperty('canRenew', false)
    expect(delegated.find((i) => i.id === normal.id)).not.toHaveProperty('canRenew')
    expect((await admin.invites(owner)).find((i) => i.id === scoped.id)).not.toHaveProperty('canRenew')
    await expect(admin.renewInvite(id, scoped.id)).rejects.toMatchObject({ code: 'not-allowed' })
    const old = await admin.createInvite(id, { role: 'member' })
    const [racing, effect] = await Promise.all([
      admin.createInvite(id, { role: 'member' }).then((i) => i, (error) => { expect(error).toMatchObject({ code: 'not-allowed' }) }),
      admin.setPersonAccess(owner, id, picked())
    ])
    expect(effect.invitesRevoked).toContain(old.id)
    expect(await people.inviteOpen(old.code)).toBe(false)
    if (racing) expect(await people.inviteOpen(racing.code)).toBe(false)
    expect(await admin.can(id, 'invite_members')).toBe(true)
    for (const access of [undefined, EVERYTHING, picked()]) {
      await expect(admin.createInvite(id, { role: 'member', access })).rejects.toMatchObject({ code: 'not-allowed' })
    }
    await expect(admin.renewInvite(id, normal.id)).rejects.toMatchObject({ code: 'not-allowed' })
    await expect(admin.setPersonAccess(id, id, EVERYTHING)).rejects.toMatchObject({ code: 'not-allowed' })
    expect(await people.inviteOpen(normal.code)).toBe(true)
    expect(await people.inviteOpen(scoped.code)).toBe(true)
    expect(await ids(id)).toEqual([])
  }, 60_000)

  it('suspends a selection on promotion, then restores it and sweeps invites on demotion even with invite_members', async () => {
    const { id } = await newcomer()
    await admin.setPersonAccess(owner, id, picked([], [room]))
    await admin.setMemberPermissions(owner, [...MEMBER_DEFAULTS, 'invite_members'])
    try {
      expect(await admin.setBaseRole(owner, id, 'admin')).toEqual(notices(id))
      expect(await ids(id)).toContain(general)
      expect(await ids(id)).not.toContain(closed)
      const ordinary = await admin.createInvite(id, { role: 'member' })
      const limited = await admin.createInvite(id, { role: 'member', access: picked([], [general]) })
      expect(await admin.setBaseRole(owner, id, 'member')).toEqual({ ...notices(id), invitesRevoked: [ordinary.id, limited.id].sort() })
      expect(await ids(id)).toEqual([room])
      expect(await people.join(ordinary.code, 'Extra')).toHaveProperty('error')
      expect(await people.inviteInfo(limited.code)).toEqual({})
    } finally {
      await admin.setMemberPermissions(owner, [...MEMBER_DEFAULTS])
    }
  }, 60_000)

  it('keeps the channels someone made as an administrator once their selection applies again, and gives nothing else to anyone', async () => {
    const { id: maker } = await newcomer()
    const { id: peer } = await newcomer()
    const { id: free } = await newcomer()
    const { id: all } = await newcomer()
    const selection = async (id: string) => {
      const { rows } = await sql.query<{ access: PersonAccess | null }>('SELECT access FROM people WHERE id = $1', [id])
      return rows[0]?.access
    }
    const seen = async (id: string) => {
      const list = await ids(id)
      return list.toSorted()
    }
    await admin.setPersonAccess(owner, maker, picked([selected], [room]))
    await admin.setPersonAccess(owner, peer, picked([selected], [room]))
    // Everything, written out instead of left empty.
    await sql.query('UPDATE people SET access = $2 WHERE id = $1', [all, EVERYTHING])
    await admin.setBaseRole(owner, maker, 'admin')
    await admin.setBaseRole(owner, free, 'admin')
    await admin.setBaseRole(owner, all, 'admin')
    const other = await channels.createChannel({ id: owner }, { name: 'someone-elses' })
    await chat.idle()
    delivered.length = 0
    const open = await channels.createChannel({ id: maker }, { name: 'made-as-admin' })
    const shut = await channels.createChannel({ id: maker }, { name: 'made-closed', people: [] })
    const others = [
      other,
      await channels.createChannel({ id: free }, { name: 'made-with-no-selection' }),
      await channels.createChannel({ id: all }, { name: 'made-with-everything' })
    ]
    await chat.idle()
    // Being an administrator still decides what they see, and a new channel reaches whoever it reached before.
    const heard = (id: string) => delivered.flatMap((d) => (d.event.type === 'conversation' && d.event.conversation.id === id ? [d.to] : []))
    expect(heard(open)).toStrictEqual(expect.arrayContaining([maker, owner, member, free, all]))
    expect(heard(open)).not.toContain(peer)
    expect(heard(shut)).toStrictEqual([maker])
    await expect(ids(maker)).resolves.toStrictEqual(expect.arrayContaining([general, room, open, shut, ...others]))
    // The selection already holds the closed one. Whoever edits access isn't told of it.
    const roster = await people.snapshot({ id: owner })
    expect(JSON.stringify(roster)).toContain(open)
    expect(JSON.stringify(roster)).not.toContain(shut)

    await admin.setBaseRole(owner, maker, 'member')
    await admin.setBaseRole(owner, free, 'member')
    await admin.setBaseRole(owner, all, 'member')
    const theirs = [room, open, shut].toSorted()
    await expect(seen(maker)).resolves.toStrictEqual(theirs)
    await expect(selection(maker)).resolves.toStrictEqual(picked([selected], [room, open, shut]))
    await expect(chat.sendMessage({ id: maker }, { conversationId: other, text: 'Not mine' })).rejects.toBeInstanceOf(Refusal)
    // The closed one, opened to the team later, stays theirs too.
    await chat.setChannelPeople({ id: maker }, { id: shut, people: null })
    await expect(seen(maker)).resolves.toStrictEqual(theirs)
    await expect(ids(peer)).resolves.toStrictEqual([room])
    await expect(selection(peer)).resolves.toStrictEqual(picked([selected], [room]))
    // Whoever had no selection gets none.
    await expect(selection(free)).resolves.toBeNull()
    await expect(selection(all)).resolves.toStrictEqual(EVERYTHING)
    await expect(ids(free)).resolves.toStrictEqual(expect.arrayContaining([general, room, open, shut, ...others]))
    await expect(ids(all)).resolves.toStrictEqual(expect.arrayContaining([general, room, open, shut, ...others]))
  }, 60_000)

  it('preserves hidden grants and rejects stale edits, including a newly created channel', async () => {
    const target = await newcomer()
    const bot = (await agents.create(owner, { name: 'Pearl' })).id
    const channel = await channels.createChannel({ id: owner }, { name: 'records' })
    const prior = picked([bot], [channel])
    await admin.setPersonAccess(owner, target.id, prior)
    await agents.archive(owner, bot, true)
    await chat.setChannelPeople({ id: owner }, { id: channel, people: [] })
    await expect(admin.setPersonAccess(owner, target.id, EVERYTHING, Date.now(), prior)).rejects.toMatchObject({ code: 'changed' })
    expect(await ids(target.id)).not.toContain(channel)
    const next = picked([], [room])
    await admin.setPersonAccess(owner, target.id, next, Date.now(), picked())
    expect((await people.person(target.id))?.access).toEqual(picked([bot], [room, channel]))
    const edits = (await admin.audit(owner)).filter(e => e.kind === 'person.access' && e.target === target.id)
    expect(edits.map(e => e.detail)).toContainEqual({ mode: 'picked', agents: 0, channels: 1 })
    const mine = await channels.createChannel(target, { name: 'my-notes' })
    await expect(admin.setPersonAccess(owner, target.id, picked(), Date.now(), next)).rejects.toMatchObject({ code: 'changed' })
    await chat.setChannelPeople({ id: owner }, { id: channel, people: null })
    await agents.archive(owner, bot, false)
    expect(await ids(target.id)).toEqual(expect.arrayContaining([mine, channel, room]))
    expect((await agents.list(target.id)).map((a) => a.id)).toEqual([bot])
  }, 60_000)

  it('checks for archived agents, closed channels and corrupted data again on renewal and acceptance', async () => {
    const bot = (await agents.create(owner, { name: 'Jade' })).id
    const channel = await channels.createChannel({ id: owner }, { name: 'projects' })
    const invitation = await admin.createInvite(owner, { role: 'member', access: picked([bot], [channel]) })
    const rejected = async () => {
      expect(await people.inviteOpen(invitation.code)).toBe(false)
      expect(await people.inviteInfo(invitation.code)).toEqual({})
      expect(await people.join(invitation.code, 'Not admitted')).toHaveProperty('error')
      await expect(admin.renewInvite(owner, invitation.id)).rejects.toMatchObject({ code: 'invalid' })
      expect((await pool.query('SELECT used_at, revoked_at FROM invites WHERE hash = $1', [invitation.id])).rows).toEqual([{ used_at: null, revoked_at: null }])
    }
    await agents.archive(owner, bot, true)
    await rejected()
    await agents.archive(owner, bot, false)
    await chat.setChannelPeople({ id: owner }, { id: channel, people: [] })
    await rejected()
    for (const malformed of ['null', '{}', '{"mode":"picked","agents":null}']) {
      await sql.query('UPDATE invites SET access = $1::jsonb WHERE hash = $2', [malformed, invitation.id])
      await rejected()
    }
  }, 60_000)

  it('serializes competing edits and rolls back a failed audit together with access and revocations', async () => {
    const { id } = await newcomer()
    const edits = await Promise.allSettled([general, room].map((channel) => admin.setPersonAccess(owner, id, picked([], [channel]), Date.now(), EVERYTHING)))
    expect(edits.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    expect(edits.filter((r) => r.status === 'rejected')).toMatchObject([{ reason: { code: 'changed' } }])
    await admin.setPersonAccess(owner, id, EVERYTHING)
    const { role } = await admin.createRole(owner, { name: 'Hiring group', permissions: ['invite_members'] })
    await admin.setPersonRoles(owner, id, [role.id])
    const pending = await admin.createInvite(id, { role: 'member' })
    await sql.query("ALTER TABLE activity ADD CONSTRAINT fail_access CHECK (kind <> 'person.access') NOT VALID")
    try {
      await expect(admin.setPersonAccess(owner, id, picked())).rejects.toMatchObject({ code: '23514' })
    } finally {
      await sql.query('ALTER TABLE activity DROP CONSTRAINT fail_access')
    }
    expect(await people.person(id)).not.toHaveProperty('access')
    expect(await people.inviteOpen(pending.code)).toBe(true)
  }, 60_000)
})
