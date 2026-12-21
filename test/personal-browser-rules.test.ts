import { describe, expect, it } from 'vitest'
import { cookieOfSite, laneAgent, laneKey, onSite, siteOf, siteOrigins } from '../src/shared/lane'
import type { Agent } from '../src/shared/types'
import { systemPrompt } from '../src/core/context'

const lia = (extra: Partial<Agent> = {}): Agent => ({
  id: 'a1', name: 'Lia', handle: 'lia', role: 'Contas', color: 'rose', instructions: '', modelId: 'opus', effort: 'high',
  limit: 1_000_000, used: 0, grants: {}, memory: 'read', computer: false, browser: true, archived: false, ...extra
})

describe('a lane: one profile of one agent', () => {
  it('is the agent’s id, or the agent’s id with whose profile it is', () => {
    expect(laneKey('a1')).toBe('a1')
    expect(laneKey('a1', 'team')).toBe('a1~team')
    expect(laneKey('a1', 'ana')).toBe('a1~ana')
    for (const lane of ['a1', 'a1~team', 'a1~ana']) expect(laneAgent(lane)).toBe('a1')
    expect(laneAgent('.shot-12-34')).toBe('.shot-12-34')
  })

  it('knows a site by its host, and which cookies and pages are that site’s', () => {
    expect(siteOf('https://www.Banco.example/extrato?x=1')).toBe('banco.example')
    expect(siteOf('http://conta.luz.com.br:8443/')).toBe('conta.luz.com.br')
    for (const no of ['about:blank', 'file:///etc/passwd', 'chrome://settings', '', 'nada']) expect(siteOf(no), no).toBeUndefined()
    expect(onSite('https://conta.banco.example/a', 'banco.example')).toBe(true)
    expect(onSite('https://banco.example.evil.test/', 'banco.example')).toBe(false)
    // The site's own, a part of it, and the domain it is part of; never a stranger that ends the same.
    for (const d of ['banco.example', '.banco.example', 'login.banco.example', '.example']) expect(cookieOfSite(d, 'banco.example'), d).toBe(true)
    for (const d of ['outrobanco.example', 'banco.example.evil.test', 'evil-banco.example', '']) expect(cookieOfSite(d, 'banco.example'), d).toBe(false)
    expect(siteOrigins('banco.example')).toEqual(['https://banco.example', 'http://banco.example', 'https://www.banco.example', 'http://www.banco.example'])
  })
})

describe('what the agent is told about its profile', () => {
  const settings = { workspaceName: 'Ana', context: '' }
  const conv = { id: 'c1', kind: 'channel' as const, name: 'geral', members: ['a1'], createdAt: 0 }
  const prompt = (browserProfile?: 'person' | 'team'): string => systemPrompt({ agent: lia(), settings, conversation: conv, peers: [], browser: true, ...(browserProfile ? { browserProfile } : {}) })

  it('in a person’s own conversation: the profile is theirs, and stays there', () => {
    const p = prompt('person')
    expect(p).toContain('Nesta conversa o seu navegador é o perfil de Ana')
    expect(p).toContain('os logins do Cofre que são de Ana funcionam')
    expect(p).toContain('Nos canais e nas outras conversas você usa o perfil do time, sem nada de Ana')
    expect(p).not.toContain('Só um admin pode assumir')
  })

  it('anywhere else: the team’s profile, never asking someone to sign in there, and the way to their own', () => {
    const p = prompt('team')
    expect(p).toContain('Aqui o seu navegador é o perfil do time: só os logins do time funcionam')
    expect(p).toContain('nunca peça pra entrar aqui')
    expect(p).toContain('continue_in_dm')
    expect(p).toContain('Só um admin pode assumir o navegador do time')
    expect(p).not.toContain('perfil de Ana')
  })

  it('alone it is told nothing of profiles', () => {
    const p = prompt()
    expect(p).toContain('## Seu navegador')
    expect(p).not.toContain('perfil do time')
    expect(p).not.toContain('o perfil de Ana')
  })
})
