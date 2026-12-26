import { createElement as h } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { Nav, Route } from '../../app/Nav'
import { Agent, type JSON as Json, Skill } from '../../core/Models'
import { SkillBook, SkillDesk, SkillLibrary } from '../../core/Skills'
import { SkillScreen, SkillsScreen } from '../Skills'
import { clearScreen, onScreen, type Piece } from './onScreen'

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown>, nav: null as unknown }))
const named = vi.hoisted(() => (...names: string[]) => Object.fromEntries(names.map((name) => [name, name])))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => named('Pressable', 'ScrollView', 'Text', 'View', 'Platform'))
vi.mock('../../app/Nav', async (original) => ({ ...(await original<object>()), useNav: () => phone.nav }))
vi.mock('../../app/Store', () => ({ useStore: () => phone.store }))
vi.mock('../../ui/Components', () => named('MarkdownView'))
vi.mock('../../ui/Design', () => ({ card: () => ({}), Icon: 'Icon', Icons: {} }))
vi.mock('../../ui/L10n', () => ({
  L10n: { locale: 'pt-BR' },
  t: (x: string, ...args: unknown[]) => args.reduce<string>((text, a) => text.replace('%@', String(a)), x),
}))
vi.mock('../../ui/Scaffolds', () => named('Confirm', 'Screen', 'Sheet'))
vi.mock('../../ui/Theme', () => ({ body: () => ({}), useTheme: () => ({}) }))
vi.mock('../../ui/When', () => ({ When: { ago: String } }))
vi.mock('../Invites', () => named('LoadFailed'))
vi.mock('../YouForms', () => ({
  ...named('YouBarIcon', 'YouBarMenu', 'YouDiscardAsk', 'YouDivider', 'YouField', 'YouList', 'YouLoading', 'YouRow', 'YouSection',
    'YouSmallButton', 'YouSpinner', 'YouText', 'YouToggle', 'YouUnavailable'),
  YouMenuItem: class {
    constructor(readonly title: string, readonly icon: unknown, readonly danger: boolean, readonly onClick: () => void) {}
  },
  YouRows: ({ items, row }: { items: Skill[]; row: (s: Skill) => unknown }) => items.map(row),
  youWords: (e: { why: string }) => e.why,
}))

type Bits = { action: string; actions: { props: { onClick: () => void; items: { title: string; onClick: () => void }[] } } | null; onChange: (v: string) => void; retry: () => void; text: string }
const bits = (p: Piece) => p.props as typeof p.props & Bits

const skill = (p: Partial<Skill> = {}) => new Skill({ id: 's', name: 'core-tests', description: 'When testing', body: '# Steps', updatedAt: 10, ...p })
let asked: { method: string; params: Record<string, Json>; bring: (v: unknown) => void; fail: (e: Error) => void }[]
let book: SkillBook
let nav: Nav
let screen: ReturnType<typeof h>

const settled = () => new Promise<void>((done) => setTimeout(done))
const shown = async () => {
  onScreen(screen)
  await settled()
  return onScreen(screen)
}
const only = (all: Piece[], type: string, of: (p: ReturnType<typeof bits>) => boolean = () => true): Piece => {
  const found = all.filter((p) => p.type === type && of(bits(p)))
  expect(found, type).toHaveLength(1)
  return found[0]!
}
const types = (all: Piece[]) => all.map((p) => p.type)
const menu = (all: Piece[], title: string) => bits(only(all, 'Screen')).actions!.props.items.find((i) => i.title === title)!.onClick()
/** The last thing asked by this name, not answered yet. */
const waiting = (method: string) => asked.findLast((a) => a.method === method)!
const failing = (more: object = {}) => Object.assign(new Error('no'), more)

beforeEach(() => {
  clearScreen()
  asked = []
  book = new SkillBook((method, params) => new Promise((bring, fail) => asked.push({ method, params, bring: bring as (v: unknown) => void, fail })), () => {})
  book.opened([skill()])
  nav = new Nav()
  phone.nav = nav
  phone.store = {
    isAdmin: true, agents: [], agent: () => null, name: () => '',
    get library() { return new SkillLibrary(book.skills, (this as { isAdmin: boolean }).isAdmin, book.standing) },
    readSkills: () => book.read(), skillVersions: async () => [],
    skillDesk: (s: Skill | null, changed: () => void) => new SkillDesk(book, s, changed),
    removeSkill: async (s: Skill) => (await book.remove(s)).kind === 'done',
    launch: (work: () => Promise<unknown>) => void work(),
  }
})

describe('the list', () => {
  beforeEach(() => { screen = h(SkillsScreen) })

  test('that did not come says so and offers to try again: it is not an empty one', async () => {
    book.opened([])
    await shown()
    asked[0]!.fail(failing())
    let all = await shown()
    expect(types(all)).not.toContain('YouUnavailable')
    bits(only(all, 'LoadFailed')).retry()
    all = await shown()
    expect(types(all)).toContain('YouSpinner')
    expect(types(all)).not.toContain('LoadFailed')
    asked[1]!.bring([])
    all = await shown()
    expect(only(all, 'YouUnavailable').props.title).toBe('Nenhuma skill')
    expect(types(all)).not.toContain('YouSpinner')
  })

  test('closes the new skill for whoever stops being an admin, and doesn’t open it with the role back', async () => {
    bits(only(await shown(), 'Screen')).actions!.props.onClick()
    expect(only(await shown(), 'Sheet').props.title).toBe('Nova skill')
    const store = phone.store as { isAdmin: boolean }
    store.isAdmin = false
    expect(types(await shown())).not.toContain('Sheet')
    store.isAdmin = true
    expect(types(await shown())).not.toContain('Sheet')
  })
})

