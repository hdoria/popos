import { createElement as h } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { ComputerBook } from '../../core/Computers'
import { Agent, type JSON as Json } from '../../core/Models'
import { ComputersScreen } from '../Computers'
import { clearScreen, onScreen, type Piece } from './onScreen'

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown>, closed: [] as unknown[] }))
const named = vi.hoisted(() => (...names: string[]) => Object.fromEntries(names.map((name) => [name, name])))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => {
  class Value {
    interpolate = () => 0
  }
  return {
    ...named('ActivityIndicator', 'Modal', 'Pressable', 'RefreshControl', 'ScrollView', 'Text', 'View'),
    Animated: { Value, View: 'Animated.View', timing: () => ({ start: () => {} }) }, Easing: { bezier: () => null }, Platform: { OS: 'android' },
  }
})
vi.mock('expo-clipboard', () => ({}))
vi.mock('expo-document-picker', () => ({}))
vi.mock('expo-file-system', () => ({}))
vi.mock('expo-haptics', () => ({}))
vi.mock('expo-web-browser', () => ({}))
vi.mock('@react-native-community/datetimepicker', () => ({ default: 'DateTimePicker', DateTimePickerAndroid: {} }))
vi.mock('../../app/Nav', () => {
  const nav = { back: () => {}, close: (route: unknown) => phone.closed.push(route) }
  return { Route: { Computers: 'computers' }, useNav: () => nav }
})
vi.mock('../../app/Store', () => ({ Refusal: class {}, useStore: () => phone.store }))
vi.mock('../../ui/Design', () => ({ ...named('Field', 'GroupLabel', 'Icon', 'Pill', 'PillButton'), Icons: { AutoMirrored: { Rounded: {} } } }))
vi.mock('../../ui/L10n', () => ({ L10n: { locale: 'pt-BR' }, t: (x: string) => x, tp: (x: string, n: number) => x.replace('%lld', String(n)) }))
vi.mock('../../ui/Scaffolds', () => named('Confirm', 'Empty', 'Screen', 'Sheet'))
vi.mock('../../ui/Theme', () => ({ alpha: () => '', body: () => ({}), useTheme: () => ({}) }))
vi.mock('../Invites', () => named('LoadFailed'))

const WARNING = 'Nenhum agente pode até você ligar. Quem pede também precisa da permissão “Usar o computador dos agentes”.'
const runner = (more: Record<string, Json> = {}): Json => ({ connected: true, id: 'r', name: 'Main', ready: 2, refused: 0, silent: 0, ...more })
const agents = [new Agent({ id: 'vera', name: 'Vera' }), new Agent({ id: 'nico', name: 'Nico' }), new Agent({ id: 'old', name: 'Old', archived: true })]

let sent: Json[]
let answer: () => Json
let changes: ((ok: boolean) => void)[]
let line: { isAdmin: boolean; serves: () => boolean; request: (method: string, params: Record<string, Json>) => Promise<Json> }
let book: ComputerBook

const settled = (): Promise<void> => new Promise((done) => setTimeout(done))
const shown = async (): Promise<Piece[]> => {
  onScreen(h(ComputersScreen))
  await settled()
  return onScreen(h(ComputersScreen))
}
const words = (all: Piece[]): string[] => all.filter((p) => p.type === 'Text').map((p) => String(p.props.children))
/** The switches, by the name on their row: whether each is on, whether it is held, and what touching it or its row does. */
const switches = (all: Piece[]): Record<string, { on: boolean; held: boolean; taps: (() => void)[] }> =>
  Object.fromEntries(all.flatMap((p) => {
    const its = p.props as { accessibilityRole?: string; accessibilityState?: { checked: boolean } }
    if (its.accessibilityRole !== 'switch') return []
    const row = p.within.findLast((x) => x.type === 'Pressable')!
    const name = all.find((x) => x.type === 'Text' && x.within.includes(row))!.props.children as string
    return [[name, { on: its.accessibilityState!.checked, held: p.props.disabled === true && row.props.disabled === true, taps: [p.props.onPress!, row.props.onPress!] }]]
  }))
