// Tucano Team v1, second round of stress tests covering local storage and routed replies.
// The standalone sign-in, engine relocation and routing rules are in team-rules.test.ts.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { setLang } from '../src/shared/lang'
import type { Agent, EngineId, Message, Person, Settings } from '../src/shared/types'
import { Db } from '../src/core/db'
import { callTool, fakeEngine } from '../src/core/engines/fake'
import type { Engine, Turn } from '../src/core/engines/types'
import { Gateway } from '../src/core/gateway'
import { Memories, memorySystem } from '../src/core/memory'
import { People } from '../src/core/people'
import { chimeSystem, handoffSystem, routerSystem } from '../src/core/router'
import { Runner } from '../src/core/runs'

const dir = (): string => mkdtempSync(join(tmpdir(), 'tucano-round2-'))
const agent = (id: string, handle: string, extra: Partial<Agent> = {}): Agent => ({ id, name: handle[0]!.toUpperCase() + handle.slice(1), handle, role: '', color: 'sky', instructions: '', modelId: 'sonnet', effort: 'low', limit: 1_000_000, used: 0, grants: {}, memory: 'auto', computer: false, archived: false, ...extra })
const ready = { installed: true, loggedIn: true }
const settings = (name = 'Ana'): Settings => ({ workspaceName: name, context: '', engines: { claude: ready, codex: ready, opencode: ready, pi: ready, antigravity: ready, cursor: ready, grok: ready, cline: ready, hermes: ready, endpoint: ready, copilot: ready, dsh: ready }, routerModel: 'haiku', memoryModel: 'haiku', memoryLearning: 'auto', defaultLimit: 1000, approvalTtlHours: 24, theme: 'system', language: 'pt' })
const enginesWith = (claude: Engine): Record<EngineId, Engine> => ({ claude, codex: fakeEngine('codex', { delayMs: 1 }), opencode: fakeEngine('opencode'), pi: fakeEngine('pi'), antigravity: fakeEngine('antigravity'), cursor: fakeEngine('cursor'), grok: fakeEngine('grok'), cline: fakeEngine('cline'), hermes: fakeEngine('hermes'), endpoint: fakeEngine('endpoint'), copilot: fakeEngine('copilot'), dsh: fakeEngine('dsh') }) as Record<EngineId, Engine>

// Ana (owner), Bruno (member), Carla (admin).
function team(file = ':memory:'): { db: Db; people: People; ana: Person; bruno: Person; carla: Person } {
  const db = new Db(file)
  db.renamePerson(db.ownerId(), 'Ana')
  const people = new People(db)
  const ana = db.owner()
  const join1 = (name: string, role: 'member' | 'admin'): Person => {
    const r = people.join(people.createInvite(ana, { role }).code, name)
    if (!('person' in r)) throw new Error(r.error)
    return r.person
  }
  return { db, people, ana, bruno: join1('Bruno', 'member'), carla: join1('Carla', 'admin') }
}

let clock = 1_000_000
const say = (db: Db, conversationId: string, author: Message['author'], text: string, extra: Partial<Message> = {}): Message => {
  const m: Message = { id: `m${clock}`, conversationId, author, text, at: clock++, ...extra }
  db.saveMessage(m)
  return m
}

afterEach(() => setLang('pt'))

// ---------- 1. memories learned in a DM ----------

