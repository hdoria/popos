import { readFileSync } from 'node:fs'
import { expect, test } from 'vitest'
import {
  type AgentFields, AgentLimits, JobDraft, agentFields, agreed, askDraft, changes, channelChanges, clip, creation, dropDraft, editsChannel, formProblem, freeHandle, handleFrom, handleProblem,
  firstAsked, inTest, isReleased, madeAfterAll, mayBeMade, nameInUse, newAgent, openForm, overwritten, readsWiki, savesForm, shownInTest, takeDraft, unseen, wikiChoices, wikiKnown, wikiReading,
  withAvatar, withColor, withWiki,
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
  expect(changes('a', read, withWiki(read, false))).toEqual({ id: 'a', wiki: 'none' })
  expect(changes('a', none, withWiki(none, true))).toEqual({ id: 'a', wiki: 'read' })
  expect(changes('a', none, withWiki(withWiki(none, true), false))).toBeNull()
  // One this app doesn't know goes with nothing else.
  expect(changes('a', newer, { ...newer, role: 'Outra' })).toEqual({ id: 'a', role: 'Outra' })
})

test('from a wiki choice the app does not know, not reading is one choice away, and so is leaving it', () => {
  const newer = agentFields(Agent.decode({ id: 'a', wiki: 'write' }), [])
  expect(wikiChoices(newer)).toEqual(['write', 'none', 'read'])
  expect(wikiChoices(newer).map((wiki) => changes('a', newer, { ...newer, wiki }))).toEqual([null, { id: 'a', wiki: 'none' }, { id: 'a', wiki: 'read' }])
  // Known, it is on or off.
  expect(['none', 'read'].map((wiki) => wikiChoices({ ...newer, wiki }))).toEqual([[], []])
})

test('what an agent reads of the wiki is told on its page, and one the app does not know is not told as nothing', () => {
  const reading = (f: object) => wikiReading(Agent.decode({ id: 'a', ...f }))
  expect([{ wiki: 'read' }, { wiki: 'none' }, {}, { wiki: 'write' }].map(reading)).toEqual(['read', null, null, 'unknown'])
})

test('a channel takes who is on the team, but for those in test', () => {
  const agent = (f: object) => Agent.decode({ id: 'a', ...f })
  expect([{}, { testing: true }, { archived: true }, { kind: 'tuca' }].map((f) => isReleased(agent(f)))).toEqual([true, false, false, false])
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
  // Without the accents and the capitals it is still that name.
  expect(of({ name: 'JOAO PAULO', handle: 'joao' })).toBe('name-taken')
  expect(of({ name: 'Líá', handle: 'outra' })).toBe('name-taken')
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
  expect(saves(askDraft(form, 1))).toBe(false)
  expect(saves(takeDraft(askDraft(form, 1), 1, draft))).toBe(true)
  expect(saves(dropDraft(askDraft(form, 1)))).toBe(true)
  expect(saves(openForm(newAgent))).toBe(false)
  expect(saves(openForm({ ...newAgent, name: 'Lia', handle: 'lia' }))).toBe(false)
})

test('a draft fills what was as it was when asked for, and keeps what was typed meanwhile', () => {
  const asked = askDraft(openForm({ ...newAgent, name: 'Ana', role: 'Antigo' }), 1)
  const filled = takeDraft(asked, 1, draft)
  expect(filled).toEqual({ fields: { ...newAgent, name: 'Ana', role: 'Pesquisa', instructions: 'Pesquise.' }, asked: null, draft, kept: false })
  const typed = takeDraft({ ...asked, fields: { ...asked.fields, name: 'Bia', instructions: 'O que eu escrevi.' } }, 1, draft)
  expect(typed.fields).toEqual({ ...newAgent, name: 'Bia', role: 'Pesquisa', instructions: 'O que eu escrevi.' })
  expect(typed.kept).toBe(true)
  const named = takeDraft({ ...asked, fields: { ...asked.fields, role: 'Redatora' } }, 1, draft)
  expect([named.fields.role, named.fields.instructions, named.kept]).toEqual(['Redatora', 'Pesquise.', true])
})

test('a draft that arrives after it stopped being waited for changes nothing, not even one asked for since', () => {
  const left = dropDraft(askDraft(openForm(newAgent), 1))
  expect(takeDraft(left, 1, draft)).toEqual(left)
  const again = askDraft(left, 2)
  expect(takeDraft(again, 1, draft)).toEqual(again)
  // Nor does the end of the one given up let the other go.
  expect(dropDraft(again, 1)).toEqual(again)
  expect(takeDraft(again, 2, draft).fields.role).toBe('Pesquisa')
})

const now = (f: Partial<AgentFields>): AgentFields => ({ ...was, ...f })
/** Lia as someone else left her. */
const theirs = (f: object): Agent => Agent.decode({ ...(lia.raw as object), ...f })

test.each<[string, Partial<AgentFields>, object]>([
  ['name', { name: 'Minha' }, { name: 'Dela' }],
  ['handle', { handle: 'minha' }, { handle: 'dela' }],
  ['role', { role: 'Meu' }, { role: 'Dela' }],
  ['instructions', { instructions: 'As minhas.' }, { instructions: 'As dela.' }],
  ['look', { look: { color: 'rose' } }, { customColor: '#445566' }],
  ['effort', { effort: 'high' }, { effort: 'low' }],
  ['web', { web: false }, { web: true }],
  ['wiki', { wiki: 'read' }, { wiki: 'write' }],
  ['ai', { ai: null }, { ai: { provider: 'openai', model: 'outro' } }],
])('saving over what someone else did to the %s meanwhile is told', (field, mine, other) => {
  const changed = field === 'web' ? [] : [field]
  expect(overwritten(was, now(mine), theirs(other))).toEqual(changed)
  // Not when only one of the two changed it, nor when both did the same.
  expect(overwritten(was, now(mine), lia)).toEqual([])
  expect(overwritten(was, was, theirs(other))).toEqual([])
  expect(overwritten(was, agentFields(theirs(other), conversations), theirs(other))).toEqual([])
})

