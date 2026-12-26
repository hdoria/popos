// Restoring an installation of the PostgreSQL proof from a copy (docs/postgres-restore.md): the copy is taken at
// one recovery point, restored in a new, empty root on a server of its own without the original's directory or
// server, and the chat comes back with the same people, channel members, messages, unread counts and access
// for people signing in again. A copy that is missing something is never made usable. The tests that start
// PostgreSQL servers in Docker run only with POSTGRES_PROOF=1, as the PostgreSQL proof workflow does; the
// checks of a copy that need no server run everywhere.
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAgents } from '../src/core/postgres/agents'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat, type ChatDelivery } from '../src/core/postgres/chat'
import { databaseState } from '../src/core/postgres/database-state'
import type { Opening } from '../src/core/postgres/opening'
import { PostgresPeople } from '../src/core/postgres/people'
import { linkSchema, provisionLink } from '../src/core/postgres/whatsapp-session'
import { PostgresSkills } from '../src/core/postgres/skills'
import { PostgresRoutines } from '../src/core/postgres/routines'
import { answerRpc, answerServer } from '../src/core/postgres/server-messages'
import { PostgresTasks } from '../src/core/postgres/tasks'
import type { CoreEvent } from '../src/shared/rpc'
import { backupInstallation, type BackupManifest, checkBackup, discardBackup, reissueKey, restoreBackup, type RestoreReport } from './helpers/postgres-backup'
import { cleanProof, connection, defaultRevocations, discardRevocations, docker, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation, startServer, stopServer, verifyProof } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const ROOM = FIXTURE.closed // alpha-board: a closed channel the owner looks after
const numberId = randomUUID()
const linkRole = linkSchema(numberId)
const ROOM_NAME = 'alpha-board'

type Who = 'owner' | 'ana' | 'tito' | 'bia' | 'duda'
// Ana stays in the closed channel, Tito was never in it, Bia was taken out of it and Duda was removed.
const SIGNING_IN: Who[] = ['owner', 'ana', 'tito', 'bia']

const sha256 = (path: string): string => createHash('sha256').update(readFileSync(path)).digest('hex')
const scratch = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix))

// Writes backup.json again for files changed on purpose: a copy that was damaged before its checksums were taken.
function resign(dir: string): void {
  const manifest = JSON.parse(readFileSync(join(dir, 'backup.json'), 'utf8')) as BackupManifest
  for (const file of Object.keys(manifest.files)) manifest.files[file] = { bytes: statSync(join(dir, file)).size, sha256: sha256(join(dir, file)) }
  writeFileSync(join(dir, 'backup.json'), JSON.stringify(manifest))
}

// A copy's files written by hand, for the checks that need no server.
function handMadeCopy(): string {
  const dir = join(scratch('pg-copy-'), 'copy')
  mkdirSync(dir)
  const key = Buffer.alloc(32, 7)
  writeFileSync(join(dir, 'database.dump'), 'not really a dump')
  writeFileSync(join(dir, 'secrets.json'), JSON.stringify({ adminPassword: 'a', appPassword: 'b', serverKey: key.toString('base64') }))
  const manifest = {
    format: 2,
    installation: { id: 'installation-id', name: 'alpha', keyFingerprint: createHash('sha256').update(key).digest('hex') },
    migrations: [],
    tables: {},
    files: { 'database.dump': { bytes: 0, sha256: '' }, 'secrets.json': { bytes: 0, sha256: '' } }
  }
  writeFileSync(join(dir, 'backup.json'), JSON.stringify(manifest))
  resign(dir)
  return dir
}

