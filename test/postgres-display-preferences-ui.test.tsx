// The account picker, the actual sidebar and the renderer's settings events share one store.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { toAgent } from '../src/shared/agents'
import { lang, LANGS, langName } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
})

const older: Method[] = ['peopleAndRoles', 'setMyTheme']
const methods: Method[] = [...older, 'setMySkin', 'setMyLanguage', 'setMyFold']
const me = { id: 'a', role: 'member', name: 'Ana', about: '' }
const people = [me, { id: 'b', role: 'owner', name: 'Bia', about: '' }]
const desk = toAgent({ id: 'desk', name: 'Desk', handle: 'desk', instructions: '', wiki: 'none', archived: true, createdAt: 1, updatedAt: 2 }, true)
let emit: (e: CoreEvent) => void
const write = vi.fn(async (_method: string, _params: unknown) => undefined)
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: async (method: string, params: unknown) => {
    if (method === 'peopleAndRoles') return { access: { ...me, roles: [], permissions: ['post'] }, people, roles: [], members: [] }
    if (method === 'snapshot') return {
      you: me.id, people, settings, agents: [desk], postgres: { methods },
      conversations: [{ id: 'dm', kind: 'dm', name: desk.id, members: [desk.id], owner: me.id }],
      messages: [], memories: [], connectors: [], artifacts: [], approvals: [], browsers: [], computers: [], routines: [], skills: []
    }
    return write(method, params)
  }
}))
vi.mock('../src/renderer/src/components/Workspaces', () => ({ WorkspaceMenu: () => null, SidebarFoot: () => null }))
vi.mock('../src/renderer/src/components/Update', () => ({ UpdateNote: () => null }))
vi.mock('../src/renderer/src/components/Feedback', () => ({ SurveyLine: () => null }))
const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { LanguagePicker } = await import('../src/renderer/src/components/Pages')
const { Sidebar } = await import('../src/renderer/src/components/Sidebar')
const { useFold, FoldToggle } = await import('../src/renderer/src/components/Fold')
const { setServed } = await import('../src/renderer/src/served')
const store = await import('../src/renderer/src/store')
const settings = { ...store.getState().settings, folded: ['section:channels', '+sector:archived'] }
let root: ReturnType<typeof createRoot>
beforeAll(() => store.start())
beforeEach(() => {
  setServed({ postgres: { methods } })
  emit({ type: 'settings', settings })
  write.mockClear()
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})
const click = (el: HTMLElement) => act(async () => el.click())
const radio = (language: string) => document.querySelector<HTMLButtonElement>(`.lang-picker [lang="${language}"]`)!
const fold = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('.fold-toggle')].find(el => el.textContent === text)!
const expanded = (text: string) => fold(text).getAttribute('aria-expanded')

it('offers the app languages beside the theme and applies only the confirmed language', async () => {
  await act(async () => root.render(<PeopleRolesPage />))
  expect([...document.querySelectorAll('.people-roles .lang-picker [role=radio]')].map(el => el.textContent)).toEqual(LANGS.map(langName))
  await click(radio('pt'))
  expect(write).not.toHaveBeenCalled()
  await click(radio('en'))
  expect(write).toHaveBeenCalledExactlyOnceWith('setMyLanguage', { language: 'en' })
  expect(lang()).toBe('pt')
  await act(async () => emit({ type: 'settings', settings: { ...settings, language: 'en' } }))
  expect(lang()).toBe('en')
  expect(radio('en').getAttribute('aria-checked')).toBe('true')
  expect(store.getState().settings.folded).toEqual(settings.folded)
})

it('offers every look, starts on the plain one and shows the picked one at once', async () => {
  await act(async () => root.render(<PeopleRolesPage />))
  const looks = () => [...document.querySelectorAll<HTMLButtonElement>('.people-roles .skins__one')]
  const on = () => looks().filter(el => el.getAttribute('aria-checked') === 'true').map(el => el.textContent)
  expect(looks().map(el => el.textContent)).toStrictEqual(['Mata', 'Praia', 'Ipê', 'Sertão', 'Serra', 'Cidade', 'Olinda', 'Papel'])
  expect(on()).toStrictEqual(['Papel'])
  await click(looks()[5]!)
  expect(write).toHaveBeenCalledExactlyOnceWith('setMySkin', { skin: 'cidade' })
  expect(on()).toStrictEqual(['Cidade'])
})