describe('1. a memory learned in a DM', () => {
  let gateway: Gateway
  beforeEach(async () => {
    gateway = new Gateway()
    await gateway.start()
  })
  afterEach(async () => {
    await gateway.stop()
  })

  it("never reaches a channel: not its agents' prompts, its search, nor its summary", async () => {
    const { db, ana, bruno } = team()
    const lia = agent('a1', 'lia')
    db.saveAgent(lia)
    db.createConversation({ id: 'ana-dm', kind: 'dm', name: 'a1', members: ['a1'], owner: ana.id })
    db.createConversation({ id: 'ch', kind: 'channel', name: 'geral', members: ['a1'] })
    const systems: string[] = []
    const memoryPrompts: string[] = []
    const base = fakeEngine('claude', { delayMs: 1 })
    const claude: Engine = {
      id: 'claude',
      async *run(t: Turn) {
        if (t.system === memorySystem()) memoryPrompts.push(t.prompt)
        else if (t.system !== routerSystem() && t.system !== handoffSystem()) {
          systems.push(`${t.system}\n${t.prompt}`) // memories come in the live context, at the top of the prompt
          if (t.mcpUrl && /SEGREDO/.test(t.prompt)) await callTool(t.mcpUrl, 'remember', { text: 'Ana está em tratamento SEGREDO-MÉDICO', about: 'user' })
        }
        yield* base.run(t)
      }
    }
    const memory = new Memories({ db, engines: enginesWith(claude), settings: async () => settings(), emit: () => {}, workDir: dir() })
    const runner = new Runner({ db, engines: enginesWith(claude), settings: async () => settings(), emit: () => {}, workDir: dir(), gateway, memory })
    // Ana, in her DM: the agent keeps it (remember), and the extraction learns another from her words.
    await runner.send('ana-dm', 'SEGREDO: estou em tratamento', [], undefined, ana.id)
    await runner.idle()
    for (let i = 0; i < 36; i++) say(db, 'ana-dm', { kind: 'person', id: ana.id }, i === 0 ? 'prefiro SEGREDO-DM nos fins de semana' : `conversa ${i}`)
    await memory.consolidate('ana-dm', true)
    const learned = db.memories({ scope: `person:${ana.id}` }).map((m) => m.text)
    expect(learned).toEqual(expect.arrayContaining(['Ana está em tratamento SEGREDO-MÉDICO', 'Prefere SEGREDO-DM nos fins de semana']))
    expect(db.memories({ scope: `person:${ana.id}` }).every((m) => m.privateTo === ana.id)).toBe(true)

    // In #geral, where Ana wrote too, Bruno asks the agent: nothing of it is in the prompt.
    say(db, 'ch', { kind: 'person', id: ana.id }, 'bom dia, time')
    systems.length = 0
    await runner.send('ch', '@lia qual o plano?', [], undefined, bruno.id)
    await runner.idle()
    expect(systems.length).toBeGreaterThan(0)
    for (const s of systems) expect(s).not.toContain('SEGREDO')
    // Nor in what the channel's agents find, or the channel's summary prompt.
    expect(memory.forPrompt(lia, [ana.id, bruno.id], db.conversation('ch')).aboutMe.map((m) => m.text).join()).not.toContain('SEGREDO')
    // Back in her DM, it's all there.
    systems.length = 0
    await runner.send('ana-dm', 'e aí?', [], undefined, ana.id)
    await runner.idle()
    expect(systems.at(-1)).toContain('SEGREDO-MÉDICO')
    for (let i = 0; i < 300; i++) memory.add(`person:${ana.id}`, `preferência pública número ${i} com texto suficiente pra encher o orçamento do prompt`)
    expect(memory.search(lia, 'SEGREDO tratamento', 10, [ana.id, bruno.id], db.conversation('ch')).map((m) => m.text).join()).not.toContain('SEGREDO')
    expect(memory.search(lia, 'SEGREDO tratamento', 10, [ana.id], db.conversation('ana-dm')).map((m) => m.text).join()).toContain('SEGREDO')
    for (let i = 0; i < 36; i++) say(db, 'ch', { kind: 'person', id: i % 2 ? ana.id : bruno.id }, `assunto do time ${i}`)
    memoryPrompts.length = 0
    await memory.consolidate('ch', true)
    expect(memoryPrompts.length).toBe(1)
    expect(memoryPrompts[0]).not.toContain('SEGREDO')
    expect(db.conversation('ch')?.summary ?? '').not.toContain('SEGREDO')

  })

  it('a memory learned in a channel, or written on the Memória page, goes to channels for the people there', () => {
    const { db, ana, bruno } = team()
    const lia = agent('a1', 'lia')
    db.saveAgent(lia)
    db.createConversation({ id: 'ch', kind: 'channel', name: 'geral', members: ['a1'] })
    const memory = new Memories({ db, engines: {} as Record<EngineId, Engine>, settings: async () => settings(), emit: () => {}, workDir: dir() })
    memory.remember(lia, db.conversation('ch')!, { text: 'Ana prefere reuniões curtas', about: 'user' }, ana.id)
    memory.add(`person:${ana.id}`, 'Ana cuida do financeiro')
    expect(memory.forPrompt(lia, [ana.id, bruno.id], db.conversation('ch')).aboutMe.map((m) => m.text).sort()).toEqual(['Ana cuida do financeiro', 'Ana prefere reuniões curtas'])
  })

  it('one person alone: a DM memory comes into every prompt of theirs, as always', () => {
    const db = new Db(':memory:')
    const lia = agent('a1', 'lia')
    db.saveAgent(lia)
    db.createConversation({ id: 'dm', kind: 'dm', name: 'a1', members: ['a1'] })
    db.createConversation({ id: 'ch', kind: 'channel', name: 'geral', members: ['a1'] })
    const memory = new Memories({ db, engines: {} as Record<EngineId, Engine>, settings: async () => settings(), emit: () => {}, workDir: dir() })
    memory.remember(lia, db.conversation('dm')!, { text: 'Prefere café sem açúcar', about: 'user' })
    expect(memory.forPrompt(lia, undefined, db.conversation('ch')).aboutMe.map((m) => m.text)).toEqual(['Prefere café sem açúcar'])
  })

  it('from before: a memory from a DM, or from nowhere known, becomes its person\'s DMs only; the Memória page and channels stay', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { MIGRATIONS } = await import('../src/core/db')
    const file = join(dir(), 'tucano.db')
    const raw = new DatabaseSync(file)
    const at = MIGRATIONS.findIndex((m) => m.includes("SET private_to = substr(scope, 8)"))
    for (const m of MIGRATIONS.slice(0, at)) raw.exec(m)
    raw.exec(`PRAGMA user_version = ${at};
      INSERT INTO people (id, name, role, created_at) VALUES ('bia', 'Bia', 'member', 1);
      INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ('bia-dm', 'dm', 'a1', 'bia', 1), ('ch', 'channel', 'geral', NULL, 2);
      INSERT INTO memories (id, scope, text, state, origin, conversation_id, created_at, confirmed_at) VALUES
        ('d1', 'person:bia', 'da DM', 'active', 'extraction', 'bia-dm', 1, 1),
        ('d2', 'person:bia', 'de uma conversa apagada', 'active', 'agent', 'gone', 1, 1),
        ('d3', 'person:bia', 'sem conversa', 'active', 'extraction', NULL, 1, 1),
        ('c1', 'person:bia', 'do canal', 'active', 'extraction', 'ch', 1, 1),
        ('p1', 'person:bia', 'escrita por ela', 'active', 'me', NULL, 1, 1);`)
    raw.close()
    const db = new Db(file)
    expect(['d1', 'd2', 'd3'].map((id) => db.memory(id)?.privateTo)).toEqual(['bia', 'bia', 'bia'])
    expect(['c1', 'p1'].map((id) => db.memory(id)?.privateTo)).toEqual([undefined, undefined])
  })
})

