// Restoring a copy must not give back what was taken away after it (docs/postgres-restore.md). Bia leaves the
// closed channel before the copy, Caio once the copy's recovery point is fixed and before the copy is done, and
// the open channel is closed after it. An invite is spent and another taken back after the copy. Restored with
// the installation's revocation registry, kept apart from the copy, the recovered keys and invites let no one
// in, and neither Bia nor Caio gets anything of the closed channel back, nor Tito the channel that is now
// closed, before and after the restored server restarts. People still here sign in with new keys. A registry
// that is missing, damaged, cut, older than the copy, started over or another installation's is refused.
// Runs only with POSTGRES_PROOF=1, on disposable installations.
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat } from '../src/core/postgres/chat'
import { databaseState } from '../src/core/postgres/database-state'
import { PostgresPeople } from '../src/core/postgres/people'
import { RevocationLog } from '../src/core/postgres/revocations'
import { answerRpc, answerServer } from '../src/core/postgres/server-messages'
import { L } from '../src/shared/lang'
import type { CoreEvent } from '../src/shared/rpc'
import type { MessageHit, Person } from '../src/shared/types'
import { backupInstallation, discardBackup, reissueKey, restoreBackup, type RestoreReport } from './helpers/postgres-backup'
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  docker,
  FIXTURE,
  loadProof,
  prepareProof,
  type ProofInstallation,
  revocationsOf,
  startInstallation,
  startServer,
  stopServer
} from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const ROOM = FIXTURE.closed
const GENERAL = FIXTURE.general

type Who = 'owner' | 'ana' | 'bia' | 'caio' | 'tito' | 'duda'

const scratch = (prefix: string): string => mkdtempSync(join(tmpdir(), prefix))
// Refused as someone else's conversation, or as someone no longer here, in the process's language.
const notYours = (): string => `refused: ${L('core.people.thatConversationBelongsTo')}`
const gone = (): string => `refused: ${L('core.people.thatPersonIsNoLongerHere')}`

// What a call answered, or why it was refused. Each call is awaited here, one at a time.
const outcome = async (call: () => Promise<unknown>): Promise<string> => {
  try {
    return `ok ${JSON.stringify((await call()) ?? null)}`
  } catch (error) {
    return `refused: ${(error as Error).message}`
  }
}

