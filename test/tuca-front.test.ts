// The Tuca takes the person's requests and passes each to whoever on the team does it: what he is told
// of the team, how a request of his reaches a colleague, and what comes back to his conversation.
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it } from 'vitest'
import type { Agent, EngineId, Message, Settings } from '../src/shared/types'
import { setLang } from '../src/shared/lang'
import { Db } from '../src/core/db'
import { fakeEngine } from '../src/core/engines/fake'
import type { Engine, Turn } from '../src/core/engines/types'
import { Gateway } from '../src/core/gateway'
import { Memories } from '../src/core/memory'
import { Runner } from '../src/core/runs'
import { tucaAgent } from '../src/core/tuca'

const ready = { installed: true, loggedIn: true }
const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({ id, name: id[0]!.toUpperCase() + id.slice(1), handle: id, role: '', color: 'sky', instructions: '', modelId: 'sonnet', effort: 'low', limit: 1_000_000, used: 0, grants: {}, memory: 'auto', computer: false, archived: false, ...extra })

let db: Db
let settings: Settings
let gateway: Gateway
let turns: Turn[]
let tuca: Agent

function runner(remembers = false): Runner {
  const fake = fakeEngine('claude', { delayMs: 1 })
  const claude: Engine = { id: 'claude', run: (t) => (turns.push(t), fake.run(t)) }
  const engines: Record<EngineId, Engine> = { claude, codex: fakeEngine('codex'), opencode: fakeEngine('opencode'), pi: fakeEngine('pi'), antigravity: fakeEngine('antigravity'), cursor: fakeEngine('cursor'), grok: fakeEngine('grok'), cline: fakeEngine('cline'), hermes: fakeEngine('hermes'), endpoint: fakeEngine('endpoint'), copilot: fakeEngine('copilot'), dsh: fakeEngine('dsh') }
  const workDir = mkdtempSync(join(tmpdir(), 'ad-work-'))
  return new Runner({ db, engines, settings: async () => settings, emit: () => {}, workDir, gateway, ...(remembers ? { memory: new Memories({ db, engines, settings: async () => settings, emit: () => {}, workDir }) } : {}) })
}

const by = (id: string, conversationId?: string): Message[] => db.messages().filter((m) => m.author.kind === 'agent' && m.author.id === id && (!conversationId || m.conversationId === conversationId))
const dmOf = (id: string): string => db.conversations().find((c) => c.kind === 'dm' && c.name === id)?.id ?? 'none'
const until = async (ok: () => boolean, ms = 5000): Promise<void> => {
  for (const end = Date.now() + ms; !ok(); ) {
    if (Date.now() > end) throw new Error('never happened')
    await new Promise((r) => setTimeout(r, 10))
  }
}

beforeEach(async () => {
  setLang('pt')
  db = new Db(join(mkdtempSync(join(tmpdir(), 'ad-db-')), 'test.db'))
  turns = []
  settings = { workspaceName: 'Edu', context: '', engines: { claude: ready, codex: ready, opencode: ready, pi: ready, antigravity: ready, cursor: ready, grok: ready, cline: ready, hermes: ready, endpoint: ready, copilot: ready, dsh: ready }, routerModel: 'haiku', memoryModel: 'haiku', memory: 'auto', chainDepth: 3 } as unknown as Settings
  tuca = tucaAgent('sonnet', [])
  db.saveAgent(tuca)
  db.createConversation({ id: 'tuca-dm', kind: 'dm', name: tuca.id, members: [tuca.id] })
  gateway = new Gateway()
  await gateway.start()
  return () => gateway.stop()
})

describe('who the Tuca is now', () => {
  it('a Tuca from before loses his monthly limit and starts remembering, once', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tuca-mig-')), 'test.db')
    const db0 = new Db(file)
    db0.saveAgent({ ...tucaAgent('sonnet', []), id: 't0', limit: 50_000, memory: 'read' })
    db0.saveAgent(agent('duda', { limit: 50_000, memory: 'read' }))
    db0.close()
    // As a database from before this: its two migrations not run yet (nor the four that came after them).
    const raw = new DatabaseSync(file)
    const { user_version } = raw.prepare('PRAGMA user_version').get() as { user_version: number }
    raw.exec(`PRAGMA user_version = ${user_version - 13}`)
    raw.close()
    const db1 = new Db(file)
    expect(db1.agent('t0')).toMatchObject({ limit: 0, memory: 'auto' })
    expect(db1.agent('duda')).toMatchObject({ limit: 50_000, memory: 'read' }) // nobody else's changes
    db1.close()
  })

  it('a Tuca from before gets the web and a computer of his own, never the Mac', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'tuca-mig-')), 'test.db')
    const db0 = new Db(file)
    db0.saveAgent({ ...tucaAgent('sonnet', []), id: 't0', web: false, computer: false, computerKind: 'mac' })
    db0.saveAgent(agent('duda', { web: false, computer: false }))
    db0.close()
    const raw = new DatabaseSync(file)
    const { user_version } = raw.prepare('PRAGMA user_version').get() as { user_version: number }
    raw.exec(`PRAGMA user_version = ${user_version - 12}`)
    raw.close()
    const db1 = new Db(file)
    expect(db1.agent('t0')).toMatchObject({ web: true, computer: true, computerKind: 'linux' })
    expect(db1.agent('duda')).toMatchObject({ web: false, computer: false }) // nobody else's changes
    db1.close()
  })
})

