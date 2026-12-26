import { createElement } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import type { SignInEnd, SignInReturn } from '../../core/Connections'
import { clearScreen, onScreen } from '../../screens/__tests__/onScreen'
import { RootView } from '../Root'
import type { Server } from '../Servers'

/** What Root does with a service's way back: one trade, and how it ended told to Links, which decides whether it is spent. */
const phone = vi.hoisted(() => ({
  asked: [] as unknown[],
  told: [] as unknown[],
  bring: [] as ((end: unknown) => void)[],
}))
const named = vi.hoisted(() => (...names: string[]) => Object.fromEntries(names.map((name) => [name, name])))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('../../screens/__tests__/onScreen')).hooks }))
vi.mock('react-native', () => ({ ...named('Pressable', 'Text', 'View'), Animated: {}, AppState: {}, BackHandler: {}, Easing: {}, Keyboard: {}, Linking: {} }))
vi.mock('react-native-safe-area-context', () => ({}))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null, setItem: async () => {} } }))
vi.mock('../Account', () => ({ useAccountLook: () => null }))
vi.mock('../Links', () => ({ Links: { signInAnswered: (...told: unknown[]) => phone.told.push(told) } }))
vi.mock('../Nav', () => ({ Nav: class {} }))
vi.mock('../Notifications', () => ({}))
vi.mock('../TabBar', () => ({}))
vi.mock('../Store', () => ({
  LocalStore: { Provider: 'Store' },
  Store: class {
    start(): void {}
    close(): void {}
    launch(work: () => Promise<unknown>): void { void work() }
    finishSignIn(back: unknown): Promise<unknown> {
      phone.asked.push(back)
      return new Promise((bring) => phone.bring.push(bring))
    }
  },
}))
vi.mock('../../ui/Components', () => ({}))
vi.mock('../../ui/Design', () => ({ Icons: { AutoMirrored: { Rounded: {} } } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
vi.mock('../../ui/Scaffolds', () => ({}))
vi.mock('../../ui/Theme', () => ({}))
vi.mock('../../screens/Advanced', () => ({}))
vi.mock('../../screens/AiAccounts', () => ({}))
vi.mock('../../screens/Computers', () => ({}))
vi.mock('../../screens/Approvals', () => ({}))
vi.mock('../../screens/Artifacts', () => ({}))
vi.mock('../../screens/Chat', () => ({}))
vi.mock('../../screens/Chats', () => ({}))
vi.mock('../../screens/Connectors', () => ({}))
vi.mock('../../screens/Home', () => ({}))
vi.mock('../../screens/Join', () => ({}))
vi.mock('../../screens/MemoryUsage', () => ({}))
vi.mock('../../screens/More', () => ({}))
vi.mock('../../screens/Onboarding', () => ({}))
vi.mock('../../screens/People', () => ({}))
vi.mock('../../screens/Skills', () => ({}))
vi.mock('../../screens/Team', () => ({}))
vi.mock('../../screens/Today', () => ({}))
vi.mock('../../screens/Wiki', () => ({}))

const back: SignInReturn = { origin: 'https://ana.example.com', code: 'c', state: 's1' }
const settled = (): Promise<void> => new Promise((done) => setTimeout(done))
let returned: SignInReturn | null
const show = (): void => {
  const server = { id: 'one', origin: 'https://ana.example.com', pin: null } as Server
  onScreen(createElement(RootView, { server, token: 'k', switchServer: () => {}, returned, onReturned: () => { returned = null } }))
}

beforeEach(() => {
  clearScreen()
  Object.assign(phone, { asked: [], told: [], bring: [] })
  returned = back
})

const ends: SignInEnd[] = [{ kind: 'connected', name: 'Linear' }, { kind: 'refused', why: 'Too late.' }, { kind: 'signedOut' }, { kind: 'inDoubt' }]
test.each(ends)('a way back that ended as $kind is told as that, once it ended', async (end) => {
  show()
  show()
  expect([returned, phone.asked]).toEqual([null, [back]])
  expect(phone.told).toEqual([])
  phone.bring[0]!(end)
  await settled()
  expect(phone.told).toEqual([['s1', end]])
})

test("another server's is left for that one to finish", () => {
  returned = { ...back, origin: 'https://other.example.com' }
  show()
  expect([returned, phone.asked]).toEqual([{ ...back, origin: 'https://other.example.com' }, []])
})