describe('a copy of an installation, before any server', () => {
  it('is complete only with backup.json and every file it lists, as it lists them', () => {
    const whole = handMadeCopy()
    expect(checkBackup(whole).manifest.installation.id).toBe('installation-id')

    const noManifest = handMadeCopy()
    rmSync(join(noManifest, 'backup.json'))
    expect(() => checkBackup(noManifest)).toThrow(/no complete copy: backup.json is missing/)

    const noSecrets = handMadeCopy()
    rmSync(join(noSecrets, 'secrets.json'))
    expect(() => checkBackup(noSecrets)).toThrow(/no complete copy: secrets.json is missing/)

    const cut = handMadeCopy()
    truncateSync(join(cut, 'database.dump'), 4)
    expect(() => checkBackup(cut)).toThrow(/database.dump .* does not match backup.json/)

    // Another installation's key, even with checksums that match.
    const otherKey = handMadeCopy()
    writeFileSync(join(otherKey, 'secrets.json'), JSON.stringify({ adminPassword: 'a', appPassword: 'b', serverKey: Buffer.alloc(32, 8).toString('base64') }))
    resign(otherKey)
    expect(() => checkBackup(otherKey)).toThrow(/server key .* is not the installation's/)
  })

  it('refuses to restore an incomplete copy before making anything', async () => {
    const copy = handMadeCopy()
    rmSync(join(copy, 'backup.json'))
    const target = join(scratch('pg-restore-'), 'restored')
    await expect(restoreBackup(copy, target, scratch('pg-revocations-'))).rejects.toThrow(/backup.json is missing/)
    expect(existsSync(target)).toBe(false)
  })

  it('writes a copy only to a new directory, and leaves one that exists as it was', async () => {
    const dir = scratch('pg-copy-')
    writeFileSync(join(dir, 'sentinel.txt'), 'mine')
    await expect(backupInstallation(scratch('no-proof-'), 'alpha', dir)).rejects.toThrow(/already exists/)
    expect(readdirSync(dir)).toEqual(['sentinel.txt'])
    await expect(backupInstallation(scratch('no-proof-'), 'alpha', join(dir, 'missing', 'copy'))).rejects.toThrow(/parent directory does not exist/)
    await expect(backupInstallation(scratch('no-proof-'), 'gamma', join(dir, 'copy'))).rejects.toThrow(/not an installation of the proof/)
    expect(readdirSync(dir)).toEqual(['sentinel.txt'])
  })

  it('takes only the installations of the proof from a copy', () => {
    const renamed = handMadeCopy()
    const manifest = JSON.parse(readFileSync(join(renamed, 'backup.json'), 'utf8')) as BackupManifest
    writeFileSync(join(renamed, 'backup.json'), JSON.stringify({ ...manifest, installation: { ...manifest.installation, name: '../gamma' } }))
    expect(() => checkBackup(renamed)).toThrow(/not an installation of the proof/)
  })

  it('discards only a directory marked as a copy', () => {
    const dir = scratch('pg-copy-')
    for (const file of ['backup.json', 'database.dump', 'secrets.json', '.gitignore', 'sentinel.txt']) writeFileSync(join(dir, file), 'mine')
    expect(() => discardBackup(dir)).toThrow(/not a copy of the PostgreSQL proof/)
    expect(readdirSync(dir).sort()).toEqual(['.gitignore', 'backup.json', 'database.dump', 'secrets.json', 'sentinel.txt'])
    writeFileSync(join(dir, 'copy.json'), JSON.stringify({ copy: '../../*' }))
    expect(() => discardBackup(dir)).toThrow(/not a copy of the PostgreSQL proof/)
    expect(readdirSync(dir)).toHaveLength(6)
  })
})

// People, channel members, keys, messages, unread counts and reads, as the migration credentials see them.
async function summary(db: Pool): Promise<Record<string, unknown[]>> {
  const rows = async (sql: string): Promise<unknown[]> => (await db.query(sql)).rows
  return {
    people: await rows('SELECT id, name, role, removed_at IS NOT NULL AS removed FROM people ORDER BY id'),
    members: await rows('SELECT conversation_id, person_id, joined_at FROM conversation_people ORDER BY 1, 2'),
    keys: await rows('SELECT hash, person_id FROM person_keys ORDER BY 1'),
    messages: await rows('SELECT id, conversation_id, author_id, text, at, thread_id, seq FROM messages ORDER BY seq'),
    unread: await rows('SELECT u.person_id, m.conversation_id, count(*)::int AS n FROM unread u JOIN messages m ON m.id = u.message_id GROUP BY 1, 2 ORDER BY 1, 2'),
    reads: await rows('SELECT person_id, conversation_id, read_at FROM read_state ORDER BY 1, 2')
  }
}

const outcome = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
    return 'ok'
  } catch (error) {
    return `refused: ${(error as Error).message}`
  }
}