describe('one Tuca for everyone, each person\'s requests their own', () => {
  it("with no one on the team yet, he is still told so: that is when he builds the first colleague", async () => {
    const r = runner()
    await r.send('tuca-dm', 'quero alguém pra responder meus clientes')
    await r.idle()
    const first = turns.find((t) => t.system.includes('Você é Tuca'))!
    expect(`${first.system}\n${first.prompt}`).toContain('## O time\nAinda não tem ninguém no time.')
  })

  it("someone else's open request is not in his prompt for me, nor mine to cancel", async () => {
    db.saveAgent(agent('duda', { role: 'Atendimento' }))
    db.addPerson({ id: 'ana', name: 'Ana', role: 'member', about: '' } as never)
    db.createConversation({ id: 'ana-dm', kind: 'dm', name: tuca.id, members: [tuca.id], owner: 'ana' })
    const r = runner()
    // The owner's request stays open: Duda takes her time.
    await r.send('tuca-dm', 'delegue a @duda: demore 3 s e levante a folha de pagamento confidencial da diretoria')
    await until(() => db.openDelegations().length === 1)
    const code = db.openDelegations()[0]!.id.slice(0, 8)
    await r.send('ana-dm', 'oi', [], undefined, 'ana')
    await until(() => turns.some((t) => t.prompt.includes('[Ana]') || t.prompt.includes('Ana')))
    await until(() => by(tuca.id, 'ana-dm').some((m) => m.run?.status === 'done'))
    const hers = turns.filter((t) => t.system.includes('Você é Tuca')).find((t) => t.cwd && `${t.system}\n${t.prompt}`.includes('Ana') && !`${t.system}\n${t.prompt}`.includes('delegue a'))!
    expect(`${hers.system}\n${hers.prompt}`).not.toContain('folha de pagamento')
    expect(`${hers.system}\n${hers.prompt}`).not.toContain(code)
    // And the owner still has it as his.
    expect(db.openDelegations()[0]).toMatchObject({ requestedBy: db.ownerId(), state: 'open' })
    await r.idle()
  })
})

