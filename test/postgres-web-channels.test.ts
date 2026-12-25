// Channels and conversations between two people through the web server on PostgreSQL: pages make them over /rpc
// and hear of them on /events, after the commit and only where they read; the database decides who may create and
// write, whatever a page offers; a pair is the same one from both sides at once and its text reaches no one else,
// not the owner or an admin; someone removed is refused; and after a restart everything is where it was. The server
// runs with tsx against real PostgreSQL servers in Docker, so these run only with POSTGRES_PROOF=1. No AI service is
// configured: nothing here reaches OpenAI.
import { type ChildProcess, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashSecret } from '../src/core/people-rules'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { PostgresPeople } from '../src/core/postgres/people'
import { MEMBER_DEFAULTS } from '../src/shared/administration'
import type { CoreEvent, Snapshot, Wire } from '../src/shared/rpc'
import type { Conversation } from '../src/shared/types'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, freePort, loadProof, prepareProof, type ProofInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'
const REPO = join(import.meta.dirname, '..')
const SERVER = join(REPO, 'src', 'server', 'index.ts')

const url = (installation: ProofInstallation, role: 'admin' | 'app'): string => {
  const c = connection(installation, role)
  return `postgres://${c.user}:${c.password}@${c.host}:${c.port}/${c.database}`
}

const waitFor = async (what: string, ok: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  for (const end = Date.now() + ms; !(await ok()); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) throw new Error(`${what} never happened`)
}

interface Started {
  port: number
  output: () => string
  stop: () => Promise<void>
}

