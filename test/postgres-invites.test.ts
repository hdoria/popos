// Accepting an invite on PostgreSQL (docs/postgres-proof.md), through the messages the web server sends its
// core: the join form's fields as joinFields reads them, the join request joinPage makes of them, and a key's
// sign-in after PostgreSQL restarts. The SQLite core answers the same requests for the reference. These tests start
// real PostgreSQL servers in Docker, so they run only with POSTGRES_PROOF=1, as the PostgreSQL proof
// workflow does.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Db } from '../src/core/db'
import { hashSecret } from '../src/core/people'
import { NAME_LOCK, PostgresPeople, type PersonJoined } from '../src/core/postgres/people'
import { answerServer, type CoreReply } from '../src/core/postgres/server-messages'
import { joinFields, joinRequest, signinOf, Signins } from '../src/server/people'
import { L } from '../src/shared/lang'
import type { Agent, Conversation, Message, Person } from '../src/shared/types'
import { write } from './helpers/chat-baseline'
import { bootCore, type TestCore } from './helpers/core'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, startInstallation, startServer, stopServer } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const DAY = 86_400_000

// The core's answer to one of the server's requests, as the server reads it.
async function ask(people: PostgresPeople, msg: Record<string, unknown>): Promise<CoreReply> {
  const reply = await answerServer(people, { id: `q-${Math.random()}`, ...msg })
  if (!reply) throw new Error(`no answer to ${String(msg['type'])}`)
  return reply
}

// What /join sends the core for a form posted from the invite's page, or for an app's JSON.
const fromForm = (code: string, name: string): Record<string, unknown> => joinRequest(joinFields(new URLSearchParams({ code, name, about: '', lang: 'en' }).toString(), 'application/x-www-form-urlencoded'), 'en')
const fromApp = (code: string, name: string, about?: string): Record<string, unknown> => joinRequest(joinFields(JSON.stringify({ code, name, ...(about ? { about } : {}), lang: 'en' }), 'application/json'), 'en')

type Joined = { person?: Person; key?: string; error?: string }
const joined = (reply: CoreReply): Joined => {
  expect(reply.type).toBe('join-result')
  return (reply as { data: Joined }).data
}

// The server's sign-in, asking this core about a key the way src/server/index.ts does.
const signinsOf = (people: PostgresPeople): Signins => new Signins(async (key) => signinOf((await ask(people, { type: 'auth', key })) as { person?: Person; removed?: boolean }))

