// Taking someone out of a closed channel on PostgreSQL (docs/postgres-channel-revocation.md): from the commit
// on, they get nothing more from it on any of their pages, already open or opened again, while the others go on.
// Pages, threads, the search and writing there are refused; the rest of the chat stays theirs. People sign in
// with their keys through the server's own Signins and the installation's answer to `auth`, and every change
// goes through the chat's calls as a page makes them. The same scenario runs on the SQLite core for reference.
// These tests start real PostgreSQL servers in Docker, so they run only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Db } from '../src/core/db'
import { hashSecret, newKey } from '../src/core/people'
import { PostgresChat } from '../src/core/postgres/chat'
import type { Opening } from '../src/core/postgres/opening'
import { PostgresPeople } from '../src/core/postgres/people'
import { answerRpc, answerServer } from '../src/core/postgres/server-messages'
import { ChatSessions, type ChatSession } from '../src/core/postgres/sessions'
import { setLang } from '../src/shared/lang'
import type { CoreEvent } from '../src/shared/rpc'
import type { Message, MessageHit, Person } from '../src/shared/types'
import { signinOf, Signins } from '../src/server/people'
import { write } from './helpers/chat-baseline'
import { bootCore, type Client, type TestCore } from './helpers/core'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, revocationsOf, startInstallation, startServer, stopServer } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const AT = 1_700_000_000_000
const ROOM = FIXTURE.closed // alpha-board: closed, its keeper is the owner, with a note from before the first invite
const ROOM_NAME = 'alpha-board'
const LATER = 9_000_000_000_000 // `before` for a page that reaches the newest message

type Who = 'owner' | 'ana' | 'tito'
// Ana has two pages open; the owner and Tito one each.
type Page = 'owner' | 'ana 1' | 'ana 2' | 'tito'
const PAGES: Page[] = ['owner', 'ana 1', 'ana 2', 'tito']
const personOf = (page: Page): Who => (page.startsWith('ana') ? 'ana' : (page as Who))

// One installation as the scenario drives it.
interface Side {
  ids: Record<Who, string>
  call: (who: Who, method: string, params: unknown) => Promise<unknown>
  view: (page: Page, conversationId: string | null) => Promise<void>
  events: (page: Page) => CoreEvent[]
  opening: (who: Who) => Promise<Opening>
}

// What a call answered, ids replaced by who or what they are.
const outcome = async (p: Promise<unknown>, show: (value: unknown) => unknown = () => 'ok'): Promise<unknown> => {
  try {
    return show(await p)
  } catch (error) {
    return `refused: ${(error as Error).message}`
  }
}

const names = (side: Side): ((id: string | undefined) => string) => {
  const byId = new Map(Object.entries(side.ids).map(([w, id]) => [id, w]))
  return (id) => (id ? (byId.get(id) ?? 'someone') : 'nobody')
}
const line = (m: Message, name: (id: string | undefined) => string): string => `${m.author.kind === 'person' ? name(m.author.id) : m.author.kind}${m.threadId ? ' (reply)' : ''}: ${m.text}`
const where = (id: string): string => (id === ROOM ? 'room' : id === FIXTURE.general ? 'general' : 'elsewhere')
// The owner's name differs between the stores (SQLite takes the computer's): it reads as theirs.
const hit = (h: MessageHit): string => `${where(h.conversationId)} ${h.where} ${['Ana Alves', 'Tito Torres', ''].includes(h.author) ? h.author : 'the owner'}${h.threadId ? ' (reply)' : ''}: ${h.snippet}`

// A channel's people by name. Sorted: people let in at the same instant come in id order on PostgreSQL and in
// the order they were added on SQLite.
const peopleOf = (people: { id: string }[] | undefined, name: (id: string | undefined) => string): string[] => (people ?? []).map((p) => name(p.id)).sort()

// What reaches a page about the closed channel, in order, ids left out.
function heardOf(side: Side, page: Page): string[] {
  const name = names(side)
  const out: string[] = []
  for (const e of side.events(page)) {
    if (e.type === 'message' && e.message.conversationId === ROOM) out.push(`message ${line(e.message, name)}`)
    else if (e.type === 'conversation' && e.conversation.id === ROOM) out.push(`conversation unread=${e.conversation.unread ?? 0} people=${peopleOf(e.conversation.people, name).join(',')}`)
    else if (e.type === 'conversation_removed' && e.id === ROOM) out.push('removed')
  }
  return out
}

// What an opening shows of the closed channel and of the open one. Left out, nothing of the closed one may
// come along: not its id, its name, a message of it or a count.
async function openingOf(side: Side, who: Who): Promise<unknown> {
  const opening = await side.opening(who)
  const name = names(side)
  const room = opening.conversations.find((c) => c.id === ROOM)
  const general = opening.conversations.find((c) => c.id === FIXTURE.general)
  const wire = JSON.stringify(opening)
  return {
    room: room ? { people: peopleOf(room.people, name), unread: room.unread ?? 0, messages: opening.messages.filter((m) => m.conversationId === ROOM).map((m) => line(m, name)) } : { shown: false, mentioned: wire.includes(ROOM) || wire.includes(ROOM_NAME) },
    general: general ? opening.messages.filter((m) => m.conversationId === FIXTURE.general).map((m) => line(m, name)) : 'missing'
  }
}