describe.skipIf(!PROOF)('restoring an installation on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let copy = ''
  let restored: RestoreReport | undefined
  const pools: Pool[] = []
  const admin = (installation: ProofInstallation): Pool => {
    const pool = new pg.Pool(connection(installation, 'admin'))
    pool.on('error', () => undefined)
    pools.push(pool)
    return pool
  }
  const ends = async (pool: Pool): Promise<void> => {
    pools.splice(pools.indexOf(pool), 1)
    await pool.end()
  }
  // A server of the installation, on the application's credentials: its people, its chat and what each person heard.
  const server = async (installation: ProofInstallation, revocations = revocationsOf(installation)) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const chat = new PostgresChat(pool, {
      revocations,
      deliver: (out: ChatDelivery[]) => {
        for (const d of out) heard.set(d.to, [...(heard.get(d.to) ?? []), d.event])
      }
    })
    const people = new PostgresPeople(pool)
    const call = async (id: string, method: string, params: unknown): Promise<unknown> => {
      try {
        return await answerRpc(chat, { id }, method, params)
      } finally {
        await chat.idle()
      }
    }
    return { pool, people, chat, heard, call, opening: (id: string) => call(id, 'snapshot', {}) as Promise<Opening> }
  }

  const ids = {} as Record<Who, string>
  const keys = {} as Record<Who, string>
  const before = { summary: {} as Record<string, unknown[]>, openings: {} as Partial<Record<Who, Opening>>, beta: {} as unknown }

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(scratch('pg-restore-'), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    if (root) chmodSync(root, 0o755)
    if (restored && existsSync(join(restored.root, 'proof.json'))) await cleanProof(restored.root)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (copy) discardBackup(copy)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('brings the chat back from a copy, in an empty place, without the original, and the copy is one point in time', async () => {
    // The pilot's chat on alpha, through its own operations: people join by invite, the owner lets Ana and Bia into
    // the closed channel, they talk, Bia is taken out, Ana replies in a thread, Tito writes in the open channel and
    // Duda is removed from the installation.
    const source = await server(alpha)
    ids.owner = FIXTURE.owner
    const owner = (await source.people.person(FIXTURE.owner))!
    for (const [who, name] of [['ana', 'Ana Alves'], ['tito', 'Tito Torres'], ['bia', 'Bia Borges'], ['duda', 'Duda Dias']] as const) {
      const { code } = await source.people.createInvite(owner, { role: 'member' })
      const out = await source.people.join(code, name, Date.now(), { lang: 'en' })
      if (!('person' in out)) throw new Error(out.error)
      ids[who] = out.person.id
      keys[who] = out.key
    }
    await source.call(ids.owner, 'setChannelPeople', { id: ROOM, people: [ids.ana, ids.bia] })
    await source.call(ids.owner, 'sendMessage', { conversationId: ROOM, text: 'board plans' })
    await source.call(ids.ana, 'sendMessage', { conversationId: ROOM, text: 'ana agrees' })
    await source.call(ids.bia, 'sendMessage', { conversationId: ROOM, text: 'bia was here' })
    await source.call(ids.owner, 'setChannelPeople', { id: ROOM, people: [ids.ana] })
    await source.call(ids.owner, 'sendMessage', { conversationId: ROOM, text: 'after bia left' })
    const plans = (await source.opening(ids.ana)).messages.find((m) => m.text === 'board plans')!
    await source.call(ids.ana, 'sendMessage', { conversationId: ROOM, text: 'a reply in the thread', threadId: plans.id })
    await source.call(ids.tito, 'sendMessage', { conversationId: FIXTURE.general, text: 'tito in general' })
    await source.call(ids.ana, 'markRead', { conversationId: FIXTURE.general })
    const alphaAdmin = admin(alpha)
    await alphaAdmin.query('UPDATE people SET removed_at = $2 WHERE id = $1', [ids.duda, Date.now()])

    // A linked device has keys and session data outside the application's schemas.
    await alphaAdmin.query(`CREATE ROLE ${linkRole} LOGIN`)
    await provisionLink(alphaAdmin, alpha.identity.id, numberId)
    await alphaAdmin.query(`CREATE TABLE ${linkRole}.device (id text)`)
    before.summary = await summary(alphaAdmin)
    for (const who of SIGNING_IN) before.openings[who] = await source.opening(ids[who])
    const betaAdmin = admin(beta)
    before.beta = await databaseState(betaAdmin)
    expect(before.openings.ana!.conversations.find((c) => c.id === ROOM)?.unread).toBe(3)
    expect(before.openings.owner!.conversations.find((c) => c.id === ROOM)?.unread).toBe(3)

    // The copy. Ana writes once its recovery point is fixed: that message is not in it.
    copy = join(scratch('pg-copy-'), 'alpha-copy')
    const manifest = await backupInstallation(root, 'alpha', copy, {
      onSnapshot: () => source.call(ids.ana, 'sendMessage', { conversationId: ROOM, text: 'said during the copy' }).then(() => undefined)
    })
    expect(manifest.installation).toEqual(alpha.identity)
    expect(manifest.tables['public.messages']?.rows).toBe(before.summary['messages']!.length)
    expect(manifest.migrations.map((m) => m.version)).toEqual((await alphaAdmin.query('SELECT version FROM meta.schema_migrations ORDER BY version')).rows.map((r) => r.version))
    // The copy holds keys and passwords: its directory and files are the owner's alone, and kept out of Git.
    expect(statSync(copy).mode & 0o777).toBe(0o700)
    for (const file of ['backup.json', 'database.dump', 'secrets.json']) expect(statSync(join(copy, file)).mode & 0o777).toBe(0o600)
    expect(readFileSync(join(copy, '.gitignore'), 'utf8')).toBe('*\n')
    expect((await alphaAdmin.query('SELECT 1 FROM messages WHERE text = $1', ['said during the copy'])).rowCount).toBe(1)

    // The original goes away: its server stops and its directory can't be read.
    await ends(source.pool)
    await ends(alphaAdmin)
    await stopServer(alpha)
    const rootMode = statSync(root).mode & 0o777
    chmodSync(root, 0o000)
    try {
      await expect(startInstallation(alpha)).rejects.toMatchObject({ reason: 'connection' })
      expect(() => loadProof(root)).toThrow()
      restored = await restoreBackup(copy, join(scratch('pg-restore-'), 'restored'), defaultRevocations(root))
    } finally {
      chmodSync(root, rootMode)
    }
    const timings = restored.timings
    console.info(`Restored ${restored.installation.name} on PostgreSQL ${restored.serverVersion} in ${timings.total} ms (check ${timings.check}, server ${timings.server}, pg_restore ${timings.restore}, verify ${timings.verify})`)
    expect(restored.applied).toEqual([])
    const back = loadProof(restored.root, ['alpha'])[0]!
    expect(back.identity).toEqual(alpha.identity)
    expect(back.container).not.toBe(alpha.container)
    expect(back.volume).not.toBe(alpha.volume)
    expect(back.port).not.toBe(alpha.port)

    // Everything as it was at the recovery point, and nothing after it, except the keys: none opens anything now.
    // Nothing was taken away after the copy, so nothing is taken away again.
    const backAdmin = admin(back)
    expect((await backAdmin.query('SELECT to_regnamespace($1) AS session', [linkRole])).rows[0].session).toBeNull()
    expect(await summary(backAdmin)).toEqual({ ...before.summary, keys: [] })
    expect(restored.keysRevoked).toBe(before.summary['keys']!.length)
    expect(restored.reapplied).toEqual([])
    expect(restored.invitesRevoked).toBe(0)

    // The keys people had open nothing, on new connections to the new server. Those still here sign in again with
    // new keys; Duda, removed, gets none.
    const again = await server(back, revocationsOf(back, defaultRevocations(root)))
    for (const who of ['ana', 'tito', 'bia', 'duda'] as const) {
      expect(await answerServer(again.people, { type: 'auth', id: who, key: keys[who] })).toEqual({ type: 'auth-result', id: who })
    }
    for (const who of ['ana', 'tito', 'bia'] as const) {
      await reissueKey(restored.root, 'alpha', ids[who], (key) => void (keys[who] = key))
      const reply = await answerServer(again.people, { type: 'auth', id: who, key: keys[who] })
      expect(reply).toMatchObject({ type: 'auth-result', person: { id: ids[who] } })
    }
    await expect(reissueKey(restored.root, 'alpha', ids.duda, () => undefined)).rejects.toThrow(/not a person with access to alpha; no key was made/)
    for (const who of SIGNING_IN) expect(await again.opening(ids[who])).toEqual(before.openings[who])

    // Ana reads the closed channel; Tito, never in it, and Bia, taken out of it, get nothing of it and can't write there.
    const ana = await again.opening(ids.ana)
    const said = ana.messages.filter((m) => m.conversationId === ROOM && m.author.kind === 'person').map((m) => m.text)
    expect(said).toEqual(['board plans', 'ana agrees', 'bia was here', 'after bia left', 'a reply in the thread'])
    // What the channel held before the first invite stays the owner's.
    expect(said).not.toContain('Alpha board notes')
    expect((await again.opening(ids.owner)).messages.map((m) => m.text)).toContain('Alpha board notes')
    for (const who of ['tito', 'bia'] as const) {
      const wire = JSON.stringify(await again.opening(ids[who]))
      expect(wire.includes(ROOM) || wire.includes(ROOM_NAME)).toBe(false)
      expect(await outcome(again.call(ids[who], 'sendMessage', { conversationId: ROOM, text: `${who} tries` }))).toMatch(/^refused: /)
      expect(await outcome(again.call(ids[who], 'markRead', { conversationId: ROOM }))).toMatch(/^refused: /)
    }
    expect(await outcome(again.opening(ids.duda))).toMatch(/^refused: /)

    // The chat goes on: a new message counts as unread for the owner, and reading clears it.
    await again.call(ids.ana, 'sendMessage', { conversationId: ROOM, text: 'after the restore' })
    const seqs = (await backAdmin.query<{ text: string; seq: string }>('SELECT text, seq FROM messages ORDER BY seq')).rows
    expect(seqs.at(-1)?.text).toBe('after the restore')
    expect(Number(seqs.at(-1)!.seq)).toBeGreaterThan(Math.max(...before.summary['messages']!.map((m) => Number((m as { seq: string }).seq))))
    expect((await again.opening(ids.owner)).conversations.find((c) => c.id === ROOM)?.unread).toBe(4)
    await again.call(ids.owner, 'markRead', { conversationId: ROOM })
    expect((await again.opening(ids.owner)).conversations.find((c) => c.id === ROOM)?.unread).toBe(0)
    expect((await again.opening(ids.ana)).messages.map((m) => m.text)).toContain('after the restore')
    const heardOfRoom = (who: Who): CoreEvent[] => (again.heard.get(ids[who]) ?? []).filter((e) => JSON.stringify(e).includes(ROOM))
    expect(heardOfRoom('owner').length).toBeGreaterThan(0)
    expect(heardOfRoom('tito')).toEqual([])
    expect(heardOfRoom('bia')).toEqual([])

    // The original, started again, has what was said during the copy and nothing said after the restore; the
    // other installation never changed.
    await startServer(alpha)
    const sourceAgain = admin(alpha)
    const texts = (await sourceAgain.query<{ text: string }>('SELECT text FROM messages ORDER BY seq')).rows.map((r) => r.text)
    expect(texts).toContain('said during the copy')
    expect(texts).not.toContain('after the restore')
    expect((await summary(backAdmin))['messages']!.map((m) => (m as { text: string }).text)).not.toContain('said during the copy')
    expect(await databaseState(betaAdmin)).toEqual(before.beta)
    await verifyProof(root)
  }, 300_000)

  it('clears agent read grants and pauses routines, keeping human access and subscriptions intact', async () => {
    const source = admin(beta)
    const work = scratch('pg-restore-grants-')
    const snapshot = join(work, 'copy')
    const target = join(work, 'restored')
    try {
      await source.query(`
        INSERT INTO agents (id, name, handle, created_at, updated_at, archived_at, wiki, web, web_search)
        VALUES ('active', 'Active', 'active', 1, 1, NULL, 'read', true, true), ('archived', 'Archived', 'archived', 1, 1, 2, 'read', true, false);
        INSERT INTO web_search (id, sealed_key, last4, status, checked_at, created_at) VALUES ('key', 'v1.sealed', '4417', 'ready', 1, 1);
        INSERT INTO document_folders (id, parent_id, name, team, created_at, own_access, everyone, all_agents)
        VALUES ('root', NULL, 'Root', true, 1, true, 'view', 'read'),
               ('child', 'root', 'Child', true, 2, true, NULL, 'read'),
               ('named', 'root', 'Named', true, 2, true, NULL, NULL);
        INSERT INTO document_folder_agent_access (folder_id, agent_id, level, granted_at)
        VALUES ('named', 'active', 'read', 2), ('child', 'archived', 'read', 2)`)
      await source.query("INSERT INTO document_folder_access (folder_id, person_id, level, granted_at) VALUES ('child', $1, 'edit', 2)", [FIXTURE.member])
      await source.query("UPDATE conversations SET agent_ids = '{active}' WHERE id = $1", [FIXTURE.general])
      const monday = (hour: number) => new Date(2030, 0, 7, hour).getTime()
      const routines = new PostgresRoutines(source)
      const { nextAt, ...digest } = await routines.save(FIXTURE.owner, {
        name: 'Digest', prompt: 'Summarize the channel', agentId: 'active', conversationId: FIXTURE.general,
        scope: 'channel', schedule: { days: [1], time: '09:00', times: ['09:00', '14:00'] }, enabled: true
      }, monday(8))
      expect(nextAt).toBe(monday(9))
      await routines.watch(FIXTURE.member, digest.id, true)
      const library = new PostgresSkills(source)
      const skill = await library.save(FIXTURE.owner, {
        name: 'review', description: 'When reviewing', body: 'Check the dates.', agents: ['active']
      })
      await backupInstallation(root, 'beta', snapshot)

      await library.remove(FIXTURE.owner, skill.id, skill.updatedAt)
      // The registry cannot tell these later revocations from grants still in force on the original.
      await source.query(`
        UPDATE agents SET wiki = 'none' WHERE id = 'active';
        UPDATE document_folders SET all_agents = NULL WHERE id = 'root';
        DELETE FROM document_folder_agent_access WHERE agent_id = 'active'`)
      const { installation } = await restoreBackup(snapshot, target, defaultRevocations(root))
      const back = admin(installation)
      try {
        expect((await back.query('SELECT id, wiki, web, web_search FROM agents ORDER BY id')).rows).toEqual([
          { id: 'active', wiki: 'none', web: false, web_search: false }, { id: 'archived', wiki: 'none', web: false, web_search: false }
        ])
        const { rows: searchKeys } = await back.query('SELECT last4, status FROM web_search')
        expect(searchKeys).toStrictEqual([{ last4: '4417', status: 'review' }])
        expect((await back.query('SELECT * FROM document_folder_agent_access')).rows).toEqual([])
        expect((await back.query('SELECT id, own_access, everyone, all_agents FROM document_folders ORDER BY id')).rows).toEqual([
          { id: 'child', own_access: true, everyone: null, all_agents: null },
          { id: 'named', own_access: true, everyone: null, all_agents: null },
          { id: 'root', own_access: true, everyone: 'view', all_agents: null }
        ])
        expect((await back.query('SELECT folder_id, person_id, level FROM document_folder_access')).rows).toEqual([
          { folder_id: 'child', person_id: FIXTURE.member, level: 'edit' }
        ])
        const recoveredSkills = new PostgresSkills(back)
        expect(await recoveredSkills.list(FIXTURE.member)).toEqual([])
        const [archived] = await recoveredSkills.list(FIXTURE.owner)
        expect(archived).toMatchObject({ id: skill.id, state: 'archived', agents: skill.agents, body: skill.body })
        expect(archived!.updatedAt).toBeGreaterThan(skill.updatedAt)
        await recoveredSkills.archive(FIXTURE.owner, skill.id, false, archived!.updatedAt)
        expect(await recoveredSkills.list(FIXTURE.member)).toMatchObject([{ id: skill.id, state: 'active' }])
        // Check the stored deadlines too. The routine list hides them on disabled routines.
        expect((await back.query('SELECT id FROM routines WHERE enabled OR next_at IS NOT NULL')).rows).toEqual([])
        const recovered = new PostgresRoutines(back)
        expect(await recovered.list(FIXTURE.member)).toContainEqual({
          ...digest, enabled: false, watchers: [FIXTURE.member]
        })
        const resumed = await recovered.save(FIXTURE.owner, digest, monday(10))
        expect(resumed.nextAt).toBe(monday(14))
      } finally {
        await ends(back)
      }
    } finally {
      await ends(source)
      if (existsSync(join(target, 'proof.json'))) await cleanProof(target)
      discardBackup(snapshot)
    }
  }, 180_000)

  it('clears every WhatsApp number, grant, contact, message and event while keeping the installation chat and agents', async () => {
    const source = admin(beta)
    const work = scratch('pg-restore-whatsapp-')
    const snapshot = join(work, 'copy')
    const target = join(work, 'restored')
    try {
      await source.query(`
        INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('support', 'Support', 'support', 1, 1);
        INSERT INTO whatsapp_numbers (id, name, description, phone, settings, created_at)
        VALUES ('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 'Support', '', '101', '{}', 1),
               ('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', 'Pending', '', NULL, '{}', 2);
        INSERT INTO whatsapp_access (number_id, agent_id, chat, level, send)
        SELECT id, 'support', '*', 'reply', 'auto' FROM whatsapp_numbers;
        INSERT INTO whatsapp_chats (number_id, id, name)
        SELECT id, '202@lid', 'Contact' FROM whatsapp_numbers WHERE phone IS NOT NULL;
        INSERT INTO whatsapp_messages (number_id, chat, id, from_me, text, at)
        SELECT number_id, id, 'first', false, 'Hello', 3 FROM whatsapp_chats;
        INSERT INTO whatsapp_events (number_id, kind, at)
        SELECT number_id, 'reaction', 4 FROM whatsapp_chats`)
      const chat = await summary(source)
      const { tables } = await backupInstallation(root, 'beta', snapshot)
      const { installation } = await restoreBackup(snapshot, target, defaultRevocations(root))
      const back = admin(installation)
      try {
        const recovered = await databaseState(back)
        for (const [name, count] of Object.entries({ numbers: 2, access: 2, chats: 1, messages: 1, events: 1 })) {
          const table = `public.whatsapp_${name}`
          expect(tables[table]?.rows, table).toBe(count)
          expect(recovered.tables[table]?.rows, table).toBe(0)
        }
        expect((await back.query("SELECT id FROM agents WHERE id = 'support'")).rows).toEqual([{ id: 'support' }])
        expect(await summary(back)).toEqual({ ...chat, keys: [] })
        expect((await databaseState(source)).tables).toEqual(tables)
      } finally {
        await ends(back)
      }
    } finally {
      await ends(source)
      if (existsSync(join(target, 'proof.json'))) await cleanProof(target)
      discardBackup(snapshot)
    }
  }, 180_000)

  it('replays channel and agent DM deletions after the copy, keeping the pair and the task’s unavailable destination', async () => {
    const source = await server(beta)
    const work = scratch('pg-restore-conversations-')
    const snapshot = join(work, 'copy')
    const target = join(work, 'restored')
    try {
      const owner = { id: FIXTURE.owner }
      const member = { id: FIXTURE.member }
      const channels = new PostgresChannels(source.pool, source.chat)
      const agents = new PostgresAgents(source.pool, source.chat)
      const agent = await agents.create(owner.id, { name: 'Review helper' })
      const room = await channels.createChannel(owner, { name: 'review', people: [member.id], agentIds: [agent.id] })
      const { id: dm } = await agents.openDm(member.id, agent.id)
      const pair = await channels.openPair(owner, { personId: member.id })
      await source.call(member.id, 'sendMessage', { conversationId: room, text: 'Channel notes' })
      await source.call(member.id, 'sendMessage', { conversationId: dm, text: 'Private request' })
      await source.call(member.id, 'sendMessage', { conversationId: pair, text: 'Keep this exchange' })
      const task = await new PostgresTasks(source.pool).save(member.id, { title: 'Review notes', agentId: agent.id, conversationId: room })
      expect((await source.opening(member.id)).messages.map((m) => m.conversationId)).toEqual(expect.arrayContaining([room, dm, pair]))
      await backupInstallation(root, 'beta', snapshot)

      await channels.deleteConversation(owner, { id: room })
      await channels.deleteConversation(member, { id: dm })
      const losses = revocationsOf(beta).read().filter((r) => r.conversationId === room || r.conversationId === dm)
      expect(losses).toMatchObject([
        { conversationId: room, deleted: true, members: [], removed: expect.arrayContaining([owner.id, member.id]) },
        { conversationId: dm, deleted: true, members: [], removed: [member.id] }
      ])
      const { installation, reapplied } = await restoreBackup(snapshot, target, defaultRevocations(root))
      expect(reapplied).toEqual(losses.map((r) => r.id))
      const back = await server(installation, revocationsOf(installation, defaultRevocations(root)))
      try {
        expect((await back.pool.query('SELECT id FROM conversations WHERE id = ANY($1)', [[room, dm]])).rows).toEqual([])
        expect((await back.pool.query('SELECT id FROM messages WHERE conversation_id = ANY($1)', [[room, dm]])).rows).toEqual([])
        for (const { id } of [owner, member]) {
          const opening = await back.opening(id)
          expect(opening.conversations.find((c) => c.id === pair)?.pair).toBe(true)
          expect(opening.messages.filter((m) => m.conversationId === pair).map((m) => m.text)).toEqual(['Keep this exchange'])
        }
        expect((await back.pool.query('SELECT conversation_id, deleted_conversation_id FROM tasks WHERE id = $1', [task.id])).rows)
          .toEqual([{ conversation_id: null, deleted_conversation_id: room }])
        expect(await new PostgresTasks(back.pool).list(member.id)).toContainEqual(task)
      } finally {
        await ends(back.pool)
      }
    } finally {
      await ends(source.pool)
      if (existsSync(join(target, 'proof.json'))) await cleanProof(target)
      discardBackup(snapshot)
    }
  }, 180_000)

  it('keeps deleted agents retired across a restore, including one active in the copy and one absent from it', async () => {
    const source = await server(beta)
    const work = scratch('pg-restore-agents-')
    const snapshot = join(work, 'copy')
    const target = join(work, 'restored')
    try {
      const owner = FIXTURE.owner
      const agents = new PostgresAgents(source.pool, source.chat)
      const log = revocationsOf(beta)
      const details = { name: 'Digest writer', handle: 'digest', instructions: 'Summarize the day', wiki: 'read' }
      const previous = await agents.create(owner, details)
      await agents.archive(owner, previous.id, true)
      await agents.delete(owner, previous.id)
      const active = await agents.create(owner, details)
      const archived = await agents.create(owner, { name: 'Former editor' })
      await agents.archive(owner, archived.id, true)
      const { id: dm } = await agents.openDm(owner, active.id)
      const channel = await new PostgresChannels(source.pool, source.chat).createChannel({ id: owner }, { name: 'digests', agentIds: [active.id] })
      const message = randomUUID()
      await source.pool.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
        VALUES ($1, $2, 'agent', $3, 'Original digest', $4)`, [message, dm, active.id, Date.now()])
      // What it proposed: a to-do still waiting in the copy and one approved, a channel still waiting and a routine
      // taken back.
      const soon = Date.now() + 3_600_000
      await source.pool.query(`INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
        SELECT id, $1, 'person', $2, 'Note it', $3::bigint FROM unnest($4::text[]) id`, [dm, owner, Date.now(), ['approved', 'room', 'taken-back', 'waiting']])
      await source.pool.query(`INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, status, created_at)
        SELECT id, $1, conversation_id, id, author_id, 'done', 1 FROM messages WHERE text = 'Note it'`, [active.id])
      await source.pool.query(`INSERT INTO tool_approvals (id, reply_id, agent_id, conversation_id, requested_by, tool, args, status, decided_at, created_at, expires_at)
        SELECT r.id, r.id, r.agent_id, r.conversation_id, r.requested_by, p.tool, p.args::jsonb, p.status, p.decided_at, 1, $1::bigint
          FROM agent_replies r JOIN (VALUES
            ('approved', 'create_task', '{"title": "Call the printer"}', 'done', 3),
            ('room', 'create_channel', '{"name": "printers"}', 'pending', NULL),
            ('taken-back', 'create_routine', '{"name": "Prices", "prompt": "Compare them", "schedule": {"days": [1], "time": "09:00"}}', 'revoked', 3),
            ('waiting', 'create_task', '{"title": "Call the printer"}', 'pending', NULL)
          ) p (id, tool, args, status, decided_at) ON p.id = r.id`, [soon])
      const prior = log.read()
      expect(prior.at(-1)).toMatchObject({ agentId: previous.id })
      await backupInstallation(root, 'beta', snapshot)

      await agents.archive(owner, active.id, true)
      await agents.delete(owner, active.id)
      await agents.delete(owner, archived.id)
      const late = await agents.create(owner, details)
      await agents.archive(owner, late.id, true)
      await agents.delete(owner, late.id)
      const losses = log.read().slice(prior.length)
      expect(losses).toMatchObject([{ agentId: active.id }, { agentId: archived.id }, { agentId: late.id }])
      const { installation, reapplied } = await restoreBackup(snapshot, target, defaultRevocations(root))
      expect(reapplied).toEqual(losses.map((r) => r.id))
      const back = await server(installation, revocationsOf(installation, defaultRevocations(root)))
      try {
        const retired = [previous.id, active.id, archived.id]
        const all = [...retired, late.id]
        const rows = (await back.pool.query('SELECT id, agent_id, at FROM agent_revocations WHERE agent_id = ANY($1)', [all])).rows
        expect(rows).toHaveLength(4)
        for (const r of [prior.at(-1)!, ...losses]) {
          expect(rows).toContainEqual({ id: r.id, agent_id: 'agentId' in r && r.agentId, at: String(r.at) })
        }
        const opening = await back.opening(owner)
        expect(opening.agents.find((a) => a.id === late.id)).toBeUndefined()
        for (const id of retired) expect(opening.agents.find((a) => a.id === id)).toMatchObject({ archived: true, deleted: true, handle: '', instructions: '', wiki: 'none' })
        expect(opening.conversations.find((c) => c.id === channel)?.members).toEqual([])
        expect(opening.conversations.find((c) => c.id === dm)).toMatchObject({ kind: 'dm', name: active.id })
        expect(opening.messages.find((m) => m.id === message)).toMatchObject({ text: 'Original digest', author: { kind: 'agent', id: active.id } })
        // What nobody approved expires here, and the words of all that was never made go with the agent.
        const { rows: proposed } = await back.pool.query('SELECT id, status, args FROM tool_approvals WHERE agent_id = $1 ORDER BY id', [active.id])
        expect(proposed).toStrictEqual([
          { args: { title: 'Call the printer' }, id: 'approved', status: 'done' },
          { args: {}, id: 'room', status: 'expired' },
          { args: {}, id: 'taken-back', status: 'revoked' },
          { args: {}, id: 'waiting', status: 'expired' }
        ])
        const recovered = new PostgresAgents(back.pool, back.chat)
        await expect(recovered.archive(owner, active.id, false)).rejects.toMatchObject({ code: 'not-found' })
        expect((await recovered.create(owner, details)).id).not.toBe(active.id)
        expect(log.read()).toEqual([...prior, ...losses])
      } finally {
        await ends(back.pool)
      }
    } finally {
      await ends(source.pool)
      if (existsSync(join(target, 'proof.json'))) await cleanProof(target)
      discardBackup(snapshot)
    }
  }, 180_000)

  it('never makes an incomplete copy usable, and undoes what it started', async () => {
    expect(copy).not.toBe('')
    const variant = (change: (dir: string) => void): string => {
      const dir = join(scratch('pg-copy-'), 'variant')
      cpSync(copy, dir, { recursive: true })
      change(dir)
      return dir
    }
    const refused = async (dir: string, why: RegExp): Promise<void> => {
      const target = join(scratch('pg-restore-'), 'restored')
      await expect(restoreBackup(dir, target, defaultRevocations(root))).rejects.toThrow(why)
      expect(existsSync(target)).toBe(false)
      discardBackup(dir)
    }
    // Caught before anything is made.
    await refused(variant((dir) => rmSync(join(dir, 'backup.json'))), /backup.json is missing/)
    await refused(variant((dir) => rmSync(join(dir, 'secrets.json'))), /secrets.json is missing/)
    await refused(variant((dir) => truncateSync(join(dir, 'database.dump'), statSync(join(dir, 'database.dump')).size >> 1)), /does not match backup.json/)

    // Caught once the server runs: a dump cut short before its checksum was taken, which pg_restore refuses, and a
    // dump that restores but whose table doesn't hold what backup.json says. The server, its volume, the keys and
    // the new root go away, and no installation is left to open.
    const undone = async (dir: string, why: RegExp): Promise<void> => {
      const target = join(scratch('pg-restore-'), 'restored')
      const error = await restoreBackup(dir, target, defaultRevocations(root)).then(
        () => undefined,
        (e: Error) => e
      )
      expect(error?.message).toMatch(/failed, and what it made was removed \(container postgres-proof-[0-9a-f]{16}-alpha, volume postgres-proof-[0-9a-f]{16}-alpha-data\)/)
      expect(error?.message).toMatch(why)
      const [, container, volume] = /container (\S+), volume (\S+)\)/.exec(error!.message)!
      await expect(docker(['container', 'inspect', container!])).rejects.toThrow(/no such/i)
      await expect(docker(['volume', 'inspect', volume!])).rejects.toThrow(/no such/i)
      expect(existsSync(target)).toBe(false)
      expect(() => loadProof(target, ['alpha'])).toThrow()
      // No secret in what the failure says.
      for (const secret of Object.values(alpha.secrets)) expect(error!.message).not.toContain(secret)
      discardBackup(dir)
    }
    await undone(
      variant((dir) => {
        truncateSync(join(dir, 'database.dump'), statSync(join(dir, 'database.dump')).size >> 1)
        resign(dir)
      }),
      /pg_restore failed/
    )
    await undone(
      variant((dir) => {
        const manifest = JSON.parse(readFileSync(join(dir, 'backup.json'), 'utf8')) as BackupManifest
        manifest.tables['public.people'] = { rows: manifest.tables['public.people']!.rows, digest: '0'.repeat(32) }
        writeFileSync(join(dir, 'backup.json'), JSON.stringify(manifest))
      }),
      /The restored database is not the copy: public.people holds other rows than the copy/
    )

    // Nor over anything that exists: a directory with files, or the original's root.
    const occupied = scratch('pg-restore-')
    writeFileSync(join(occupied, 'sentinel.txt'), 'mine')
    await expect(restoreBackup(copy, occupied, defaultRevocations(root))).rejects.toThrow(/already exists/)
    expect(readdirSync(occupied)).toEqual(['sentinel.txt'])
    await expect(restoreBackup(copy, root, defaultRevocations(root))).rejects.toThrow(/already exists/)
  }, 300_000)

  it('cleans only what the restoration made', async () => {
    expect(restored).toBeDefined()
    for (const pool of pools.splice(0)) await pool.end()
    expect(await cleanProof(restored!.root)).toEqual({ containers: 1, volumes: 1, kept: [] })
    expect(existsSync(restored!.root)).toBe(false)
    // The original and the other installation are still there, and still work.
    await verifyProof(root)
    discardBackup(copy)
    expect(existsSync(copy)).toBe(false)
    expect(lstatSync(root).isDirectory()).toBe(true)
  }, 120_000)
})
