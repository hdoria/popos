import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import {
  type AgentFields, AgentLimits, JobDraft, agentFields, askDraft, changes, channelChanges, clip, creation, dropDraft, editsChannel, formProblem, freeHandle, handleFrom, handleProblem,
  firstAsked, inTest, madeAfterAll, newAgent, openForm, overwrites, readsWiki, savesForm, shownInTest, takeDraft, wikiKnown, withAvatar, withColor, withWiki,
} from '../AgentForm'
import { AGENT_MEMORY_LIMIT } from '../AgentMemories'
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
    wiki: 'none', testing: false,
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
  [{ wiki: 'read' }, { wiki: 'read' }],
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

test('a new agent starts in test and without the wiki, and each choice is sent only when made', () => {
  expect(firstAsked).toEqual({ ...newAgent, testing: true })
  const f = { ...firstAsked, name: 'Ana', instructions: 'Escreva.' }
  const plain = { name: 'Ana', look: { color: 'teal' }, instructions: 'Escreva.' }
  expect(creation(f, false)).toEqual({ ...plain, testing: true })
  expect(creation({ ...f, testing: false }, false)).toEqual(plain)
  expect(creation({ ...f, testing: false, wiki: 'read' }, false)).toEqual({ ...plain, wiki: 'read' })
})

test('what an agent reads of the wiki changes only when the person changes it', () => {
  const reading = (wiki: string) => agentFields(Agent.decode({ id: 'a', wiki }), [])
  const [none, read, newer] = ['none', 'read', 'write'].map(reading)
  expect([none, read, newer].map(readsWiki)).toEqual([false, true, false])
  expect([none, read, newer].map(wikiKnown)).toEqual([true, true, false])
  expect(changes('a', read, withWiki(read, read, false))).toEqual({ id: 'a', wiki: 'none' })
  expect(changes('a', none, withWiki(none, none, true))).toEqual({ id: 'a', wiki: 'read' })
  // One this app doesn't know goes with nothing else, and comes back when the person changes their mind.
  expect(changes('a', newer, { ...newer, role: 'Outra' })).toEqual({ id: 'a', role: 'Outra' })
  const chosen = withWiki(newer, newer, true)
  expect(changes('a', newer, chosen)).toEqual({ id: 'a', wiki: 'read' })
  expect(changes('a', newer, withWiki(chosen, newer, false))).toBeNull()
})