async function serve(dir: string, settings: Record<string, string>): Promise<Started> {
  const port = await freePort()
  // Nothing of the machine's own configuration: no TUCANO_*, no AI keys.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUCANO_') && !/OPENAI|GEMINI/.test(name)))
  const child: ChildProcess = spawn('npx', ['-y', 'tsx@4.23.16', SERVER], {
    cwd: REPO,
    env: { ...env, TUCANO_DATA: dir, TUCANO_HOST: '127.0.0.1', TUCANO_PORT: String(port), TUCANO_LOCALE: 'en', ...settings },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  let out = ''
  child.stdout!.on('data', (d: Buffer) => (out += d.toString()))
  child.stderr!.on('data', (d: Buffer) => (out += d.toString()))
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  for (const end = Date.now() + 90_000; !/Tucano server: http/.test(out); await new Promise((r) => setTimeout(r, 100))) {
    if (child.exitCode !== null || Date.now() > end) throw new Error(`The server did not start:\n${out}`)
  }
  return {
    port,
    output: () => out,
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      process.kill(-child.pid!, 'SIGTERM')
      await exited
    }
  }
}

interface Page {
  events: () => CoreEvent[]
  call: <T = unknown>(method: string, params?: unknown) => Promise<T>
  view: (conversationId: string) => Promise<void>
  close: () => void
}

// One page as the bridge drives it: its line, its opening first, then calls answered on the line. `hear` runs
// as each event arrives. A late page waits to ask for its first opening.
async function openPage(server: Started, key: string, hear: (e: CoreEvent) => void = () => undefined, late = false): Promise<Page> {
  const base = `http://127.0.0.1:${server.port}`
  const headers = { cookie: `tucano=${key}`, origin: base }
  const ac = new AbortController()
  const r = await fetch(`${base}/events`, { headers, signal: ac.signal })
  if (r.status !== 200) throw new Error(`/events answered ${r.status}`)
  const wires: Wire[] = []
  let hello = ''
  void (async () => {
    const reader = r.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) return
        buffer += decoder.decode(value, { stream: true })
        for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
          const block = buffer.slice(0, cut)
          buffer = buffer.slice(cut + 2)
          const event = /^event: (.*)$/m.exec(block)?.[1]
          const data = /^data: (.*)$/m.exec(block)?.[1] ?? ''
          if (event === 'hello') hello = data
          else if (!event) {
            const wire = JSON.parse(data) as Wire
            wires.push(wire)
            if ('event' in wire) hear(wire.event)
          }
        }
      }
    } catch {
      // Aborted: the page closed.
    }
  })()
  await waitFor('hello', () => !!hello)
  let seq = 0
  const page: Page = {
    events: () => wires.flatMap((w) => ('event' in w ? [w.event] : [])),
    call: async <T,>(method: string, params?: unknown): Promise<T> => {
      const id = ++seq
      const sent = await fetch(`${base}/rpc?c=${encodeURIComponent(hello)}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ id, method, params }) })
      if (sent.status !== 204) throw new Error(`/rpc answered ${sent.status}`)
      let answer: Wire | undefined
      await waitFor(`the answer to ${method}`, () => !!(answer = wires.find((w) => 'id' in w && w.id === id)), 20_000)
      const a = answer as { result?: unknown; error?: string }
      if (a.error !== undefined) throw new Error(a.error)
      return a.result as T
    },
    view: async (conversationId) => {
      const r = await fetch(`${base}/viewing?c=${encodeURIComponent(hello)}`, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify({ conversationId }) })
      expect(r.status).toBe(204)
    },
    close: () => ac.abort()
  }
  if (!late) await page.call('snapshot', {})
  return page
}

const refused = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => 'ok',
    (e: Error) => e.message
  )

describe.skipIf(!PROOF)('channels and pairs through the web server on PostgreSQL', () => {
  let root = ''
  let registries = ''
  let alpha: ProofInstallation
  let sql: pg.Pool
  let dir = ''
  const running: Started[] = []

  const settings = (): Record<string, string> => ({
    TUCANO_DATABASE_URL: url(alpha, 'app'),
    TUCANO_DATABASE_MIGRATION_URL: url(alpha, 'admin'),
    TUCANO_INSTALLATION_ID: alpha.identity.id,
    TUCANO_INSTALLATION_NAME: alpha.identity.name,
    TUCANO_REVOCATIONS: registries
  })
  const start = async (): Promise<Started> => {
    const s = await serve(dir, settings())
    running.push(s)
    return s
  }
  const keyFor = async (person: string): Promise<string> => {
    const key = `p_${randomBytes(32).toString('base64url')}`
    await sql.query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), person, 'test', Date.now()])
    return key
  }

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-web-channels-')), 'proof')
    mkdirSync(root)
    registries = defaultRevocations(root)
    await prepareProof(root, registries)
    ;[alpha] = loadProof(root) as [ProofInstallation]
    sql = new pg.Pool(connection(alpha, 'admin'))
    sql.on('error', () => undefined)
    dir = mkdtempSync(join(tmpdir(), 'pg-web-channels-data-'))
    writeFileSync(join(dir, 'server.key'), alpha.secrets.serverKey, { mode: 0o600 })
  }, 300_000)

  afterAll(async () => {
    for (const s of running) await s.stop()
    await sql?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(registries)
  }, 120_000)

  it('makes channels and pairs over /rpc, tells only who reads them after the commit, and checks permissions in the database', async () => {
    // Two more people, one of them an admin, through the installation's own rules.
    const admin = new PostgresAdministration(sql)
    const people = new PostgresPeople(sql)
    const join_ = async (name: string): Promise<string> => {
      const out = await people.join((await admin.createInvite(FIXTURE.owner, { role: 'member' })).code, name)
      if ('error' in out) throw new Error(out.error)
      return out.person.id
    }
    const rita = await join_('Rita Ficticia')
    const sam = await join_('Sam Ficticio')
    await admin.setBaseRole(FIXTURE.owner, sam, 'admin')
    const keys = { owner: await keyFor(FIXTURE.owner), member: await keyFor(FIXTURE.member), rita: await keyFor(rita), sam: await keyFor(sam) }

    let server = await start()
    // A page hears of a conversation only after its creation or deletion commits.
    const early: string[] = []
    const check = (e: CoreEvent): void => {
      if (e.type === 'conversation') void sql.query('SELECT 1 FROM conversations WHERE id = $1', [e.conversation.id]).then((r) => r.rowCount || early.push(e.conversation.id))
      if (e.type === 'conversation_removed') void sql.query('SELECT 1 FROM conversations WHERE id = $1', [e.id]).then((r) => r.rowCount && early.push(e.id))
    }
    const pages = { owner: await openPage(server, keys.owner, check), member: await openPage(server, keys.member, check), rita: await openPage(server, keys.rita, check), sam: await openPage(server, keys.sam, check) }
    const snap = await pages.member.call<Snapshot>('snapshot', {})
    expect(snap.postgres?.methods).toEqual(expect.arrayContaining(['createChannel', 'openPair', 'renameChannel', 'deleteConversation']))
    expect(snap.postgres?.methods).toEqual(expect.arrayContaining(['setTopic', 'setThreads']))

    const heardOf = (p: Page, id: string): boolean => p.events().some((e) => e.type === 'conversation' && e.conversation.id === id)
    const heardText = (p: Page, text: string): boolean => p.events().some((e) => e.type === 'message' && e.message.text === text)
    // A note in the general channel everyone reads: once each page heard it, what came before has had its turn.
    let beat = 0
    const settled = async (): Promise<void> => {
      const text = `marca ${++beat}`
      await pages.owner.call('sendMessage', { conversationId: FIXTURE.general, text })
      for (const p of Object.values(pages)) await waitFor(text, () => heardText(p, text))
      await new Promise((r) => setTimeout(r, 150))
    }

    // An open channel: everyone hears of it.
    const open = await pages.member.call<string>('createChannel', { name: 'Feira de Dezembro', topic: '  Programa  ' })
    for (const p of Object.values(pages)) await waitFor('the open channel', () => heardOf(p, open))
    expect((await pages.owner.call<Snapshot>('snapshot', {})).conversations.find((c) => c.id === open)).toMatchObject({ kind: 'channel', name: 'feira-de-dezembro', topic: 'Programa' })

    // A closed one: the member and Rita; not the owner, not the admin.
    const closed = await pages.member.call<string>('createChannel', { name: 'projeto-x', people: [rita] })
    await waitFor('the closed channel', () => heardOf(pages.member, closed) && heardOf(pages.rita, closed))
    await pages.rita.call('sendMessage', { conversationId: closed, text: 'Orcamento do projeto x' })
    await waitFor('the note in the closed channel', () => heardText(pages.member, 'Orcamento do projeto x'))
    await settled()
    for (const who of ['owner', 'sam'] as const) {
      const p = pages[who]
      expect(heardOf(p, closed), who).toBe(false)
      expect(heardText(p, 'Orcamento do projeto x'), who).toBe(false)
      const s = await p.call<Snapshot>('snapshot', {})
      expect(JSON.stringify(s), who).not.toMatch(/projeto-x|Orcamento/)
      expect(await p.call('searchMessages', { q: 'Orcamento' }), who).toEqual([])
      expect(await refused(p.call('sendMessage', { conversationId: closed, text: 'entrando' })), who).not.toBe('ok')
    }
    // A #name the member reads: refused, in words a page may show. One she doesn't: numbered, without a word.
    expect(await refused(pages.rita.call('createChannel', { name: 'projeto-x' }))).toBe("There's already a #projeto-x channel.")
    const other = await pages.owner.call<string>('createChannel', { name: 'projeto-x' })
    expect((await pages.owner.call<Snapshot>('snapshot', {})).conversations.find((c) => c.id === other)?.name).toBe('projeto-x-2')
    expect(await refused(pages.owner.call('createChannel', { name: 5 }))).toMatch(/name/)
    // Renamed over /rpc by its maker: its people hear the new name, no one else hears anything; the owner and the
    // admin outside it are refused as if it weren't there, and Rita, who reads it, as someone who didn't make it.
    await pages.member.call('renameChannel', { id: closed, name: 'Projeto X Fase 2', topic: '  Fase 2  ', threads: true })
    const current = async () => (await pages.member.call<Snapshot>('snapshot', {})).conversations.find((c) => c.id === closed)
    expect(await current()).toMatchObject({ topic: 'Fase 2', name: 'projeto-x-fase-2', threads: true })
    expect(await refused(pages.member.call('renameChannel', { id: closed, name: 'feira-de-dezembro', topic: 'Invalid', threads: false }))).not.toBe('ok')
    expect(await current()).toMatchObject({ topic: 'Fase 2', name: 'projeto-x-fase-2', threads: true })
    const change = { conversationId: closed, on: false }
    expect(await refused(pages.owner.call('setThreads', change))).toBe("That channel isn't available to you.")
    expect(await refused(pages.rita.call('setThreads', change))).toMatch(/^Only whoever created/)
    expect(await refused(pages.member.call('setThreads', { ...change, on: 'true' }))).not.toBe('ok')
    await pages.member.call('setThreads', change)
    expect(await current()).not.toHaveProperty('threads')
    await pages.member.call('setTopic', { id: closed, topic: '  Entregas  ' })
    await waitFor('the new topic', () => pages.rita.events().some((e) => e.type === 'conversation' && e.conversation.id === closed && e.conversation.topic === 'Entregas'))
    expect(await current()).toMatchObject({ topic: 'Entregas', name: 'projeto-x-fase-2' })
    expect(await refused(pages.rita.call('setTopic', { id: closed, topic: 'outra' }))).toMatch(/^Only whoever created/)
    expect(await refused(pages.owner.call('setTopic', { id: closed, topic: 'outra' }))).toBe("That channel isn't available to you.")
    expect(await refused(pages.member.call('setTopic', { id: closed, topic: 'x'.repeat(501) }))).not.toBe('ok')
    expect((await current())?.topic).toBe('Entregas')
    await pages.member.call('setTopic', { id: closed, topic: ' ' })
    expect(await current()).not.toHaveProperty('topic')
    const renamed = (p: Page): boolean => p.events().some((e) => e.type === 'conversation' && e.conversation.id === closed && e.conversation.name === 'projeto-x-fase-2')
    await waitFor('the renamed closed channel', () => renamed(pages.member) && renamed(pages.rita))
    expect(await refused(pages.owner.call('renameChannel', { id: closed, name: 'invadido' }))).toBe("That channel isn't available to you.")
    expect(await refused(pages.sam.call('renameChannel', { id: closed, name: 'invadido' }))).toBe("That channel isn't available to you.")
    expect(await refused(pages.rita.call('renameChannel', { id: closed, name: 'da-rita' }))).toMatch(/^Only whoever created the channel/)
    expect(await refused(pages.member.call('renameChannel', { id: closed, name: 5 }))).toMatch(/name/)
    await settled()
    for (const who of ['owner', 'sam'] as const) {
      expect(heardOf(pages[who], closed), who).toBe(false)
      expect(JSON.stringify(await pages[who].call<Snapshot>('snapshot', {})), who).not.toMatch(/projeto-x-fase|invadido/)
    }

    // A pair, asked for from both sides at once: one conversation, the two of them, no one else.
    const [a, b] = await Promise.all([pages.member.call<string>('openPair', { personId: rita }), pages.rita.call<string>('openPair', { personId: FIXTURE.member })])
    expect(a).toBe(b)
    await waitFor('the pair', () => heardOf(pages.member, a) && heardOf(pages.rita, a))
    const pairOf = (p: Page): unknown => p.events().find((e) => e.type === 'conversation' && e.conversation.id === a)
    expect(pairOf(pages.member)).toMatchObject({ conversation: { pair: true, name: 'Rita Ficticia' } })
    expect(pairOf(pages.rita)).toMatchObject({ conversation: { pair: true, name: `Member of ${alpha.name.charAt(0).toUpperCase()}${alpha.name.slice(1)}` } })
    await pages.member.call('sendMessage', { conversationId: a, text: 'Conversa so nossa @lia' })
    await waitFor('the note in the pair', () => heardText(pages.rita, 'Conversa so nossa @lia'))
    // Only whoever read it hears of the reading.
    const updatesOf = (p: Page): Conversation[] => p.events().flatMap((e) => (e.type === 'conversation' && e.conversation.id === a ? [e.conversation] : []))
    await settled()
    const before = { member: updatesOf(pages.member).length, rita: updatesOf(pages.rita).length }
    expect(before.member).toBeGreaterThan(0)
    await pages.rita.call('markRead', { conversationId: a })
    await waitFor('the reading', () => updatesOf(pages.rita).length > before.rita)
    await settled()
    expect(updatesOf(pages.member)).toHaveLength(before.member)
    // Creation, sending and reading must all use the name in that reader's opening.
    for (const who of ['member', 'rita'] as const) {
      const opened = (await pages[who].call<Snapshot>('snapshot', {})).conversations.find((c) => c.id === a)
      expect(opened?.pair, who).toBe(true)
      for (const c of updatesOf(pages[who])) expect({ name: c.name, label: c.label }, who).toEqual({ name: opened?.name, label: opened?.label })
    }
    // Who reads it doesn't change, whoever asks.
    await pages.member.call('setChannelPeople', { id: a, people: [FIXTURE.member, rita, FIXTURE.owner] })
    await pages.owner.call('setChannelPeople', { id: a, people: [FIXTURE.member, rita, FIXTURE.owner] }).catch(() => undefined)
    expect((await sql.query('SELECT person_id FROM conversation_people WHERE conversation_id = $1 ORDER BY person_id', [a])).rows.map((r) => r.person_id)).toEqual([FIXTURE.member, rita].sort())
    await settled()
    for (const who of ['owner', 'sam'] as const) {
      const p = pages[who]
      expect(heardOf(p, a), who).toBe(false)
      expect(heardText(p, 'Conversa so nossa @lia'), who).toBe(false)
      expect((await p.call<Snapshot>('snapshot', {})).conversations.map((c) => c.id), who).not.toContain(a)
      expect(await p.call('searchMessages', { q: 'nossa' }), who).toEqual([])
      expect(await refused(p.call('olderMessages', { conversationId: a, before: Date.now() + 1 })), who).not.toBe('ok')
    }
    // The text stays a person's text: no agent wrote anything there.
    expect((await sql.query(`SELECT count(*)::int AS n FROM messages WHERE conversation_id = $1 AND author_kind <> 'person'`, [a])).rows[0].n).toBe(0)

    // The database decides, whatever the page offers: without create_channels and post, a page that calls anyway is
    // told why, and still reads what it read.
    try {
      await admin.setMemberPermissions(FIXTURE.owner, MEMBER_DEFAULTS.filter((p) => p !== 'create_channels' && p !== 'post'))
      expect(await refused(pages.rita.call('createChannel', { name: 'sem-permissao' }))).toBe("You can't create channels. Ask whoever runs this installation.")
      expect(await refused(pages.rita.call('sendMessage', { conversationId: closed, text: 'sem post' }))).toBe("You can't send messages. Ask whoever runs this installation.")
      expect(await refused(pages.rita.call('openPair', { personId: FIXTURE.owner }))).toBe("You can't send messages. Ask whoever runs this installation.")
      expect(await pages.rita.call('openPair', { personId: FIXTURE.member })).toBe(a)
      const s = await pages.rita.call<Snapshot>('snapshot', {})
      expect(s.messages.map((m) => m.text)).toEqual(expect.arrayContaining(['Orcamento do projeto x', 'Conversa so nossa @lia']))
      expect((await sql.query(`SELECT count(*)::int AS n FROM conversations WHERE name = 'sem-permissao'`)).rows[0].n).toBe(0)
      // The admin has every permission.
      expect(await refused(pages.sam.call('createChannel', { name: 'do-admin' }))).toBe('ok')
    } finally {
      await admin.setMemberPermissions(FIXTURE.owner, [...MEMBER_DEFAULTS])
    }

    // Only an admin can delete an open channel, even if a member made it. A pair belongs to both people.
    const removals = (p: Page, id: string) => p.events().filter((e) => e.type === 'conversation_removed' && e.id === id)
    await expect(pages.member.call('deleteConversation', { id: a })).rejects.toThrow(/^A conversation between two people/)
    const publicId = await pages.member.call<string>('createChannel', { name: 'temporary-public' })
    await expect(pages.member.call('deleteConversation', { id: publicId })).rejects.toThrow('Only an admin can do that.')
    await settled()
    await expect(pages.sam.call('deleteConversation', { id: publicId })).resolves.toBeUndefined()
    for (const p of Object.values(pages)) await waitFor('the public removal', () => removals(p, publicId).length === 1)

    // The second tab connects before the message, but asks for its opening only after the keeper deletes the
    // channel. Even events queued before the deletion must omit its name and text.
    const second = await openPage(server, keys.member, undefined, true)
    const privateId = await pages.member.call<string>('createChannel', { name: 'temporary-private', people: [rita] })
    await pages.member.view(privateId)
    await expect(pages.rita.call('deleteConversation', { id: privateId })).rejects.toThrow(/^Only whoever created/)
    await expect(pages.owner.call('deleteConversation', { id: privateId })).resolves.toBeUndefined()
    await pages.rita.call('sendMessage', { conversationId: privateId, text: 'Private memorandum' })
    await waitFor('the private message', () => heardText(pages.member, 'Private memorandum'))
    await settled()
    for (const p of Object.values(pages)) expect(removals(p, privateId)).toHaveLength(0)
    await pages.member.call('deleteConversation', { id: privateId })
    await pages.member.call('deleteConversation', { id: privateId })
    const late = await second.call<Snapshot>('snapshot', {})
    for (const p of [pages.member, pages.rita, second]) await waitFor('the private removal', () => removals(p, privateId).length === 1)
    expect(JSON.stringify([late, second.events()])).not.toMatch(/temporary-private|Private memorandum/)
    expect(late.conversations.map((c) => c.id)).not.toContain(privateId)
    for (const p of [pages.member, pages.rita, second]) {
      expect(await p.call('searchMessages', { q: 'memorandum' })).toEqual([])
      await expect(p.call('olderMessages', { conversationId: privateId, before: Date.now() + 1 })).rejects.toThrow()
    }

    // Switch tabs. Only the DM's owner can delete it, and reopening the same agent starts a fresh conversation.
    const agent = await pages.owner.call<{ id: string }>('createAgent', { name: 'Temporary assistant' })
    const dm = await second.call<string>('openDm', { agentId: agent.id })
    await second.view(dm)
    await pages.owner.call('deleteConversation', { id: dm })
    await second.call('sendMessage', { conversationId: dm, text: 'Private reminder' })
    await waitFor('the DM in both tabs', () => [pages.member, second].every((p) => heardText(p, 'Private reminder')))
    await settled()
    for (const p of [pages.member, second]) expect(removals(p, dm)).toHaveLength(0)
    await second.call('deleteConversation', { id: dm })
    for (const p of [pages.member, second]) await waitFor('the DM removal', () => removals(p, dm).length === 1)
    const fresh = await pages.member.call<string>('openDm', { agentId: agent.id })
    expect(fresh).not.toBe(dm)
    await pages.member.view(fresh)
    const reopened = await second.call<Snapshot>('snapshot', {})
    expect(reopened.conversations.map((c) => c.id)).toContain(fresh)
    expect(JSON.stringify(reopened)).not.toContain(dm)
    expect(JSON.stringify(reopened)).not.toContain('Private reminder')
    await settled()
    for (const p of [pages.member, pages.rita, second]) expect(removals(p, privateId)).toHaveLength(1)
    for (const p of [pages.owner, pages.sam]) expect(JSON.stringify(p.events())).not.toContain(privateId)
    for (const p of [pages.owner, pages.sam, pages.rita]) expect(JSON.stringify(p.events())).not.toContain(dm)
    for (const p of [...Object.values(pages), second]) expect(removals(p, a)).toHaveLength(0)
    second.close()

    // Rita removed: no one opens a conversation with her, and her page is closed.
    await admin.removePerson(FIXTURE.owner, rita)
    expect(await refused(pages.member.call('openPair', { personId: rita }))).toBe("That person isn't here any more.")
    expect(await refused(pages.member.call('createChannel', { name: 'com-a-rita', people: [rita] }))).toBe('ok')
    // The pair still reads as her name on both the opening and what reading it tells.
    const heard = pages.member.events().length
    await pages.member.call('markRead', { conversationId: a })
    await waitFor('the pair read', () => pages.member.events().slice(heard).some((e) => e.type === 'conversation' && e.conversation.id === a))
    const last = pages.member.events().slice(heard).find((e) => e.type === 'conversation' && e.conversation.id === a)
    expect(last).toMatchObject({ conversation: { name: 'Rita Ficticia', label: 'Rita Ficticia' } })
    expect((await pages.member.call<Snapshot>('snapshot', {})).conversations.find((c) => c.id === a)).toMatchObject({ name: 'Rita Ficticia', label: 'Rita Ficticia' })
    expect(early).toEqual([])
    for (const p of Object.values(pages)) p.close()
    await server.stop()

    // Started again: the same channels and pair, and opening the pair again is the same one.
    server = await start()
    const back = await openPage(server, keys.member)
    const after = await back.call<Snapshot>('snapshot', {})
    expect(after.conversations.map((c) => c.id)).toEqual(expect.arrayContaining([open, closed, a, fresh]))
    for (const id of [publicId, privateId, dm]) expect(JSON.stringify(after)).not.toContain(id)
    expect(JSON.stringify(after)).not.toMatch(/temporary-private|Private memorandum|Private reminder/)
    expect(after.messages.map((m) => m.text)).toEqual(expect.arrayContaining(['Orcamento do projeto x', 'Conversa so nossa @lia']))
    expect(await refused(back.call('openPair', { personId: rita }))).toBe("That person isn't here any more.")
    const owner = await openPage(server, keys.owner)
    expect(await owner.call('openPair', { personId: FIXTURE.member })).toBe(await back.call('openPair', { personId: FIXTURE.owner }))
    back.close()
    owner.close()
    expect(server.output()).not.toContain(alpha.secrets.adminPassword)
  }, 300_000)
})