describe.skipIf(!PROOF)('accepting an invite on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let admin: Pool // the migration credentials, for fixtures and for looking from outside the application
  const pools: Pool[] = []
  const open = async (installation: ProofInstallation): Promise<Pool> => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    return pool
  }
  const close = async (pool: Pool): Promise<void> => {
    pools.splice(pools.indexOf(pool), 1)
    await pool.end()
  }
  // A server of this installation: its own pool, its own people, and what it heard after each commit.
  const server = async (installation: ProofInstallation, notify?: (e: PersonJoined) => Promise<void>): Promise<{ pool: Pool; people: PostgresPeople; heard: PersonJoined[] }> => {
    const pool = await open(installation)
    const heard: PersonJoined[] = []
    const people = new PostgresPeople(pool, { notify: async (e) => (heard.push(e), await notify?.(e)) })
    return { pool, people, heard }
  }
  const owner = async (people: PostgresPeople): Promise<Person> => (await people.person(FIXTURE.owner))!
  const count = async (sql: string, values: unknown[] = []): Promise<number> => Number((await admin.query<{ n: string }>(`SELECT count(*) AS n FROM (${sql}) AS rows`, values)).rows[0]!.n)

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-invites-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    admin = new pg.Pool(connection(alpha, 'admin'))
    admin.on('error', () => undefined)
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    await admin?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    // The registries outlive the proof (a copy may need them); this test's copies are gone, so they go too.
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('spends the invite and writes the person, their preferences, key and activity together, and tells listeners after the commit', async () => {
    const seen: boolean[] = []
    // A listener that reads from another connection: it finds the person only once the join committed.
    const { people, heard } = await server(alpha, async (e) => void seen.push((await count('SELECT 1 FROM people WHERE id = $1', [e.person.id])) === 1))
    const { code } = await people.createInvite(await owner(people), { role: 'member', about: 'Keeps the books' })
    expect(await people.inviteOpen(code)).toBe(true)

    const info = (await ask(people, { type: 'invite-info', code })) as { data: { role?: string; by?: string } }
    expect(info).toMatchObject({ type: 'invite-info-result', data: { role: 'member', by: 'Owner of Alpha' } })
    const out = joined(await ask(people, fromApp(code, 'Rita Reis', 'Runs the books')))
    expect(out.error).toBeUndefined()
    const person = out.person!
    // The server hands the browser or the app only the key; the core keeps only its hash.
    expect(out.key).toMatch(/^p_[\w-]{43}$/)
    expect(person).toMatchObject({ name: 'Rita Reis', role: 'member', about: 'Runs the books' })

    const invite = (await admin.query('SELECT used_by, used_at FROM invites WHERE hash = $1', [hashSecret(code)])).rows[0]
    expect(invite.used_by).toBe(person.id)
    const keys = (await admin.query('SELECT hash, label FROM person_keys WHERE person_id = $1', [person.id])).rows
    expect(keys).toEqual([{ hash: hashSecret(out.key!), label: 'convite' }])
    const prefs = (await admin.query('SELECT prefs FROM people WHERE id = $1', [person.id])).rows[0].prefs
    expect(prefs).toMatchObject({ language: 'en', onboarding: { done: true, guest: { by: 'Owner of Alpha', byId: FIXTURE.owner, about: 'Runs the books' } } })
    const activity = (await admin.query('SELECT person_id, kind, target, detail FROM activity WHERE kind = $1 AND target = $2', ['person.joined', person.id])).rows
    expect(activity).toHaveLength(1)
    expect(JSON.parse(activity[0].detail)).toEqual({ role: 'member', invitedBy: FIXTURE.owner })
    expect(Number(invite.used_at)).toBe(Number((await admin.query('SELECT created_at FROM people WHERE id = $1', [person.id])).rows[0].created_at))

    expect(heard.map((e) => e.person.id)).toEqual([person.id])
    expect(seen).toEqual([true])
    // What listeners hear carries no key, code or hash.
    const told = JSON.stringify(heard)
    for (const secret of [out.key!, code, hashSecret(code), hashSecret(out.key!)]) expect(told).not.toContain(secret)

    // Spent: the same code lets no one else in, and the page shows nothing about the team.
    expect(await people.inviteOpen(code)).toBe(false)
    expect(joined(await ask(people, fromForm(code, 'Someone Else'))).error).toMatch(/no longer valid/i)
    expect((await ask(people, { type: 'invite-info', code })) as unknown).toMatchObject({ data: {} })
    expect(heard).toHaveLength(1)
  }, 60_000)

  it('lets only one of two joins at once, from independent connections, spend the invite', async () => {
    const first = await server(alpha)
    const second = await server(alpha)
    const { code } = await first.people.createInvite(await owner(first.people), { role: 'member' })
    // Hold the invite from a third connection, so both joins start and wait on it before either goes on.
    const hold = await admin.connect()
    try {
      await hold.query('BEGIN')
      await hold.query('SELECT 1 FROM invites WHERE hash = $1 FOR UPDATE', [hashSecret(code)])
      const joins = [ask(first.people, fromApp(code, 'Ana Alves')), ask(second.people, fromApp(code, 'Bruno Braga'))]
      const waiting = async (): Promise<number> => count(`SELECT 1 FROM pg_stat_activity WHERE usename = 'chat_app' AND wait_event_type = 'Lock'`)
      for (const end = Date.now() + 10_000; (await waiting()) < 2; await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error('the two joins never waited on the same invite')
      await hold.query('COMMIT')
      const results = (await Promise.all(joins)).map(joined)
      const winners = results.filter((r) => r.person)
      expect(winners).toHaveLength(1)
      expect(results.find((r) => !r.person)!.error).toMatch(/no longer valid/i)
      const winner = winners[0]!.person!
      expect((await admin.query('SELECT used_by FROM invites WHERE hash = $1', [hashSecret(code)])).rows[0].used_by).toBe(winner.id)
      expect(await count(`SELECT 1 FROM people WHERE name IN ('Ana Alves', 'Bruno Braga')`)).toBe(1)
      expect(await count('SELECT 1 FROM person_keys WHERE person_id = $1', [winner.id])).toBe(1)
      expect(await count(`SELECT 1 FROM activity WHERE kind = 'person.joined' AND target = $1`, [winner.id])).toBe(1)
      expect([...first.heard, ...second.heard].map((e) => e.person.id)).toEqual([winner.id])
    } finally {
      await hold.query('ROLLBACK').catch(() => undefined)
      hold.release()
      await close(first.pool)
      await close(second.pool)
    }
  }, 60_000)

  it('gives a name to only one of two people joining at once with different invites', async () => {
    const first = await server(alpha)
    const second = await server(alpha)
    const by = await owner(first.people)
    const one = await first.people.createInvite(by, { role: 'member' })
    const other = await first.people.createInvite(by, { role: 'member' })
    // Hold the names from a third connection, so both joins have their invite and wait to check the name.
    const hold = await admin.connect()
    try {
      await hold.query('BEGIN')
      await hold.query('SELECT pg_advisory_xact_lock($1)', [NAME_LOCK])
      const joins = [ask(first.people, fromApp(one.code, 'Duda Dias')), ask(second.people, fromApp(other.code, 'duda  DIAS'))]
      const waiting = async (): Promise<number> => count(`SELECT 1 FROM pg_stat_activity WHERE usename = 'chat_app' AND wait_event = 'advisory'`)
      for (const end = Date.now() + 10_000; (await waiting()) < 2; await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error('the two joins never waited on the names')
      await hold.query('COMMIT')
      const results = (await Promise.all(joins)).map(joined)
      expect(results.filter((r) => r.person)).toHaveLength(1)
      expect(results.find((r) => !r.person)!.error).toMatch(/already has that name/i)
      expect(await count(`SELECT 1 FROM people WHERE lower(name) LIKE 'duda%dias'`)).toBe(1)
      // The one turned away keeps their invite for another name.
      const left = results[0]!.person ? other : one
      expect(await first.people.inviteOpen(left.code)).toBe(true)
      expect(joined(await ask(first.people, fromApp(left.code, 'Duda Dias Neto'))).person).toMatchObject({ name: 'Duda Dias Neto' })
    } finally {
      await hold.query('ROLLBACK').catch(() => undefined)
      hold.release()
      await close(first.pool)
      await close(second.pool)
    }
  }, 60_000)

  it('refuses an invite that was revoked, has expired or belongs to another installation, and writes nothing', async () => {
    const here = await server(alpha)
    const there = await server(beta)
    const by = await owner(here.people)
    const people = await count('SELECT 1 FROM people')
    const keys = await count('SELECT 1 FROM person_keys')

    const revoked = await here.people.createInvite(by, { role: 'member' })
    await here.people.revokeInvite(by, hashSecret(revoked.code))
    expect(await here.people.inviteOpen(revoked.code)).toBe(false)
    expect(joined(await ask(here.people, fromApp(revoked.code, 'Revoked Rui'))).error).toMatch(/no longer valid/i)

    const late = await here.people.createInvite(by, { role: 'member' })
    const afterIt = late.expiresAt + 1
    expect(await here.people.inviteOpen(late.code, afterIt)).toBe(false)
    expect(await here.people.join(late.code, 'Late Lia', afterIt, { lang: 'en' })).toMatchObject({ error: expect.stringMatching(/no longer valid/i) })

    // Beta's code at alpha: alpha has no such invite, and beta's stays good.
    const foreign = await there.people.createInvite(await owner(there.people), { role: 'member' })
    expect(joined(await ask(here.people, fromApp(foreign.code, 'Foreign Flor'))).error).toMatch(/no longer valid/i)
    expect(await there.people.inviteOpen(foreign.code)).toBe(true)
    expect(joined(await ask(there.people, fromApp(foreign.code, 'Foreign Flor'))).person).toMatchObject({ name: 'Foreign Flor' })

    // A member makes no invite at all. An invite that would see less, or bring someone back, is refused here
    // rather than made into one that sees everything.
    const member = (await here.people.person(FIXTURE.member))!
    await expect(here.people.createInvite(member, { role: 'member' })).rejects.toThrow()
    const invites = await count('SELECT 1 FROM invites')
    const picked = { mode: 'picked' as const, sectors: [], agents: [], channels: [FIXTURE.general] }
    await expect(here.people.createInvite(by, { role: 'member', access: picked })).rejects.toThrow(/not supported/)
    await expect(here.people.createInvite(by, { role: 'member', restore: FIXTURE.member })).rejects.toThrow(/not supported/)
    await expect(here.people.createInvite(by, { role: 'member', access: null } as never)).rejects.toThrow(/not supported/)
    expect(await count('SELECT 1 FROM invites')).toBe(invites)

    expect(await count('SELECT 1 FROM people')).toBe(people)
    expect(await count('SELECT 1 FROM person_keys')).toBe(keys)
    expect(here.heard).toEqual([])
    await close(here.pool)
    await close(there.pool)
  }, 60_000)

  it('keeps the invite good after a failure in the middle of accepting it, with nothing written or told, and lets a new try in', async () => {
    const { pool, people, heard } = await server(alpha)
    const { code } = await people.createInvite(await owner(people), { role: 'member' })
    const before = { people: await count('SELECT 1 FROM people'), keys: await count('SELECT 1 FROM person_keys'), activity: await count('SELECT 1 FROM activity') }
    // The key's row fails: by then the invite is spent and the person written, in the same transaction.
    await admin.query(`
      CREATE FUNCTION public.proof_fail_key() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure while accepting'; END $$;
      CREATE TRIGGER proof_fail_key BEFORE INSERT ON person_keys FOR EACH ROW EXECUTE FUNCTION public.proof_fail_key();
    `)
    try {
      await expect(ask(people, fromApp(code, 'Tess Torres'))).rejects.toThrow(/simulated failure/)
    } finally {
      await admin.query('DROP TRIGGER proof_fail_key ON person_keys; DROP FUNCTION public.proof_fail_key()')
    }
    expect(await people.inviteOpen(code)).toBe(true)
    expect((await admin.query('SELECT used_at, used_by FROM invites WHERE hash = $1', [hashSecret(code)])).rows[0]).toEqual({ used_at: null, used_by: null })
    expect({ people: await count('SELECT 1 FROM people'), keys: await count('SELECT 1 FROM person_keys'), activity: await count('SELECT 1 FROM activity') }).toEqual(before)
    expect(heard).toEqual([])

    const again = joined(await ask(people, fromApp(code, 'Tess Torres')))
    expect(again.person).toMatchObject({ name: 'Tess Torres' })
    expect(heard.map((e) => e.person.name)).toEqual(['Tess Torres'])
    await close(pool)
  }, 60_000)

  it("signs the person in again with their key after PostgreSQL restarts, on new connections and a new sign-in", async () => {
    const first = await server(alpha)
    const { code } = await first.people.createInvite(await owner(first.people), { role: 'member' })
    const { key, person } = joined(await ask(first.people, fromForm(code, 'Sam Souza')))
    await close(first.pool)

    // PostgreSQL stops and starts again; new connections and a new Signins stand for a web server started again.
    await stopServer(alpha)
    await startServer(alpha)
    const again = await server(alpha)
    const signins = signinsOf(again.people)
    const back = await signins.person(key!)
    expect(back).toMatchObject({ id: person!.id, name: 'Sam Souza', role: 'member' })
    expect((await again.people.snapshot(back!)).you).toBe(person!.id)
    // A key that was never handed out opens nothing.
    expect(await signins.person(`p_${'x'.repeat(43)}`)).toBeUndefined()
    await close(again.pool)
  }, 120_000)

  it('reads an opening from one snapshot, so a removal from a closed channel during it brings none of what follows', async () => {
    const { pool, people } = await server(alpha)
    const { code } = await people.createInvite(await owner(people), { role: 'member' })
    const vera = joined(await ask(people, fromApp(code, 'Vera Vaz'))).person!
    const room = 'conversation-watch'
    const limit = await people.historyLimit()
    await admin.query(`INSERT INTO conversations (id, kind, name, closed, created_by, created_at) VALUES ($1, 'channel', 'alpha-watch', true, $2, $3)`, [room, FIXTURE.owner, limit])
    await admin.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, $3), ($1, $4, $3)', [room, FIXTURE.owner, limit, vera.id])
    await admin.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ('watch-before', $1, 'person', $2, 'watch: before the removal', $3)`, [room, FIXTURE.owner, limit + 1])
    // The messages table is held from another connection: the opening reads who Vera is and her conversations,
    // then waits to read the messages. Meanwhile Vera leaves the channel and something private is said there.
    const hold = await admin.connect()
    let opening: ReturnType<PostgresPeople['snapshot']>
    try {
      await hold.query('BEGIN')
      await hold.query('LOCK TABLE messages IN ACCESS EXCLUSIVE MODE')
      opening = people.snapshot(vera)
      const waiting = async (): Promise<number> => count(`SELECT 1 FROM pg_stat_activity WHERE usename = 'chat_app' AND wait_event_type = 'Lock' AND wait_event = 'relation'`)
      for (const end = Date.now() + 10_000; (await waiting()) < 1; await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error('the opening never waited on the messages')
      await hold.query('DELETE FROM conversation_people WHERE conversation_id = $1 AND person_id = $2', [room, vera.id])
      await hold.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ('watch-after', $1, 'person', $2, 'watch: said after the removal', $3)`, [room, FIXTURE.owner, limit + 2])
      await hold.query('COMMIT')
    } finally {
      await hold.query('ROLLBACK').catch(() => undefined)
      hold.release()
    }
    const during = await opening!
    // As the database was when the opening began: the channel, with what was said there before she left.
    expect(during.messages.map((m) => m.text)).toContain('watch: before the removal')
    expect(JSON.stringify(during)).not.toContain('watch: said after the removal')
    const next = await people.snapshot(vera)
    expect(next.conversations.map((c) => c.id)).not.toContain(room)
    expect(JSON.stringify(next)).not.toMatch(/watch: /)
    await close(pool)
  }, 60_000)

  it("takes the person's role and access from the database, and opens nothing for someone removed", async () => {
    const { pool, people } = await server(alpha)
    const { code } = await people.createInvite(await owner(people), { role: 'member' })
    const ivo = joined(await ask(people, fromApp(code, 'Ivo Ilha'))).person!
    const own = await people.snapshot(ivo)
    expect(own.people.find((p) => p.id === ivo.id)?.role).toBe('member')
    expect(JSON.stringify(own)).not.toContain('Welcome to Alpha')
    // A Person read earlier, or made up, that says owner changes nothing.
    const stale: Person = { ...ivo, role: 'owner' }
    expect(await people.snapshot(stale)).toEqual(own)
    await admin.query('UPDATE people SET removed_at = $2 WHERE id = $1', [ivo.id, Date.now()])
    const gone = L('core.people.thatPersonIsNoLongerHere')
    await expect(people.snapshot(ivo)).rejects.toThrow(gone)
    await expect(people.snapshot({ id: 'person-never-here' })).rejects.toThrow(gone)
    await close(pool)
  }, 60_000)

  it("lets the owner's setting, where there is one, decide the owner's view over their preferences", async () => {
    const pool = await open(alpha)
    await admin.query(`UPDATE people SET prefs = prefs || '{"viewMode":"leve"}' WHERE id = $1`, [FIXTURE.owner])
    try {
      const byPrefs = new PostgresPeople(pool)
      const bySetting = new PostgresPeople(pool, { ownerViewMode: async () => 'completo' as const })
      const unset = new PostgresPeople(pool, { ownerViewMode: async () => undefined })
      const by = (await byPrefs.person(FIXTURE.owner))!
      const leve = async (people: PostgresPeople, name: string): Promise<[boolean, unknown]> => {
        const { code } = await people.createInvite(by, { role: 'member' })
        const info = await people.inviteInfo(code)
        const out = await people.join(code, name, Date.now(), { lang: 'en' })
        if (!('person' in out)) throw new Error(out.error)
        return [!!info.leve, (await admin.query('SELECT prefs FROM people WHERE id = $1', [out.person.id])).rows[0].prefs.viewMode]
      }
      expect(await leve(byPrefs, 'Olga Prefs')).toEqual([true, 'leve'])
      expect(await leve(unset, 'Olga Unset')).toEqual([true, 'leve'])
      expect(await leve(bySetting, 'Olga Setting')).toEqual([false, undefined])
    } finally {
      await admin.query(`UPDATE people SET prefs = prefs - 'viewMode' WHERE id = $1`, [FIXTURE.owner])
      await close(pool)
    }
  }, 60_000)

  describe('compared with the SQLite core', () => {
    let core: TestCore
    // The same installation on SQLite: alpha's seeded people, channels and messages, plus the owner's DM.
    const prepare = (dir: string): void => {
      const db = new Db(join(dir, 'tucano.db'))
      try {
        db.setSettings({ language: 'en' })
        const scribe: Agent = { id: 'scribe', name: 'Scribe', handle: 'scribe', role: 'Fictional helper', color: 'sky', instructions: '', modelId: 'sonnet', effort: 'low', limit: 1_000_000, used: 0, grants: {}, memory: 'auto', computer: false, archived: false }
        db.saveAgent(scribe)
        db.createConversation({ id: FIXTURE.general, kind: 'channel', name: 'alpha-general', members: [] })
        db.createConversation({ id: FIXTURE.closed, kind: 'channel', name: 'alpha-board', members: [], people: [] })
        db.createConversation({ id: 'dm-owner', kind: 'dm', name: 'scribe', members: ['scribe'] })
        const owner = { kind: 'person' as const, id: db.ownerId() }
        for (const m of BEFORE) write(db, { ...m, author: owner })
      } finally {
        db.close()
      }
    }
    // What alpha holds from before its first invite (the proof's seed), and the DM added here.
    const AT = 1_700_000_000_000
    const BEFORE: Omit<Message, 'author'>[] = [
      { id: FIXTURE.welcome, conversationId: FIXTURE.general, text: 'Welcome to Alpha', at: AT + 1 },
      { id: FIXTURE.secret, conversationId: FIXTURE.closed, text: 'Alpha board notes', at: AT + 2 },
      { id: 'dm-before', conversationId: 'dm-owner', text: 'owner dm: before the invite', at: AT + 3 }
    ]
    // After the history limit, at offsets from it, by whom.
    const AFTER: (Omit<Message, 'author' | 'at'> & { s: number; by: 'owner' | 'guest' })[] = [
      { id: 'after-general', conversationId: FIXTURE.general, text: 'glad you are here', s: 1, by: 'owner' },
      { id: 'after-reply', conversationId: FIXTURE.general, text: 'a late reply to the welcome', threadId: FIXTURE.welcome, s: 2, by: 'owner' },
      { id: 'after-board', conversationId: FIXTURE.closed, text: 'board: after the invite', s: 3, by: 'owner' },
      { id: 'after-dm', conversationId: 'dm-owner', text: 'owner dm: after the invite', s: 4, by: 'owner' },
      { id: 'after-guest', conversationId: FIXTURE.general, text: 'hello from the new member', s: 5, by: 'guest' }
    ]

    type Opening = { you: string; people: Person[]; conversations: Conversation[]; messages: Message[] }
    // What a person's opening shows, with ids and times left out: their role, the conversations and who said what.
    const view = (snap: Opening, ownerId: string): unknown => {
      const name = new Map(snap.conversations.map((c) => [c.id, c.name]))
      const who = (m: Message): string => (m.author.kind === 'person' ? (m.author.id === snap.you ? 'guest' : m.author.id === ownerId ? 'owner' : 'someone') : m.author.kind === 'agent' ? m.author.id : m.author.kind)
      const messages: Record<string, string[]> = {}
      for (const m of [...snap.messages].sort((a, b) => a.at - b.at)) (messages[name.get(m.conversationId) ?? 'unknown'] ??= []).push(`${who(m)}${m.threadId ? ' (reply)' : ''}: ${m.text}`)
      return {
        role: snap.people.find((p) => p.id === snap.you)?.role,
        conversations: snap.conversations.map((c) => `${c.kind} ${c.name}${c.people ? ' (closed)' : ''}`).sort(),
        messages
      }
    }

    beforeAll(async () => {
      process.env['TUCANO_LOCALE'] = 'en'
      core = await bootCore({ server: true, prepare })
    }, 30_000)

    it('shows the new person the role and history the SQLite core shows, without the closed channel until they are added to it', async () => {
      // SQLite: the owner invites through the API and the person joins through the server's request.
      const sqliteOwner = core.connect()
      const ownerId = (await sqliteOwner.call<{ you: string }>('snapshot')).you
      const invite = await sqliteOwner.call<{ code: string }>('createInvite', { role: 'member' })
      const sqliteJoin = await core.ask<{ data: Joined }>({ ...fromApp(invite.code, 'Gil Gomes'), id: 'sqlite-join' }, 'join-result')
      const sqliteGuest = sqliteJoin.data.person!
      const db = new Db(join(core.dataDir, 'tucano.db'))
      try {
        const limit = Number(db.meta('heritageAt'))
        for (const m of AFTER) write(db, { id: m.id, conversationId: m.conversationId, text: m.text, at: limit + m.s * 1000, ...(m.threadId ? { threadId: m.threadId } : {}), author: { kind: 'person', id: m.by === 'owner' ? ownerId : sqliteGuest.id } })
      } finally {
        db.close()
      }
      const sqliteView = async (): Promise<unknown> => view(await core.connect(sqliteGuest.id).call<Opening>('snapshot'), ownerId)

      // PostgreSQL: the same, then PostgreSQL restarts and the person comes back on new connections and a new Signins.
      const first = await server(alpha)
      const { code } = await first.people.createInvite(await owner(first.people), { role: 'member' })
      const { key, person } = joined(await ask(first.people, fromApp(code, 'Gil Gomes')))
      const limit = await first.people.historyLimit()
      await admin.query(`INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ('dm-owner', 'dm', 'scribe', $1, $2)`, [FIXTURE.owner, AT])
      await admin.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ($1, 'dm-owner', 'person', $2, $3, $4)`, [BEFORE[2]!.id, FIXTURE.owner, BEFORE[2]!.text, BEFORE[2]!.at])
      for (const m of AFTER) {
        await admin.query('INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES ($1, $2, $3, $4, $5, $6, $7)', [m.id, m.conversationId, 'person', m.by === 'owner' ? FIXTURE.owner : person!.id, m.text, limit + m.s * 1000, m.threadId ?? null])
      }
      await close(first.pool)
      await stopServer(alpha)
      await startServer(alpha)
      const again = await server(alpha)
      const back = (await signinsOf(again.people).person(key!))!
      const postgresView = async (): Promise<unknown> => view(await again.people.snapshot(back), FIXTURE.owner)

      const joinedView = await sqliteView()
      expect(joinedView).toMatchObject({ role: 'member', conversations: ['channel alpha-general'] })
      expect(JSON.stringify(joinedView)).not.toMatch(/board|owner dm|Welcome to Alpha/)
      expect(await postgresView()).toEqual(joinedView)

      // Added to the closed channel by its keeper: now it opens, with what was said there since the limit.
      await sqliteOwner.call('setChannelPeople', { id: FIXTURE.closed, people: [ownerId, sqliteGuest.id] })
      await admin.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, $3)', [FIXTURE.closed, back.id, Date.now()])
      const addedView = await sqliteView()
      expect(addedView).toMatchObject({ conversations: ['channel alpha-board (closed)', 'channel alpha-general'] })
      expect(JSON.stringify(addedView)).not.toMatch(/Alpha board notes|owner dm/)
      expect(await postgresView()).toEqual(addedView)
      await close(again.pool)
    }, 120_000)

    // What the invite's page and the new person's preferences say of whoever invited them, with names left out.
    type Inviter = { info: { role?: string; by?: string; leve: boolean }; prefs: { viewMode?: unknown; by?: string; byId: boolean } }
    const inviterView = (info: { role?: string; by?: string; leve?: boolean }, prefs: { viewMode?: unknown; onboarding?: { guest?: { by?: string; byId?: string } } }, names: Record<string, string>): Inviter => ({
      info: { role: info.role, ...(info.by ? { by: names[info.by] ?? 'someone' } : {}), leve: !!info.leve },
      prefs: { viewMode: prefs.viewMode, ...(prefs.onboarding?.guest?.by ? { by: names[prefs.onboarding.guest.by] ?? 'someone' } : {}), byId: !!prefs.onboarding?.guest?.byId }
    })

    it('gives the new person the Leve view of whoever invited them, naming only an inviter still here, as SQLite does', async () => {
      // SQLite: the owner in Leve invites someone; then an admin in Leve invites someone and is removed first.
      const sqliteOwner = core.connect()
      const sqliteOwnerName = (await sqliteOwner.call<Opening>('snapshot')).people.find((p) => p.role === 'owner')!.name
      const sqliteSide = async (by: { call: (m: string, p?: unknown) => Promise<unknown> }, name: string, before?: () => Promise<unknown>): Promise<Inviter> => {
        const { code } = (await by.call('createInvite', { role: 'member' })) as { code: string }
        await before?.()
        const info = (await core.ask<{ data: { role?: string; by?: string; leve?: boolean } }>({ type: 'invite-info', code }, 'invite-info-result')).data
        const person = (await core.ask<{ data: Joined }>({ ...fromApp(code, name), id: 'x' }, 'join-result')).data.person!
        const db = new Db(join(core.dataDir, 'tucano.db'))
        try {
          return inviterView(info, db.prefs(person.id), { [sqliteOwnerName]: 'owner', 'Ana Admin': 'admin' })
        } finally {
          db.close()
        }
      }
      await sqliteOwner.call('updateSettings', { patch: { viewMode: 'leve' } })
      const sqliteByOwner = await sqliteSide(sqliteOwner, 'Leo Leve')
      await sqliteOwner.call('updateSettings', { patch: { viewMode: 'completo' } })
      const adminInvite = await sqliteOwner.call<{ code: string }>('createInvite', { role: 'admin' })
      const sqliteAdmin = (await core.ask<{ data: Joined }>({ ...fromApp(adminInvite.code, 'Ana Admin'), id: 'y' }, 'join-result')).data.person!
      const sqliteAdminClient = core.connect(sqliteAdmin.id)
      await sqliteAdminClient.call('updateSettings', { patch: { viewMode: 'leve' } })
      const sqliteByRemoved = await sqliteSide(sqliteAdminClient, 'Rui Removido', () => sqliteOwner.call('removePerson', { id: sqliteAdmin.id }))

      // PostgreSQL: the owner's mode is kept in the owner's preferences in this proof; the admin's in theirs.
      const { pool, people } = await server(alpha)
      const pgOwner = await owner(people)
      const postgresSide = async (by: Person, name: string, before?: () => Promise<unknown>): Promise<Inviter> => {
        const { code } = await people.createInvite(by, { role: 'member' })
        await before?.()
        const info = await people.inviteInfo(code)
        const out = await people.join(code, name, Date.now(), { lang: 'en' })
        if (!('person' in out)) throw new Error(out.error)
        const prefs = (await admin.query('SELECT prefs FROM people WHERE id = $1', [out.person.id])).rows[0].prefs
        return inviterView(info, prefs, { 'Owner of Alpha': 'owner', 'Ana Admin': 'admin' })
      }
      await admin.query(`UPDATE people SET prefs = prefs || '{"viewMode":"leve"}' WHERE id = $1`, [FIXTURE.owner])
      let postgresByOwner: Inviter
      try {
        postgresByOwner = await postgresSide(pgOwner, 'Leo Leve')
      } finally {
        await admin.query(`UPDATE people SET prefs = prefs - 'viewMode' WHERE id = $1`, [FIXTURE.owner])
      }
      const adminCode = (await people.createInvite(pgOwner, { role: 'admin' })).code
      const pgAdmin = joined(await ask(people, fromApp(adminCode, 'Ana Admin'))).person!
      await admin.query(`UPDATE people SET prefs = prefs || '{"viewMode":"leve"}' WHERE id = $1`, [pgAdmin.id])
      const postgresByRemoved = await postgresSide(pgAdmin, 'Rui Removido', () => admin.query('UPDATE people SET removed_at = $2 WHERE id = $1', [pgAdmin.id, Date.now()]))
      await close(pool)

      expect(sqliteByOwner).toEqual({ info: { role: 'member', by: 'owner', leve: true }, prefs: { viewMode: 'leve', by: 'owner', byId: true } })
      expect(sqliteByRemoved).toEqual({ info: { role: 'member', leve: true }, prefs: { viewMode: 'leve', byId: false } })
      expect([postgresByOwner, postgresByRemoved]).toEqual([sqliteByOwner, sqliteByRemoved])
    }, 120_000)
  })
})