test('an agent in test is shown so while it is on the team, not in the archive', () => {
  const agent = (f: object) => Agent.decode({ id: 'a', ...f })
  expect([agent({ testing: true }), agent({ testing: true, archived: true }), agent({})].map(shownInTest)).toEqual([true, false, false])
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

test('a field takes as much as the server does', () => {
  // test/mobile-agent-limits.test.ts, at the root, holds the file to the server.
  expect({ ...AgentLimits, memory: AGENT_MEMORY_LIMIT }).toEqual(JSON.parse(readFileSync(new URL('../../../../../test/fixtures/agent-limits.json', import.meta.url), 'utf8')))
})

test('an agent in test says so', () => {
  expect([lia, Agent.decode({ id: 'a', testing: true }), Agent.decode({ id: 'a', testing: 'true' })].map(inTest)).toEqual([false, true, false])
})

test('text is cut as the server counts it, and never through the middle of a character', () => {
  expect(clip('x'.repeat(41), 40)).toHaveLength(40)
  expect(clip(`${'x'.repeat(39)}😀`, 40)).toBe('x'.repeat(39))
  expect(clip('😀'.repeat(21), 40)).toBe('😀'.repeat(20))
  expect(clip('Ana', 40)).toBe('Ana')
})

test('what keeps the form from being saved is told', () => {
  const team = [lia, Agent.decode({ id: 'a2', name: 'João  Paulo', handle: 'jp', archived: true })]
  const of = (f: Partial<AgentFields>, id: string | null = null, from = newAgent) => formProblem({ ...from, ...f }, from, id, team)
  expect(of({})).toBeNull()
  // A name that gives no handle.
  expect(of({ name: '日本', handle: '' })).toBe('handle-invalid')
  expect(of({ name: 'Ana', handle: 'a' })).toBe('handle-invalid')
  expect(of({ name: 'Ana', handle: 'lia' })).toBe('handle-taken')
  expect(of({ name: ' joão paulo ', handle: 'joao' })).toBe('name-taken')
  expect(of({ name: 'Ana', handle: 'ana' })).toBeNull()
  // The agent's own name isn't taken, nor is one it already had.
  expect(of({ role: 'Outra' }, 'a1', was)).toBeNull()
  expect(of({ name: 'LIA' }, 'a1', was)).toBeNull()
  expect(of({ name: 'João Paulo' }, 'a1', was)).toBe('name-taken')
})

const draft = new JobDraft('Pesquisa', 'Pesquise.', [])

test('nothing is saved while a draft is being written, nor without a name', () => {
  const form = openForm({ ...newAgent, name: 'Ana', handle: 'ana' })
  const saves = (s: typeof form) => savesForm(s, newAgent, null, [lia])
  expect(saves(form)).toBe(true)
  expect(saves(askDraft(form))).toBe(false)
  expect(saves(takeDraft(askDraft(form), draft))).toBe(true)
  expect(saves(dropDraft(askDraft(form)))).toBe(true)
  expect(saves(openForm(newAgent))).toBe(false)
  expect(saves(openForm({ ...newAgent, name: 'Lia', handle: 'lia' }))).toBe(false)
})

test('a draft fills what was as it was when asked for, and keeps what was typed meanwhile', () => {
  const asked = askDraft(openForm({ ...newAgent, name: 'Ana', role: 'Antigo' }))
  const filled = takeDraft(asked, draft)
  expect(filled).toEqual({ fields: { ...newAgent, name: 'Ana', role: 'Pesquisa', instructions: 'Pesquise.' }, asked: null, draft, kept: false })
  const typed = takeDraft({ ...asked, fields: { ...asked.fields, name: 'Bia', instructions: 'O que eu escrevi.' } }, draft)
  expect(typed.fields).toEqual({ ...newAgent, name: 'Bia', role: 'Pesquisa', instructions: 'O que eu escrevi.' })
  expect(typed.kept).toBe(true)
  const named = takeDraft({ ...asked, fields: { ...asked.fields, role: 'Redatora' } }, draft)
  expect([named.fields.role, named.fields.instructions, named.kept]).toEqual(['Redatora', 'Pesquise.', true])
})

test('a draft that arrives after it stopped being waited for changes nothing', () => {
  const left = dropDraft(askDraft(openForm(newAgent)))
  expect(takeDraft(left, draft)).toEqual(left)
})

test('instructions that someone else changed meanwhile are not replaced unsaid', () => {
  const now = { ...was, instructions: 'As minhas.' }
  const current = (instructions: string) => Agent.decode({ id: 'a1', instructions })
  expect(overwrites(was, now, current('As de outra pessoa.'))).toBe(true)
  expect(overwrites(was, now, current('Pesquise.'))).toBe(false)
  expect(overwrites(was, was, current('As de outra pessoa.'))).toBe(false)
  // Saved already, and asked again because a channel didn't take it: the server keeps it trimmed.
  expect(overwrites(was, { ...was, instructions: 'As minhas. ' }, current('As minhas.'))).toBe(false)
})

test('an agent made by a call whose answer never came is found again', () => {
  const lost = { asked: { ...newAgent, name: 'Ana ', instructions: 'Escreva. ' }, before: new Set(['a1']) }
  const made = Agent.decode({ id: 'novo', name: 'Ana', instructions: 'Escreva.' })
  expect(madeAfterAll(lost, 'Ana', [lia, made])).toBe(made)
  expect(madeAfterAll(lost, 'Bia', [lia, made])).toBeNull()
  expect(madeAfterAll(lost, 'Ana', [lia])).toBeNull()
  // One that was here before, or that someone else made with the same name, is another.
  expect(madeAfterAll({ ...lost, before: new Set(['novo']) }, 'Ana', [made])).toBeNull()
  expect(madeAfterAll(lost, 'Ana', [Agent.decode({ id: 'x', name: 'Ana', instructions: 'Outra coisa.' })])).toBeNull()
  expect(madeAfterAll(null, 'Ana', [made])).toBeNull()
})
