// Talking in a closed channel on PostgreSQL (docs/postgres-proof.md), through the chat's own operations as a
// page calls them: setChannelPeople, snapshot, sendMessage and markRead, and the conversation a page has open.
// Compare access, events, unread counts and history after reconnecting against the recorded contract.
// These tests start real PostgreSQL servers in Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as nextTurn } from 'node:timers/promises'
import pg from 'pg'
import type { Pool, PoolClient } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { agentChat } from '../src/core/postgres/agent-chat'
import { PostgresChannels } from '../src/core/postgres/channels'
import { PostgresChat, type ChatDelivery } from '../src/core/postgres/chat'
import type { Opening } from '../src/core/postgres/opening'
import { PostgresPeople } from '../src/core/postgres/people'
import { answerRpc } from '../src/core/postgres/server-messages'
import { PostgresAgentPages } from '../src/server/postgres-agents'
import { setLang } from '../src/shared/lang'
import type { CoreEvent } from '../src/shared/rpc'
import type { Message, Person } from '../src/shared/types'
// Normalized output of this file's scenario on the local core at 74f631e6 (fictional Alpha installation, English).
import contract from './fixtures/postgres-channels/closed-channel.json'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation, startServer, stopServer } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const ROOM = FIXTURE.closed // alpha-board: closed, its keeper is the owner, with a note from before the first invite
const ROOM_NAME = 'alpha-board'

type Who = 'owner' | 'ana' | 'tito'
const EVERYONE: Who[] = ['owner', 'ana', 'tito']

// One installation as the scenario drives it: each person's calls, the conversation their page has open, the
// events each of them got, and their opening.
interface Side {
  ids: Record<Who, string>
  call: (who: Who, method: string, params: unknown) => Promise<unknown>
  view: (who: Who, conversationId: string | null) => Promise<void>
  events: (who: Who) => CoreEvent[]
  opening: (who: Who) => Promise<Opening>
  // Several messages sent at the same millisecond.
  sendAt: (who: Who, texts: string[], at: number) => Promise<void>
}

// What a call answered: done, or the error it said.
const outcome = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p
    return 'ok'
  } catch (error) {
    return `refused: ${(error as Error).message}`
  }
}

// The events about the closed channel a person got, with ids left out.
function eventsAbout(side: Side, who: Who): string[] {
  const name = nameOf(side)
  const out: string[] = []
  for (const e of side.events(who)) {
    if (e.type === 'message' && e.message.conversationId === ROOM) out.push(`message ${line(e.message, name)}`)
    else if (e.type === 'conversation' && e.conversation.id === ROOM) out.push(`conversation unread=${e.conversation.unread ?? 0} people=${(e.conversation.people ?? []).map((p) => name(p.id)).join(',')}`)
    else if (e.type === 'conversation_removed' && e.id === ROOM) out.push('removed')
  }
  return out
}

const nameOf = (side: Side): ((id: string | undefined) => string) => {
  const names = new Map(EVERYONE.map((w) => [side.ids[w], w]))
  return (id) => (id ? (names.get(id) ?? 'someone') : 'nobody')
}
const line = (m: Message, name: (id: string | undefined) => string): string => `${m.author.kind === 'person' ? name(m.author.id) : m.author.kind}${m.threadId ? ' (reply)' : ''}: ${m.text}`

// What a person's opening shows of the closed channel: whether it is there, its people, their unread count and
// its messages in the order the opening gives them. Left out, nothing of it may come along: not its id or name,
// and no message from it.
async function roomIn(side: Side, who: Who): Promise<unknown> {
  const opening = await side.opening(who)
  const name = nameOf(side)
  const room = opening.conversations.find((c) => c.id === ROOM)
  if (!room) {
    const wire = JSON.stringify(opening)
    return { shown: false, mentioned: wire.includes(ROOM) || wire.includes(ROOM_NAME) || opening.messages.some((m) => m.conversationId === ROOM) }
  }
  return {
    shown: true,
    people: (room.people ?? []).map((p) => name(p.id)),
    unread: room.unread ?? 0,
    messages: opening.messages.filter((m) => m.conversationId === ROOM).map((m) => line(m, name))
  }
}

