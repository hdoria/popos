import { beforeEach, expect, test, vi } from 'vitest'
import type { Server } from '../../app/Servers'
import { Refusal, Store } from '../../app/Store'
import { AgentAccess } from '../AgentAccess'
import { type AgentFields, agentFields, newAgent } from '../AgentForm'
import { Link } from '../Link'
import { Agent, type JSON, Snapshot } from '../Models'
import { Event } from '../Wire'

const { call } = vi.hoisted(() => ({ call: vi.fn() }))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string, ...args: unknown[]) => [x, ...args].join('|') }))
vi.mock('../../app/Notifications', () => ({ Notifications: { token: async () => null, leave() {} } }))
vi.mock('../../app/Offline', () => ({
  Offline: class {
    pending = []
    chatPins = () => new Set<string>()
    favorites = () => []
    muted = () => []
    recent = () => null
    cache() {}
    conversations = () => new Set<string>()
  },
}))
vi.mock('../Link', () => ({
  Link: class {
    call = call
    static Failure = { Refused: class { constructor(readonly why: string) {} }, SignedOut: class {}, Timeout: class {} }
  },
}))

const manager = { service: 'available', manage: true }
const ALL = ['createAgent', 'updateAgent', 'draftAgent', 'aiOptions', 'setChannelMembers']
const team = (agents: JSON | undefined, methods = ALL, role = 'member'): Snapshot =>
  Snapshot.decode({
    you: 'me',
    people: [{ id: 'o', role: 'owner' }, { id: 'me', role }],
    agents: [{ id: 'a1', name: 'Lia', handle: 'lia', color: 'teal', instructions: 'Pesquise.', effort: 'low', web: false }],
    conversations: [
      { id: 'c1', kind: 'channel', name: 'geral', members: ['a1', 'a2'], createdBy: 'me' },
      { id: 'c2', kind: 'channel', name: 'vendas', members: ['a2'], createdBy: 'me' },
    ],
    postgres: { methods, ...(agents !== undefined && { agents }) },
  })

/** The team, with one more agent. */
const joined = (agent: Record<string, JSON>, snapshot = team(manager)): Snapshot => ({ ...snapshot, agents: [...snapshot.agents, Agent.decode(agent)] }) as Snapshot

/** `later`: what the server says from the second reading on. */
async function open(snapshot: Snapshot, answers: Record<string, (p: Record<string, JSON>) => JSON> = {}, later = snapshot) {
  const store = new Store({ id: 's', origin: 'http://localhost', pin: null } as Server, 'test')
  const sent: [string, JSON][] = []
  let read = 0
  call.mockImplementation(async (method: string, p: Record<string, JSON>) => {
    if (method === 'snapshot') return read++ === 0 ? snapshot : later
    sent.push([method, p])
    return answers[method]?.(p) ?? null
  })
  await store.reload()
  return { store, sent }
}

beforeEach(() => call.mockReset())

test('who manages agents is what the server says, not the role', async () => {
  const may = async (...of: Parameters<typeof team>) => (await open(team(...of))).store.managesAgents
  expect(await may(manager)).toBe(true)
  expect(await may({ service: 'available', manage: false }, ALL, 'admin')).toBe(false)
  expect(await may(undefined, ALL, 'admin')).toBe(false)
  expect(await may({ manage: 'true' }, ALL, 'admin')).toBe(false)
  expect(await may(manager, ['createAgent'])).toBe(false)
})

test('a draft is offered while an AI service answers', async () => {
  const drafts = async (...of: Parameters<typeof team>) => (await open(team(...of))).store.draftsAgents
  expect(await drafts(manager)).toBe(true)
  expect(await drafts({ service: 'unavailable', manage: true })).toBe(false)
  expect(await drafts(manager, ['createAgent', 'updateAgent'])).toBe(false)
})

test('losing the access hides it at once', async () => {
  const { store } = await open(team(manager))
  const e = Event.decode({ type: 'agent_access', access: { service: 'available', manage: false } })
  ;(store as unknown as { apply(e: Event): void }).apply(e as Event)
  expect(store.managesAgents).toBe(false)
})

test('an agent is made, then put in its channels', async () => {
  const { store, sent } = await open(team(manager), { createAgent: () => ({ id: 'novo', name: 'Ana' }) }, joined({ id: 'novo', name: 'Ana' }))
  const f: AgentFields = { ...newAgent, name: 'Ana', handle: 'ana', instructions: 'Escreva.', channels: new Set(['c2']) }
  expect(await store.createAgent(f, false)).toBe('novo')
  expect(sent).toEqual([
    ['createAgent', { name: 'Ana', look: { color: 'teal' }, instructions: 'Escreva.' }],
    ['setChannelMembers', { id: 'c2', agentIds: ['a2', 'novo'] }],
  ])
})

test('a channel that refuses does not undo the agent, nor asks for it again', async () => {
  const { store } = await open(team(manager), {
    createAgent: () => ({ id: 'novo' }),
    setChannelMembers: () => { throw new Link.Failure.Refused('You may not do that.') },
  }, joined({ id: 'novo', name: 'Ana' }))
  expect(await store.createAgent({ ...newAgent, name: 'Ana', channels: new Set(['c2']) }, false)).toBe('novo')
  expect(store.problem).toContain('#vendas')
})

