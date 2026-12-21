import { beforeEach, describe, expect, it } from 'vitest'
import type { Agent } from '../src/shared/types'
import { askKind } from '../src/shared/org'
import { setLang } from '../src/shared/lang'
import { askTask, teamSection } from '../src/core/delegations'
import { tucaAgent, tucaHello, tucaInstructions } from '../src/core/tuca'

const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({ id, name: id[0]!.toUpperCase() + id.slice(1), handle: id, role: '', color: 'sky', instructions: '', modelId: 'sonnet', effort: 'low', limit: 1_000_000, used: 0, grants: {}, memory: 'auto', computer: false, archived: false, ...extra })
let tuca: Agent

beforeEach(() => {
  setLang('pt')
  tuca = tucaAgent('sonnet', [])
})

describe('who the Tuca is now', () => {
  it('has no monthly limit of his own, remembers, and says what he does in both languages', () => {
    expect(tuca).toMatchObject({ limit: 0, memory: 'auto', kind: 'tuca', web: true, computer: true, computerKind: 'linux', grants: {} })
    for (const lang of ['pt', 'en'] as const) {
      setLang(lang)
      expect(tucaInstructions()).toContain(lang === 'pt' ? 'quem recebe os pedidos da pessoa' : "takes the person's requests")
      expect(tucaInstructions()).toContain('delegate')
      expect(tucaInstructions()).toContain(lang === 'pt' ? 'você lê só o que volta dos pedidos que você mesmo fez' : 'you read only what comes back from the requests you made yourself')
      expect(tucaHello()).toContain(lang === 'pt' ? 'eu passo pra quem do time faz' : 'I pass it to whoever on the team does it')
    }
    setLang('pt')
  })
})

describe('what the Tuca is told of the team', () => {
  it('lists everyone by what they do, with the sectors and the entry point, and nothing of a tree of his own', () => {
    const team = [
      tuca,
      agent('orion', { entry: true, role: 'Coordena' }),
      agent('bento', { reportsTo: 'orion', role: 'Engenharia', sectorName: 'Engenharia', sectorDoes: 'código e deploy' }),
      agent('nico', { reportsTo: 'bento', role: 'Backend' }),
      agent('duda', { role: 'Atendimento', instructions: 'Você responde clientes.' }),
      agent('velho', { archived: true })
    ]
    const text = teamSection({ agent: tuca, agents: team, conversations: [], connectors: [], open: [], me: 'Edu' })!
    expect(text).toMatch(/^## O time\n/)
    expect(text).toContain('Você recebe os pedidos de Edu e passa cada um a quem faz, com delegate.')
    expect(text).toContain('- @orion · Orion, Coordena · acessa: nenhum sistema externo · porta de entrada')
    expect(text).toContain('- @bento · Bento, Engenharia · acessa: nenhum sistema externo · chefe do Engenharia (resolve: código e deploy)')
    expect(text).toContain('- @nico · Nico, Backend · acessa: nenhum sistema externo · responde a Bento')
    expect(text).toContain('- @duda · Duda, Atendimento: Você responde clientes.')
    expect(text).toContain('Orion é a porta de entrada que Edu escolheu')
    expect(text).not.toContain('velho')
    expect(text).not.toContain('@tuca')
    expect(text).not.toContain('## Outros agentes')
    expect(text).not.toContain('## Seu time')
  })

  it('with no one yet, says so and builds the first instead of forcing a request', () => {
    const text = teamSection({ agent: tuca, agents: [tuca], conversations: [], connectors: [], open: [], me: 'Edu' })!
    expect(text).toContain('Ainda não tem ninguém no time')
    expect(text).toContain('propose_agent')
    setLang('en')
    expect(teamSection({ agent: tuca, agents: [tuca], conversations: [], connectors: [], open: [], me: 'Edu' })).toContain('There is no one on the team yet')
    setLang('pt')
  })

  it("a request of his is the person's own, arriving through him", () => {
    const team = [tuca, agent('bento'), agent('nico', { reportsTo: 'bento' }), agent('duda')]
    expect(askKind(team, tuca.id, 'duda')).toBe('front')
    expect(askKind(team, tuca.id, 'bento')).toBe('front')
    expect(askKind(team, 'bento', 'nico')).toBe('down') // the tree's own ways stay
    expect(askTask(tuca, 'Edu', undefined, 'front', undefined, false)).toContain('A mensagem acima é um pedido de Edu, que chegou por Tuca')
    expect(askTask(tuca, 'Edu', undefined, 'front', undefined, true)).toContain('ou passe a quem do seu time faz')
    setLang('en')
    expect(askTask(tuca, 'Edu', undefined, 'front', undefined, false)).toContain('The message above is a request from Edu, which came through Tuca')
    setLang('pt')
  })
})