// Keep each step's answer, what each person saw and what their openings show.
async function scenario(side: Side, reconnect: () => Promise<Side>): Promise<Record<string, unknown>> {
  const steps: Record<string, string> = {}
  const step = async (label: string, p: Promise<unknown>): Promise<void> => void (steps[label] = await outcome(p))
  const room = async (): Promise<Record<Who, unknown>> => ({ owner: await roomIn(side, 'owner'), ana: await roomIn(side, 'ana'), tito: await roomIn(side, 'tito') })

  // Before being added: Ana can't write, mark it read or add herself, and the opening leaves the channel out.
  await step('ana writes before being added', side.call('ana', 'sendMessage', { conversationId: ROOM, text: 'let me in' }))
  await step('ana marks it read before being added', side.call('ana', 'markRead', { conversationId: ROOM }))
  await step('ana adds herself', side.call('ana', 'setChannelPeople', { id: ROOM, people: [side.ids.ana] }))
  await step('ana watches it before being added', side.view('ana', ROOM))
  const before = await room()

  // The keeper adds Ana; they talk both ways.
  await step('owner adds ana', side.call('owner', 'setChannelPeople', { id: ROOM, people: [side.ids.ana] }))
  await step('owner writes', side.call('owner', 'sendMessage', { conversationId: ROOM, text: 'hello ana' }))
  await step('ana answers', side.call('ana', 'sendMessage', { conversationId: ROOM, text: 'hello owner' }))
  await step('owner writes again', side.call('owner', 'sendMessage', { conversationId: ROOM, text: 'one more for ana' }))
  await step('owner writes only spaces', side.call('owner', 'sendMessage', { conversationId: ROOM, text: '   ' }))
  const talked = await room()

  // Marking read twice gives the same.
  await step('ana marks it read', side.call('ana', 'markRead', { conversationId: ROOM }))
  const readOnce = await room()
  await step('ana marks it read again', side.call('ana', 'markRead', { conversationId: ROOM }))
  const readTwice = await room()

  // Tito, never added, reaches nothing; Ana is in it but doesn't look after it, so she can't add him.
  await step('tito writes', side.call('tito', 'sendMessage', { conversationId: ROOM, text: 'tito was here' }))
  await step('tito marks it read', side.call('tito', 'markRead', { conversationId: ROOM }))
  await step('tito adds himself', side.call('tito', 'setChannelPeople', { id: ROOM, people: [side.ids.tito] }))
  await step('ana adds tito', side.call('ana', 'setChannelPeople', { id: ROOM, people: [side.ids.owner, side.ids.ana, side.ids.tito] }))
  await step('tito watches it', side.view('tito', ROOM))

  // The owner keeps the channel open on their page: what Ana writes then is read already, and the page that
  // opens it marks what was there read. Once the owner looks elsewhere, it counts again.
  await step('owner opens the channel', side.view('owner', ROOM))
  await step('ana writes while the owner watches', side.call('ana', 'sendMessage', { conversationId: ROOM, text: 'while you watch' }))
  const watched = await room()
  await step('owner looks elsewhere', side.view('owner', null))
  await step('ana writes after the owner left', side.call('ana', 'sendMessage', { conversationId: ROOM, text: 'after you looked away' }))

  // Several messages in the same millisecond keep the order they were sent in.
  await side.sendAt('owner', ['tie 1', 'tie 2', 'tie 3', 'tie 4', 'tie 5'], Date.now() + 1)

  const events = Object.fromEntries(EVERYONE.map((w) => [w, eventsAbout(side, w)]))
  const titoHeard = side.events('tito').filter((e) => JSON.stringify(e).includes(ROOM) || JSON.stringify(e).includes(ROOM_NAME))
  // After the restart, new connections open the same history and counts.
  const again = await reconnect()
  const after = { owner: await roomIn(again, 'owner'), ana: await roomIn(again, 'ana'), tito: await roomIn(again, 'tito') }
  return { steps, before, talked, readOnce, readTwice, watched, events, titoHeard, after }
}