test('a change sends what changed, and nothing when nothing did', async () => {
  const { store, sent } = await open(team(manager))
  const a = store.agents[0]
  const was = agentFields(a, store.conversations)
  await store.updateAgent(a, was, was)
  expect(sent).toEqual([])
  await store.updateAgent(a, was, { ...was, role: 'Pesquisa', channels: new Set() })
  expect(sent).toEqual([
    ['updateAgent', { id: 'a1', role: 'Pesquisa' }],
    ['setChannelMembers', { id: 'c1', agentIds: ['a2'] }],
  ])
})

test('a refusal reaches the form in the words of the server', async () => {
  const { store } = await open(team(manager), { updateAgent: () => { throw new Link.Failure.Refused('That name or handle is already in use.') } })
  const a = store.agents[0]
  const was = agentFields(a, store.conversations)
  await expect(store.updateAgent(a, was, { ...was, name: 'Ana' })).rejects.toEqual(new Refusal('That name or handle is already in use.'))
})

test('a draft goes with the model chosen for the agent', async () => {
  const { store, sent } = await open(team(manager), { draftAgent: () => ({ role: 'Atendimento', instructions: 'Responda.', access: [] }) })
  const draft = await store.draftAgent('  responder clientes ', { provider: 'openai', model: 'gpt-6-luna' })
  expect([draft.role, draft.instructions]).toEqual(['Atendimento', 'Responda.'])
  await store.draftAgent('responder clientes', null)
  expect(sent).toEqual([
    ['draftAgent', { job: 'responder clientes', ai: { provider: 'openai', model: 'gpt-6-luna' } }],
    ['draftAgent', { job: 'responder clientes' }],
  ])
})

test('an agent is edited, brought back, or left alone', () => {
  const agent = (f: object) => Agent.decode({ id: 'a', ...f })
  const access = new AgentAccess(true, true)
  expect(access.offers(agent({}))).toBe('edit')
  expect(access.offers(agent({ archived: true }))).toBe('restore')
  expect(access.offers(agent({ archived: true, deleted: true }))).toBeNull()
  expect(access.offers(agent({ kind: 'tuca' }))).toBeNull()
  expect([agent({}), agent({ archived: true })].map((a) => new AgentAccess().offers(a))).toEqual([null, null])
})

test('an agent this person does not see is made, and nothing says it went into a channel', async () => {
  const { store, sent } = await open(team(manager), { createAgent: () => ({ id: 'novo', name: 'Ana' }) })
  expect(await store.createAgent({ ...newAgent, name: 'Ana', channels: new Set(['c2']) }, false)).toBeNull()
  expect(sent.map(([method]) => method)).toEqual(['createAgent'])
  expect(store.problem).toBe('%@ foi criado, mas você ainda não vê esse agente. Peça acesso ao dono ou a um administrador.|Ana')
})

test('asked again after an answer that never came, the agent already made is the one used', async () => {
  const lost = () => { throw new Error('offline') }
  const ana = { id: 'novo', name: 'Ana', handle: 'ana', color: 'teal', instructions: 'Escreva.' }
  const { store, sent } = await open(team(manager), { createAgent: lost }, joined(ana))
  const f: AgentFields = { ...newAgent, name: 'Ana', handle: 'ana', instructions: 'Escreva.', channels: new Set(['c2']) }
  await expect(store.createAgent(f, false)).rejects.toMatchObject({ offline: true })
  expect(await store.createAgent({ ...f, role: 'Redatora' }, false)).toBe('novo')
  expect(sent).toEqual([
    ['createAgent', { name: 'Ana', look: { color: 'teal' }, instructions: 'Escreva.' }],
    ['updateAgent', { id: 'novo', role: 'Redatora' }],
    ['setChannelMembers', { id: 'c2', agentIds: ['a2', 'novo'] }],
  ])
  expect(store.madeBefore('Ana')).toBeNull()
})

test('asked again when it was not made, or with another name, it is made then', async () => {
  let fails = true
  const { store, sent } = await open(team(manager), { createAgent: (p) => { if (fails) throw new Error('offline'); return { id: 'novo', name: p.name } } }, joined({ id: 'novo', name: 'Bia' }))
  await expect(store.createAgent({ ...newAgent, name: 'Ana', handle: 'ana' }, false)).rejects.toMatchObject({ offline: true })
  fails = false
  expect(await store.createAgent({ ...newAgent, name: 'Bia', handle: 'bia' }, false)).toBe('novo')
  expect(sent.map(([method]) => method)).toEqual(['createAgent', 'createAgent'])
})

test('what may be done to an agent takes the methods too', async () => {
  const offered = async (...of: Parameters<typeof team>) => { const { store } = await open(team(...of)); return store.offers(store.agents[0]) }
  expect(await offered(manager)).toBe('edit')
  expect(await offered(manager, ['createAgent'])).toBeNull()
  expect(await offered({ service: 'available', manage: false }, ALL, 'admin')).toBeNull()
})

test('a draft that takes too long says so, and not that there is no connection', async () => {
  const { store } = await open(team(manager), { draftAgent: () => { throw new Link.Failure.Timeout() } })
  await expect(store.draftAgent('responder clientes', null)).rejects.toMatchObject({ why: 'O rascunho está demorando demais. Tente de novo daqui a pouco.' })
  const { store: other } = await open(team(manager), { draftAgent: () => { throw new Error('offline') } })
  await expect(other.draftAgent('responder clientes', null)).rejects.toMatchObject({ offline: true })
})

test('news about the AI services makes the models be read again', async () => {
  const { store } = await open(team(manager))
  const before = store.aiRevision
  ;(store as unknown as { apply(e: Event | null): void }).apply(Event.decode({ type: 'ai' }))
  expect(store.aiRevision).toBe(before + 1)
})