// ---------- 8. the server's guess limiter ----------

describe('8. signing in on a server', () => {
  it("the core tells a removed person's key from an unknown one", () => {
    const { db, people, ana, bruno } = team()
    const { code } = people.createInvite(ana, { role: 'member' })
    const r = people.join(code, 'Edu')
    if (!('key' in r)) throw new Error('no key')
    people.remove(ana, r.person.id)
    expect(people.authenticate(r.key)).toBeUndefined()
    expect(people.removedKey(r.key)).toBe(true)
    expect(people.removedKey(`p_${'q'.repeat(43)}`)).toBe(false)
    void db
    void bruno
  })
})

// ---------- 10. routing in a busy channel ----------

describe('10. routed replies in a busy channel', () => {
  const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))
  // The router picks by a word in the last message ("leo:", "nico:"...) after `routerMs`; each agent
  // takes `agentMs` and records the prompt it got. A message with "falha" makes that reply fail.
  function rig(db: Db, opts: { routerMs?: number; agentMs?: number } = {}) {
    const prompts: { agent: string; prompt: string }[] = []
    let routerCalls = 0
    const claude: Engine = {
      id: 'claude',
      async *run(t: Turn) {
        if (t.system === routerSystem()) {
          routerCalls++
          await sleep(opts.routerMs ?? 0)
          const lines = t.prompt.split('\n').filter((l) => l.startsWith('['))
          const last = lines.at(-1) ?? ''
          const handle = /\b(leo|nico|bia|tom):/.exec(last)?.[1]
          yield { type: 'done', text: JSON.stringify({ handles: handle ? [handle] : [], reason: 'teste' }), usage: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1 } }
          return
        }
        if (t.system === handoffSystem() || t.system === chimeSystem() || t.system === memorySystem()) {
          yield { type: 'done', text: '{"handles":[],"reason":"x","summary":"x","memories":[]}', usage: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1 } }
          return
        }
        const who = /Você é (\w+)/.exec(t.system)?.[1] ?? '?'
        prompts.push({ agent: who, prompt: t.prompt })
        await sleep(opts.agentMs ?? 0)
        const answering = /a esta mensagem de [^:]+: “([^”]*)”/.exec(t.prompt)?.[1] ?? ''
        if (/falha/.test(answering)) {
          yield { type: 'error', message: 'quebrou' }
          return
        }
        yield { type: 'text', delta: `${who} responde: ${answering}` }
        yield { type: 'done', text: `${who} responde: ${answering}`, usage: { inputTokens: 1, cacheReadTokens: 0, outputTokens: 1 } }
      }
    }
    const runner = new Runner({ db, engines: enginesWith(claude), settings: async () => settings(), emit: () => {}, workDir: dir() })
    return { runner, prompts, routerCalls: () => routerCalls }
  }
  // The transcript blocks of a prompt: "[Author · hh:mm]\ntext", in order.
  const lines = (prompt: string): string[] => prompt.split('\n\n').filter((b) => b.startsWith('[')).map((b) => b.replace(/^\[([^·\]]+)[^\]]*\]\n/, '$1: ').trim())

  it('a message to people only (@Bia oi, @someone who left) never calls the agents', async () => {
    const { db, people, ana, bruno } = team()
    for (const [id, h] of [['a1', 'leo'], ['a2', 'nico'], ['a3', 'tom']] as const) db.saveAgent(agent(id, h))
    db.createConversation({ id: 'ch', kind: 'channel', name: 'geral', members: ['a1', 'a2', 'a3'] })
    const bia = people.join(people.createInvite(ana, { role: 'member' }).code, 'Bia')
    if (!('person' in bia)) throw new Error('no bia')
    const edu = people.join(people.createInvite(ana, { role: 'member' }).code, 'Edu')
    if (!('person' in edu)) throw new Error('no edu')
    people.remove(ana, edu.person.id)
    const { runner, prompts, routerCalls } = rig(db)
    await runner.send('ch', '@Bia oi', [], undefined, ana.id)
    await runner.send('ch', '@bia, bom dia!', [], undefined, bruno.id)
    await runner.send('ch', '@Edu tudo bem?', [], undefined, ana.id) // removed
    await runner.send('ch', '@Bia oi', [], undefined, bia.person.id) // herself
    await runner.idle()
    expect(routerCalls()).toBe(0)
    expect(prompts).toEqual([])
  })

  it('two messages 150 ms apart (one person): each reply ends at its own message and is told which one it answers', async () => {
    const db = new Db(':memory:')
    db.saveAgent(agent('a1', 'leo'))
    db.saveAgent(agent('a2', 'nico'))
    db.createConversation({ id: 'ch', kind: 'channel', name: 'geral', members: ['a1', 'a2'] })
    // Leo's first reply has to be in before the second one is written: 130 ms to spare (it was 50, and
    // a busy macOS runner in CI missed it on 2026-11-25).
    const { runner, prompts } = rig(db, { routerMs: 250, agentMs: 20 })
    await runner.send('ch', 'leo: pergunta A sobre deploy')
    await sleep(150)
    await runner.send('ch', 'leo: pergunta B sobre testes')
    await runner.idle()
    expect(prompts.map((p) => p.agent)).toEqual(['Leo', 'Leo'])
    const [first, second] = prompts.map((p) => lines(p.prompt))
    expect(first!.at(-1)).toMatch(/pergunta A sobre deploy$/)
    expect(first!.join('\n')).not.toContain('pergunta B')
    // The second ends at B, not at Leo's own first reply (which came in after B), and says so.
    expect(second!.at(-1)).toMatch(/pergunta B sobre testes$/)
    expect(second!.join('\n')).toContain('Leo responde: leo: pergunta A sobre deploy')
    expect(prompts[1]!.prompt).toContain('Você responde a esta mensagem de Ana: “leo: pergunta B sobre testes”')
    // A mention, a DM: no such line, the prompt reads as always.
    prompts.length = 0
    await runner.send('ch', '@nico oi')
    await runner.idle()
    expect(prompts[0]!.prompt).not.toContain('Você responde a esta mensagem')
  })

  it('a reply that failed is not answered by the next routed reply', async () => {
    const db = new Db(':memory:')
    db.saveAgent(agent('a1', 'leo'))
    db.saveAgent(agent('a2', 'nico'))
    db.createConversation({ id: 'ch', kind: 'channel', name: 'geral', members: ['a1', 'a2'] })
    const { runner, prompts } = rig(db)
    await runner.send('ch', 'leo: isso vai dar falha')
    await runner.idle()
    await runner.send('ch', 'leo: e o relatório de vendas?')
    await runner.idle()
    expect(prompts).toHaveLength(2)
    expect(prompts[1]!.prompt).toContain('Você responde a esta mensagem de Ana: “leo: e o relatório de vendas?”')
    expect(prompts[1]!.prompt).toMatch(/ficou sem resposta por uma falha, não é pra responder de novo/)
    expect(lines(prompts[1]!.prompt).at(-1)).toMatch(/e o relatório de vendas\?$/)
  })

  it("four people at once, each calling an agent with @: every reply is in its message's thread, with no one else's words in it", async () => {
    const { db, people, ana, bruno, carla } = team()
    const davi = people.join(people.createInvite(ana, { role: 'member' }).code, 'Davi')
    if (!('person' in davi)) throw new Error('no davi')
    for (const [id, h] of [['a1', 'leo'], ['a2', 'nico'], ['a3', 'bia'], ['a4', 'tom']] as const) db.saveAgent(agent(id, h))
    db.createConversation({ id: 'ch', kind: 'channel', name: 'geral', members: ['a1', 'a2', 'a3', 'a4'] })
    const { runner, prompts, routerCalls } = rig(db, { routerMs: 120, agentMs: 60 })
    // With more than one person the router never runs: each one calls with @ (team mode, decisions 21 and 22).
    const said: [string, string][] = [
      [ana.id, '@leo ANA-1 o deploy quebrou'],
      [bruno.id, '@nico BRUNO-1 qual a meta?'],
      [carla.id, '@leo CARLA-1 e o rollback?'],
      [davi.person.id, '@tom DAVI-1 manda o post'],
      [ana.id, '@nico ANA-2 e a receita?'],
      [bruno.id, '@bia BRUNO-2 revisa o texto']
    ]
    for (const [who, text] of said) {
      await runner.send('ch', text, [], undefined, who)
      await sleep(40)
    }
    await runner.idle()
    expect(routerCalls()).toBe(0)
    expect(prompts).toHaveLength(said.length)
    const tags = said.map(([, t]) => t.split(' ')[1]!)
    for (const p of prompts) {
      const mine = tags.filter((t) => p.prompt.includes(t))
      // Its own message, and what was said before it in the group; never a later one.
      const own = tags.findLast((t) => mine.includes(t))!
      for (const later of tags.slice(tags.indexOf(own) + 1)) expect(p.prompt, `${p.agent} answering ${own}`).not.toContain(later)
    }
    for (const m of db.recentMessages('ch', 100).filter((x) => x.author.kind === 'agent')) {
      const root = db.message(m.threadId!)
      expect(root?.author.kind, m.text).toBe('person')
    }
  })
})

