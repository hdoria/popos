// Restoring a copy must not give back what was taken away after it (docs/postgres-restore.md). Bia leaves the
// closed channel before the copy, Caio once the copy's recovery point is fixed and before the copy is done, and
// the open channel is closed after it. An invite is spent and another taken back after the copy. Restored, the
// recovered keys and invites let no one in, and neither Bia nor Caio gets anything of the closed channel back,
// nor Tito the channel that is now closed. Runs only with POSTGRES_PROOF=1, on disposable installations.
import { chmodSync, existsSync, mkdirSync, mkdtempSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresChat } from '../src/core/postgres/chat'
import { PostgresPeople } from '../src/core/postgres/people'
import { answerRpc, answerServer } from '../src/core/postgres/server-messages'
import { L } from '../src/shared/lang'
import type { CoreEvent } from '../src/shared/rpc'
import type { MessageHit } from '../src/shared/types'
import { backupInstallation, databaseState, discardBackup, restoreBackup, type RestoreReport } from './helpers/postgres-backup'
import { cleanProof, connection, FIXTURE, loadProof, prepareProof, type ProofInstallation, startInstallation, stopServer } from './helpers/postgres-proof'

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
  const server = async (installation: ProofInstallation) => {
    const pool = await startInstallation(installation)
    pools.push(pool)
    const heard = new Map<string, CoreEvent[]>()
    const chat = new PostgresChat(pool, {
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
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    if (root) chmodSync(root, 0o755)
    if (restored && existsSync(join(restored.root, 'proof.json'))) await cleanProof(restored.root)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (copy) discardBackup(copy)
  }, 120_000)

  it('keeps out of the channel both the person taken out before the copy and the one taken out after it', async () => {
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
    const alphaAdmin = admin(alpha)
    await alphaAdmin.query('UPDATE people SET removed_at = $2 WHERE id = $1', [ids.duda, Date.now()])
    // Invites open at the copy: one is spent after it, one taken back after it, one still open.
    const spent = await source.people.createInvite(owner, { role: 'member' })
    const takenBack = await source.people.createInvite(owner, { role: 'member' })
    const open = await source.people.createInvite(owner, { role: 'member' })
    const limit = await source.people.historyLimit()
    const betaAdmin = admin(beta)
    const betaBefore = await databaseState(betaAdmin)

    // Caio leaves once the copy's recovery point is fixed, before the copy is written: not in the copy.
    copy = join(scratch('pg-revoked-copy-'), 'copy')
    await backupInstallation(root, 'alpha', copy, {
      onSnapshot: () => source.call(ids.owner, 'setChannelPeople', { id: ROOM, people: [ids.ana] }).then(() => undefined)
    })
    // After the copy: Tito is let into the closed channel, the open channel is closed to Ana, and the invites go.
    await source.call(ids.owner, 'setChannelPeople', { id: ROOM, people: [ids.ana, ids.tito] })
    await source.call(ids.owner, 'setChannelPeople', { id: GENERAL, people: [ids.ana] })
    const late = await source.people.join(spent.code, 'Eva Esteves', Date.now(), { lang: 'en' })
    expect('person' in late).toBe(true)
    const taken = (await alphaAdmin.query<{ hash: string }>('SELECT hash FROM invites WHERE used_at IS NULL AND revoked_at IS NULL ORDER BY created_at')).rows
    await source.people.revokeInvite(owner, taken.find((i) => i.hash !== taken.at(-1)!.hash)!.hash)
    expect(await outcome(() => source.call(ids.caio, 'markRead', { conversationId: ROOM }))).toBe(notYours())
    expect(await outcome(() => source.call(ids.tito, 'markRead', { conversationId: GENERAL }))).toBe(notYours())

    // The original goes away before the restore: stopped, and its directory unreadable.
    await ends(source.pool)
    await ends(alphaAdmin)
    await stopServer(alpha)
    const mode = statSync(root).mode & 0o777
    chmodSync(root, 0o000)
    try {
      restored = await restoreBackup(copy, join(scratch('pg-revoked-restore-'), 'restored'))
    } finally {
      chmodSync(root, mode)
    }
    const back = loadProof(restored.root, ['alpha'])[0]!
    const again = await server(back)

    // The keys and invites the copy held let no one in.
    for (const who of ['ana', 'bia', 'caio', 'tito', 'duda'] as const) {
      expect.soft(await answerServer(again.people, { type: 'auth', id: who, key: keys[who] }), `${who}'s recovered key`).toEqual({ type: 'auth-result', id: who })
    }
    for (const [what, invite] of [['spent after the copy', spent], ['taken back after the copy', takenBack], ['still open', open]] as const) {
      expect.soft(await again.people.inviteOpen(invite.code), `the invite ${what}`).toBe(false)
    }
    expect.soft(await again.people.historyLimit(), 'the history limit').toBe(limit)

    // Bia and Caio get nothing of the closed channel, nor Tito of the channel closed after the copy: every call
    // about it is refused as someone else's, and searching finds nothing there.
    const shut = async (who: Who, conversationId: string, rootId: string, query: string, words: string[]): Promise<void> => {
      const opening = JSON.stringify(await again.call(ids[who], 'snapshot', {}))
      expect.soft(opening.includes(conversationId), `${who}'s opening names ${conversationId}`).toBe(false)
      for (const word of words) expect.soft(opening.includes(word), `${who}'s opening holds "${word}"`).toBe(false)
      const refused = {
        history: () => again.call(ids[who], 'olderMessages', { conversationId, before: Date.now() + 60_000 }),
        thread: () => again.call(ids[who], 'threadMessages', { rootId }),
        read: () => again.call(ids[who], 'markRead', { conversationId }),
        send: () => again.call(ids[who], 'sendMessage', { conversationId, text: `${who} tries` }),
        reply: () => again.call(ids[who], 'sendMessage', { conversationId, text: `${who} replies`, threadId: rootId })
      }
      for (const [what, call] of Object.entries(refused)) expect.soft(await outcome(call), `${who} ${what} in ${conversationId}`).toBe(notYours())
      expect.soft(await outcome(() => again.call(ids[who], 'searchMessages', { q: query, conversationId })), `${who} searches ${conversationId}`).toBe('ok []')
      const everywhere = (await again.call(ids[who], 'searchMessages', { q: query })) as MessageHit[]
      expect.soft(everywhere.filter((h) => h.conversationId === conversationId), `${who} searches everywhere for "${query}"`).toEqual([])
    }
    await shut('bia', ROOM, roomRoot, 'launch', ['launch plans', 'caio on the launch', 'launch reply in thread'])
    await shut('caio', ROOM, roomRoot, 'launch', ['launch plans', 'launch reply in thread'])
    await shut('tito', GENERAL, generalRoot, 'kickoff', ['kickoff reply in thread'])
    expect.soft(await outcome(() => again.call(ids.tito, 'snapshot', {})), "tito's opening").toMatch(/^ok /)
    expect.soft(await outcome(() => again.call(ids.duda, 'snapshot', {})), "duda's opening").toBe(gone())

    // Ana, still in both, reads and writes, and only the channel's people hear of it.
    expect(await outcome(() => again.call(ids.ana, 'markRead', { conversationId: ROOM }))).toBe('ok null')
    expect(await outcome(() => again.call(ids.ana, 'sendMessage', { conversationId: ROOM, text: 'ana after the restore' }))).toBe('ok null')
    expect(await outcome(() => again.call(ids.ana, 'sendMessage', { conversationId: GENERAL, text: 'ana in general after the restore' }))).toBe('ok null')
    const heard = (who: Who): string => JSON.stringify(again.heard.get(ids[who]) ?? [])
    expect(heard('owner')).toContain('ana after the restore')
    for (const who of ['bia', 'caio', 'tito'] as const) expect.soft(heard(who).includes(ROOM), `${who} hears of ${ROOM}`).toBe(false)
    expect.soft(heard('tito').includes(GENERAL), `tito hears of ${GENERAL}`).toBe(false)

    // The other installation never changed.
    expect(await databaseState(betaAdmin)).toEqual(betaBefore)
  }, 300_000)
})
