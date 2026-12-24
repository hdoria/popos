// The web app, with the real store and an in-process PostgreSQL RPC stand-in.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeAll, beforeEach, expect, it, test, vi } from 'vitest'
import { toAgent } from '../src/shared/agents'
import { L, setLang } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Role, Skill, SkillVersion } from '../src/shared/types'
import { setServed } from '../src/renderer/src/served'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  location: { hash: '#/skills', pathname: '/', search: '' }, history: { replaceState() {} },
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }
})
Object.assign(window, { __TUCANO_WEB__: true, tucano: { onNavigate() {}, viewing() {} } })
Object.assign(document, { oninput: null })
vi.mock('open-bot-avatar/dom', () => ({ mountAvatar: () => new Proxy({}, { get: () => () => {} }) }))
const methods: Method[] = ['snapshot', 'listSkills', 'saveSkill', 'skillVersions', 'restoreSkill', 'archiveSkill', 'removeSkill', 'importSkill', 'report']
const agent = toAgent({ id: 'desk', name: 'Desk', handle: 'desk', instructions: '', wiki: 'none', createdAt: 1, updatedAt: 1 }, false)
const retired = { ...agent, id: 'old', name: 'Maple', handle: 'maple', archived: true }
const me = { id: 'fern', name: 'Fern', role: 'admin', about: '' } as const
const other = { ...me, id: 'oak', name: 'Oak' }
const skill: Skill = {
  id: 'one', name: 'weekly', description: 'At the end of the week', body: 'List **completed** tasks.',
  state: 'active', agents: [agent.id], createdAt: 1, updatedAt: 2
}
const archived: Skill = { ...skill, id: 'two', state: 'archived', name: 'retired', updatedAt: 5 }
const version: SkillVersion = { ...skill, id: 9, skillId: skill.id, by: other.id, at: 2, body: 'Older instructions' }
let emit: (event: CoreEvent) => void
let rows = [skill, archived]
const call = vi.fn(async (method: Method, _params?: unknown): Promise<unknown> => {
  if (method === 'snapshot') return {
    postgres: { methods }, you: me.id, people: [me, other], settings: { language: 'en', onboarding: { done: true } },
    agents: [agent, retired], conversations: [{ kind: 'channel', id: 'news', name: 'news', members: [] }], messages: [],
    connectors: [], approvals: [], memories: [], artifacts: [], computers: [], browsers: [], routines: [], skills: rows
  }
  if (method === 'listSkills') return rows
  if (method === 'report') return { skills: [] }
  if (method === 'skillVersions') return [version]
  if (method === 'saveSkill' || method === 'importSkill') return skill
  if (method === 'archiveSkill' || method === 'removeSkill' || method === 'restoreSkill' || method === 'markRead') return
  throw new Error('Unexpected RPC ' + method)
})
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply), disconnect() {}, call
}))
const { createRoot } = await import('react-dom/client')
const store = await import('../src/renderer/src/store')
const { Hub } = await import('../src/renderer/src/components/Hubs')
const { Dialogs, PAGES } = await import('../src/renderer/src/components/Dialogs')
const { SkillsPage } = await import('../src/renderer/src/components/Skills')
const el = document.getElementById('root')!
let root: ReturnType<typeof createRoot>
const text = () => el.textContent ?? ''
const render = () => act(async () => root.render(<><Hub tab="skills"><SkillsPage /></Hub><Dialogs /></>))
const as = (role: Role) => act(async () => emit({ type: 'people', people: [{ ...me, role }, other] }))
const update = (changed: Skill) => act(async () => {
  rows = rows.map(k => k.id === changed.id ? changed : k)
  emit({ type: 'skills_changed' })
})
const button = (label: string) => [...el.querySelectorAll('button')].find(b => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label)
const click = (target: string | Element) => act(async () => {
  const b = typeof target === 'string' ? button(target) : target
  if (!b) throw new Error('Missing button ' + target)
  b.dispatchEvent(new window.Event('click', { bubbles: true }))
})
const open = () => click(el.querySelector('button.skill-line')!)
const expand = () => click(el.querySelector('.read-group h2 button')!)
const type = (field: Element, value: string) => act(async () => {
  if (field.tagName === 'INPUT') field.setAttribute('type', 'text')
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value')!.set!.call(field, value)
  field.dispatchEvent(new window.Event('input', { bubbles: true }))
})
beforeAll(async () => {
  await store.start()
})
beforeEach(async () => {
  setLang('en')
  setServed({ postgres: { methods } })
  rows = [skill, archived]
  await as('admin')
  call.mockReset()
  root = createRoot(el)
})
afterEach(async () => {
  await act(async () => root.unmount())
  vi.unstubAllGlobals()
})

it('offers the tab and command only on servers that support skills', async () => {
  expect(store.getState().view?.kind).toBe('skills')
  const listed = () => PAGES(false).some(p => p.view.kind === 'skills')
  await render()
  expect(el.querySelector('[data-tab="skills"]')).toBeTruthy()
  expect(listed()).toBe(true)
  setServed({ postgres: { methods: ['snapshot'] } })
  await render()
  expect(el.querySelector('[data-tab="skills"], .skill-line')).toBeNull()
  expect(listed()).toBe(false)
  expect(call).not.toHaveBeenCalled()
})