// ---------- 11. a question someone else answered ----------

describe('11. a question answered by someone else', () => {
  function asked(db: Db, to: Person, requester: Person): Message {
    const ask = say(db, 'ch', { kind: 'agent', id: 'a1' }, '', { run: { status: 'waiting_input', steps: [], question: 'Qual o orçamento do Q3?', askedTo: to.id } })
    db.saveQuestion({ id: ask.id, conversationId: 'ch', agentId: 'a1', text: 'Qual o orçamento do Q3?', askedTo: to.id, requestedBy: requester.id, state: 'open', deadlineAt: Date.now() + 3_600_000, createdAt: Date.now() })
    return ask
  }

  it('the agent goes on knowing who answered for whom; the card and the inbox say who', async () => {
    const { db, people, ana, bruno, carla } = team()
    db.saveAgent(agent('a1', 'lia'))
    db.createConversation({ id: 'ch', kind: 'channel', name: 'geral', members: ['a1'] })
    say(db, 'ch', { kind: 'person', id: ana.id }, '@lia monta o plano do Q3')
    const q = asked(db, bruno, ana)
    const prompts: string[] = []
    const base = fakeEngine('claude', { delayMs: 1 })
    const claude: Engine = { id: 'claude', async *run(t) { if (t.system !== routerSystem() && t.system !== handoffSystem()) prompts.push(t.prompt); yield* base.run(t) } }
    const runner = new Runner({ db, engines: enginesWith(claude), settings: async () => settings(), emit: () => {}, workDir: dir() })
    await runner.answer(q.id, '50 mil', carla)
    await runner.idle()
    expect(prompts).toHaveLength(1)
    expect(prompts[0]).toContain('Carla (admin) respondeu no lugar de Bruno')
    expect(prompts[0]).toContain('pergunta enviada a Bruno pela ferramenta ask_user')
    expect(prompts[0]).not.toContain('pergunta enviada a Carla')
    expect(db.message(q.id)?.run).toMatchObject({ status: 'done', answeredBy: carla.id })
    // Bruno, who was typing, finds it answered (by Carla) in his inbox for a while.
    expect(people.inbox(bruno).answered).toMatchObject([{ id: q.id, answeredBy: carla.id }])
    expect(people.inbox(carla).answered ?? []).toEqual([])
    await expect(runner.answer(q.id, 'outra', bruno)).rejects.toThrow('Essa pergunta já foi respondida por Carla.')
  })
})