describe('one skill', () => {
  beforeEach(() => { screen = h(SkillScreen, { id: 's' }) })

  test('that is gone while open says so, once the server did', async () => {
    book.heard({ kind: 'people' } as Parameters<SkillBook['heard']>[0])
    expect(types(await shown())).toContain('YouLoading')
    asked[0]!.fail(failing())
    bits(only(await shown(), 'LoadFailed')).retry()
    asked[1]!.bring([])
    expect(only(await shown(), 'YouUnavailable').props.title).toBe('Esta skill não está mais aqui')
  })

  test('once deleted leaves its own place, and not the screen the person went to meanwhile', async () => {
    nav.open(Route.Skills)
    nav.open(Route.Skill('s'))
    menu(await shown(), 'Apagar')
    only(await shown(), 'Confirm').props.onConfirm!()
    nav.open(Route.Memory)
    waiting('removeSkill').bring(null)
    await settled()
    waiting('listSkills').bring([])
    await settled()
    expect(nav.current.map((e) => e.route)).toEqual([Route.Skills, Route.Memory])
  })

  test('refused over an older version, says so above what scrolls, shows the current one, and saves over it only when asked', async () => {
    menu(await shown(), 'Editar')
    bits(only(await shown(), 'YouField', (p) => p.value === '# Steps')).onChange('# Mine')
    const sheet = only(await shown(), 'Sheet')
    sheet.props.onConfirm!()
    sheet.props.onConfirm!() // before the next drawing
    expect(asked.filter((a) => a.method === 'saveSkill')).toHaveLength(1)
    asked[0]!.fail(failing({ offline: false, why: 'It changed.' }))
    await settled()
    waiting('listSkills').bring([{ id: 's', name: 'core-tests', description: 'When testing', body: '# Theirs', updatedAt: 11 }])

    let all = await shown()
    const said = only(all, 'YouText', (p) => p.text.startsWith('Esta skill mudou'))
    expect(types([...said.within])).not.toContain('ScrollView')
    expect(only(all, 'YouField', (p) => p.value === '# Mine')).toBeTruthy()
    only(all, 'YouSmallButton', (p) => p.title === 'Ver a versão atual').props.onClick!()
    all = await shown()
    expect(all.some((p) => p.type === 'Text' && String(p.props.children).includes('# Theirs'))).toBe(true)
    expect(asked.filter((a) => a.method === 'saveSkill')).toHaveLength(1)

    only(all, 'YouSmallButton', (p) => p.title === 'Salvar por cima').props.onClick!()
    expect(waiting('saveSkill').params).toMatchObject({ skill: { body: '# Mine' }, expectedAt: 11 })
    waiting('saveSkill').bring({ id: 's', name: 'core-tests', body: '# Mine', updatedAt: 12 })
    expect(types(await shown())).not.toContain('Sheet')
  })

  test('takes nothing while it saves, and gives the fields back with the text when it fails', async () => {
    phone.store.agents = [new Agent({ id: 'vera', name: 'Vera' }), new Agent({ id: 'noor', name: 'Noor' })]
    menu(await shown(), 'Editar')
    bits(only(await shown(), 'YouField', (p) => p.value === '# Steps')).onChange('# Mine')
    bits(only(await shown(), 'YouToggle', (p) => p.title === 'Todo o time')).onChange(false as unknown as string)
    const taken = async () => (await shown()).filter((p) => p.type === 'YouField' || p.type === 'YouToggle').map((p) => p.props.enabled ?? true)
    expect(await taken()).toEqual([true, true, true, true, true, true])
    only(await shown(), 'Sheet').props.onConfirm!()
    expect(await taken()).toEqual([false, false, false, false, false, false])
    waiting('saveSkill').fail(failing({ offline: false, why: 'No.' }))
    await settled()
    waiting('listSkills').bring([{ id: 's', name: 'core-tests', description: 'When testing', body: '# Steps', updatedAt: 10 }])
    expect(await taken()).toEqual([true, true, true, true, true, true])
    only(await shown(), 'YouField', (p) => p.value === '# Mine')
  })

  test('says that saving over an archived one brings it back', async () => {
    menu(await shown(), 'Editar')
    only(await shown(), 'Sheet').props.onConfirm!()
    asked[0]!.fail(failing({ offline: false, why: 'It changed.' }))
    await settled()
    waiting('listSkills').bring([{ id: 's', name: 'core-tests', state: 'archived', updatedAt: 11 }])
    only(await shown(), 'YouText', (p) => p.text.includes('coloca a skill de novo em uso'))
  })

  test('notes a long recipe with the page’s numbers, and keeps it', async () => {
    menu(await shown(), 'Editar')
    const write = async (body: string) => {
      bits(only(await shown(), 'YouField', (p) => p.value !== 'core-tests' && p.value !== 'When testing')).onChange(body)
      return (await shown()).filter((p) => p.type === 'YouText').map((p) => bits(p).text)
    }
    expect(await write('a'.repeat(10_000))).toEqual([])
    expect(await write('a'.repeat(12_345))).toEqual(['Receita longa: 12.345 caracteres, 2.345 acima do recomendado de 10.000. Recomendamos encurtar; a receita inteira será mantida.'])
  })
})