describe.skipIf(!PROOF)('restoring a copy after people were taken out of a channel', () => {
  let root = ''
  let registries = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  let copy = ''
  let restored: RestoreReport | undefined
  // The registry as prepare left it, before any revocation: older than the copy.
  let older = ''
  // Registry directories and copies made for one check, removed at the end.
  const made: { registries: string[]; copies: string[] } = { registries: [], copies: [] }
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
  const server = async (installation: ProofInstallation, revocations = revocationsOf(installation, registries)) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const chat = new PostgresChat(pool, {
      revocations,
      deliver: (out) => {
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
    return { pool, people, chat, heard, call }
  }
  const ids = {} as Record<Who, string>
  const keys = {} as Record<Who, string>

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    root = join(scratch('pg-revoked-'), 'proof')
    mkdirSync(root)
    registries = defaultRevocations(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    older = scratch('pg-revoked-older-')
    made.registries.push(older)
    copyFileSync(RevocationLog.fileIn(registries, alpha.identity.id), RevocationLog.fileIn(older, alpha.identity.id))
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    if (root) chmodSync(root, 0o755)
    if (restored && existsSync(join(restored.root, 'proof.json'))) await cleanProof(restored.root)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (copy) discardBackup(copy)
    for (const dir of made.registries) discardRevocations(dir)
    for (const dir of made.copies) discardBackup(dir)
    if (registries) discardRevocations(registries)
  }, 120_000)

  it('keeps out of the channel both the person taken out before the copy and the one taken out after it', async () => {
    // Each installation's registry is its own, outside the proof root.
    expect(revocationsOf(alpha, registries).registry).not.toBe(revocationsOf(beta, registries).registry)
    expect(readdirSync(root)).not.toContain(`${alpha.identity.id}.revocations.jsonl`)

    const source = await server(alpha)
    ids.owner = FIXTURE.owner
    const owner = (await source.people.person(FIXTURE.owner))!
    for (const [who, name] of [['ana', 'Ana Alves'], ['bia', 'Bia Borges'], ['caio', 'Caio Costa'], ['tito', 'Tito Torres'], ['duda', 'Duda Dias']] as const) {
      const { code } = await source.people.createInvite(owner, { role: 'member' })
      const out = await source.people.join(code, name, Date.now(), { lang: 'en' })
      if (!('person' in out)) throw new Error(out.error)
      ids[who] = out.person.id
      keys[who] = out.key
    }
    await source.call(ids.owner, 'setChannelPeople', { id: ROOM, people: [ids.ana, ids.bia, ids.caio] })
    await source.call(ids.owner, 'sendMessage', { conversationId: ROOM, text: 'launch plans' })
    await source.call(ids.caio, 'sendMessage', { conversationId: ROOM, text: 'caio on the launch' })
    // Bia leaves before the copy.
    await source.call(ids.owner, 'setChannelPeople', { id: ROOM, people: [ids.ana, ids.caio] })
    const texts = async (conversationId: string): Promise<Map<string, string>> =>
      new Map(((await source.call(ids.owner, 'snapshot', {})) as { messages: { id: string; text: string; conversationId: string }[] }).messages.filter((m) => m.conversationId === conversationId).map((m) => [m.text, m.id]))
    const roomRoot = (await texts(ROOM)).get('launch plans')!
    await source.call(ids.ana, 'sendMessage', { conversationId: ROOM, text: 'launch reply in thread', threadId: roomRoot })
    await source.call(ids.tito, 'sendMessage', { conversationId: GENERAL, text: 'kickoff in general' })
    const generalRoot = (await texts(GENERAL)).get('kickoff in general')!
    await source.call(ids.ana, 'sendMessage', { conversationId: GENERAL, text: 'kickoff reply in thread', threadId: generalRoot })
    const channels = new PostgresChannels(source.pool, source.chat)
    const handover = await channels.createChannel(owner, { name: 'handover', people: [ids.ana] })
    const later = await channels.createChannel(owner, { name: 'after-copy', people: [ids.ana] })
    const worker = agentChat(source.pool, {
      revocations: revocationsOf(alpha, registries), deliver: () => {},
      service: { model: 'fake', reply: async () => ({
        ok: true, cut: false, text: '',
        calls: [{ name: 'ask_question', arguments: JSON.stringify({ question: 'When?', choices: ['Today', 'Tomorrow'] }) }]
      }) }
    })
    await worker.replies.start()
    try {
      const helper = await worker.agents.create(owner.id, { name: 'Iris', handle: 'iris' })
      const dm = await worker.agents.openDm(owner.id, helper.id)
      await worker.chat.sendMessage(owner, { conversationId: dm.id, text: 'Ask a question' })
      await worker.replies.idle()
      expect((await worker.replies.replies(owner.id, dm.id))[0]?.question?.status).toBe('open')
    } finally {
      await worker.replies.stop()
    }
    const alphaAdmin = admin(alpha)
    await alphaAdmin.query('UPDATE people SET removed_at = $2 WHERE id = $1', [ids.duda, Date.now()])
    // Invites open at the copy: one is spent after it, one taken back after it, one still open.
    const spent = await source.people.createInvite(owner, { role: 'member' })
    const takenBack = await source.people.createInvite(owner, { role: 'member' })
    const open = await source.people.createInvite(owner, { role: 'member' })
    const limit = await source.people.historyLimit()
    const betaAdmin = admin(beta)
    const betaBefore = await databaseState(betaAdmin)
    const betaRegistry = readFileSync(RevocationLog.fileIn(registries, beta.identity.id), 'utf8')
    expect(revocationsOf(alpha, registries).read().map((r) => 'agentId' in r ? r.agentId : r.removed)).toEqual([[ids.bia]])

    // Caio leaves once the copy's recovery point is fixed, before the copy is written: not in the copy.
    copy = join(scratch('pg-revoked-copy-'), 'copy')
    const manifest = await backupInstallation(root, 'alpha', copy, {
      onSnapshot: () => source.call(ids.owner, 'setChannelPeople', { id: ROOM, people: [ids.ana] }).then(() => undefined)
    })
    expect(manifest.registry).toBe(revocationsOf(alpha, registries).registry)
    // The registry is not in the copy.
    expect(readdirSync(copy).sort()).toEqual(['.gitignore', 'backup.json', 'copy.json', 'database.dump', 'secrets.json'])
    // After the copy: Tito is let into the closed channel, the open channel is closed with only the owner and Ana
    // in it, and the invites go.
    await source.call(ids.owner, 'setChannelPeople', { id: ROOM, people: [ids.ana, ids.tito] })
    await source.call(ids.owner, 'setChannelPeople', { id: GENERAL, people: [ids.ana] })
    const late = await source.people.join(spent.code, 'Eva Esteves', Date.now(), { lang: 'en' })
    expect('person' in late).toBe(true)
    const taken = (await alphaAdmin.query<{ hash: string }>('SELECT hash FROM invites WHERE used_at IS NULL AND revoked_at IS NULL ORDER BY created_at')).rows
    await source.people.revokeInvite(owner, taken.find((i) => i.hash !== taken.at(-1)!.hash)!.hash)
    expect(await outcome(() => source.call(ids.caio, 'markRead', { conversationId: ROOM }))).toBe(notYours())
    expect(await outcome(() => source.call(ids.tito, 'markRead', { conversationId: GENERAL }))).toBe(notYours())
    // One successor was a reader in the copy. The other joined only after the recovery point.
    await channels.leaveChannel(owner, { id: handover, to: ids.ana })
    await source.call(ids.owner, 'setChannelPeople', { id: later, people: [ids.ana, ids.tito] })
    await channels.leaveChannel(owner, { id: later, to: ids.tito })
    const recorded = revocationsOf(alpha, registries).read()
    expect(recorded.map((r) => 'agentId' in r ? r.agentId : [r.conversationId, r.removed.includes(ids.caio)])).toEqual([[ROOM, false], [ROOM, true], [GENERAL, true], [handover, false], [later, false]])

    // The original goes away before the restore: stopped, and its directory unreadable.
    await ends(source.pool)
    await ends(alphaAdmin)
    await stopServer(alpha)
    const mode = statSync(root).mode & 0o777
    chmodSync(root, 0o000)
    try {
      restored = await restoreBackup(copy, join(scratch('pg-revoked-restore-'), 'restored'), registries)
    } finally {
      chmodSync(root, mode)
    }
    // What the copy didn't hold is taken away again: Caio's leaving and the open channel's closing.
    expect(restored.reapplied).toEqual(recorded.slice(1).map((r) => r.id))
    expect(restored.keysRevoked).toBe(5) // the five who joined before the copy, Duda's among them
    expect(restored.invitesRevoked).toBe(3)
    const back = loadProof(restored.root, ['alpha'])[0]!
    const backAdmin = admin(back)
    const members = async (conversationId: string): Promise<string[]> => (await backAdmin.query<{ person_id: string }>('SELECT person_id FROM conversation_people WHERE conversation_id = $1 ORDER BY 1', [conversationId])).rows.map((r) => r.person_id)
    // Letting Tito in after the copy is not given back: the channels are as narrow as the copy or narrower.
    expect(await members(ROOM)).toEqual([ids.owner, ids.ana].sort())
    expect(await members(GENERAL)).toEqual([ids.owner, ids.ana].sort())
    expect(await members(handover)).toEqual([ids.ana])
    expect(await members(later)).toEqual([ids.ana])
    expect((await backAdmin.query('SELECT created_by FROM conversations WHERE id = $1', [handover])).rows).toEqual([{ created_by: ids.ana }])
    expect((await backAdmin.query('SELECT created_by FROM conversations WHERE id = $1', [later])).rows[0].created_by).toBe(ids.ana)
    expect((await backAdmin.query('SELECT status, closed_at IS NOT NULL AS ended FROM agent_questions')).rows).toEqual([{ status: 'expired', ended: true }])

    let recovered = {} as Record<Who, string>
    const check = async (label: string): Promise<void> => {
      const again = await server(back)
      // The keys and invites the copy held let no one in.
      for (const who of ['ana', 'bia', 'caio', 'tito', 'duda'] as const) {
        expect.soft(await answerServer(again.people, { type: 'auth', id: who, key: recovered[who] }), `${label}: ${who}'s recovered key`).toEqual({ type: 'auth-result', id: who })
      }
      for (const [what, invite] of [['spent after the copy', spent], ['taken back after the copy', takenBack], ['still open', open]] as const) {
        expect.soft(await again.people.inviteOpen(invite.code), `${label}: the invite ${what}`).toBe(false)
      }
      expect.soft(await again.people.historyLimit(), `${label}: the history limit`).toBe(limit)

      // People still here sign in with their new keys and are who they were; Duda gets none.
      const signedIn = {} as Record<Who, string>
      for (const who of ['owner', 'ana', 'bia', 'caio', 'tito'] as const) {
        const reply = (await answerServer(again.people, { type: 'auth', id: who, key: keys[who] })) as { person?: Person }
        expect(reply.person?.id, `${label}: ${who} signs in with a new key`).toBe(ids[who])
        signedIn[who] = reply.person!.id
      }

      // Bia and Caio get nothing of the closed channel, nor Tito of the channel closed after the copy: every call
      // about it is refused as someone else's, and searching finds nothing there.
      const shut = async (who: Who, conversationId: string, rootId: string, query: string, words: string[]): Promise<void> => {
        const id = signedIn[who]
        const opening = JSON.stringify(await again.call(id, 'snapshot', {}))
        expect.soft(opening.includes(conversationId), `${label}: ${who}'s opening names ${conversationId}`).toBe(false)
        for (const word of words) expect.soft(opening.includes(word), `${label}: ${who}'s opening holds "${word}"`).toBe(false)
        const refused = {
          history: () => again.call(id, 'olderMessages', { conversationId, before: Date.now() + 60_000 }),
          thread: () => again.call(id, 'threadMessages', { rootId }),
          read: () => again.call(id, 'markRead', { conversationId }),
          send: () => again.call(id, 'sendMessage', { conversationId, text: `${who} tries` }),
          reply: () => again.call(id, 'sendMessage', { conversationId, text: `${who} replies`, threadId: rootId })
        }
        for (const [what, call] of Object.entries(refused)) expect.soft(await outcome(call), `${label}: ${who} ${what} in ${conversationId}`).toBe(notYours())
        expect.soft(await outcome(() => again.call(id, 'searchMessages', { q: query, conversationId })), `${label}: ${who} searches ${conversationId}`).toBe('ok []')
        const everywhere = (await again.call(id, 'searchMessages', { q: query })) as MessageHit[]
        expect.soft(everywhere.filter((h) => h.conversationId === conversationId), `${label}: ${who} searches everywhere for "${query}"`).toEqual([])
      }
      await shut('bia', ROOM, roomRoot, 'launch', ['launch plans', 'caio on the launch', 'launch reply in thread'])
      await shut('caio', ROOM, roomRoot, 'launch', ['launch plans', 'launch reply in thread'])
      await shut('tito', GENERAL, generalRoot, 'kickoff', ['kickoff reply in thread'])
      expect.soft(await outcome(() => again.call(signedIn.tito, 'snapshot', {})), `${label}: tito's opening`).toMatch(/^ok /)
      expect.soft(await outcome(() => again.call(ids.duda, 'snapshot', {})), `${label}: duda's opening`).toBe(gone())

      // Ana, still in both, reads, searches and writes, and only the channels' people hear of it.
      expect(await outcome(() => again.call(signedIn.ana, 'markRead', { conversationId: ROOM }))).toBe('ok null')
      expect(((await again.call(signedIn.ana, 'searchMessages', { q: 'launch', conversationId: ROOM })) as MessageHit[]).length).toBe(3)
      expect(await outcome(() => again.call(signedIn.ana, 'sendMessage', { conversationId: ROOM, text: `ana after the restore (${label})` }))).toBe('ok null')
      expect(await outcome(() => again.call(signedIn.ana, 'sendMessage', { conversationId: GENERAL, text: `ana in general (${label})` }))).toBe('ok null')
      const heard = (who: Who): string => JSON.stringify(again.heard.get(ids[who]) ?? [])
      expect(heard('owner')).toContain(`ana after the restore (${label})`)
      expect(heard('owner')).toContain(`ana in general (${label})`)
      for (const who of ['bia', 'caio', 'tito'] as const) expect.soft(heard(who).includes(ROOM), `${label}: ${who} hears of ${ROOM}`).toBe(false)
      for (const who of ['bia', 'caio', 'tito'] as const) expect.soft(heard(who).includes(GENERAL), `${label}: ${who} hears of ${GENERAL}`).toBe(false)
      await ends(again.pool)
    }

    // New keys, once, for whoever is still here; Duda, removed, gets none, and nothing is written for her.
    recovered = { ...keys }
    for (const who of ['owner', 'ana', 'bia', 'caio', 'tito'] as const) await reissueKey(restored.root, 'alpha', ids[who], (key) => void (keys[who] = key))
    const keysBefore = (await backAdmin.query('SELECT 1 FROM person_keys')).rowCount
    await expect(reissueKey(restored.root, 'alpha', ids.duda, () => undefined)).rejects.toThrow(/not a person with access to alpha; no key was made/)
    // A key whose delivery fails is never made.
    await expect(reissueKey(restored.root, 'alpha', ids.ana, () => {
      throw new Error('the key file already exists')
    })).rejects.toThrow(/already exists/)
    expect((await backAdmin.query('SELECT 1 FROM person_keys')).rowCount).toBe(keysBefore)

    await check('restored')
    // The restored server restarts: the same refusals, and the same keys work.
    await ends(backAdmin)
    await stopServer(back)
    await startServer(back)
    await check('restarted')

    // The other installation never changed, nor its registry.
    expect(await databaseState(betaAdmin)).toEqual(betaBefore)
    expect(readFileSync(RevocationLog.fileIn(registries, beta.identity.id), 'utf8')).toBe(betaRegistry)
  }, 300_000)

  it('refuses a registry that is missing, damaged, cut, older, started over or not the copy\'s, and undoes what it started', async () => {
    expect(copy).not.toBe('')
    const own = RevocationLog.fileIn(registries, alpha.identity.id)
    const lines = readFileSync(own, 'utf8').split('\n').slice(0, -1)
    expect(lines.length).toBe(7) // the installation, five revocations, the closing line
    // A registry directory holding `text` as alpha's registry.
    const variant = (text: string | undefined): string => {
      const dir = scratch('pg-revoked-registry-')
      made.registries.push(dir)
      if (text !== undefined) writeFileSync(RevocationLog.fileIn(dir, alpha.identity.id), text)
      return dir
    }
    // Refused before the new root is marked: without its id no container or volume can be named, so none is made.
    const refused = async (dir: string, why: RegExp, from = copy): Promise<void> => {
      const target = join(scratch('pg-revoked-restore-'), 'restored')
      await expect(restoreBackup(from, target, dir)).rejects.toThrow(why)
      expect(existsSync(target)).toBe(false)
    }
    const asFile = (l: string[]): string => l.map((x) => x + '\n').join('')
    // Caught before anything is made.
    await refused(variant(undefined), /cannot be used: it is missing/)
    await refused(variant(asFile(lines.slice(0, -1))), /its last line is not its closing line/) // the closing line cut off
    await refused(variant(asFile([...lines.slice(0, -2), lines.at(-1)!])), /holds 4 revocations, not the 5/) // the last revocation lost
    await refused(variant(asFile(lines).slice(0, -5)), /ends in a partial line/)
    const damaged = lines.map((l, n) => (n === 3 ? l.replace(ids.ana, ids.bia) : l)) // the third revocation, still valid JSON
    expect(damaged[3]).not.toBe(lines[3])
    await refused(variant(asFile(damaged)), /checksum does not match/)
    // Another installation's registry under alpha's name, and one started over for alpha.
    await refused(variant(readFileSync(RevocationLog.fileIn(registries, beta.identity.id), 'utf8')), /belongs to installation .*, not to/)
    const fresh = scratch('pg-revoked-registry-')
    made.registries.push(fresh)
    RevocationLog.create(fresh, alpha.identity)
    await refused(fresh, /not .* the copy was taken with/)
    // Kept in the copy, even in a folder named like a parent, is refused too.
    const inCopy = join(scratch('pg-revoked-copy-'), 'copy')
    cpSync(copy, inCopy, { recursive: true })
    made.copies.push(inCopy)
    mkdirSync(join(inCopy, '..logs'))
    made.registries.push(join(inCopy, '..logs'))
    copyFileSync(own, RevocationLog.fileIn(join(inCopy, '..logs'), alpha.identity.id))
    await refused(join(inCopy, '..logs'), /must be kept apart from the copy/, inCopy)

    // Older than the copy: it lacks Bia's revocation, which the copy holds. Caught once the copy is restored; the
    // server, its volume and the new root go away, and nothing can be opened.
    const target = join(scratch('pg-revoked-restore-'), 'restored')
    const error = await restoreBackup(copy, target, older).then(
      () => undefined,
      (e: Error) => e
    )
    expect(error?.message).toMatch(/failed, and what it made was removed .*lacks 1 revocation\(s\) the copy holds/)
    const [, container, volume] = /container (\S+), volume (\S+)\)/.exec(error!.message)!
    await expect(docker(['container', 'inspect', container!])).rejects.toThrow(/no such/i)
    await expect(docker(['volume', 'inspect', volume!])).rejects.toThrow(/no such/i)
    expect(existsSync(target)).toBe(false)
    for (const secret of Object.values(alpha.secrets)) expect(error!.message).not.toContain(secret)
  }, 300_000)

  it('takes no one out without its own registry, and records nothing for a change that rolls back', async () => {
    const betaAdmin = admin(beta)
    const before = await databaseState(betaAdmin)
    const owner = { id: FIXTURE.owner }
    // A chat of beta given alpha's registry refuses to take anyone out.
    const crossed = await server(beta, revocationsOf(alpha, registries))
    expect(await outcome(() => crossed.call(owner.id, 'setChannelPeople', { id: GENERAL, people: [] }))).toMatch(/is not this installation's; refusing to take anyone out/)
    await ends(crossed.pool)
    // A registry that can't be written: the change rolls back, and nothing is recorded anywhere.
    const own = revocationsOf(beta, registries)
    const text = readFileSync(own.path, 'utf8')
    const stuck = await server(beta, own)
    chmodSync(registries, 0o500)
    try {
      expect(await outcome(() => stuck.call(owner.id, 'setChannelPeople', { id: GENERAL, people: [] }))).toMatch(/^refused: .*(EACCES|permission denied)/i)
    } finally {
      chmodSync(registries, 0o700)
    }
    await ends(stuck.pool)
    expect(readFileSync(own.path, 'utf8')).toBe(text)
    expect(readdirSync(registries).filter((f) => f.endsWith('.tmp'))).toEqual([])
    expect(await databaseState(betaAdmin)).toEqual(before)
  }, 120_000)

  it('never starts a missing registry over when an installation is prepared again', async () => {
    const own = RevocationLog.fileIn(registries, alpha.identity.id)
    const aside = join(scratch('pg-revoked-aside-'), 'registry')
    renameSync(own, aside)
    await expect(prepareProof(root)).rejects.toThrow(/revocation registry of alpha .* is missing .*; refusing to start another/)
    expect(existsSync(own)).toBe(false)
    renameSync(aside, own)
    await prepareProof(root)
    expect(revocationsOf(alpha, registries).read()).toHaveLength(5)
  }, 300_000)
})