// ---------- 12. unread after the upgrade ----------

describe('12. unread right after upgrading from main', () => {
  it("is exactly what main showed, over random databases main recorded", async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { MIGRATIONS } = await import('../src/core/db')
    const mainCount = MIGRATIONS.findIndex((m) => m.includes('CREATE TABLE people'))
    expect(mainCount).toBeGreaterThan(0)
    const phases = ['working', 'done', 'failed', 'waiting_input', 'waiting_approval', 'limit_reached', 'message'] as const
    let seed = 11
    const rnd = (n: number): number => ((seed = (seed * 1103515245 + 12345) % 2 ** 31), seed % n)
    const mismatches: string[] = []
    // Each round builds a database on disk: Windows' disk is slow enough that fewer rounds keep it in time.
    // A pull request's CI runs a few (TUCANO_QUICK_TESTS); main runs them all.
    const rounds = process.env['TUCANO_QUICK_TESTS'] ? 5 : process.platform === 'win32' ? 20 : 150
    for (let round = 0; round < rounds; round++) {
      const file = join(dir(), 'tucano.db')
      const raw = new DatabaseSync(file)
      for (const m of MIGRATIONS.slice(0, mainCount)) raw.exec(m)
      raw.exec(`PRAGMA user_version = ${mainCount}`)
      const convs = ['c1', 'c2', 'c3']
      for (const c of convs) raw.prepare('INSERT INTO conversations (id, kind, name, created_at) VALUES (?, ?, ?, 1)').run(c, c === 'c3' ? 'dm' : 'channel', c)
      // Main's recordActivity and markRead, writing its own table as it did.
      const count = (c: string): number => (raw.prepare('SELECT COUNT(*) AS n FROM message_notifications n JOIN messages m ON m.id = n.message_id WHERE n.unread = 1 AND m.conversation_id = ?').get(c) as { n: number }).n
      const ids: { id: string; conv: string }[] = []
      let viewing: string | null = null
      for (let step = 0; step < 60; step++) {
        const op = rnd(10)
        if (op < 6) {
          const reuse = ids.length > 0 && rnd(2) === 0
          const m = reuse ? ids[rnd(ids.length)]! : { id: `m${round}-${step}`, conv: convs[rnd(3)]! }
          if (!reuse) {
            ids.push(m)
            raw.prepare("INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES (?, ?, 'agent', 'a1', 't', ?)").run(m.id, m.conv, step)
          }
          const phase = phases[rnd(phases.length)]!
          const unread = m.conv !== viewing && (phase === 'working' || phase === 'message' || count(m.conv) === 0)
          raw.prepare('INSERT OR IGNORE INTO message_notifications (message_id, phase, unread) VALUES (?, ?, ?)').run(m.id, phase, unread ? 1 : 0)
        } else if (op < 8) raw.prepare('UPDATE message_notifications SET unread = 0 WHERE unread = 1 AND message_id IN (SELECT id FROM messages WHERE conversation_id = ?)').run(convs[rnd(3)]!)
        else viewing = rnd(2) ? convs[rnd(3)]! : null
      }
      const shown = Object.fromEntries(convs.map((c) => [c, count(c)]))
      raw.close()
      const db = new Db(file)
      for (const c of convs) if (db.conversation(c)?.unread !== shown[c]) mismatches.push(`round ${round} ${c}: main ${shown[c]}, team ${db.conversation(c)?.unread}`)
      db.close()
    }
    expect(mismatches).toEqual([])
  }, 180_000)
})