it('members see only active recipes, their agents and the sharing notice, without metrics or writes', async () => {
  await as('member')
  call.mockClear()
  await render()
  expect(text()).toContain(L('ui.skills.teamSharing'))
  expect(text()).toContain('Desk')
  expect(text()).not.toMatch(/Archived|New skill|Import|not read yet|proposals/i)
  await open()
  for (const shown of [skill.name, skill.description, 'List completed tasks.']) expect(text()).toContain(shown)
  expect(text()).not.toMatch(/History|Edit|Archive|Performance/)
  expect(button('change')).toBeUndefined()
  expect(call).not.toHaveBeenCalled()
})

it('withdraws a member’s open recipe on agent archival and ignores a list read started before it', async () => {
  await as('member')
  await render()
  await open()
  let finish!: (skills: Skill[]) => void
  call.mockReturnValueOnce(new Promise<Skill[]>(resolve => { finish = resolve }))
  await act(async () => emit({ type: 'skills_changed' }))
  rows = []
  await act(async () => emit({ type: 'agent', agent: { ...agent, archived: true } }))
  expect(text()).not.toContain(skill.description)
  await act(async () => finish([skill]))
  expect(text()).not.toContain(skill.description)
  rows = [skill]
  await act(async () => emit({ type: 'agent', agent }))
  expect(text()).toContain(skill.description)
})

it('creates a team recipe for selected active agents without passing an edit revision', async () => {
  await render()
  await click('New skill')
  const [name, description, body] = el.querySelectorAll('.agent-form input, .agent-form textarea')
  await type(name!, 'summary')
  await type(description!, 'After a meeting')
  await type(body!, 'List the decisions.')
  await click('Selected agents')
  await click('Create skill')
  expect(call).toHaveBeenCalledWith('saveSkill', { skill: {
    name: 'summary', description: 'After a meeting', body: 'List the decisions.', agents: [agent.id]
  } })
  expect(el.querySelector('[role=dialog]')).toBeNull()
})

it('shows an archived assignment and lets an admin replace it without selecting everyone', async () => {
  await update({ ...skill, agents: [retired.id] })
  await render()
  await open()
  await click('change')
  const picker = () => [...el.querySelectorAll('.agent-pill')].map(p => p.getAttribute('aria-label'))
  expect(picker()).toEqual(['Desk', 'Maple · Archived'])
  await click('Maple · Archived')
  expect(picker()).toContain('Maple · Archived')
  await click('Desk')
  await click('Maple · Archived')
  expect(picker()).toEqual(['Desk'])
  await click('Save')
  expect(call).toHaveBeenLastCalledWith('saveSkill', {
    skill: expect.objectContaining({ agents: [agent.id] }), expectedAt: skill.updatedAt
  })
})

it('does not load images or expose local file links from a shared recipe', async () => {
  await as('member')
  await update({ ...skill, body: '![pixel](https://example.com/p.png) [local](tucano-local:note) [guide](https://example.com/guide)' })
  await render()
  await open()
  expect(el.querySelector('.recipe img')).toBeNull()
  expect([...el.querySelectorAll('.recipe a[href]')].map(a => a.getAttribute('href'))).toEqual(['https://example.com/guide'])
})

it('edits the opened revision, even after live updates, and leaves a rejected draft intact', async () => {
  await as('owner')
  await render()
  await open()
  await click('Edit')
  expect(el.querySelector('[role=dialog]')?.textContent).toContain(L('ui.skills.teamSharing'))
  await click('All agents')
  await update({ ...skill, updatedAt: 3, body: 'Another edit' })
  call.mockRejectedValueOnce(new Error('Reload this skill'))
  await click('Save')
  expect(call).toHaveBeenLastCalledWith('saveSkill', {
    skill: { id: skill.id, name: skill.name, body: skill.body, description: skill.description, agents: [] },
    expectedAt: skill.updatedAt
  })
  expect(text()).toContain('Reload this skill')
  expect(el.querySelector('[role=dialog]')).toBeTruthy()
  await as('member')
  expect(el.querySelector('[role=dialog], .skill__history')).toBeNull()
  await as('admin')
  expect(el.querySelector('[role=dialog]')).toBeNull()
})

