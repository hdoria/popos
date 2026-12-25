import { expect, test } from 'vitest'
import { type AgentFields, JobDraft, agentFields, changes, channelChanges, creation, editsChannel, freeHandle, handleFrom, handleProblem, newAgent, withAvatar, withColor } from '../AgentForm'
import { Agent, Conversation, Person, parseJSON } from '../Models'

const lia = Agent.decode(parseJSON(`{
  "id": "a1", "name": "Lia", "handle": "lia", "role": "Pesquisa", "color": "teal", "customColor": "#112233",
  "avatar": {"id": "controller"}, "avatarFinish": "felt", "instructions": "Pesquise.", "effort": "medium", "web": true,
  "ai": {"provider": "openai", "model": "gpt-6-luna", "account": "c1"}, "modelId": "", "limit": 0, "grants": {}
}`))
const channel = (id: string, members: string[], more: object = {}) => new Conversation({ id, name: id, members, ...more })
const conversations = [channel('geral', ['a1', 'a2']), channel('vendas', ['a2']), new Conversation({ id: 'dm', kind: 'dm', name: 'a1', members: ['a1'] })]
const was = agentFields(lia, conversations)

test('an agent opens as it is', () => {
  expect(was).toEqual({
    name: 'Lia', handle: 'lia', role: 'Pesquisa', instructions: 'Pesquise.', effort: 'medium', web: true,
    look: { color: 'teal', customColor: '#112233', avatar: { id: 'controller' }, avatarFinish: 'felt' },
    ai: { provider: 'openai', model: 'gpt-6-luna', account: 'c1' },
    channels: new Set(['geral']),
  })
})

test('nothing changed, nothing sent', () => {
  expect(changes('a1', was, agentFields(lia, conversations))).toBeNull()
  expect(changes('a1', was, { ...was, name: ' Lia ', handle: '' })).toBeNull()
})

test.each<[Partial<AgentFields>, object]>([
  [{ name: 'Ana ' }, { name: 'Ana' }],
  [{ handle: 'ana' }, { handle: 'ana' }],
  [{ role: '' }, { role: '' }],
  [{ instructions: 'Outra coisa.' }, { instructions: 'Outra coisa.' }],
  [{ effort: 'high' }, { effort: 'high' }],
  [{ web: false }, { web: false }],
  [{ ai: null }, { ai: null }],
  [{ ai: { provider: 'openai', model: 'gpt-6-luna' } }, { ai: { provider: 'openai', model: 'gpt-6-luna' } }],
  [{ look: withColor(was.look, 'rose') }, { look: { color: 'rose', avatar: { id: 'controller' }, avatarFinish: 'felt' } }],
  // The server refuses a finish with no character.
  [{ look: withAvatar(was.look, null) }, { look: { color: 'teal', customColor: '#112233' } }],
  [{ look: withAvatar(was.look, { id: 'barbell' }) }, { look: { color: 'teal', customColor: '#112233', avatar: { id: 'barbell' }, avatarFinish: 'felt' } }],
])('sends only what changed: %j', (change, sent) => {
  expect(changes('a1', was, { ...was, ...change })).toEqual({ id: 'a1', ...sent })
})

test('a new agent says only what the person chose', () => {
  const f = { ...newAgent, name: ' Ana ', handle: 'ana', instructions: 'Escreva.' }
  expect(creation(f, false)).toEqual({ name: 'Ana', look: { color: 'teal' }, instructions: 'Escreva.' })
  expect(creation({ ...f, role: 'Redatora', effort: 'high', ai: { provider: 'openai', model: 'gpt-6-luna' } }, true)).toEqual({
    name: 'Ana', handle: 'ana', look: { color: 'teal' }, instructions: 'Escreva.', role: 'Redatora', effort: 'high', ai: { provider: 'openai', model: 'gpt-6-luna' },
  })
})

test('a channel keeps its other agents, those that came in while the form was open too', () => {
  const now = { ...was, channels: new Set(['vendas']) }
  const later = [channel('geral', ['a1', 'a2', 'a3']), channel('vendas', ['a2', 'a4'])]
  expect(channelChanges('a1', was, now, later)).toEqual([
    { id: 'geral', agentIds: ['a2', 'a3'] },
    { id: 'vendas', agentIds: ['a2', 'a4', 'a1'] },
  ])
  // Asked again after half of it went through: only what is missing.
  expect(channelChanges('a1', was, now, [channel('geral', ['a2']), channel('vendas', ['a2'])])).toEqual([{ id: 'vendas', agentIds: ['a2', 'a1'] }])
  // What the person didn't touch isn't theirs to put back.
  expect(channelChanges('a1', was, was, [channel('geral', ['a2'])])).toEqual([])
})

test('a channel is changed by its maker, and by an administrator when it is open to everyone', () => {
  const people = [new Person({ id: 'o', role: 'owner' }), new Person({ id: 'adm', role: 'admin' }), new Person({ id: 'm', role: 'member' })]
  const may = (you: string, more: object) => editsChannel(channel('x', [], more), you, people)
  expect([may('m', { createdBy: 'm' }), may('m', { createdBy: 'o' }), may('adm', { createdBy: 'm' }), may('o', {})]).toEqual([true, false, true, true])
  expect([may('adm', { createdBy: 'm', closed: true }), may('m', { createdBy: 'm', closed: true }), may('m', { createdBy: 'm', pair: true })]).toEqual([false, true, false])
  const c = Conversation.decode(parseJSON('{"id":"c","kind":"channel","name":"c","people":[{"id":"m","since":1}]}'))
  expect([c.closed, c.pair]).toEqual([true, false])
})

test('handles: from the name, free, and refused before the server does', () => {
  expect(handleFrom('Ana Lúcia (Vendas)')).toBe('ana-lucia-vendas')
  expect(handleFrom('日本')).toBe('')
  const team = [lia, new Agent({ id: 'a2', handle: 'lia-2' })]
  expect(freeHandle('Lia', team)).toBe('lia-3')
  expect(freeHandle('Bia', team)).toBe('bia')
  expect([handleProblem('lia', 'a1', team), handleProblem('lia', null, team), handleProblem('L', null, team)]).toEqual([null, 'taken', 'invalid'])
})

test('a draft fills the form, and what can not be read is left out', () => {
  const draft = JobDraft.decode(parseJSON('{"role":"Pesquisa","instructions":"Pesquise.","access":[{"kind":"wiki","what":"preços"},{"kind":"wiki"},3]}'))
  expect(draft).toEqual(new JobDraft('Pesquisa', 'Pesquise.', [{ kind: 'wiki', what: 'preços' }]))
  expect(JobDraft.decode(parseJSON('[]'))).toEqual(new JobDraft('', '', []))
  expect(['  curto  ', 'responder clientes', 'x'.repeat(2001)].map(JobDraft.takes)).toEqual([false, true, false])
})