describe.skipIf(!PROOF)('a closed channel on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let admin: Pool // the migration credentials, for fixtures and for looking from outside the application
  const pools: Pool[] = []
  const open = async (): Promise<Pool> => {
    const pool = await startInstallation(alpha)
    pools.push(pool)
    return pool
  }
  const close = async (pool: Pool): Promise<void> => {
    pools.splice(pools.indexOf(pool), 1)
    await pool.end()
  }
  const count = async (sql: string, values: unknown[] = []): Promise<number> => Number((await admin.query<{ n: string }>(`SELECT count(*) AS n FROM (${sql}) AS rows`, values)).rows[0]!.n)
  // A server of this installation on the app's credentials: its people, its chat, and what each person heard.
  const server = async (): Promise<{ pool: Pool; people: PostgresPeople; chat: PostgresChat; heard: Map<string, CoreEvent[]>; batches: ChatDelivery[][] }> => {
    const pool = await open()
    const heard = new Map<string, CoreEvent[]>()
    const batches: ChatDelivery[][] = []
    const chat = new PostgresChat(pool, {
      revocations: revocationsOf(alpha),
      deliver: (out) => {
        batches.push(out)
        for (const d of out) heard.set(d.to, [...(heard.get(d.to) ?? []), d.event])
      }
    })
    return { pool, people: new PostgresPeople(pool), chat, heard, batches }
  }
  const joinAs = async (people: PostgresPeople, name: string, role: 'member' | 'admin' = 'member'): Promise<Person> => {
    const { code } = await people.createInvite((await people.person(FIXTURE.owner))!, { role })
    const out = await people.join(code, name, Date.now(), { lang: 'en' })
    if (!('person' in out)) throw new Error(out.error)
    return out.person
  }

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-closed-channel-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha] = loadProof(root) as [ProofInstallation]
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

  describe('the recorded channel contract', () => {
    it('lets only its people read and write there and preserves history and unread counts after reconnecting', async () => {
      const first = await server()
      const pgIds: Record<Who, string> = { owner: FIXTURE.owner, ana: (await joinAs(first.people, 'Ana Alves')).id, tito: (await joinAs(first.people, 'Tito Torres')).id }
      const postgresSide = (s: Awaited<ReturnType<typeof server>>): Side => ({
        ids: pgIds,
        // A call returns once its change committed; its events follow, and are waited for here.
        call: async (who, method, params) => {
          try {
            return await answerRpc(s.chat, { id: pgIds[who] }, method, params)
          } finally {
            await s.chat.idle()
          }
        },
        view: async (who, conversationId) => {
          await s.chat.view({ id: pgIds[who] }, conversationId)
          await s.chat.idle()
        },
        events: (who) => s.heard.get(pgIds[who]) ?? [],
        opening: (who) => answerRpc(s.chat, { id: pgIds[who] }, 'snapshot', {}) as Promise<Opening>,
        sendAt: async (who, texts, at) => {
          for (const text of texts) await answerRpc(s.chat, { id: pgIds[who] }, 'sendMessage', { conversationId: ROOM, text }, at)
          await s.chat.idle()
        }
      })
      const postgres = await scenario(postgresSide(first), async () => {
        await close(first.pool)
        await stopServer(alpha)
        await startServer(alpha)
        return postgresSide(await server())
      })

      // Check the access rules directly as well as the full sequence of replies, events and openings.
      expect(postgres['steps']).toMatchObject({
        'ana writes before being added': expect.stringMatching(/^refused: /),
        'ana marks it read before being added': expect.stringMatching(/^refused: /),
        'ana adds herself': expect.stringMatching(/^refused: /),
        'owner adds ana': 'ok',
        'ana answers': 'ok',
        'ana marks it read again': 'ok',
        'tito writes': expect.stringMatching(/^refused: /),
        'tito marks it read': expect.stringMatching(/^refused: /),
        'tito adds himself': expect.stringMatching(/^refused: /),
        'ana adds tito': expect.stringMatching(/^refused: /)
      })
      expect(postgres['before']).toMatchObject({ ana: { shown: false, mentioned: false }, tito: { shown: false, mentioned: false } })
      expect(postgres['talked']).toMatchObject({ owner: { unread: 1 }, ana: { unread: 2 } })
      expect(postgres['readOnce']).toMatchObject({ owner: { unread: 1 }, ana: { unread: 0 } })
      expect(postgres['readTwice']).toEqual(postgres['readOnce'])
      expect(postgres['watched']).toMatchObject({ owner: { unread: 0 }, ana: { unread: 0 } })
      expect(postgres['titoHeard']).toEqual([])
      const after = postgres['after'] as Record<Who, { unread: number; messages: string[] }>
      expect(after.tito).toEqual({ shown: false, mentioned: false })
      expect(after.owner.unread).toBe(1)
      expect(after.ana.unread).toBe(5)
      expect(after.owner.messages.filter((m) => m.includes('tie'))).toEqual(['owner: tie 1', 'owner: tie 2', 'owner: tie 3', 'owner: tie 4', 'owner: tie 5'])
      // Ana reads from her addition on: the note from before the first invite stays the owner's.
      expect(after.ana.messages.join('\n')).not.toContain('Alpha board notes')
      expect(after.owner.messages).toContain('owner: Alpha board notes')

      expect(postgres).toStrictEqual(contract)
      await admin.query('SELECT 1') // the admin connection still works after the restart
    }, 180_000)
  })

  describe('on PostgreSQL alone', () => {
    // A channel only the owner is in, made from outside the application, and a member of its own.
    const fixture = async (people: PostgresPeople, name: string): Promise<{ room: string; guest: Person }> => {
      const guest = await joinAs(people, name)
      const room = `conversation-${name.toLowerCase().replace(/\W+/g, '-')}`
      await admin.query(`INSERT INTO conversations (id, kind, name, closed, created_by, created_at) VALUES ($1, 'channel', $1, true, $2, $3)`, [room, FIXTURE.owner, Date.now()])
      await admin.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, $3)', [room, FIXTURE.owner, Date.now()])
      return { room, guest }
    }

    it('writes the message once and tells of it only after the commit, never to the author as unread', async () => {
      const seen: boolean[] = []
      const pool = await open()
      const people = new PostgresPeople(pool)
      const heard: ChatDelivery[] = []
      // A listener that reads from another connection: it finds the message only once the send committed.
      const chat = new PostgresChat(pool, {
        revocations: revocationsOf(alpha),
        deliver: async (out) => {
          for (const d of out) if (d.event.type === 'message') seen.push((await count('SELECT 1 FROM messages WHERE id = $1', [(d.event as { message: Message }).message.id])) === 1)
          heard.push(...out)
        }
      })
      const { room, guest } = await fixture(people, 'Rui Rocha')
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      await chat.idle()
      heard.length = 0
      const sent = (await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'one row' }))!
      await chat.idle()
      expect(await count('SELECT 1 FROM messages WHERE conversation_id = $1', [room])).toBe(1)
      expect((await admin.query('SELECT person_id FROM unread WHERE message_id = $1', [sent.id])).rows).toEqual([{ person_id: guest.id }])
      // One message event for each of its people, then their counts.
      expect(heard.filter((d) => d.event.type === 'message').map((d) => d.to).sort()).toEqual([FIXTURE.owner, guest.id].sort())
      expect(heard.filter((d) => d.event.type === 'conversation').map((d) => [d.to, (d.event as { conversation: { unread?: number } }).conversation.unread]).sort()).toEqual([[FIXTURE.owner, 0], [guest.id, 1]].sort())
      expect(seen).toEqual([true, true])
      await close(pool)
    }, 60_000)

    it('leaves no message, unread count or event after a failure before the commit, and works on the next try', async () => {
      const { pool, people, chat, batches } = await server()
      const { room, guest } = await fixture(people, 'Fabi Falha')
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      await chat.idle()
      batches.length = 0
      // The unread row fails: by then the message is written, in the same transaction.
      await admin.query(`
        CREATE FUNCTION public.proof_fail_unread() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure while sending'; END $$;
        CREATE TRIGGER proof_fail_unread BEFORE INSERT ON unread FOR EACH ROW EXECUTE FUNCTION public.proof_fail_unread();
      `)
      try {
        await expect(answerRpc(chat, { id: FIXTURE.owner }, 'sendMessage', { conversationId: room, text: 'never said' })).rejects.toThrow(/simulated failure/)
      } finally {
        await admin.query('DROP TRIGGER proof_fail_unread ON unread; DROP FUNCTION public.proof_fail_unread()')
      }
      // The failed change let the conversation's queue go: idle settles, and the next change runs.
      await chat.idle()
      expect(await count('SELECT 1 FROM messages WHERE conversation_id = $1', [room])).toBe(0)
      expect(await count('SELECT 1 FROM unread WHERE person_id = $1', [guest.id])).toBe(0)
      expect(batches).toEqual([])

      // Marking read that fails, by hand or by opening the channel on a page, keeps what was unread and says
      // nothing. The page that failed to open it doesn't count as watching it: what comes next is unread.
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'said once' })
      await chat.idle()
      batches.length = 0
      await admin.query(`
        CREATE FUNCTION public.proof_fail_read() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure while reading'; END $$;
        CREATE TRIGGER proof_fail_read BEFORE INSERT OR UPDATE ON read_state FOR EACH ROW EXECUTE FUNCTION public.proof_fail_read();
      `)
      try {
        await expect(chat.markRead({ id: guest.id }, { conversationId: room })).rejects.toThrow(/simulated failure/)
        await expect(chat.view({ id: guest.id }, room)).rejects.toThrow(/simulated failure/)
      } finally {
        await admin.query('DROP TRIGGER proof_fail_read ON read_state; DROP FUNCTION public.proof_fail_read()')
      }
      await chat.idle()
      expect(await count('SELECT 1 FROM unread WHERE person_id = $1', [guest.id])).toBe(1)
      expect(batches).toEqual([])
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'after the page failed to open it' })
      const unread = async (id: string): Promise<number | undefined> => (await chat.snapshot({ id })).conversations.find((c) => c.id === room)?.unread
      expect(await unread(guest.id)).toBe(2)
      expect(await unread(FIXTURE.owner)).toBe(0)
      await chat.markRead({ id: guest.id }, { conversationId: room })
      expect(await count('SELECT 1 FROM unread WHERE person_id = $1', [guest.id])).toBe(0)
      expect((await chat.snapshot({ id: guest.id })).conversations.find((c) => c.id === room)?.unread).toBe(0)
      await close(pool)
    }, 60_000)

    it('counts both of two messages sent at once from independent connections, each told once', async () => {
      const one = await server()
      const two = await server()
      const { room, guest } = await fixture(one.people, 'Caio Corre')
      await one.chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      await one.chat.idle()
      one.batches.length = 0
      // Hold the channel from a third connection, so both sends start and wait on it before either goes on.
      const hold = await admin.connect()
      try {
        await hold.query('BEGIN')
        await hold.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [room])
        const sends = [one.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'first at once' }), two.chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'second at once' })]
        const waiting = async (): Promise<number> => count(`SELECT 1 FROM pg_stat_activity WHERE usename = 'chat_app' AND wait_event_type = 'Lock'`)
        for (const end = Date.now() + 10_000; (await waiting()) < 2; await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error('the two sends never waited on the channel')
        await hold.query('COMMIT')
        await Promise.all(sends)
      } finally {
        await hold.query('ROLLBACK').catch(() => undefined)
        hold.release()
      }
      await Promise.all([one.chat.idle(), two.chat.idle()])
      expect(await count('SELECT 1 FROM unread WHERE person_id = $1', [guest.id])).toBe(2)
      const told = [...one.batches, ...two.batches].flat()
      expect(told.filter((d) => d.to === guest.id && d.event.type === 'message')).toHaveLength(2)
      // The sends took turns: the second one counted the first one's unread too.
      expect(told.filter((d) => d.to === guest.id && d.event.type === 'conversation').map((d) => (d.event as { conversation: { unread?: number } }).conversation.unread).sort()).toEqual([1, 2])
      expect((await one.chat.snapshot({ id: guest.id })).conversations.find((c) => c.id === room)?.unread).toBe(2)
      await close(one.pool)
      await close(two.pool)
    }, 60_000)

    it('refuses, without writing, a removed person, a malformed call and operations outside this proof', async () => {
      const { pool, people, chat, batches } = await server()
      const { room, guest } = await fixture(people, 'Gil Gone')
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      await chat.idle()
      batches.length = 0
      await admin.query('UPDATE people SET removed_at = $2 WHERE id = $1', [guest.id, Date.now()])
      await expect(chat.sendMessage({ id: guest.id }, { conversationId: room, text: 'from the past' })).rejects.toThrow()
      await expect(chat.markRead({ id: guest.id }, { conversationId: room })).rejects.toThrow()
      await expect(answerRpc(chat, { id: FIXTURE.owner }, 'sendMessage', { conversationId: room })).rejects.toThrow()
      // Files go with messages now (test/postgres-message-attachments.test.ts); one that isn't base64 is refused.
      await expect(answerRpc(chat, { id: FIXTURE.owner }, 'sendMessage', { conversationId: room, text: 'x', files: [{ name: 'a.txt', data: 'not base64!' }] })).rejects.toThrow(/a\.txt/)
      for (const method of ['deleteConversation', 'leaveChannel']) await expect(answerRpc(chat, { id: FIXTURE.owner }, method, { id: room })).rejects.toThrow(/not available on PostgreSQL/)
      // Reading back is answered here now: a removed person gets nothing, and a malformed call is refused at the door.
      await expect(answerRpc(chat, { id: guest.id }, 'olderMessages', { conversationId: room, before: Date.now() })).rejects.toThrow(/no longer/)
      await expect(answerRpc(chat, { id: guest.id }, 'searchMessages', { q: 'from the past' })).rejects.toThrow(/no longer/)
      for (const method of ['olderMessages', 'threadMessages', 'searchMessages']) {
        const refused = answerRpc(chat, { id: FIXTURE.owner }, method, { id: room })
        await expect(refused).rejects.toThrow()
        await expect(refused).rejects.not.toThrow(/not available on PostgreSQL/)
      }
      expect(await count('SELECT 1 FROM messages WHERE conversation_id = $1', [room])).toBe(0)
      expect(await count('SELECT 1 FROM conversations WHERE id = $1', [room])).toBe(1)
      await chat.idle()
      expect(batches).toEqual([])
      await close(pool)
    }, 60_000)

    // What a listener got, batch by batch, once it was done with each; `until` waits for a state of it. `hold`
    // keeps the batch it returns a promise for until that promise settles: a slow listener.
    const listener = (hold?: (out: ChatDelivery[]) => Promise<void> | undefined) => {
      const done: ChatDelivery[][] = []
      const waiting: { ready: () => boolean; go: () => void }[] = []
      const deliver = async (out: ChatDelivery[]): Promise<void> => {
        await hold?.(out)
        done.push(out)
        for (const w of waiting.filter((x) => x.ready())) {
          waiting.splice(waiting.indexOf(w), 1)
          w.go()
        }
      }
      const until = (ready: () => boolean): Promise<void> => (ready() ? Promise.resolve() : new Promise<void>((go) => void waiting.push({ ready, go })))
      return { done, deliver, until }
    }
    const unreadIn = (d: ChatDelivery): number | undefined => (d.event.type === 'conversation' ? (d.event.conversation.unread ?? 0) : undefined)
    // The count each person's page shows last for a conversation, from the conversation events in the order delivered.
    const lastCounts = (batches: ChatDelivery[][], room: string): Record<string, number> => {
      const out: Record<string, number> = {}
      for (const d of batches.flat()) if (d.event.type === 'conversation' && d.event.conversation.id === room) out[d.to] = unreadIn(d)!
      return out
    }
    const storedCounts = async (room: string, ids: string[]): Promise<Record<string, number>> => {
      const out: Record<string, number> = {}
      for (const id of ids) out[id] = await count('SELECT 1 FROM unread u JOIN messages m ON m.id = u.message_id WHERE u.person_id = $1 AND m.conversation_id = $2', [id, room])
      return out
    }
    const lockWaiters = (): Promise<number> => count(`SELECT 1 FROM pg_stat_activity WHERE usename = 'chat_app' AND wait_event_type = 'Lock'`)
    const untilWaiting = async (n: number): Promise<void> => {
      for (const end = Date.now() + 10_000; (await lockWaiters()) < n; await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error(`fewer than ${n} calls ever waited on the channel`)
    }

    it('counts a page as open only once opening it committed, and not after it was closed', async () => {
      const pool = await open()
      const people = new PostgresPeople(pool)
      const heard = listener()
      const chat = new PostgresChat(pool, { revocations: revocationsOf(alpha), deliver: heard.deliver })
      const { room, guest } = await fixture(people, 'Vic Vista')
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      const hold = await admin.connect()
      try {
        // The page opens the channel while it is held, and closes before the opening could commit.
        await hold.query('BEGIN')
        await hold.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [room])
        const opening = chat.view({ id: guest.id }, room)
        await untilWaiting(1)
        await chat.view({ id: guest.id }, null)
        await hold.query('COMMIT')
        await opening
      } finally {
        await hold.query('ROLLBACK').catch(() => undefined)
        hold.release()
      }
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'after the page closed' })
      expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 1 })

      // A message sent as the page opens it: whichever commits first, it ends up read.
      const again = await admin.connect()
      try {
        await again.query('BEGIN')
        await again.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [room])
        const opening = chat.view({ id: guest.id }, room)
        await untilWaiting(1)
        const sent = chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'as the page opened' })
        await again.query('COMMIT')
        await Promise.all([opening, sent])
      } finally {
        await again.query('ROLLBACK').catch(() => undefined)
        again.release()
      }
      expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 0 })
      await heard.until(() => lastCounts(heard.done, room)[guest.id] === 0 && heard.done.flat().some((d) => d.event.type === 'message' && d.event.message.text === 'as the page opened'))
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'while it is open' })
      expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 0 })
      await close(pool)
    }, 60_000)

    it("delivers a conversation's events in the order its changes committed, while a slow listener holds one back", async () => {
      const pool = await open()
      const people = new PostgresPeople(pool)
      let entered: () => void = () => undefined
      let release: () => void = () => undefined
      const inside = new Promise<void>((r) => (entered = r))
      const gate = new Promise<void>((r) => (release = r))
      const held = (out: ChatDelivery[]): boolean => out.some((d) => d.event.type === 'message' && d.event.message.text === 'held back')
      const heard = listener((out) => (held(out) ? (entered(), gate) : undefined))
      const chat = new PostgresChat(pool, { revocations: revocationsOf(alpha), deliver: heard.deliver })
      const { room, guest } = await fixture(people, 'Lia Lenta')
      const tito = await joinAs(people, 'Tito Tarde')
      const other = (await fixture(people, 'Ode Outra')).room
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: other, people: [guest.id] })
      await heard.until(() => heard.done.length === 2)
      heard.done.length = 0

      // The listener keeps the first batch; the writes that follow don't wait for it.
      const first = chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'held back' })
      await inside
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'after it' })
      await chat.markRead({ id: guest.id }, { conversationId: room })
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id, tito.id] })
      // Another channel is not held up by this one.
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: other, text: 'elsewhere' })
      await heard.until(() => heard.done.some((b) => b.some((d) => d.event.type === 'message' && d.event.message.text === 'elsewhere')))
      release()
      await first
      const ofRoom = (): ChatDelivery[][] => heard.done.filter((b) => b.some((d) => (d.event.type === 'message' ? d.event.message.conversationId : d.event.type === 'conversation' ? d.event.conversation.id : '') === room))
      await heard.until(() => ofRoom().length === 4)

      const label = (b: ChatDelivery[]): string => {
        const m = b.find((d) => d.event.type === 'message')
        if (m?.event.type === 'message') return `message ${m.event.message.text}`
        const c = b.find((d) => d.event.type === 'conversation')
        return c?.event.type === 'conversation' ? `conversation of ${c.event.conversation.people?.length ?? 0}` : 'other'
      }
      expect(ofRoom().map(label)).toEqual(['message held back', 'message after it', 'conversation of 2', 'conversation of 3'])
      // So each page is left with the count that is stored.
      expect(lastCounts(heard.done, room)).toEqual(await storedCounts(room, [FIXTURE.owner, guest.id, tito.id]))
      await close(pool)
    }, 60_000)

    // Delay the first COMMIT response after PostgreSQL has already released the row lock.
    const slowFirstCommit = (pool: Pool) => {
      let armed = false
      let taken = 0
      const signal = () => {
        let notify!: () => void
        const wait = new Promise<void>((resolve) => { notify = resolve })
        return { wait, notify }
      }
      const first = signal()
      const second = signal()
      const release = signal()
      const slowed = (client: PoolClient, n: number): PoolClient =>
        new Proxy(client, {
          get: (c, key) => {
            const value = Reflect.get(c, key) as unknown
            if (key !== 'query') return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(c) : value
            return async (...args: unknown[]) => {
              const out = await (c.query as (...a: unknown[]) => Promise<unknown>)(...args)
              if (args[0] === 'COMMIT' && n === 1) {
                first.notify()
                await release.wait
              }
              if (args[0] === 'COMMIT' && n === 2) second.notify()
              return out
            }
          }
        })
      const proxied = new Proxy(pool, {
        get: (target, key) => {
          if (key !== 'connect') return Reflect.get(target, key)
          return async () => {
            const n = armed ? ++taken : 0
            const client = await target.connect()
            return n ? slowed(client, n) : client
          }
        }
      })
      // Let queued promise callbacks run. If the second operation got a connection, let it
      // commit first. A correctly serialized operation is still waiting for the first response.
      const releaseFirst = async () => {
        await nextTurn()
        if (taken > 1) await second.wait
        release.notify()
      }
      return { pool: proxied, arm: () => void (armed = true), committed: first.wait, releaseFirst }
    }

    it('sees a page as open from the moment its opening committed, even before the process hears of the commit', async () => {
      const pool = await open()
      const people = new PostgresPeople(pool)
      const slow = slowFirstCommit(pool)
      const chat = new PostgresChat(slow.pool, { revocations: revocationsOf(alpha) })
      const { room, guest } = await fixture(people, 'Jana Janela')
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      slow.arm()
      const opening = chat.view({ id: guest.id }, room)
      await slow.committed
      // The opening is committed in the database; the process doesn't know yet. A send now must not count for her.
      const sent = chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'just as it opened' })
      await slow.releaseFirst()
      await Promise.all([opening, sent])
      expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 0 })
      await close(pool)
    }, 60_000)

    it('leaves each page with the stored count when two people mark a conversation read at once', async () => {
      const pool = await open()
      const people = new PostgresPeople(pool)
      const slow = slowFirstCommit(pool)
      const heard = listener()
      const chat = new PostgresChat(slow.pool, { revocations: revocationsOf(alpha), deliver: heard.deliver })
      const { room, guest } = await fixture(people, 'Nina Nunca')
      const tito = await joinAs(people, 'Tito Tanto')
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id, tito.id] })
      for (const text of ['one', 'two']) await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text })
      await heard.until(() => heard.done.length === 3)
      slow.arm()
      // The guest's read commits with tito's two unread in its events, and the process hears of it late.
      const first = chat.markRead({ id: guest.id }, { conversationId: room })
      await slow.committed
      const second = chat.markRead({ id: tito.id }, { conversationId: room })
      await slow.releaseFirst()
      await Promise.all([first, second])
      await heard.until(() => heard.done.length === 5)
      expect(lastCounts(heard.done, room)).toEqual(await storedCounts(room, [FIXTURE.owner, guest.id, tito.id]))
      expect(lastCounts(heard.done, room)).toEqual({ [FIXTURE.owner]: 0, [guest.id]: 0, [tito.id]: 0 })
      await close(pool)
    }, 60_000)

    it('lets a listener change the conversation it is being told about, after the batch it handles', async () => {
      const pool = await open()
      const people = new PostgresPeople(pool)
      let chat: PostgresChat
      const order: string[] = []
      // The guest's page reads what arrives: on the message, it marks the conversation read and waits for that.
      const heard = listener(async (out) => {
        const m = out.find((d) => d.event.type === 'message')
        if (m?.event.type !== 'message') return
        order.push('message')
        await chat.markRead({ id: guestId }, { conversationId: m.event.message.conversationId })
        order.push('marked')
      })
      chat = new PostgresChat(pool, { revocations: revocationsOf(alpha), deliver: heard.deliver })
      const { room, guest } = await fixture(people, 'Rita Reentra')
      const guestId = guest.id
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'read me' })
      await chat.idle()
      expect(order).toEqual(['message', 'marked'])
      expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 0 })
      expect(lastCounts(heard.done, room)[guest.id]).toBe(0)
      await close(pool)
    }, 60_000)

    it("goes on with a conversation's later events after a listener fails on one", async () => {
      const pool = await open()
      const people = new PostgresPeople(pool)
      const heard = listener((out) => (out.some((d) => d.event.type === 'message' && d.event.message.text === 'refused by the listener') ? Promise.reject(new Error('listener down')) : undefined))
      const chat = new PostgresChat(pool, { revocations: revocationsOf(alpha), deliver: heard.deliver })
      const { room, guest } = await fixture(people, 'Fred Falho')
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'refused by the listener' })
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'heard after it' })
      await chat.idle()
      const texts = heard.done.flatMap((b) => b.flatMap((d) => (d.event.type === 'message' ? [d.event.message.text] : [])))
      expect([...new Set(texts)]).toEqual(['heard after it'])
      expect(lastCounts(heard.done, room)[guest.id]).toBe(2)
      await close(pool)
    }, 60_000)

    // A row lock on a conversation, held from the migration credentials until `free` (once; again does nothing):
    // a call that needs it waits.
    const holdRoom = async (room: string): Promise<{ free: () => Promise<void> }> => {
      const hold = await admin.connect()
      await hold.query('BEGIN')
      await hold.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [room])
      let freed = false
      return {
        free: async () => {
          if (freed) return
          freed = true
          await hold.query('COMMIT').catch(() => hold.query('ROLLBACK'))
          hold.release()
        }
      }
    }
    // Another closed channel the owner keeps, with these people in it.
    const anotherRoom = async (chat: PostgresChat, id: string, people: string[]): Promise<string> => {
      await admin.query(`INSERT INTO conversations (id, kind, name, closed, created_by, created_at) VALUES ($1, 'channel', $1, true, $2, $3)`, [id, FIXTURE.owner, Date.now()])
      await admin.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, $3)', [id, FIXTURE.owner, Date.now()])
      if (people.length) await chat.setChannelPeople({ id: FIXTURE.owner }, { id, people })
      return id
    }

    it("keeps a page's successful opening when a later one fails, whether it fails before or after the first one is done", async () => {
      const pool = await open()
      const people = new PostgresPeople(pool)
      const chat = new PostgresChat(pool, { revocations: revocationsOf(alpha) })
      const { room, guest } = await fixture(people, 'Olga Ok')
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      const broken = await anotherRoom(chat, 'conversation-olga-broken', [guest.id])
      // Opening the other channel fails in the database, every time.
      await admin.query(`
        CREATE FUNCTION public.proof_fail_open() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure while opening'; END $$;
        CREATE TRIGGER proof_fail_open BEFORE INSERT OR UPDATE ON read_state FOR EACH ROW WHEN (NEW.conversation_id = '${broken}') EXECUTE FUNCTION public.proof_fail_open();
      `)
      try {
        // The later opening fails while the first one waits, then the first one opens the channel.
        const held = await holdRoom(room)
        const first = chat.view({ id: guest.id }, room)
        try {
          await untilWaiting(1)
          await expect(chat.view({ id: guest.id }, broken)).rejects.toThrow(/simulated failure/)
        } finally {
          await held.free()
        }
        await first
        await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'seen: the later opening failed first' })
        expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 0 })

        // The first opening is done while the later one still waits, and something is said meanwhile; then the
        // later one fails.
        await chat.view({ id: guest.id }, null)
        const heldFirst = await holdRoom(room)
        const heldLater = await holdRoom(broken)
        let failed: Promise<string> | undefined
        try {
          const opened = chat.view({ id: guest.id }, room)
          await untilWaiting(1)
          // Its outcome is taken from the start, so no rejection is ever left unhandled, even if the test fails.
          failed = chat.view({ id: guest.id }, broken).then(
            () => 'opened',
            (e: Error) => e.message
          )
          await untilWaiting(2)
          await heldFirst.free()
          await opened
          await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'seen: the later opening still waits' })
          expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 0 })
        } finally {
          await heldFirst.free()
          await heldLater.free()
        }
        expect(await failed).toMatch(/simulated failure/)
        await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'seen: the later opening failed after' })
        expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 0 })
      } finally {
        await admin.query('DROP TRIGGER proof_fail_open ON read_state; DROP FUNCTION public.proof_fail_open()')
      }
      await chat.idle()
      await close(pool)
    }, 60_000)

    it('keeps the latest successful opening over an earlier one that answers late, and clears it on a refused one', async () => {
      const pool = await open()
      const people = new PostgresPeople(pool)
      const chat = new PostgresChat(pool, { revocations: revocationsOf(alpha) })
      const { room, guest } = await fixture(people, 'Ugo Ultimo')
      await chat.setChannelPeople({ id: FIXTURE.owner }, { id: room, people: [guest.id] })
      const other = await anotherRoom(chat, 'conversation-ugo-other', [guest.id])
      const secret = await anotherRoom(chat, 'conversation-ugo-secret', [])
      // The first opening waits while the later one opens the other channel; then the first one answers.
      const held = await holdRoom(room)
      const first = chat.view({ id: guest.id }, room)
      try {
        await untilWaiting(1)
        await chat.view({ id: guest.id }, other)
      } finally {
        await held.free()
      }
      await first
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'not looked at' })
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: other, text: 'looked at' })
      expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 1 })
      expect(await storedCounts(other, [guest.id])).toEqual({ [guest.id]: 0 })
      // A channel the guest isn't in answers like closing the page: nothing is open any more.
      await chat.view({ id: guest.id }, secret)
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: room, text: 'back in the first channel' })
      await chat.sendMessage({ id: FIXTURE.owner }, { conversationId: other, text: 'after the refused opening' })
      expect(await storedCounts(room, [guest.id])).toEqual({ [guest.id]: 2 })
      expect(await storedCounts(other, [guest.id])).toEqual({ [guest.id]: 1 })
      await chat.idle()
      await close(pool)
    }, 60_000)
  })

  describe('member-created groups and private pairs', () => {
    const owner = { id: FIXTURE.owner }
    const deliveries: ChatDelivery[] = []
    const label = 'Feira de dezembro'
    let pool: Pool
    let wired: ReturnType<typeof agentChat>
    let channels: PostgresChannels
    let maker: Person
    let guest: Person
    let manager: Person
    let group: string
    let agentId: string
    const room = async (who: { id: string }, id: string) => (await wired.chat.snapshot(who)).conversations.find(c => c.id === id)

    beforeAll(async () => {
      pool = await open()
      const people = new PostgresPeople(pool)
      maker = await joinAs(people, 'Bruno Prado')
      guest = await joinAs(people, 'Dani Freitas')
      manager = await joinAs(people, 'Carla Souza', 'admin')
      wired = agentChat(pool, { revocations: revocationsOf(alpha), deliver: out => void deliveries.push(...out) })
      await wired.replies.start()
      channels = new PostgresChannels(pool, wired.chat)
      agentId = (await wired.agents.create(owner.id, { name: 'Fair guide' })).id
      group = await channels.createChannel(maker, { name: '', label, topic: 'O estande e os gastos', people: [guest.id], agentIds: [agentId] })
      await wired.chat.idle()
    }, 60_000)
    afterAll(async () => { await wired?.replies.stop() })

    it('keeps the group private even when an outsider administers agents or the maker tries to open it', async () => {
      const original = await room(maker, group)
      expect(original).toMatchObject({ kind: 'channel', name: 'feira-de-dezembro', label, topic: 'O estande e os gastos', createdBy: maker.id, members: [agentId] })
      expect(original!.people!.map(p => p.id).sort()).toEqual([maker.id, guest.id].sort())
      expect(await room(guest, group)).toBeDefined()
      for (const who of [owner, manager]) {
        expect(await room(who, group)).toBeUndefined()
        await expect(wired.chat.sendMessage(who, { conversationId: group, text: 'oi' })).rejects.toThrow()
        await expect(wired.chat.setChannelPeople(who, { id: group, people: [who.id] })).rejects.toThrow()
        await channels.deleteConversation(who, { id: group })
      }
      // A stale editor may submit an empty channel selection. Only the channel's keeper controls its pins.
      const pages = new PostgresAgentPages(pool, { ...wired, log: () => undefined })
      const update = new Map(pages.methods()).get('updateAgent')!
      const params = { id: agentId, instructions: 'Plan the stand', channelIds: [] }
      expect(await update({ person: manager, params, now: Date.now() })).toMatchObject({ id: agentId, instructions: params.instructions })
      await expect(channels.setChannelMembers(manager, { id: group, agentIds: [] })).rejects.toThrow()
      await expect(wired.chat.setChannelPeople(maker, { id: group, people: null })).rejects.toThrow()
      expect(await room(maker, group)).toStrictEqual(original)
      expect(await room(manager, group)).toBeUndefined()
    }, 60_000)

    it('numbers a hidden name for both a label and a typed name, and reports a visible conflict', async () => {
      const fromLabel = await channels.createChannel(owner, { name: '', label })
      expect((await room(owner, fromLabel))!.name).toBe('feira-de-dezembro-2')
      const typed = await channels.createChannel(manager, { name: 'feira-de-dezembro' })
      expect((await room(manager, typed))!.name).toBe('feira-de-dezembro-3')
      await expect(channels.createChannel(manager, { name: 'feira-de-dezembro-2' })).rejects.toThrow(/feira-de-dezembro-2/)
    }, 60_000)

    it('delivers the message only to its readers and counts it only for the other reader', async () => {
      const text = '@dani o estande está confirmado?'
      await wired.chat.sendMessage(maker, { conversationId: group, text })
      await wired.replies.idle()
      await wired.chat.idle()
      expect((await room(maker, group))!.unread).toBe(0)
      expect((await room(guest, group))!.unread).toBe(1)
      const told = deliveries.filter(d => d.event.type === 'message' && d.event.message.conversationId === group)
      expect(told.map(d => d.to).sort()).toEqual([maker.id, guest.id].sort())
      for (const who of [owner, manager]) expect((await wired.chat.snapshot(who)).messages.filter(m => m.conversationId === group)).toEqual([])
    }, 60_000)

    it('hands over editing, then lets only the last active reader bring back the group after a removal', async () => {
      const successor = await joinAs(new PostgresPeople(pool), 'Vera Lima')
      const id = await channels.createChannel(maker, { name: 'handover', people: [successor.id] })
      await channels.leaveChannel(successor, { id })
      expect(await room(successor, id)).toBeUndefined()
      expect((await room(maker, id))!.people!.map(p => p.id)).toEqual([maker.id])
      await wired.chat.setChannelPeople(maker, { id, people: [successor.id, manager.id] })
      expect((await room(manager, id))!.people!.map(p => p.id).sort()).toEqual([maker.id, successor.id, manager.id].sort())
      await expect(channels.leaveChannel(maker, { id })).rejects.toThrow()
      await expect(channels.leaveChannel(maker, { id, to: owner.id })).rejects.toThrow()
      await channels.leaveChannel(maker, { id, to: successor.id })
      expect(await room(maker, id)).toBeUndefined()
      const handed = (await room(successor, id))!
      expect(handed.createdBy).toBe(successor.id)
      // The two joined at the same instant. PostgreSQL orders that tie by person id.
      expect(handed.people!.map(p => p.id)).toEqual([successor.id, manager.id].sort())
      expect((await wired.chat.snapshot(successor)).messages.some(m => m.conversationId === id && m.author.kind === 'system' && m.text.includes(successor.name))).toBe(true)
      await expect(channels.setTopic(manager, { id, topic: 'outro' })).rejects.toThrow()
      await channels.setTopic(successor, { id, topic: 'A feira' })
      expect((await room(manager, id))!.topic).toBe('A feira')
      const pair = await channels.openPair(maker, { personId: successor.id })
      const changes = await new PostgresAdministration(pool).removePerson(owner.id, successor.id)
      expect(changes.changedChannels).toEqual([id])
      expect(changes.keeperMessages).toEqual({ [id]: expect.any(String) })
      await wired.chat.refreshChannel(id, changes.keeperMessages?.[id])
      await wired.chat.idle()
      const current = await room(manager, id)
      expect(current!.createdBy).toBe(manager.id)
      expect(current!.people!.map(p => p.id)).toEqual([manager.id])
      const announced = deliveries.filter(d => d.event.type === 'message' && d.event.message.id === changes.keeperMessages?.[id])
      expect(announced.map(d => d.to)).toEqual([manager.id])
      const history = (await wired.chat.snapshot(manager)).messages.filter(m => m.conversationId === id && m.author.kind === 'system')
      expect(history).toMatchObject([{ text: expect.stringContaining(successor.name) }, { id: changes.keeperMessages?.[id], text: expect.stringContaining(manager.name) }])
      // Unlike the group's roster, a pair still needs the former reader's name.
      expect(await room(maker, pair)).toMatchObject({ pair: true, name: successor.name, label: successor.name })
      expect(await room(owner, id)).toBeUndefined()
      await channels.leaveChannel(manager, { id })
      expect((await room(manager, id))!.archived).toBe(true)
      await expect(wired.chat.sendMessage(manager, { conversationId: id, text: 'oi' })).rejects.toThrow()
      await channels.restoreChannel(owner, { id })
      expect((await room(manager, id))!.archived).toBe(true)
      await channels.restoreChannel(manager, { id })
      expect((await room(manager, id))!.archived).toBeUndefined()
    }, 60_000)

    it('keeps one pair named for the other reader, with unchanged membership and private unread counts', async () => {
      const id = await channels.openPair(maker, { personId: manager.id })
      expect(await channels.openPair(manager, { personId: maker.id })).toBe(id)
      expect(await room(owner, id)).toBeUndefined()
      await expect(channels.openPair(maker, { personId: maker.id })).rejects.toThrow()
      await expect(channels.deleteConversation(maker, { id })).rejects.toThrow()
      await expect(wired.chat.sendMessage(owner, { conversationId: id, text: 'oi' })).rejects.toThrow()
      await wired.chat.setChannelPeople(maker, { id, people: [owner.id] })
      const text = 'Você viu o orçamento da feira?'
      await wired.chat.sendMessage(maker, { conversationId: id, text })
      await wired.replies.idle()
      await wired.chat.idle()
      for (const [who, other] of [[maker, manager], [manager, maker]] as const) {
        const pair = await room(who, id)
        expect(pair).toMatchObject({ pair: true, name: other.name, label: other.name, unread: who === maker ? 0 : 1 })
        expect(pair!.people!.map(p => p.id).sort()).toEqual([maker.id, manager.id].sort())
      }
      expect(await room(owner, id)).toBeUndefined()
      expect((await wired.chat.snapshot(manager)).messages.filter(m => m.conversationId === id)).toMatchObject([{ text, author: { kind: 'person', id: maker.id } }])
      expect(deliveries.filter(d => d.event.type === 'message' && d.event.message.conversationId === id).map(d => d.to).sort()).toEqual([maker.id, manager.id].sort())
    }, 60_000)
  })
})