const standing = (all: Piece[]): Record<string, boolean[]> => Object.fromEntries(Object.entries(switches(all)).map(([name, s]) => [name, [s.on, s.held]]))

beforeEach(() => {
  clearScreen()
  sent = []
  changes = []
  phone.closed = []
  answer = () => ({ agents: ['vera'], runners: [runner()] })
  line = {
    isAdmin: true,
    serves: () => true,
    request: async (method, params) => {
      if (method === 'agentComputers') return answer()
      sent.push(params)
      return new Promise((done, fail) => changes.push((ok) => (ok ? done(null) : fail(new Error('no')))))
    },
  }
  book = new ComputerBook(line, () => {})
  phone.store = {
    agents, computers: book, managesComputers: true, team: [],
    allowComputer: async (id: string, allowed: boolean) => (await book.allow(id, allowed)).kind === 'done',
    launch: (work: () => Promise<unknown>) => void work(),
  }
})

describe('who may use a computer', () => {
  test('has a switch for each agent at work, as the server has them, and the warning comes before all of them', async () => {
    const all = await shown()
    expect(standing(all)).toEqual({ Vera: [true, false], Nico: [false, false] })
    const at = all.findIndex((p) => p.props.children === WARNING)
    expect(at).toBeGreaterThan(-1)
    expect(at).toBeLessThan(all.findIndex((p) => (p.props as { accessibilityRole?: string }).accessibilityRole === 'switch'))
  })

  test.each([['the switch', 0], ['its row', 1]] as const)('%s changes its own agent, both ways', async (_, where) => {
    const now = switches(await shown())
    now.Nico!.taps[where]!()
    now.Vera!.taps[where]!()
    expect(sent).toEqual([{ agentId: 'nico', allowed: true }, { agentId: 'vera', allowed: false }])
  })

  test('is held while its change is on its way, that agent alone, and goes back when it is refused', async () => {
    switches(await shown()).Nico!.taps[0]!()
    expect(standing(await shown())).toEqual({ Vera: [true, false], Nico: [true, true] })
    changes[0]!(false)
    await settled()
    expect(standing(await shown())).toEqual({ Vera: [true, false], Nico: [false, false] })
  })

  test('is not asked with no computer and no agent given one', async () => {
    answer = () => ({ agents: [], runners: [] })
    const all = await shown()
    expect(switches(all)).toEqual({})
    expect(words(all)).not.toContain(WARNING)
    expect(words(all)).toContain('Nenhum computador está conectado ainda.')
  })
})

describe('the computers', () => {
  test.each([
    ['connected', {}, 'Conectado', ['2 ambientes prontos']],
    ['away', { connected: false, ready: 0 }, 'Sem conexão', ['O programa não está rodando ou não alcança este servidor.']],
    ['not isolated', { ready: 0, refused: 2 }, 'Sem isolamento', ['Nenhum ambiente pronto', '2 ambientes não passaram na conferência de isolamento e não são usados.']],
  ] as const)('%s, say so and why', async (_, more, word, why) => {
    answer = () => ({ agents: [], runners: [runner(more)] })
    const all = await shown()
    expect(all.find((p) => p.type === 'Pill')?.props).toMatchObject({ text: word })
    expect(words(all)).toEqual(expect.arrayContaining(['Main', ...why]))
  })

  test('that could not be read offer another try, and never pass for none', async () => {
    answer = () => { throw new Error('the line went') }
    const all = await shown()
    expect(all.some((p) => p.type === 'LoadFailed')).toBe(true)
    expect(words(all)).not.toContain('Nenhum computador está conectado ainda.')
  })

  test('close for whoever is no longer an administrator', async () => {
    line.isAdmin = false
    phone.store.managesComputers = false
    expect(switches(await shown())).toEqual({})
    expect(phone.closed).toContain('computers')
  })
})