it('writes only the clicked section and interprets the archived mark as open', async () => {
  await act(async () => root.render(<Sidebar />))
  expect(expanded('Canais')).toBe('false')
  expect(expanded('Arquivados')).toBe('true')
  for (const name of ['Canais', 'Pessoas', 'Arquivados', 'Agentes']) await click(fold(name))
  expect(write.mock.calls).toEqual([
    ['setMyFold', { key: 'section:channels', marked: false }],
    ['setMyFold', { key: 'section:people-talks', marked: true }],
    ['setMyFold', { key: '+sector:archived', marked: false }],
    ['setMyFold', { key: 'section:agents', marked: true }]
  ])
  expect(store.getState().settings.folded).toEqual(['section:people-talks', 'section:agents'])
  expect(expanded('Arquivados')).toBe('false')
  await act(async () => emit({ type: 'settings', settings: { ...settings, folded: [] } }))
  expect(expanded('Agentes')).toBe('true')
  await click(fold('Arquivados'))
  expect(write).toHaveBeenLastCalledWith('setMyFold', { key: '+sector:archived', marked: true })
})

it('undoes a refused fold without overwriting a newer settings event', async () => {
  await act(async () => root.render(<Sidebar />))
  write.mockRejectedValueOnce(new Error('Unavailable'))
  await click(fold('Canais'))
  expect(expanded('Canais')).toBe('false')
  expect(store.getState().settings.folded).toEqual(settings.folded)

  let fail!: (error: Error) => void
  write.mockImplementationOnce(() => new Promise<undefined>((_, reject) => { fail = reject }))
  await click(fold('Canais'))
  expect(expanded('Canais')).toBe('true')
  await act(async () => {
    emit({ type: 'settings', settings: { ...settings, folded: ['section:agents'] } })
    fail(new Error('Late failure'))
  })
  expect(store.getState().settings.folded).toEqual(['section:agents'])
})

it.each([
  ['Pessoas', 0], ['Pessoas', 1], ['Canais', 0], ['Canais', 1]
] as const)('undoes two refused clicks, second on %s and failure %i arriving first', async (second, first) => {
  await act(async () => root.render(<Sidebar />))
  const refuse: Array<(error: Error) => void> = []
  const pending = () => new Promise<undefined>((_, reject) => { refuse.push(reject) })
  write.mockImplementationOnce(pending).mockImplementationOnce(pending)
  await click(fold('Canais'))
  await click(fold(second))
  await act(async () => refuse[first]!(new Error('Unavailable')))
  expect(expanded('Canais')).toBe(first === 0 ? 'false' : 'true')
  await act(async () => refuse[1 - first]!(new Error('Unavailable')))
  expect(expanded('Canais')).toBe('false')
  expect(expanded('Pessoas')).toBe('true')
  expect(store.getState().settings.folded).toEqual(settings.folded)
})

it('keeps the theme and tab-only folding on servers without the new methods', async () => {
  setServed({ postgres: { methods: older } })
  expect(store.peoplePageServed()).toBe(true)
  await act(async () => root.render(<><PeopleRolesPage /><Sidebar /></>))
  expect(radio('en')).toBeNull()
  expect(document.querySelector('.people-roles [role=radiogroup]')?.getAttribute('aria-label')).toBe('Tema')
  expect(expanded('Arquivados')).toBe('false')
  await click(fold('Arquivados'))
  expect(expanded('Arquivados')).toBe('true')
  expect(write).not.toHaveBeenCalled()
})

function Group() {
  const { open, toggle } = useFold('group:test')
  return <FoldToggle open={open} onToggle={toggle}>Group</FoldToggle>
}

it('does not send arbitrary group ids to the account', async () => {
  await act(async () => root.render(<Group />))
  await click(fold('Group'))
  expect(expanded('Group')).toBe('false')
  expect(write).not.toHaveBeenCalled()
})

it('still uses the local settings for a local picker and group', async () => {
  setServed({})
  await act(async () => root.render(<><LanguagePicker /><Group /></>))
  await click(radio('en'))
  await click(fold('Group'))
  expect(write.mock.calls).toEqual([
    ['updateSettings', { patch: { language: 'en' } }],
    ['updateSettings', { patch: { folded: [...settings.folded, 'group:test'] } }]
  ])
})
