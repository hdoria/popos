import { createElement } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { ConnectOutcome } from '../../core/Connections'
import { ServiceSheet } from '../Connectors'
import { clearScreen, onScreen, type Piece } from './onScreen'

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown>, opened: [] as string[], begun: [] as string[] }))
const named = vi.hoisted(() => (...names: string[]) => Object.fromEntries(names.map((name) => [name, name])))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => named('ScrollView', 'Text', 'View'))
vi.mock('../../app/Links', () => ({ Links: { signInBegun: (server: string) => phone.begun.push(server) } }))
vi.mock('../../app/Nav', () => ({}))
vi.mock('../../app/Store', () => ({ useStore: () => phone.store }))
vi.mock('../../ui/Design', () => ({ ...named('Icon', 'Pill'), Icons: {} }))
vi.mock('../../ui/L10n', () => ({ L10n: { isEnglish: false, locale: 'pt-BR' }, t: (x: string, ...with_: string[]) => with_.reduce((s, w) => s.replace('%@', w), x) }))
vi.mock('../../ui/Scaffolds', () => named('Confirm', 'Screen', 'Sheet'))
vi.mock('../../ui/Theme', () => ({ Theme: {}, alpha: () => '', body: () => ({}), display: () => ({}), useTheme: () => ({}) }))
vi.mock('../Advanced', () => ({}))
vi.mock('../YouForms', () => ({
  ...named('YouAction', 'YouBarMenu', 'YouDivider', 'YouErrorLine', 'YouField', 'YouList', 'YouLoading', 'YouMenuItem', 'YouPicker', 'YouRow', 'YouRows', 'YouSearchField', 'YouSection', 'YouSpinner', 'YouText', 'YouUnavailable'),
  youCopy: () => {},
  youOpenOutside: (url: string) => phone.opened.push(url),
  youWords: String,
}))

type More = Piece['props'] & { secret?: boolean; text?: string; onChange?: (v: string) => void; onSelect?: (v: string) => void; confirm?: string | null }
const PAGE = 'https://linear.app/oauth?state=s1'
const LATE = 'O prazo de 10 minutos para entrar passou.'
let out: ConnectOutcome
let sent: unknown[]
let closed: number

const shown = (): (Piece & { props: More })[] => onScreen(createElement(ServiceSheet, { onDismiss: () => { closed++ } }))
const texts = (): unknown[] => shown().map(({ props }) => props.text ?? props.children)
const fields = (): { secret: boolean | undefined; value: string | undefined; onChange: (v: string) => void }[] =>
  shown().filter((p) => p.type === 'YouField').map(({ props }) => ({ secret: props.secret, value: props.value, onChange: props.onChange! }))
const tap = (title: string): void => shown().find(({ props }) => props.title === title)!.props.onClick!()
const settled = async (): Promise<void> => { for (let i = 0; i < 10; i++) await Promise.resolve() }
/** Asks to connect by the address, with a key typed in. */
const ask = async (): Promise<void> => {
  tap('Conectar pelo endereço')
  shown().find((p) => p.type === 'YouPicker')!.props.onSelect!('token')
  fields()[2]!.onChange('the-key')
  shown().find((p) => p.type === 'Sheet')!.props.onConfirm!()
  await settled()
}

beforeEach(() => {
  vi.useFakeTimers()
  clearScreen()
  out = { kind: 'page', page: PAGE, signIn: 'i1' }
  sent = []
  closed = 0
  phone.opened = []
  phone.begun = []
  phone.store = {
    server: { id: 'ana' },
    changingConnection: () => false,
    connections: { callback: '', signedIn: [], refused: [] },
    refusedSignIn: null,
    launch: (work: () => Promise<unknown>) => void work(),
    connect: async (_: unknown, typed: unknown) => { sent.push(typed); return out },
  }
})
afterEach(() => { vi.useRealTimers() })

describe('connecting a service', () => {
  test('hides the key as it is typed, and nothing else', async () => {
    out = { kind: 'needsApp' }
    await ask()
    expect(sent).toEqual([{ auth: 'token', token: 'the-key' }])
    // The address, the name and the key; then what the company's own app is known by.
    expect(fields().map((f) => f.secret)).toEqual([false, false, true, false, true])
  })

  test('opens the page it shows, and only when asked', async () => {
    await ask()
    expect(phone.opened).toEqual([])
    expect(texts().join()).toContain('linear.app')
    tap('Abrir a página de entrada')
    expect(phone.opened).toEqual([PAGE])
  })

  test('says by itself when its 10 minutes passed, and starts again with nothing typed', async () => {
    await ask()
    vi.advanceTimersByTime(9 * 60_000)
    expect(texts()).not.toContain(LATE)
    vi.advanceTimersByTime(65_000)
    expect(texts()).toContain(LATE)
    expect(shown().some(({ props }) => props.title === 'Abrir a página de entrada')).toBe(false)
    tap('Começar de novo')
    expect(texts()).not.toContain(LATE)
    expect(fields().map((f) => f.value)).toEqual(['', ''])
    expect(closed).toBe(0)
  })

  test("says the server's no to it, and not to another", async () => {
    await ask()
    phone.store.refusedSignIn = { state: 's2', why: 'Not that one.' }
    expect(texts()).not.toContain('Not that one.')
    phone.store.refusedSignIn = { state: 's1', why: 'Not today.' }
    expect(texts()).toContain('Not today.')
    expect(closed).toBe(0)
  })

  test('ends as soon as the server says it was refused, and starts again', async () => {
    const REFUSED = 'A entrada foi recusada. Nada foi conectado.'
    await ask()
    phone.store.connections = { callback: '', signedIn: [], refused: ['i2'] }
    expect(texts()).not.toContain(REFUSED)
    phone.store.connections = { callback: '', signedIn: [], refused: ['i1'] }
    expect(texts()).toContain(REFUSED)
    expect(shown().some(({ props }) => props.title === 'Abrir a página de entrada')).toBe(false)
    expect(closed).toBe(0)
    tap('Começar de novo')
    expect(texts()).not.toContain(REFUSED)
    expect(fields().map((f) => f.value)).toEqual(['', ''])
  })

  test('has its way back expected on that server once there is a page to sign in at', async () => {
    out = { kind: 'needsApp' }
    await ask()
    expect(phone.begun).toEqual([])
    out = { kind: 'page', page: PAGE, signIn: 'i1' }
    shown().find((p) => p.type === 'Sheet')!.props.onConfirm!()
    await settled()
    expect(phone.begun).toEqual(['ana'])
  })

  test('closes once the server says that it is connected', async () => {
    await ask()
    shown()
    expect(closed).toBe(0)
    phone.store.connections = { callback: '', signedIn: ['i1'], refused: [] }
    shown()
    expect(closed).toBe(1)
  })
})