// The scenario, the same on both stores.
async function scenario(side: Side, reconnect: () => Promise<Side>): Promise<Record<string, unknown>> {
  const name = names(side)
  const lines = (v: unknown): string[] => (v as Message[]).map((m) => line(m, name))
  const page = (v: unknown): unknown => ({ messages: lines((v as { messages: Message[] }).messages), whole: (v as { since: number }).since === 0 })
  const hits = (v: unknown): string[] => (v as MessageHit[]).map(hit)
  const idOf = (text: string): string => {
    for (const e of side.events('owner')) if (e.type === 'message' && e.message.text === text) return e.message.id
    throw new Error(`no message "${text}"`)
  }
  const steps: Record<string, unknown> = {}
  const step = async (label: string, p: Promise<unknown>, show?: (value: unknown) => unknown): Promise<void> => void (steps[label] = await outcome(p, show))

  // Search orders hits by time. Give these sends distinct milliseconds on both stores so the order
  // across channels doesn't depend on how fast the machine is. The paging test covers ties separately.
  let lastSent = 0
  const send = async (who: Who, params: { conversationId: string; text: string; threadId?: string }): Promise<unknown> => {
    lastSent = Math.max(Date.now(), lastSent + 1)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(lastSent)
    try {
      return await side.call(who, 'sendMessage', params)
    } finally {
      clock.mockRestore()
    }
  }

  // The keeper lets Ana and Tito in, and they talk, in the channel and in a thread.
  await step('owner adds ana and tito', side.call('owner', 'setChannelPeople', { id: ROOM, people: [side.ids.ana, side.ids.tito] }))
  await step('owner writes', send('owner', { conversationId: ROOM, text: 'the launch plan' }))
  const root = idOf('the launch plan')
  await step('ana replies in the thread', send('ana', { conversationId: ROOM, text: 'ana likes the launch', threadId: root }))
  await step('tito writes', send('tito', { conversationId: ROOM, text: 'tito sets the launch date' }))
  await step('owner writes in general', send('owner', { conversationId: FIXTURE.general, text: 'launch party for everyone' }))
  // Ana's first page has the channel open: it is the chat she is looking at when she is taken out.
  await step('ana opens the channel on her first page', side.view('ana 1', ROOM))

  // What a person reads there and finds, while they may.
  const reads = async (who: Who, label: string): Promise<void> => {
    await step(`${label}: ${who} pages back`, side.call(who, 'olderMessages', { conversationId: ROOM, before: LATER }), page)
    await step(`${label}: ${who} pages back to the thread`, side.call(who, 'olderMessages', { conversationId: ROOM, before: LATER, through: root }), page)
    await step(`${label}: ${who} reads the thread`, side.call(who, 'threadMessages', { rootId: root }), lines)
    await step(`${label}: ${who} searches`, side.call(who, 'searchMessages', { q: 'LAUNCH' }), hits)
    await step(`${label}: ${who} searches the channel`, side.call(who, 'searchMessages', { q: 'launch', conversationId: ROOM }), hits)
    await step(`${label}: ${who} marks it read`, side.call(who, 'markRead', { conversationId: ROOM }))
  }
  await reads('ana', 'in')
  await reads('tito', 'in')

  // Taken out while her pages are connected; then the others go on talking there.
  await step('owner takes ana out', side.call('owner', 'setChannelPeople', { id: ROOM, people: [side.ids.tito] }))
  await step('owner writes after', send('owner', { conversationId: ROOM, text: 'launch moved, ana is out' }))
  await step('tito replies after', send('tito', { conversationId: ROOM, text: 'tito confirms the launch', threadId: root }))

  // Ana: everything about the channel is refused, or finds nothing; the open channel is still hers.
  const refused = async (label: string, s: Side): Promise<void> => {
    await step(`${label}: ana pages back`, s.call('ana', 'olderMessages', { conversationId: ROOM, before: LATER }), page)
    await step(`${label}: ana pages back to the thread`, s.call('ana', 'olderMessages', { conversationId: ROOM, before: LATER, through: root }), page)
    await step(`${label}: ana reads the thread`, s.call('ana', 'threadMessages', { rootId: root }), lines)
    await step(`${label}: ana searches`, s.call('ana', 'searchMessages', { q: 'launch' }), hits)
    await step(`${label}: ana searches the channel`, s.call('ana', 'searchMessages', { q: 'launch', conversationId: ROOM }), hits)
    await step(`${label}: ana writes`, s.call('ana', 'sendMessage', { conversationId: ROOM, text: 'still here?' }))
    await step(`${label}: ana replies in the thread`, s.call('ana', 'sendMessage', { conversationId: ROOM, text: 'still in the thread?', threadId: root }))
    await step(`${label}: ana marks it read`, s.call('ana', 'markRead', { conversationId: ROOM }))
    await step(`${label}: ana adds herself back`, s.call('ana', 'setChannelPeople', { id: ROOM, people: [s.ids.ana] }))
    await step(`${label}: ana pages back in general`, s.call('ana', 'olderMessages', { conversationId: FIXTURE.general, before: LATER }), page)
  }
  await refused('out', side)
  await step('ana opens the channel on her second page', side.view('ana 2', ROOM))
  await reads('tito', 'still in')

  const heard = Object.fromEntries(PAGES.map((p) => [p, heardOf(side, p)]))
  const openings = { owner: await openingOf(side, 'owner'), ana: await openingOf(side, 'ana'), tito: await openingOf(side, 'tito') }

  // Back on new connections (and, on PostgreSQL, a restarted server): the same refusals, and an opening with
  // nothing of the channel.
  const again = await reconnect()
  await refused('reconnected', again)
  const reopened = { owner: await openingOf(again, 'owner'), ana: await openingOf(again, 'ana'), tito: await openingOf(again, 'tito') }
  return { steps, heard, openings, reopened }
}