describe('a request through the Tuca', () => {
  it('goes to the colleague, works in their own conversation with the person, and comes back to his', async () => {
    db.saveAgent(agent('duda', { role: 'Atendimento' }))
    db.saveAgent(agent('nina', { role: 'Marketing' }))
    const r = runner()
    await r.send('tuca-dm', 'delegue a @duda: responda as avaliações do iFood')
    await r.idle()
    await until(() => by(tuca.id, 'tuca-dm').some((m) => m.run?.status === 'done' && m.text.trim().length > 0))

    // His prompt: the team, and the tools that hand work over.
    const first = turns.find((t) => t.system.includes('Você é Tuca'))!
    expect(`${first.system}\n${first.prompt}`).toContain('## O time')
    expect(`${first.system}\n${first.prompt}`).toContain('- @duda · Duda, Atendimento')
    expect(by(tuca.id, 'tuca-dm').flatMap((m) => m.run?.steps.map((x) => x.label) ?? [])).toContain('Pediu a Duda')

    // One request, to Duda, in her own DM with the person: nobody else was called.
    const asked = by(tuca.id, 'tuca-dm').flatMap((m) => m.run?.delegations ?? []).map((x) => db.delegation(x.id)!)
    expect(asked).toHaveLength(1)
    expect(asked[0]).toMatchObject({ from: tuca.id, to: 'duda', conversationId: dmOf('duda'), originConversationId: 'tuca-dm', state: 'done' })
    expect(by('nina')).toHaveLength(0)

    // Duda was told whose request it is: the person's, through him.
    const hers = turns.find((t) => t.system.includes('Você é Duda'))!
    expect(hers.prompt).toContain('A mensagem acima é um pedido de Edu, que chegou por Tuca')

    // What she ended with came back to his conversation, and he was called again to close it.
    const back = turns.filter((t) => t.system.includes('Você é Tuca')).at(-1)!
    expect(back.prompt).toContain('Voltou do que você pediu ao seu time')
    expect(by(tuca.id, 'tuca-dm').at(-1)!.run?.status).toBe('done')
  })

  it('what he delivered stays in his sight: the next message there reads it, nothing goes into a thread', async () => {
    db.saveAgent(agent('duda', { role: 'Atendimento' }))
    const r = runner()
    await r.send('tuca-dm', 'delegue a @duda: responda as avaliações do iFood')
    await r.idle()
    await until(() => by(tuca.id, 'tuca-dm').some((m) => m.run?.status === 'done' && m.text.trim().length > 0 && !m.run?.replyTo))
    await r.idle()
    expect(by(tuca.id, 'tuca-dm').every((m) => !m.threadId)).toBe(true)
    await r.send('tuca-dm', 'manda um oi')
    await r.idle()
    const next = turns.filter((t) => t.system.includes('Você é Tuca')).at(-1)!
    expect(`${next.system}\n${next.prompt}`).toContain('Pronto: o time terminou o que pedi.')
  })

  it('going on with a request in the reply that made it is still one request: one line under the message, and he is told to stop', async () => {
    db.saveAgent(agent('nina', { role: 'Conteúdo' }))
    const r = runner(true)
    // A model that doesn't end after asking: it saves a memory, then "confirms" the request it has just made.
    await r.send('tuca-dm', 'delegue a @nina: demore 1 s e escreva o aviso do feriado (e confirme)')
    await r.idle()
    await until(() => by(tuca.id, 'tuca-dm').some((m) => !!m.run?.delegations?.length && m.run.status === 'done'))

    const asking = by(tuca.id, 'tuca-dm').find((m) => !!m.run?.delegations?.length)!
    // The request and one follow-up went out, to the same request...
    expect(asking.run!.steps.map((x) => x.label).filter((l) => /Nina/.test(l))).toEqual(['Pediu a Nina', 'Continuou com Nina'])
    // ...and the person sees it once.
    expect(asking.run!.delegations).toHaveLength(1)
    // What the memory tool answered after the request: nothing to go on with, and no repeating it.
    expect(asking.text).toContain('Guardado.')
    expect(asking.text).toContain('Encerre sem texto, sem repetir nem confirmar pedido nenhum.')
    // A second follow-up on the same request, in the same reply, does not go out: Nina got two messages, not three.
    expect(asking.text).toContain('Um complemento por pedido')
    expect(by(tuca.id, dmOf('nina')).map((m) => m.text.split('\n').at(-1))).toEqual(['demore 1 s e escreva o aviso do feriado (e confirme)', 'Só confirmando: siga o pedido anterior.'])
    // And "Ok" is not a question: no card is left waiting on the person.
    expect(asking.text).toContain('"Ok" não é uma pergunta.')
    expect(asking.run).toMatchObject({ status: 'done' })
    expect(asking.run!.questions ?? []).toHaveLength(0)
    expect(asking.run!.question).toBeUndefined()
  })

  it('he is told to end on a short sentence after asking, and what a part gets of the whole request says it is only context', async () => {
    db.saveAgent(agent('nina', { role: 'Conteúdo' }))
    const r = runner()
    await r.send('tuca-dm', 'delegue a @nina: escreva o aviso do sábado')
    await r.idle()
    await until(() => by(tuca.id, 'tuca-dm').some((m) => m.run?.status === 'done' && m.text.trim().length > 0))
    const hers = turns.find((t) => t.system.includes('Você é Nina'))!
    expect(hers.prompt).toContain('O que Edu pediu no começo:\n')
    expect(hers.prompt).toContain('Isto é o pedido inteiro, pra você ter o contexto. A sua parte é só o que a mensagem acima pede: o que ela não pede pode estar com outro agente, não faça.')
    // What comes back to him: he delivers it whole, in his own reply.
    const back = turns.filter((t) => t.system.includes('Você é Tuca')).at(-1)!
    expect(back.prompt).toContain('Entregue a Edu. O que Edu pediu pra ter em mãos (um texto, um número, uma lista) vai inteiro na sua resposta')
    expect(back.prompt).toContain('nunca troque a entrega por uma pergunta')
    expect(back.prompt).not.toContain('Não copie as respostas inteiras')
  })
})
