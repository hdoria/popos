// Leaving purges immediately. Removing someone keeps their personal files until the owner purges them.
// Use real PostgreSQL with the application's credentials. Only the temporary audit constraint needs the migration role.
import { existsSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresAgents } from '../src/core/postgres/agents'
import { readAttachments } from '../src/core/postgres/attachments'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat } from '../src/core/postgres/chat'
import { PostgresDocuments } from '../src/core/postgres/documents'
import { PostgresPeople } from '../src/core/postgres/people'
import { noAccess } from '../src/shared/docs'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation } from './helpers/postgres-proof'

const { owner, member } = FIXTURE
const data = (text: string) => Buffer.from(text).toString('base64')

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('leaving and purging a person on PostgreSQL', () => {
  let root = ''
  let pool: pg.Pool
  let admin: PostgresAdministration
  let people: PostgresPeople
  let chat: PostgresChat
  let docs: PostgresDocuments

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-person-exit-')), 'proof')
    await prepareProof(root)
    const alpha = loadProof(root)[0]!
    pool = await startInstallation(alpha)
    admin = new PostgresAdministration(pool)
    people = new PostgresPeople(pool)
    chat = new PostgresChat(pool, { revocations: revocationsOf(alpha) })
    docs = new PostgresDocuments(pool)
  }, 300_000)

  afterAll(async () => {
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  async function newcomer(name: string, role: 'admin' | 'member' = 'member') {
    const { code } = await admin.createInvite(owner, { role })
    const joined = await people.join(code, name, Date.now(), { about: 'Private profile' })
    if ('error' in joined) throw new Error(joined.error)
    return { id: joined.person.id, key: joined.key }
  }
  const personal = async (id: string) => (await docs.tree(id)).folders.find((f) => f.privateTo === id)!.id
  const exits = async (id: string) => (await admin.audit(owner)).filter((e) => e.target === id && ['person.left', 'person.removed', 'person.purged'].includes(e.kind))

  it('ends every sign-in, hands the group to its reader and deletes only the departing person’s private chat', async () => {
    await expect(admin.leave(owner)).rejects.toMatchObject({ code: 'owner-target' })
    const { id, key } = await newcomer('Leaving member')
    const second = await people.deviceKey(id, 'Tablet')
    const { role } = await admin.createRole(owner, { name: 'Hiring', permissions: ['invite_members'] })
    await admin.setPersonRoles(owner, id, [role.id])
    const pending = await admin.createInvite(id, { role: 'member' })
    const channels = new PostgresChannels(pool, chat)
    const group = await channels.createChannel({ id }, { name: 'handover', people: [member] })
    const pair = await channels.openPair({ id }, { personId: member })
    const shared = readAttachments([], [{ name: 'handover.txt', data: data('Handover') }])
    await chat.sendMessage({ id }, { conversationId: group, text: 'Shared note', attachments: shared, clientId: 'handover' })
    await chat.sendMessage({ id }, { conversationId: pair, text: 'Shared note' })
    const agents = new PostgresAgents(pool, chat)
    const agent = await agents.create(owner, { name: 'Iris' })
    const dm = await agents.openDm(id, agent.id)
    const other = await agents.openDm(member, agent.id)
    const attachments = readAttachments([], [{ name: 'personal.txt', data: data('Personal file') }])
    await chat.sendMessage({ id }, { conversationId: dm.id, text: 'Private note', attachments })
    await chat.sendMessage({ id: member }, { conversationId: other.id, text: 'Another reader' })
    expect(await chat.attachmentText({ id }, attachments[0]!.id)).toBe('Personal file')

    await pool.query(`INSERT INTO routines (id, name, agent_id, conversation_id, owner, scope, prompt, days, time, enabled, created_at)
      VALUES ('dm-job', 'Draft', $1, $2, $3, 'me', 'private', '[]', '09:00', false, 1),
             ('my-job', 'Check', $1, $4, $3, 'me', 'private', '[]', '09:00', false, 1),
             ('team-job', 'Team', $1, $4, $3, 'channel', 'shared', '[]', '09:00', false, 1)`, [agent.id, dm.id, id, group])
    await pool.query("UPDATE routines SET enabled = TRUE, next_at = 2000 WHERE id = 'team-job'")
    await pool.query("INSERT INTO tasks (id, owner, title, position, created_at) VALUES ('to-do', $1, 'Task', 1, 1)", [id])
    await pool.query("INSERT INTO personal_memories (id, owner, body, created_at, confirmed_at) VALUES ('memo', $1, 'Note', 1, 1)", [id])
    await chat.markRead({ id }, { conversationId: group })
    expect((await pool.query('SELECT 1 FROM read_state WHERE person_id = $1', [id])).rowCount).toBeGreaterThan(0)
    const at = Date.now()
    const effects = await admin.leave(id, at)
    // The routine they had on in the channel, team-job, is told as off.
    expect(effects).toEqual({
      keeperMessages: { [group]: expect.any(String) },
      notices: [{ type: 'person-removed', id }], invitesRevoked: [pending.id], changedChannels: [group],
      stopped: { replies: [], routines: true }
    })
    for (const token of [key, second!.key]) {
      expect(await people.authenticate(token)).toBeUndefined()
      expect(await people.removedKey(token)).toBe(true)
    }
    expect(await people.inviteOpen(pending.code)).toBe(false)
    expect((await pool.query('SELECT id, enabled, next_at FROM routines WHERE owner = $1', [id])).rows).toEqual([{ id: 'team-job', enabled: false, next_at: null }])
    expect((await pool.query(`SELECT 1 FROM tasks WHERE owner = $1 UNION ALL SELECT 1 FROM personal_memories WHERE owner = $1
      UNION ALL SELECT 1 FROM read_state WHERE person_id = $1 UNION ALL SELECT 1 FROM unread WHERE person_id = $1`, [id])).rows).toEqual([])
    expect((await pool.query('SELECT 1 FROM person_roles WHERE person_id = $1', [id])).rowCount).toBe(0)
    expect((await pool.query('SELECT name, about, prefs, removed_at, purged_at FROM people WHERE id = $1', [id])).rows)
      .toEqual([{ name: 'Leaving member', about: '', prefs: {}, removed_at: String(at), purged_at: String(at) }])
    expect((await pool.query('SELECT 1 FROM conversations WHERE id = $1', [dm.id])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM messages WHERE conversation_id = $1', [dm.id])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM message_attachments WHERE id = $1', [attachments[0]!.id])).rowCount).toBe(0)
    expect((await pool.query('SELECT created_by FROM conversations WHERE id = $1', [group])).rows).toEqual([{ created_by: member }])
    const history = async (conversationId: string) => (await chat.olderMessages({ id: member }, { conversationId, before: at + 1 })).messages
    const note = { text: 'Shared note', author: { kind: 'person', id } }
    expect(await history(pair)).toMatchObject([note])
    expect(await history(group)).toMatchObject([note, { id: effects.keeperMessages![group], author: { kind: 'system' }, at }])
    const rooms = (await chat.snapshot({ id: member })).conversations
    expect(rooms.find(c => c.id === group)?.people?.map(p => p.id)).toEqual([member])
    expect(rooms.find(c => c.id === pair)?.name).toBe('Leaving member')
    expect(await history(other.id)).toMatchObject([{ text: 'Another reader' }])
    expect(await chat.attachmentText({ id: member }, shared[0]!.id)).toBe('Handover')
    expect((await pool.query('SELECT 1 FROM message_receipts WHERE person_id = $1', [id])).rowCount).toBe(0)
    await expect(admin.leave(id)).rejects.toMatchObject({ code: 'not-allowed' })
    await expect(admin.purgePerson(owner, id)).rejects.toMatchObject({ code: 'not-found' })
    expect(await exits(id)).toMatchObject([{ actor: id, kind: 'person.left', at }])
  }, 60_000)

  it('lets only the owner purge a removed person once, keeping shared revisions but no private history', async () => {
    const { id } = await newcomer('Document author')
    const manager = await newcomer('Manager', 'admin')
    const other = await docs.add(member, { folderId: await personal(member), name: 'other.txt', data: data('Another draft') })
    const folderId = await personal(id)
    const team = (await docs.saveFolder(owner, { parentId: null, name: 'Review', rule: '', access: { ...noAccess(), people: { [id]: 'edit' } } })).value
    const nested = (await docs.saveFolder(id, { parentId: folderId, name: 'Nested', rule: '' })).value
    const draft = await docs.add(id, { folderId: nested.id, name: 'draft.txt', data: data('Keep private') })
    await docs.trash(id, draft.id)
    const shared = await docs.add(id, { folderId, name: 'report.txt', data: data('Private first draft') })
    await docs.addVersion(id, { id: shared.id, folderId, expectedVersion: 1, name: shared.name, data: data('First release') })
    await docs.move(id, shared.id, team.id)
    await docs.addVersion(id, { id: shared.id, folderId: team.id, expectedVersion: 2, name: shared.name, data: data('Second release') })
    const versions = async () => (await pool.query('SELECT n, private_to FROM document_versions WHERE document_id = $1 ORDER BY n', [shared.id])).rows

    await expect(admin.purgePerson(owner, id)).rejects.toMatchObject({ code: 'not-found' })
    const removed = Date.now()
    await admin.removePerson(owner, id, removed)
    for (const actor of [manager.id, member]) await expect(admin.purgePerson(actor, id)).rejects.toMatchObject({ code: 'owner-only' })
    await expect(admin.purgePerson(id, id)).rejects.toMatchObject({ code: 'not-allowed' })
    expect((await pool.query('SELECT purged_at FROM people WHERE id = $1', [id])).rows).toEqual([{ purged_at: null }])
    expect((await pool.query('SELECT 1 FROM documents WHERE id = $1', [draft.id])).rowCount).toBe(1)
    expect(await versions()).toEqual([{ n: 1, private_to: id }, { n: 2, private_to: null }])

    const at = removed + 1
    const both = await Promise.allSettled([admin.purgePerson(owner, id, at), admin.purgePerson(owner, id, at)])
    expect(both.filter((r) => r.status === 'fulfilled')).toMatchObject([{ value: { notices: [], invitesRevoked: [] } }])
    expect(both.filter((r) => r.status === 'rejected')).toMatchObject([{ reason: { code: 'not-found' } }])
    expect((await pool.query('SELECT removed_at, purged_at FROM people WHERE id = $1', [id])).rows).toEqual([{ removed_at: String(removed), purged_at: String(at) }])
    expect((await pool.query('SELECT 1 FROM documents WHERE id = $1', [draft.id])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM document_folders WHERE owner = $1', [id])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM document_folder_access WHERE person_id = $1', [id])).rowCount).toBe(0)
    expect((await pool.query('SELECT 1 FROM document_events WHERE private_to = $1', [id])).rowCount).toBe(0)
    expect(await versions()).toEqual([{ n: 2, private_to: null }])
    expect(await docs.text(member, other.id)).toEqual({ text: 'Another draft' })
    expect(await docs.text(owner, shared.id, 2)).toEqual({ text: 'First release' })
    expect(await docs.text(owner, shared.id)).toEqual({ text: 'Second release' })
    expect(await exits(id)).toMatchObject([{ actor: owner, kind: 'person.purged', at }, { actor: owner, kind: 'person.removed', at: removed }])
  }, 60_000)

  it('rolls back both revocation and deletion when recording the departure fails', async () => {
    const { id, key } = await newcomer('Leaving admin', 'admin')
    const group = await new PostgresChannels(pool, chat).createChannel({ id }, { name: 'reversivel', people: [member] })
    const invite = await admin.createInvite(id, { role: 'member' })
    const file = await docs.add(id, { folderId: await personal(id), name: 'notes.txt', data: data('Original') })
    const sql = new pg.Client(connection(loadProof(root)[0]!, 'admin'))
    await sql.connect()
    try {
      await sql.query("ALTER TABLE activity ADD CONSTRAINT fail_leave CHECK (kind <> 'person.left') NOT VALID")
      await expect(admin.leave(id)).rejects.toMatchObject({ code: '23514', constraint: 'fail_leave' })
    } finally {
      await sql.query('ALTER TABLE activity DROP CONSTRAINT IF EXISTS fail_leave')
      await sql.end()
    }
    expect(await people.authenticate(key)).toMatchObject({ id, role: 'admin' })
    const snapshot = await chat.snapshot({ id: member })
    expect(snapshot.conversations.find(c => c.id === group)?.createdBy).toBe(id)
    expect(snapshot.messages.filter(m => m.conversationId === group)).toEqual([])
    expect(await people.inviteOpen(invite.code)).toBe(true)
    expect(await docs.text(id, file.id)).toEqual({ text: 'Original' })
    expect(await exits(id)).toEqual([])
    await admin.leave(id)
    expect((await pool.query('SELECT 1 FROM documents WHERE id = $1', [file.id])).rowCount).toBe(0)
  }, 60_000)
})