describe.skipIf(!PROOF)('taking someone out of a closed channel on PostgreSQL', () => {
  let root = ''
  let alpha: ProofInstallation
  let beta: ProofInstallation
  const admins = new Map<string, Pool>() // the migration credentials, for fixtures and for looking from outside
  const pools: Pool[] = []
  const adminOf = (i: ProofInstallation): Pool => admins.get(i.name)!
  const count = async (i: ProofInstallation, sql: string, values: unknown[] = []): Promise<number> => Number((await adminOf(i).query<{ n: string }>(`SELECT count(*) AS n FROM (${sql}) AS rows`, values)).rows[0]!.n)

  // A server of an installation on the app's credentials: its people, its chat, its pages and its sign-ins.
  // `hold` pauses the chat's deliveries until the promise it is given settles.
  const server = async (installation: ProofInstallation, pool?: Pool) => {
    const db = pool ?? (await startInstallation(installation))
    if (!pool) pools.push(db)
    const people = new PostgresPeople(db)
    // `until`: deliveries wait for it; `reached` resolves once a batch is waiting on it.
    const held: { until?: Promise<void>; reached?: () => void } = {}
    const sessions: { of?: ChatSessions } = {}
    const chat = new PostgresChat(db, {
      revocations: revocationsOf(installation),
      deliver: async (out, batch) => {
        if (held.until) {
          held.reached?.()
          await held.until
        }
        sessions.of!.deliver(out, batch)
      }
    })
    sessions.of = new ChatSessions(chat)
    const signins = new Signins(async (key) => signinOf((await answerServer(people, { type: 'auth', id: 'sign-in', key })) as { person?: Person; removed?: boolean }))
    // A page signed in with this key: what it hears, and its calls as that person.
    const page = async (key: string) => {
      const person = await signins.person(key)
      if (!person) throw new Error('the key opened nothing')
      return pageOf(person)
    }
    // A page signed in as this person: what it hears and its calls as them. `call` waits for the events it
    // caused to be delivered; `say` returns once its change committed, as the page's request does.
    const pageOf = (person: Pick<Person, 'id'>) => {
      const events: CoreEvent[] = []
      const session = sessions.of!.connect(person, (e) => events.push(e))
      const say = (method: string, params: unknown): Promise<unknown> => answerRpc(chat, person, method, params)
      return {
        person,
        session,
        events,
        say,
        call: async (method: string, params: unknown): Promise<unknown> => {
          try {
            return await say(method, params)
          } finally {
            await chat.idle()
          }
        },
        view: async (conversationId: string | null): Promise<void> => {
          await sessions.of!.viewing(session, conversationId)
          await chat.idle()
        },
        close: () => sessions.of!.close(session)
      }
    }
    // The owner's page: the server's own token, as a web server opens it, with no key of a person.
    const ownerPage = () => pageOf({ id: FIXTURE.owner })
    return { pool: db, people, chat, sessions: sessions.of, signins, page, ownerPage, held }
  }
  // A new member through an invite of the owner: their id and key.
  const joinAs = async (people: PostgresPeople, name: string): Promise<{ id: string; key: string }> => {
    const { code } = await people.createInvite((await people.person(FIXTURE.owner))!, { role: 'member' })
    const out = await people.join(code, name, Date.now(), { lang: 'en' })
    if (!('person' in out)) throw new Error(out.error)
    return { id: out.person.id, key: out.key }
  }
  const unreadIn = (opening: Opening, id: string): number | undefined => opening.conversations.find((c) => c.id === id)?.unread

  beforeAll(async () => {
    process.env['TUCANO_LOCALE'] = 'en'
    setLang('en')
    root = join(mkdtempSync(join(tmpdir(), 'pg-revocation-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    ;[alpha, beta] = loadProof(root) as [ProofInstallation, ProofInstallation]
    for (const i of [alpha, beta]) {
      const admin = new pg.Pool(connection(i, 'admin'))
      admin.on('error', () => undefined)
      admins.set(i.name, admin)
    }
  }, 300_000)

  afterAll(async () => {
    for (const pool of pools.splice(0)) await pool.end().catch(() => undefined)
    for (const admin of admins.values()) await admin.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    // The registries outlive the proof (a copy may need them); this test's copies are gone, so they go too.
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  describe('compared with the SQLite core', () => {
    let core: TestCore
    const prepare = (dir: string): void => {
      const db = new Db(join(dir, 'tucano.db'))
      try {
        db.setSettings({ language: 'en' })
        db.createConversation({ id: FIXTURE.general, kind: 'channel', name: 'alpha-general', members: [] })
        db.createConversation({ id: ROOM, kind: 'channel', name: ROOM_NAME, members: [], people: [] })
        const owner = { kind: 'person' as const, id: db.ownerId() }
        write(db, { id: FIXTURE.welcome, conversationId: FIXTURE.general, text: 'Welcome to Alpha', at: AT + 1, author: owner })
        write(db, { id: FIXTURE.secret, conversationId: ROOM, text: 'Alpha board notes', at: AT + 2, author: owner })
      } finally {
        db.close()
      }
    }

    beforeAll(async () => {
      core = await bootCore({ server: true, prepare })
    }, 30_000)

    // The SQLite core through its ports, as the server's pages call it: Ana's two pages are two ports of hers.
    // sendMessage answers before its message is sent: it is waited for until its writer's page gets it. The
    // search holds back a search right after another ('busy'): it is tried again a moment later.
    const sqliteSide = (ids: Record<Who, string>): Side => {
      const ports = Object.fromEntries(PAGES.map((p) => [p, core.connect(p === 'owner' ? undefined : ids[personOf(p)])])) as Record<Page, Client>
      const first: Record<Who, Page> = { owner: 'owner', ana: 'ana 1', tito: 'tito' }
      const sent = async (who: Who, text: string): Promise<void> => {
        const got = (): boolean => ports[first[who]].events.some((e) => e.type === 'message' && e.message.text === text)
        for (const end = performance.now() + 5_000; !got(); await new Promise((r) => setTimeout(r, 5))) if (performance.now() > end) throw new Error(`the message "${text}" was never sent`)
      }
      return {
        ids,
        call: async (who, method, params) => {
          for (let tries = 0; ; tries++) {
            try {
              const out = await ports[first[who]].call(method, params)
              if (method === 'sendMessage') await sent(who, (params as { text: string }).text.trim())
              return out
            } catch (error) {
              if ((error as Error).message !== 'busy' || tries > 40) throw error
              await new Promise((r) => setTimeout(r, 100))
            }
          }
        },
        // The core keeps one open conversation per person, as the main process tells it.
        view: async (p, conversationId) => core.tell({ type: 'viewing', person: ids[personOf(p)], conversationId }),
        events: (p) => ports[p].events,
        opening: (who) => ports[first[who]].call<Opening>('snapshot')
      }
    }

    it('stops the channel for the person taken out on every page, before and after reconnecting, as SQLite does, while the others go on', async () => {
      const sqliteOwner = core.connect()
      const ownerId = (await sqliteOwner.call<{ you: string }>('snapshot')).you
      const joinSqlite = async (name: string): Promise<string> => {
        const { code } = await sqliteOwner.call<{ code: string }>('createInvite', { role: 'member' })
        return (await core.ask<{ data: { person: Person } }>({ type: 'join', code, name, lang: 'en' }, 'join-result')).data.person.id
      }
      const sqliteIds: Record<Who, string> = { owner: ownerId, ana: await joinSqlite('Ana Alves'), tito: await joinSqlite('Tito Torres') }
      const sqlite = await scenario(sqliteSide(sqliteIds), async () => sqliteSide(sqliteIds))

      // PostgreSQL: Ana and Tito join with invites and sign in with their keys; then PostgreSQL restarts and
      // everyone signs in again on new connections, through a new server.
      const first = await server(alpha)
      const ana = await joinAs(first.people, 'Ana Alves')
      const tito = await joinAs(first.people, 'Tito Torres')
      const pgIds: Record<Who, string> = { owner: FIXTURE.owner, ana: ana.id, tito: tito.id }
      const keys: Record<Exclude<Who, 'owner'>, string> = { ana: ana.key, tito: tito.key }
      const postgresSide = async (s: Awaited<ReturnType<typeof server>>): Promise<Side> => {
        const owner = s.ownerPage()
        const pages = { owner, 'ana 1': await s.page(keys.ana), 'ana 2': await s.page(keys.ana), tito: await s.page(keys.tito) }
        const callers: Record<Who, (method: string, params: unknown) => Promise<unknown>> = { owner: owner.call, ana: pages['ana 1'].call, tito: pages.tito.call }
        return {
          ids: pgIds,
          call: (who, method, params) => callers[who](method, params),
          view: async (p, conversationId) => {
            await s.sessions.viewing(pages[p].session, conversationId)
            await s.chat.idle()
          },
          events: (p) => pages[p].events,
          opening: (who) => callers[who]('snapshot', {}) as Promise<Opening>
        }
      }
      const postgres = await scenario(await postgresSide(first), async () => {
        pools.splice(pools.indexOf(first.pool), 1)
        await first.pool.end()
        await stopServer(alpha)
        await startServer(alpha)
        return postgresSide(await server(alpha))
      })

      // What the scenario must show, on both.
      const steps = sqlite['steps'] as Record<string, unknown>
      for (const label of ['in: ana', 'in: tito', 'still in: tito']) {
        expect((steps[`${label} pages back`] as { messages: string[] }).messages).toEqual(expect.arrayContaining(['owner: the launch plan', 'ana (reply): ana likes the launch', 'tito: tito sets the launch date']))
        expect(steps[`${label} reads the thread`]).toEqual(expect.arrayContaining(['owner: the launch plan', 'ana (reply): ana likes the launch']))
        expect(steps[`${label} searches the channel`]).toEqual(expect.arrayContaining([expect.stringMatching(/^room #alpha-board Tito Torres: tito sets the launch date/)]))
        expect(steps[`${label} searches`]).toEqual(expect.arrayContaining([expect.stringMatching(/^general .*launch party for everyone/), expect.stringMatching(/^room .*the launch plan/)]))
        expect(steps[`${label} marks it read`]).toBe('ok')
      }
      expect(steps['still in: tito pages back']).toMatchObject({ messages: expect.arrayContaining(['owner: launch moved, ana is out', 'tito (reply): tito confirms the launch']) })
      for (const label of ['out', 'reconnected']) {
        for (const call of ['pages back', 'pages back to the thread', 'reads the thread', 'writes', 'replies in the thread', 'marks it read', 'adds herself back']) expect(steps[`${label}: ana ${call}`]).toEqual(expect.stringMatching(/^refused: /))
        // Searching finds only the open channel's message: nothing of the closed one, not even a count of it.
        expect(steps[`${label}: ana searches`]).toEqual(['general #alpha-general the owner: launch party for everyone'])
        expect(steps[`${label}: ana searches the channel`]).toEqual([])
        expect((steps[`${label}: ana pages back in general`] as { messages: string[] }).messages).toContain('owner: launch party for everyone')
      }
      const heard = sqlite['heard'] as Record<Page, string[]>
      for (const p of ['ana 1', 'ana 2'] as const) {
        expect(heard[p].at(-1)).toBe('removed')
        expect(heard[p].join('\n')).not.toMatch(/ana is out|tito confirms/)
      }
      expect(heard.tito).toEqual(expect.arrayContaining(['message owner: launch moved, ana is out', 'message tito (reply): tito confirms the launch']))
      for (const openings of [sqlite['openings'], sqlite['reopened']] as Record<Who, { room: unknown; general: string[] }>[]) {
        expect(openings.ana.room).toEqual({ shown: false, mentioned: false })
        expect(openings.ana.general).toContain('owner: launch party for everyone')
        expect(openings.tito.room).toMatchObject({ people: ['owner', 'tito'] })
      }

      expect(postgres).toEqual(sqlite)
    }, 240_000)
  })


  describe('on PostgreSQL alone', () => {
    const NOT_HERS = /That conversation belongs to someone else/
    // A closed channel only the owner is in, made from outside the application; two members join with invites
    // and the owner lets them in through the chat.
    const fixture = async (s: Awaited<ReturnType<typeof server>>, label: string) => {
      const room = `conversation-${label}`
      const admin = adminOf(alpha)
      await admin.query(`INSERT INTO conversations (id, kind, name, closed, created_by, created_at) VALUES ($1, 'channel', $1, true, $2, $3)`, [room, FIXTURE.owner, Date.now()])
      await admin.query('INSERT INTO conversation_people (conversation_id, person_id, joined_at) VALUES ($1, $2, $3)', [room, FIXTURE.owner, Date.now()])
      const member = await joinAs(s.people, `Mara ${label}`)
      const other = await joinAs(s.people, `Otto ${label}`)
      const owner = s.ownerPage()
      await owner.call('setChannelPeople', { id: room, people: [member.id, other.id] })
      return { room, member, other, owner }
    }
    const idOf = async (room: string, text: string): Promise<string> => (await adminOf(alpha).query<{ id: string }>('SELECT id FROM messages WHERE conversation_id = $1 AND text = $2', [room, text])).rows[0]!.id
    // A page's events about a conversation, in order: a message by its text, anything else by its type.
    const about = (events: CoreEvent[], room: string): string[] => events.filter((e) => JSON.stringify(e).includes(room)).map((e) => (e.type === 'message' ? `message ${e.message.text}` : e.type))

    it('delivers what was queued before someone was taken out only to the pages they had open, then nothing more, however slow the listener', async () => {
      const s = await server(alpha)
      const { room, member, other, owner } = await fixture(s, 'queue')
      const one = await s.page(member.key)
      const two = await s.page(member.key)
      const otto = await s.page(other.key)
      await one.view(room)
      const was = [one, two, otto, owner].map((p) => p.events.length)
      const since = (p: typeof one, i: number): CoreEvent[] => p.events.slice(was[i])
      // The listener is held: every batch from here waits for it.
      let release!: () => void
      const reached = new Promise<void>((r) => (s.held.reached = r))
      s.held.until = new Promise<void>((r) => (release = r))
      try {
        await owner.say('sendMessage', { conversationId: room, text: 'before she leaves' })
        await reached
        await owner.say('setChannelPeople', { id: room, people: [other.id] })
        // Signed in again once she is out, while what was queued for her before still waits.
        const three = await s.page(member.key)
        await owner.say('sendMessage', { conversationId: room, text: 'after she left' })
        await otto.say('sendMessage', { conversationId: room, text: 'otto answers', threadId: await idOf(room, 'before she leaves') })
        // Committed, not delivered: no page heard anything yet, and nothing that came after counts for her.
        expect([since(one, 0), since(two, 1), three.events, since(otto, 2), since(owner, 3)]).toEqual([[], [], [], [], []])
        expect(await count(alpha, 'SELECT 1 FROM unread WHERE person_id = $1', [member.id])).toBe(0)
        expect(await count(alpha, 'SELECT 1 FROM unread u JOIN messages m ON m.id = u.message_id WHERE u.person_id = $1 AND m.conversation_id = $2', [other.id, room])).toBe(2)
        release()
        s.held.until = undefined
        await s.chat.idle()

        // Her open pages got what was said while she was in, then the removal; the page opened later, nothing.
        for (const [i, p] of [one, two].entries()) expect(about(since(p, i), room)).toEqual(['message before she leaves', 'conversation', 'conversation_removed'])
        expect(three.events).toEqual([])
        expect(JSON.stringify([one.events, two.events, three.events])).not.toMatch(/after she left|otto answers/)
        // Otto got everything, in order, and the channel with its people now.
        expect(about(since(otto, 2), room).filter((e) => e.startsWith('message'))).toEqual(['message before she leaves', 'message after she left', 'message otto answers'])
        const people = otto.events.flatMap((e) => (e.type === 'conversation' && e.conversation.id === room ? [(e.conversation.people ?? []).map((q) => q.id).sort()] : []))
        expect(people.at(-1)).toEqual([FIXTURE.owner, other.id].sort())

        // Everything about the channel is refused on each of her pages, connected before or after; Otto goes on.
        const root = await idOf(room, 'before she leaves')
        for (const p of [one, two, three]) {
          await expect(p.call('olderMessages', { conversationId: room, before: LATER })).rejects.toThrow(NOT_HERS)
          await expect(p.call('threadMessages', { rootId: root })).rejects.toThrow(NOT_HERS)
          expect(await p.call('searchMessages', { q: 'she', conversationId: room })).toEqual([])
          expect(await p.call('searchMessages', { q: 'otto answers' })).toEqual([])
          await expect(p.call('sendMessage', { conversationId: room, text: 'hello?' })).rejects.toThrow(NOT_HERS)
          await expect(p.call('sendMessage', { conversationId: room, text: 'hello?', threadId: root })).rejects.toThrow(NOT_HERS)
          await expect(p.call('markRead', { conversationId: room })).rejects.toThrow(NOT_HERS)
          const opening = JSON.stringify(await p.call('snapshot', {}))
          expect(opening).not.toContain(room)
          expect(opening).not.toMatch(/before she leaves|after she left|otto answers/)
        }
        expect(((await otto.call('olderMessages', { conversationId: room, before: LATER })) as { messages: Message[] }).messages.map((m) => m.text)).toEqual(['before she leaves', 'after she left', 'otto answers'])
        expect(((await otto.call('threadMessages', { rootId: root })) as Message[]).map((m) => m.text)).toEqual(['before she leaves', 'otto answers'])
        expect(((await otto.call('searchMessages', { q: 'SHE' })) as MessageHit[]).map((h) => h.snippet)).toEqual(['after she left', 'before she leaves'])
        await otto.call('sendMessage', { conversationId: room, text: 'otto still writes' })
        expect(await count(alpha, 'SELECT 1 FROM messages WHERE conversation_id = $1', [room])).toBe(4)
        expect(JSON.stringify([one.events, two.events, three.events])).not.toContain('otto still writes')
      } finally {
        release()
        s.held.until = undefined
      }
    }, 90_000)

    it('changes nothing and tells no one when taking someone out fails', async () => {
      const s = await server(alpha)
      const { room, member, other, owner } = await fixture(s, 'rollback')
      const mara = await s.page(member.key)
      const otto = await s.page(other.key)
      await mara.view(room)
      const before = [mara.events.length, otto.events.length, owner.events.length]
      await adminOf(alpha).query(`
        CREATE FUNCTION public.proof_fail_leave() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure while taking out'; END $$;
        CREATE TRIGGER proof_fail_leave BEFORE DELETE ON conversation_people FOR EACH ROW EXECUTE FUNCTION public.proof_fail_leave();
      `)
      try {
        await expect(owner.call('setChannelPeople', { id: room, people: [other.id] })).rejects.toThrow(/simulated failure/)
      } finally {
        await adminOf(alpha).query('DROP TRIGGER proof_fail_leave ON conversation_people; DROP FUNCTION public.proof_fail_leave()')
      }
      // No event; Mara is still in, with the channel still open on her page: what comes is read already.
      expect([mara.events.length, otto.events.length, owner.events.length]).toEqual(before)
      expect(await count(alpha, 'SELECT 1 FROM conversation_people WHERE conversation_id = $1 AND person_id = $2', [room, member.id])).toBe(1)
      await owner.call('sendMessage', { conversationId: room, text: 'still with us' })
      expect(about(mara.events, room)).toContain('message still with us')
      expect(unreadIn((await mara.call('snapshot', {})) as Opening, room)).toBe(0)
      expect(unreadIn((await otto.call('snapshot', {})) as Opening, room)).toBe(1)
      expect(((await mara.call('olderMessages', { conversationId: room, before: LATER })) as { messages: Message[] }).messages.map((m) => m.text)).toEqual(['still with us'])
      expect(((await mara.call('searchMessages', { q: 'with us' })) as MessageHit[]).map((h) => h.conversationId)).toEqual([room])
    }, 60_000)

    it('lets the person back in with nothing open there, so what is written next is news to them', async () => {
      const s = await server(alpha)
      const { room, member, other, owner } = await fixture(s, 'back')
      const one = await s.page(member.key)
      const two = await s.page(member.key)
      const out = (): Promise<unknown> => owner.call('setChannelPeople', { id: room, people: [other.id] })
      const back = (): Promise<unknown> => owner.call('setChannelPeople', { id: room, people: [other.id, member.id] })
      const unread = async (): Promise<number | undefined> => unreadIn((await one.call('snapshot', {})) as Opening, room)

      // Taken out with the channel open, and let back in at once.
      await one.view(room)
      await out()
      await back()
      await owner.call('sendMessage', { conversationId: room, text: 'welcome back' })
      expect(await unread()).toBe(1)

      // Again, with her other page looking elsewhere and then closing: the first page dropped the channel when
      // she was taken out, so it doesn't come back as the one she looks at.
      await one.view(room)
      expect(await unread()).toBe(0)
      await two.view(FIXTURE.general)
      await out()
      await back()
      await two.close()
      await s.chat.idle()
      await owner.call('sendMessage', { conversationId: room, text: 'welcome back again' })
      expect(await unread()).toBe(1)

      // A page that asks for the channel while she is out has nothing open, and doesn't get it back with her.
      await one.view(room)
      await out()
      const three = await s.page(member.key)
      await three.view(room)
      await one.view(FIXTURE.general)
      await back()
      await one.close()
      await s.chat.idle()
      await owner.call('sendMessage', { conversationId: room, text: 'third time' })
      expect(unreadIn((await three.call('snapshot', {})) as Opening, room)).toBe(1)
    }, 60_000)

    it('drops the channel a page had open at the commit, however late the removal reaches it, and keeps what is opened after coming back', async () => {
      const s = await server(alpha)
      const { room, member, other, owner } = await fixture(s, 'late')
      const one = await s.page(member.key)
      const two = await s.page(member.key)
      await one.view(room)
      await two.view(FIXTURE.general)
      const unread = async (): Promise<number | undefined> => unreadIn((await s.chat.snapshot({ id: member.id })) as Opening, room)
      // The calls below return at their commit; the listener holds every batch meanwhile.
      const hold = async (fn: () => Promise<void>): Promise<void> => {
        let release!: () => void
        s.held.until = new Promise<void>((r) => (release = r))
        try {
          await fn()
        } finally {
          release()
          s.held.until = undefined
        }
        await s.chat.idle()
      }
      // Out and back while the removal waits to be delivered: closing the other page doesn't bring the channel
      // back as the one she looks at.
      await hold(async () => {
        await owner.say('setChannelPeople', { id: room, people: [other.id] })
        await owner.say('setChannelPeople', { id: room, people: [other.id, member.id] })
        await owner.say('sendMessage', { conversationId: room, text: 'after coming back' })
        await s.sessions.close(two.session)
        await owner.say('sendMessage', { conversationId: room, text: 'after the other page closed' })
      })
      expect(await unread()).toBe(2)
      expect(about(one.events, room).slice(-1)).toEqual(['conversation'])

      // Out and back again, and this time she opens it once she is back: the removal that reaches the page late
      // doesn't close what she opened after it.
      const three = await s.page(member.key)
      await three.view(FIXTURE.general)
      await hold(async () => {
        await owner.say('setChannelPeople', { id: room, people: [other.id] })
        await owner.say('setChannelPeople', { id: room, people: [other.id, member.id] })
        await s.sessions.viewing(one.session, room)
        await s.sessions.viewing(three.session, FIXTURE.general)
      })
      await three.close()
      await s.chat.idle()
      await owner.call('sendMessage', { conversationId: room, text: 'while she watches' })
      expect(await unread()).toBe(0)
    }, 60_000)

    it('never takes a page whose opening failed as the conversation its person looks at', async () => {
      const s = await server(alpha)
      const { room, member, owner } = await fixture(s, 'failed')
      const one = await s.page(member.key)
      const two = await s.page(member.key)
      await one.view(FIXTURE.general)
      await adminOf(alpha).query(`
        CREATE FUNCTION public.proof_fail_open() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure while opening'; END $$;
        CREATE TRIGGER proof_fail_open BEFORE INSERT OR UPDATE ON read_state FOR EACH ROW WHEN (NEW.conversation_id = '${room}') EXECUTE FUNCTION public.proof_fail_open();
      `)
      try {
        await expect(one.view(room)).rejects.toThrow(/simulated failure/)
      } finally {
        await adminOf(alpha).query('DROP TRIGGER proof_fail_open ON read_state; DROP FUNCTION public.proof_fail_open()')
      }
      await two.view(FIXTURE.general)
      await two.close()
      await s.chat.idle()
      // The first page keeps what it last opened: the channel's messages are news.
      await owner.call('sendMessage', { conversationId: room, text: 'unseen' })
      expect(unreadIn((await one.call('snapshot', {})) as Opening, room)).toBe(1)
    }, 60_000)

    it('pages back without splitting or repeating the messages of one millisecond', async () => {
      const s = await server(alpha)
      const { room, member, owner } = await fixture(s, 'ties')
      const mara = await s.page(member.key)
      // After the history limit (the first invite), which a member reads from.
      const t = Date.now() + 60_000
      // Three older ones, ten at the same instant, and 95 newer: the page's 100th message is in the tie.
      const at = [t - 3, t - 2, t - 1, ...Array.from({ length: 10 }, () => t), ...Array.from({ length: 95 }, (_, i) => t + 1 + i)]
      for (const [i, when] of at.entries()) await answerRpc(s.chat, { id: FIXTURE.owner }, 'sendMessage', { conversationId: room, text: `m${i}` }, when)
      await s.chat.idle()
      void owner
      const first = (await mara.call('olderMessages', { conversationId: room, before: LATER })) as { messages: Message[]; since: number }
      expect(first.messages.filter((m) => m.at === t).map((m) => m.text)).toEqual(Array.from({ length: 10 }, (_, i) => `m${i + 3}`))
      expect(first.since).toBe(t)
      const second = (await mara.call('olderMessages', { conversationId: room, before: first.since })) as { messages: Message[]; since: number }
      expect(second).toMatchObject({ since: 0 })
      const texts = [...second.messages, ...first.messages].map((m) => m.text)
      expect(texts).toEqual(at.map((_, i) => `m${i}`))
    }, 120_000)

    it('keeps another installation with the same ids apart, and the open channel available', async () => {
      const sa = await server(alpha)
      const sb = await server(beta)
      // The same member id in both installations, signed in with a key of each.
      const keys = { alpha: newKey(), beta: newKey() }
      for (const [i, key] of [[alpha, keys.alpha], [beta, keys.beta]] as const) await adminOf(i).query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), FIXTURE.member, 'proof', Date.now()])
      expect(await sa.signins.person(keys.beta)).toBeUndefined()
      expect(await sb.signins.person(keys.alpha)).toBeUndefined()
      const ma = await sa.page(keys.alpha)
      const mb = await sb.page(keys.beta)
      expect([ma.person.id, mb.person.id]).toEqual([FIXTURE.member, FIXTURE.member])
      const oa = sa.ownerPage()
      const ob = sb.ownerPage()
      for (const o of [oa, ob]) await o.call('setChannelPeople', { id: FIXTURE.closed, people: [FIXTURE.member] })
      await ma.view(FIXTURE.closed)
      await mb.view(FIXTURE.closed)
      const heard = [ma.events.length, mb.events.length]

      // Only alpha takes the member out; both owners write after it.
      await oa.call('setChannelPeople', { id: FIXTURE.closed, people: [] })
      await oa.call('sendMessage', { conversationId: FIXTURE.closed, text: 'alpha board after the member left' })
      await ob.call('sendMessage', { conversationId: FIXTURE.closed, text: 'beta board as before' })
      await oa.call('sendMessage', { conversationId: FIXTURE.general, text: 'alpha general news' })

      // Alpha: the closed channel is refused, the open one isn't.
      await expect(ma.call('olderMessages', { conversationId: FIXTURE.closed, before: LATER })).rejects.toThrow(NOT_HERS)
      await expect(ma.call('threadMessages', { rootId: FIXTURE.secret })).rejects.toThrow(NOT_HERS)
      await expect(ma.call('sendMessage', { conversationId: FIXTURE.closed, text: 'mine?' })).rejects.toThrow(NOT_HERS)
      expect(await ma.call('searchMessages', { q: 'board' })).toEqual([])
      expect(((await ma.call('olderMessages', { conversationId: FIXTURE.general, before: LATER })) as { messages: Message[] }).messages.map((m) => m.text)).toContain('alpha general news')
      expect(((await ma.call('searchMessages', { q: 'news' })) as MessageHit[]).map((h) => [h.conversationId, h.snippet])).toEqual([[FIXTURE.general, 'alpha general news']])
      const alphaOpening = (await ma.call('snapshot', {})) as Opening
      expect(alphaOpening.conversations.map((c) => c.id)).not.toContain(FIXTURE.closed)
      // Search for the private room and its messages, even inside boardReplies.
      expect(alphaOpening.boardReplies.some((reply) => reply.conversationId === FIXTURE.closed)).toBe(false)
      expect(JSON.stringify(alphaOpening)).not.toMatch(/\bboard\b/i)

      // Beta: the member reads and writes there as before, and sees nothing of alpha.
      const betaPage = (await mb.call('olderMessages', { conversationId: FIXTURE.closed, before: LATER })) as { messages: Message[] }
      expect(betaPage.messages.map((m) => m.text)).toEqual(['Beta board notes', 'beta board as before'])
      expect(((await mb.call('threadMessages', { rootId: FIXTURE.secret })) as Message[]).map((m) => m.text)).toEqual(['Beta board notes'])
      // The seeded note is older than the search's window: only what was said now is found.
      expect(((await mb.call('searchMessages', { q: 'board' })) as MessageHit[]).map((h) => [h.conversationId, h.snippet])).toEqual([[FIXTURE.closed, 'beta board as before']])
      await mb.call('sendMessage', { conversationId: FIXTURE.closed, text: 'beta member answers' })
      expect(JSON.stringify(await mb.call('snapshot', {}))).not.toMatch(/alpha/i)

      // Events: alpha's member heard the removal and nothing after it; beta's heard beta only.
      expect(about(ma.events.slice(heard[0]), FIXTURE.closed)).toEqual(['conversation_removed'])
      expect(JSON.stringify(ma.events)).not.toMatch(/after the member left|beta/i)
      expect(about(mb.events.slice(heard[1]), FIXTURE.closed).filter((e) => e.startsWith('message'))).toEqual(['message beta board as before', 'message beta member answers'])
      expect(JSON.stringify(mb.events)).not.toMatch(/alpha/i)

      // A page handle of one installation opens, changes and closes nothing in the other.
      await expect(sa.sessions.viewing(mb.session, FIXTURE.closed)).rejects.toThrow(/no longer connected/)
      await sa.sessions.close(mb.session)
      await sb.sessions.close(ma.session)
      await ob.call('sendMessage', { conversationId: FIXTURE.closed, text: 'beta still reaches its page' })
      expect(about(mb.events, FIXTURE.closed)).toContain('message beta still reaches its page')
      await oa.call('sendMessage', { conversationId: FIXTURE.general, text: 'alpha still reaches its page' })
      expect(about(ma.events, FIXTURE.general)).toContain('message alpha still reaches its page')
    }, 90_000)

    describe("when a page closes while another of the person's pages switches conversation", () => {
      // One pool for these cases and a server of its own for each: Mara's pages, the closed channel she is in,
      // an open channel and one whose opening fails in the database.
      const OPEN = 'conversation-switch-open'
      const FAILS = 'conversation-switch-fails'
      let pool: Pool
      let room = ''
      let mara: { id: string; key: string }
      beforeAll(async () => {
        pool = await startInstallation(alpha)
        pools.push(pool)
        ;({ room, member: mara } = await fixture(await server(alpha, pool), 'switch'))
        const admin = adminOf(alpha)
        for (const id of [OPEN, FAILS]) await admin.query(`INSERT INTO conversations (id, kind, name, created_by, created_at) VALUES ($1, 'channel', $1, $2, $3)`, [id, FIXTURE.owner, Date.now()])
        await admin.query(`
          CREATE FUNCTION public.proof_fail_switch() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'simulated failure while switching'; END $$;
          CREATE TRIGGER proof_fail_switch BEFORE INSERT OR UPDATE ON read_state FOR EACH ROW WHEN (NEW.conversation_id = '${FAILS}') EXECUTE FUNCTION public.proof_fail_switch();
        `)
      }, 60_000)
      afterAll(async () => {
        await adminOf(alpha).query('DROP TRIGGER IF EXISTS proof_fail_switch ON read_state; DROP FUNCTION IF EXISTS public.proof_fail_switch()')
      })

      // A new server with `n` pages of Mara's and everything read. `sendAll` writes once in the open channel,
      // the closed one and the other open one, and answers Mara's unread counts there: 0 where she is looking.
      const start = async (n: number, db: Pool = pool) => {
        const s = await server(alpha, db)
        const pages: ChatSession[] = []
        for (let i = 0; i < n; i++) pages.push((await s.page(mara.key)).session)
        const where = [FIXTURE.general, room, OPEN]
        for (const conversationId of where) await s.chat.markRead({ id: mara.id }, { conversationId })
        await s.chat.idle()
        const owner = s.ownerPage()
        const unread = async (): Promise<(number | undefined)[]> => {
          await s.chat.idle()
          const opening = await s.chat.snapshot({ id: mara.id })
          return where.map((id) => unreadIn(opening, id))
        }
        return {
          pages,
          owner,
          view: (page: ChatSession, id: string | null): Promise<void> => s.sessions.viewing(page, id),
          close: (page: ChatSession): Promise<void> => s.sessions.close(page),
          fails: (p: Promise<void>): Promise<void> => expect(p).rejects.toThrow(/simulated failure while switching/),
          unread,
          sendAll: async (): Promise<(number | undefined)[]> => {
            for (const conversationId of where) await owner.call('sendMessage', { conversationId, text: 'one more' })
            return unread()
          }
        }
      }

      it('leaves the new conversation open when the other page closes during the switch', async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, OPEN)
        await Promise.all([t.view(a, room), t.close(b)])
        expect(await t.sendAll()).toEqual([1, 0, 1])
      }, 30_000)

      it('never opens the conversation the switching page leaves, so what is unread there stays unread', async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, OPEN)
        await t.owner.call('sendMessage', { conversationId: FIXTURE.general, text: 'before the switch' })
        expect(await t.unread()).toEqual([1, 0, 0])
        await Promise.all([t.view(a, room), t.close(b)])
        expect(await t.unread()).toEqual([1, 0, 0])
      }, 30_000)

      it('leaves nothing open when the switch is refused', async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, OPEN)
        await t.owner.call('setChannelPeople', { id: room, people: [] })
        try {
          await Promise.all([t.view(a, room), t.close(b)])
        } finally {
          await t.owner.call('setChannelPeople', { id: room, people: [mara.id] })
        }
        expect(await t.sendAll()).toEqual([1, 1, 1])
      }, 30_000)

      it('leaves nothing open when she is taken out during the switch', async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, OPEN)
        try {
          await Promise.all([t.view(a, room), t.owner.say('setChannelPeople', { id: room, people: [] }), t.close(b)])
        } finally {
          await t.owner.call('setChannelPeople', { id: room, people: [mara.id] })
        }
        expect(await t.sendAll()).toEqual([1, 1, 1])
      }, 30_000)

      it('keeps the other page when the switching page itself closes, and nothing when both close', async () => {
        const one = await start(2)
        const [a, b] = one.pages as [ChatSession, ChatSession]
        await one.view(a, FIXTURE.general)
        await one.view(b, OPEN)
        await Promise.all([one.view(a, room), one.close(a)])
        expect(await one.sendAll()).toEqual([1, 1, 0])

        const two = await start(2)
        const [c, d] = two.pages as [ChatSession, ChatSession]
        await two.view(c, FIXTURE.general)
        await two.view(d, OPEN)
        await Promise.all([two.view(c, room), two.close(d), two.close(c)])
        expect(await two.sendAll()).toEqual([1, 1, 1])
      }, 30_000)

      it("lets a page's later word win over a close and a switch said before it", async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, OPEN)
        await Promise.all([t.view(a, room), t.close(b), t.view(a, OPEN)])
        expect(await t.sendAll()).toEqual([1, 1, 0])
      }, 30_000)

      it('keeps what the page had when the switch fails, and a failure never makes a page the latest', async () => {
        const one = await start(2)
        const [a, b] = one.pages as [ChatSession, ChatSession]
        await one.view(a, FIXTURE.general)
        await one.view(b, OPEN)
        await Promise.all([one.fails(one.view(a, FAILS)), one.close(b)])
        expect(await one.sendAll()).toEqual([0, 1, 1])

        // A third page closes after the first one's switch failed: the second page spoke last.
        const two = await start(3)
        const [c, d, e] = two.pages as [ChatSession, ChatSession, ChatSession]
        await two.view(e, room)
        await two.view(c, FIXTURE.general)
        await two.view(d, OPEN)
        await two.fails(two.view(c, FAILS))
        await two.close(e)
        expect(await two.sendAll()).toEqual([1, 1, 0])
      }, 30_000)

      it.each([OPEN, FIXTURE.general])('keeps watching the remaining page after a failed restore from %s', async (other) => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, OPEN)
        await t.view(b, other)
        await t.owner.call('sendMessage', { conversationId: OPEN, text: 'before the close' })
        const before = other === OPEN ? 0 : 1
        expect(await t.unread()).toEqual([0, 0, before])

        // Fail the read after it deleted the old unread rows. The next send is already in the queue.
        const admin = adminOf(alpha)
        await admin.query(`CREATE TRIGGER proof_fail_restore BEFORE INSERT OR UPDATE ON read_state FOR EACH ROW WHEN (NEW.conversation_id = '${OPEN}') EXECUTE FUNCTION public.proof_fail_switch()`)
        try {
          await Promise.all([t.fails(t.close(b)), t.owner.say('sendMessage', { conversationId: OPEN, text: 'after the close' })])
        } finally {
          await admin.query('DROP TRIGGER proof_fail_restore ON read_state')
        }
        expect(await t.unread()).toEqual([0, 0, before])
        await t.close(b)
        expect(await t.sendAll()).toEqual([1, 1, before])
        await t.close(a)
        expect(await t.sendAll()).toEqual([2, 2, before + 1])
      }, 30_000)

      // `fn` starts while the conversation's row is locked, so any opening of it waits in the database until
      // `meanwhile` is done.
      const locked = async <T,>(id: string, fn: () => Promise<T>, meanwhile: () => Promise<unknown> = async () => undefined): Promise<T> => {
        const lock = await adminOf(alpha).connect()
        let started: Promise<T> | undefined
        try {
          await lock.query('BEGIN')
          await lock.query('SELECT 1 FROM conversations WHERE id = $1 FOR UPDATE', [id])
          started = fn()
          started.catch(() => undefined)
          await meanwhile()
        } finally {
          await lock.query('COMMIT')
          lock.release()
        }
        return started
      }

      it("stops counting the closed page's conversation as read at once, while the other page still waits to switch", async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, OPEN)
        await locked(room, () => Promise.all([t.view(a, room), t.close(b)]), () => t.owner.say('sendMessage', { conversationId: OPEN, text: 'while the page closes' }))
        expect(await t.unread()).toEqual([0, 0, 1])
      }, 30_000)

      it('reads what is written behind the switch in the conversation switched to', async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, OPEN)
        await locked(room, () => Promise.all([t.view(a, room), t.close(b), t.owner.say('sendMessage', { conversationId: room, text: 'behind the switch' })]))
        expect(await t.unread()).toEqual([0, 0, 0])
      }, 30_000)

      it('keeps a message unread when both pages close behind the send', async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, room)
        await t.view(b, OPEN)
        // Closing B queues a return to A behind the send. A also closes before the send can finish.
        await locked(room, () => Promise.all([t.owner.say('sendMessage', { conversationId: room, text: 'as both pages close' }), t.close(b), t.close(a)]))
        expect(await t.unread()).toEqual([0, 1, 0])
      }, 30_000)

      it('remembers an earlier page that finishes opening after a newer page', async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await locked(room, () => t.view(a, room), () => t.view(b, OPEN))
        await t.close(b)
        expect(await t.sendAll()).toEqual([1, 0, 1])
      }, 30_000)

      it('keeps unread messages when the same page clears its selection before access', async () => {
        const t = await start(1)
        const [a] = t.pages as [ChatSession]
        await t.owner.call('sendMessage', { conversationId: room, text: 'before the selection' })
        await locked(room, () => t.view(a, room), () => t.view(a, null))
        expect(await t.unread()).toEqual([0, 1, 0])
      }, 30_000)

      it('cancels a pending restore when a third page takes over', async () => {
        const t = await start(3)
        const [a, b, c] = t.pages as [ChatSession, ChatSession, ChatSession]
        await t.view(a, room)
        await t.view(b, OPEN)
        await t.owner.call('sendMessage', { conversationId: room, text: 'before the restore' })
        await locked(room, () => t.close(b), () => t.view(c, FIXTURE.general))
        expect(await t.unread()).toEqual([0, 1, 0])
        expect(await t.sendAll()).toEqual([0, 2, 1])
      }, 30_000)

      it.each(['open', 'restore'])('does not clear unread messages when the page closes while waiting to %s the channel', async (action) => {
        // The pool tells once an opening of the open channel asked for its row: from then on it waits for the lock.
        let asked: (() => void) | undefined
        const watched = new Proxy(pool, {
          get(target, key) {
            const value = Reflect.get(target, key, target) as unknown
            if (key !== 'connect') return typeof value === 'function' ? value.bind(target) : value
            return async (...args: unknown[]) => {
              if (args.length) return target.connect(...(args as [never]))
              const client = await target.connect()
              const query = client.query.bind(client) as (...a: unknown[]) => unknown
              return new Proxy(client, {
                get(c, k) {
                  if (k === 'query')
                    return (sql: unknown, values?: unknown[], ...rest: unknown[]) => {
                      const out = query(sql, values, ...rest)
                      if (typeof sql === 'string' && sql.includes('FOR SHARE') && values?.[0] === OPEN) asked?.()
                      return out
                    }
                  const v = Reflect.get(c, k, c) as unknown
                  return typeof v === 'function' ? v.bind(c) : v
                }
              })
            }
          }
        })
        const t = await start(2, watched)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(b, action === 'restore' ? OPEN : FIXTURE.general)
        await t.view(a, FIXTURE.general)
        await t.owner.call('sendMessage', { conversationId: OPEN, text: 'unread before the page opens it' })
        expect(await t.unread()).toEqual([0, 0, 1])
        const waiting = new Promise<void>((r) => (asked = r))
        await locked(OPEN, () => action === 'restore' ? t.close(a) : t.view(b, OPEN), async () => {
          await waiting
          await t.close(b)
        })
        expect(await t.unread()).toEqual([0, 0, 1])
      }, 30_000)

      it('never lets an opening the closed page asked for take effect while the close waits for the other page', async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, FIXTURE.general)
        let opened: Promise<void> | undefined
        await locked(
          room,
          () => {
            const switched = t.view(a, room)
            opened = t.view(b, OPEN)
            return Promise.all([switched, t.close(b)])
          },
          async () => {
            await opened
            await t.owner.say('sendMessage', { conversationId: OPEN, text: 'after the page closed' })
          }
        )
        expect(await t.unread()).toEqual([0, 0, 1])
      }, 30_000)

      it("keeps the remaining page's newer word when a page closes with an older one pending", async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, OPEN)
        await locked(room, () => Promise.all([t.view(a, room), t.view(b, FIXTURE.general), t.close(a)]))
        expect(await t.sendAll()).toEqual([0, 1, 1])
      }, 30_000)

      it('keeps a page cleared while a close waits for its switch, and lets a second close of the same page do nothing', async () => {
        const one = await start(2)
        const [a, b] = one.pages as [ChatSession, ChatSession]
        await one.view(a, FIXTURE.general)
        await one.view(b, OPEN)
        await locked(room, () => Promise.all([one.view(a, room), one.close(b), one.view(a, null)]))
        expect(await one.sendAll()).toEqual([1, 1, 1])

        const two = await start(3)
        const [c, d, e] = two.pages as [ChatSession, ChatSession, ChatSession]
        await two.view(c, FIXTURE.general)
        await two.view(d, OPEN)
        await two.view(e, FIXTURE.general)
        await locked(room, () => Promise.all([two.view(c, room), two.close(d), two.close(e), two.close(d)]))
        expect(await two.sendAll()).toEqual([1, 0, 1])
      }, 30_000)

      it('keeps a successful switch when a later one on the same page fails', async () => {
        const t = await start(2)
        const [a, b] = t.pages as [ChatSession, ChatSession]
        await t.view(a, FIXTURE.general)
        await t.view(b, OPEN)
        await Promise.all([t.view(a, room), t.fails(t.view(a, FAILS)), t.close(b)])
        expect(await t.sendAll()).toEqual([1, 0, 1])
      }, 30_000)
    })

    it('reads back in a fixed number of queries however many conversations there are', async () => {
      // A pool whose connections count the statements run on them, besides opening and closing transactions.
      const pool = await startInstallation(alpha)
      pools.push(pool)
      const statements: string[] = []
      // Only the clients a transaction takes with connect() are counted; everything else is the pool's own.
      const counted = new Proxy(pool, {
        get(target, key) {
          const value = Reflect.get(target, key, target) as unknown
          if (key !== 'connect') return typeof value === 'function' ? value.bind(target) : value
          return async (...args: unknown[]) => {
            if (args.length) return target.connect(...(args as [never]))
            const client = await target.connect()
            const query = client.query.bind(client) as (...a: unknown[]) => unknown
            return new Proxy(client, {
              get(c, k) {
                if (k === 'query')
                  return (sql: unknown, ...rest: unknown[]) => {
                    if (typeof sql === 'string' && !/^(BEGIN|COMMIT|ROLLBACK)/.test(sql)) statements.push(sql)
                    return query(sql, ...rest)
                  }
                const v = Reflect.get(c, k, c) as unknown
                return typeof v === 'function' ? v.bind(c) : v
              }
            })
          }
        }
      })
      const s = await server(alpha, counted)
      const { room, member, other, owner } = await fixture(s, 'measure')
      await owner.call('sendMessage', { conversationId: room, text: 'measured root' })
      const root = await idOf(room, 'measured root')
      await owner.call('sendMessage', { conversationId: room, text: 'measured reply', threadId: root })
      const mara = await s.page(member.key)
      const otto = await s.page(other.key)
      const calls: [string, unknown][] = [
        ['olderMessages', { conversationId: room, before: LATER }],
        ['threadMessages', { rootId: root }],
        ['searchMessages', { q: 'measured' }]
      ]
      const measure = async (page: typeof mara): Promise<Record<string, { queries: number; ms: number }>> => {
        const out: Record<string, { queries: number; ms: number }> = {}
        for (const [method, params] of calls) {
          const times: number[] = []
          let queries = 0
          for (let i = 0; i < 9; i++) {
            statements.length = 0
            const start = performance.now()
            await page.say(method, params).catch(() => undefined)
            times.push(performance.now() - start)
            queries = statements.length
          }
          out[method] = { queries, ms: Math.round(times.sort((a, b) => a - b)[4]! * 10) / 10 }
        }
        return out
      }
      // 200 more closed channels Otto is in, with a message each.
      const more = async (n: number, label: string): Promise<void> => {
        const now = Date.now()
        await adminOf(alpha).query(
          `WITH made AS (INSERT INTO conversations (id, kind, name, closed, created_by, created_at) SELECT $1 || i, 'channel', $1 || i, true, $2, $3 FROM generate_series(1, $4) AS g(i) RETURNING id)
           , joined AS (INSERT INTO conversation_people (conversation_id, person_id, joined_at) SELECT id, unnest(ARRAY[$2, $5]), $3 FROM made RETURNING conversation_id)
           INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) SELECT id || '-m', id, 'person', $2, 'measured filler', $3 FROM made`,
          [`conversation-${label}-`, FIXTURE.owner, now, n, other.id]
        )
      }
      await owner.call('setChannelPeople', { id: room, people: [other.id] })
      const few = { reader: await measure(otto), out: await measure(mara) }
      await more(200, 'measure-more')
      const many = { reader: await measure(otto), out: await measure(mara) }
      for (const who of ['reader', 'out'] as const) for (const [method] of calls) expect(many[who][method]!.queries).toBe(few[who][method]!.queries)
      // Refused before any message is read.
      expect(few.out['olderMessages']!.queries).toBeLessThan(few.reader['olderMessages']!.queries)
      console.info(`[channel revocation] queries and median ms per call, with ${await count(alpha, 'SELECT 1 FROM conversations')} conversations:`, JSON.stringify({ few, many }))
    }, 120_000)
  })
})