it('loads versions for admins, names the editor and uses the displayed revision for each action', async () => {
  await render()
  await open()
  expect(call).toHaveBeenCalledWith('skillVersions', { skillId: skill.id })
  expect(text()).toContain('changed by Oak')
  await click('what changed')
  expect(text()).toContain(version.body)
  await click('Restore version')
  expect(call).toHaveBeenLastCalledWith('restoreSkill', { skillId: skill.id, versionId: version.id, expectedAt: 2 })
  await update({ ...skill, updatedAt: 4 })
  await click('Archive')
  expect(call).toHaveBeenLastCalledWith('archiveSkill', { id: skill.id, archived: true, expectedAt: 4 })
  await expand()
  await click('Reactivate')
  expect(call).toHaveBeenLastCalledWith('archiveSkill', { id: archived.id, archived: false, expectedAt: 5 })
  await click('Delete')
  await update({ ...archived, updatedAt: 6 })
  await click('Delete “retired”')
  expect(call).toHaveBeenLastCalledWith('removeSkill', { id: archived.id, expectedAt: 5 })
})

it('hides unsupported actions and does not scan a server computer or invent statistics', async () => {
  setServed({ postgres: { methods: ['saveSkill', 'report', 'localSkills', 'linkSkill'] } })
  await render()
  expect(text()).not.toMatch(/Find existing skills|Import|not read yet/)
  await expand()
  expect(text()).not.toMatch(/Reactivate|Delete/)
  await open()
  expect(text()).not.toMatch(/Performance|History|Archive/)
  expect(call).not.toHaveBeenCalled()
})

it('does not remove a skill if admin access ends while the confirmation is open', async () => {
  await render()
  await expand()
  await click('Delete')
  await as('member')
  await click('Delete “retired”')
  expect(call.mock.calls.some(([method]) => method === 'removeSkill')).toBe(false)
})

it('discards late versions after an edit and hides restore when only history is available', async () => {
  setServed({ postgres: { methods: ['saveSkill', 'listSkills', 'skillVersions'] } })
  await render()
  let finish!: (versions: SkillVersion[]) => void
  call.mockReturnValueOnce(new Promise<SkillVersion[]>(resolve => { finish = resolve }))
  await open()
  expect(text()).toContain('Fetching the history')
  await update({ ...skill, updatedAt: 8 })
  await act(async () => finish([]))
  expect(text()).toContain('changed by Oak')
  expect(button('Restore version')).toBeUndefined()
})

it('keeps the recipe readable on history failure and hides management without a current role', async () => {
  await render()
  call.mockRejectedValueOnce(new Error('internal details'))
  await open()
  expect(el.querySelector('[role=alert]')?.textContent).toBe(L('ui.skills.skillHistory.loadFailed'))
  expect(text()).toContain('List completed tasks.')
  expect(text()).not.toContain('internal details')
  await act(async () => emit({ type: 'people', people: [] }))
  expect(text()).not.toMatch(/New skill|Archived|History/)
})

it('accepts only SKILL.md and discloses the assignment before sending the file', async () => {
  vi.stubGlobal('FileReader', class {
    result = 'data:text/markdown;base64,SGk='
    onload?: () => void
    readAsDataURL() { this.onload?.() }
  })
  await render()
  const input = el.querySelector<HTMLInputElement>('input[type=file]')!
  expect(input.getAttribute('accept')).toBe('.md')
  const choose = (name: string, size = 2) => act(async () => {
    Object.assign(input, { files: [{ name, size }] })
    input.dispatchEvent(new window.Event('change', { bubbles: true }))
  })
  await choose('bundle.skill')
  await choose('notes.md')
  await choose('SKILL.md', 0)
  await choose('SKILL.md', 256 * 1024 + 1)
  expect(store.getState().toasts.at(-1)?.text).toBe(L('shared.skills.markdownOnly'))
  expect(el.querySelector('[role=dialog]')).toBeNull()
  expect(call).not.toHaveBeenCalled()
  await choose('SKILL.md')
  expect(text()).toContain(L('ui.skills.importEveryone'))
  expect(call).not.toHaveBeenCalled()
  await click(el.querySelector('.modal__foot .btn--primary')!)
  expect(call).toHaveBeenCalledWith('importSkill', { name: 'SKILL.md', data: 'SGk=' })
  expect(el.querySelector('[role=dialog]')).toBeTruthy()
})

it('preserves desktop imports, linked skills, metrics and saves without a server revision', async () => {
  setServed({})
  await render()
  expect(text()).toContain('Find existing skills')
  expect(el.querySelector('input[type=file]')?.getAttribute('accept')).toBe('.skill,.zip,.md')
  expect(text()).toContain('not read yet')
  await open()
  expect(el.querySelector('[title=Performance]')?.textContent).toBe('not read yet')
  await click('Edit')
  await click('Save')
  expect(call).toHaveBeenLastCalledWith('saveSkill', { skill: expect.objectContaining({ id: skill.id }) })
})

// How an agent's page opens it (#203).
test('opens on the skill it is given, and on the list when that one is gone', async () => {
  const lists = (): boolean => document.querySelector('.skill-line') !== null
  await act(async () => {
    root.render(<SkillsPage id={skill.id} />)
    await Promise.resolve()
  })
  expect(lists()).toBeFalsy()
  expect(document.body.textContent).toContain('weekly')
  await act(async () => {
    root.render(<SkillsPage id="gone" key="gone" />)
    await Promise.resolve()
  })
  expect(lists()).toBeTruthy()
})