test('all that would be lost is told at once, and what each one changed apart is not', () => {
  const current = theirs({ name: 'Dela', role: 'Dela', effort: 'high' })
  expect(overwritten(was, now({ name: 'Minha', role: 'Meu', instructions: 'As minhas.' }), current)).toEqual(['name', 'role'])
})

test('saved already, and asked again because a channel did not take it, there is no one else to tell of', () => {
  // The server keeps the texts trimmed, and the spaces of a name as one.
  const mine = now({ name: ' Ana  Lia ', role: 'Meu ', instructions: 'As minhas. ' })
  expect(overwritten(was, mine, theirs({ name: 'Ana Lia', role: 'Meu', instructions: 'As minhas.' }))).toEqual([])
})

/** The same table runs on the iPhone's Core, and on the server's own rule (Preferences.test.ts). */
const names = JSON.parse(readFileSync(new URL('../../../../name-cases.json', import.meta.url), 'utf8')) as { typed: string; kept: string }[]

test.each(names)('$typed, once saved, is not someone else’s: the server keeps it as $kept', ({ typed, kept }) => {
  expect(overwritten(was, now({ name: typed }), theirs({ name: kept }))).toEqual([])
  // A tab parts two words of a role, and goes from a name.
  const role = typed.includes('\t') ? 'Ana Prado' : kept
  expect(overwritten(was, now({ role: typed }), theirs({ role }))).toEqual([])
  const lost = { asked: { ...newAgent, name: typed, instructions: 'Escreva.' }, before: new Set<string>() }
  expect(madeAfterAll(lost, typed, [Agent.decode({ id: 'novo', name: kept, instructions: 'Escreva.' })])?.id).toBe('novo')
})

test('one emoji is not another', () => {
  expect(overwritten(was, now({ name: 'Ana 👩‍💻', role: 'Dev 👩‍💻' }), theirs({ name: 'Ana 👩‍🔬', role: 'Dev 👩‍🔬' }))).toEqual(['name', 'role'])
})

test('what the person chose to replace is asked no more, and what changed after they chose is', () => {
  const mine = now({ role: 'Meu', instructions: 'As minhas.' })
  const seen = theirs({ role: 'Dela' })
  const known = agreed(agentFields(seen, []), ['role'])
  expect(overwritten(was, mine, seen, known)).toEqual([])
  expect(overwritten(was, mine, theirs({ role: 'Dela', instructions: 'As dela.' }), known)).toEqual(['instructions'])
  expect(overwritten(was, mine, theirs({ role: 'Outra vez' }), known)).toEqual(['role'])
})

test('what the question did not name is still asked about when the person changes it later', () => {
  const current = theirs({ role: 'Dela', instructions: 'As dela.' })
  const mine = now({ instructions: 'As minhas.' })
  const shown = overwritten(was, mine, current)
  expect(shown).toEqual(['instructions'])
  // Saving failed, and then the role is changed too.
  const known = agreed(agentFields(current, []), shown)
  expect(overwritten(was, { ...mine, role: 'Meu' }, current, known, mine)).toEqual(['role'])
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

test('a name in use may be of the agent whose answer never came, only while this person could not see it', () => {
  const lost = { asked: { ...newAgent, name: 'Ana' }, before: new Set<string>() }
  const [picked, sees] = [new Person({ id: 'me', limited: true }), new Person({ id: 'me' })]
  expect(mayBeMade(lost, ' ana', picked, true)).toBe(true)
  // Whoever sees every agent, and just read them, would see it.
  expect(mayBeMade(lost, 'Ana', sees, true)).toBe(false)
  expect(mayBeMade(lost, 'Ana', sees, false)).toBe(true)
  expect(mayBeMade(lost, 'Ana', null, true)).toBe(true)
  expect(mayBeMade(lost, 'Bia', picked, true)).toBe(false)
  expect(mayBeMade(null, 'Ana', picked, true)).toBe(false)
})

test('the refusal of a name is known by the words of the server, in each of its languages', () => {
  // test/mobile-agent-name-taken.test.ts, at the root, holds the file to the server.
  const said = JSON.parse(readFileSync(new URL('../../../../../test/fixtures/agent-name-taken.json', import.meta.url), 'utf8')) as Record<string, string>
  expect(Object.values(said).map(nameInUse)).toEqual([true, true])
  expect(nameInUse('Você não pode fazer isso.')).toBe(false)
})

test('an agent made and not shown is a matter of access only when the agents were read after it', () => {
  const f = { ...newAgent, name: 'Ana' }
  expect(unseen(f, true)).toBe('no-access')
  expect(unseen(f, false)).toBe('not-read')
  expect(unseen({ ...f, channels: new Set(['c']) }, false)).toBe('not-read-nor-placed')
  // In test, it would go into no channel.
  expect(unseen({ ...f, testing: true, channels: new Set(['c']) }, false)).toBe('not-read')
})
