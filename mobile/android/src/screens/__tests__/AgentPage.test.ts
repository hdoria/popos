import { createElement as h, type ReactElement } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { Agent } from '../../core/Models'
import { MemberPicker } from '../Channels'
import { AgentScreen, RoutinesScreen } from '../Team'
import { clearScreen, onScreen, type Piece } from './onScreen'

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown> }))
const named = vi.hoisted(() => (...names: string[]) => Object.fromEntries(names.map((name) => [name, name])))
// The pictures are required, not imported: Metro makes a number of each.
vi.hoisted(() => {
  const { _extensions } = process.getBuiltinModule('node:module') as unknown as { _extensions: Record<string, (m: { exports: unknown }) => void> }
  _extensions['.png'] = (m) => { m.exports = 1 }
})
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({ ...named('ActivityIndicator', 'FlatList', 'Pressable', 'ScrollView', 'Text', 'View'), useWindowDimensions: () => ({ width: 400, height: 800 }) }))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }))
vi.mock('react-native-svg', () => ({ default: 'Svg', Rect: 'Rect' }))
vi.mock('expo-image', () => named('Image'))
vi.mock('../../app/Nav', () => ({ Route: {}, useNav: () => ({ back: () => {} }), useTabShown: () => true }))
vi.mock('../../app/Store', () => ({ Refusal: class {}, useStore: () => phone.store }))
vi.mock('../../ui/Avatars', () => named('DrawnAgent'))
vi.mock('../../ui/Components', () => named('AgentFace'))
vi.mock('../../ui/Design', () => ({ ...named('GroupLabel', 'Icon', 'IconTile', 'WorkingRing'), Icons: { AutoMirrored: { Rounded: {} } } }))
vi.mock('../../ui/L10n', () => ({ L10n: { locale: 'pt-BR' }, t: (x: string) => x }))
vi.mock('../../ui/Presence', () => ({ Presence: { isWorking: () => false }, feminine: () => false, presence: () => ({ kind: 'free' }) }))
vi.mock('../../ui/Scaffolds', () => ({ ...named('Confirm', 'Empty', 'Screen', 'Sheet'), TopBar: ({ actions }: { actions: ReactElement }) => actions }))
vi.mock('../../ui/Theme', () => ({ alpha: () => '', body: () => ({}), display: () => ({}), useTheme: () => ({ agent: () => '', agentSoft: () => '', agentText: () => '' }) }))
vi.mock('../../ui/When', () => ({ When: { ago: () => '' } }))
vi.mock('../AgentEditor', () => ({ ...named('AgentEditor'), effortName: (x: string) => x }))
vi.mock('../AgentMemories', () => named('AgentMemoriesOf'))
vi.mock('../AgentTest', () => named('AgentInTest', 'TestBadge'))
vi.mock('../AgentTransfer', () => named('AgentExport', 'AgentImport'))
vi.mock('../Chat', () => named('Spinner'))
vi.mock('../Computers', () => ({ computerWord: (x: string) => x }))
vi.mock('../Invites', () => ({ startsInvites: () => false }))
vi.mock('../People', () => named('PeopleContent'))
vi.mock('../OpenRoutine', () => ({ ...named('OpenRoutine'), opens: () => false }))
vi.mock('../RoutineEditor', () => named('RoutineEditor'))
vi.mock('../TeamKit', () => ({
  ...named('DropdownMenu', 'FormButton', 'FormColumn', 'FormError', 'FormField', 'FormSection', 'MenuChoice', 'Refreshable', 'RoundInkButton', 'SegmentedTrack', 'SmallButton', 'TucanoSwitch'),
  rememberHaptics: () => ({ selection: () => {} }),
}))
vi.mock('../TeamPending', () => named('TeamMeeting', 'TeamWikiAdd', 'TeamWikiPart'))

const agent = (more: object = {}): Agent => Agent.decode({ id: 'a', name: 'Lia', handle: 'lia', web: false, ...more })
let team: Agent[]
let offer: 'edit' | 'restore' | null
beforeEach(() => {
  clearScreen()
  offer = null
  phone.store = {
    get agents() { return team }, get team() { return team }, agent: (id: string) => team.find((a) => a.id === id) ?? null,
    offers: () => offer, serves: () => true, exportsAgents: false, isAdmin: false,
    messages: new Map(), connectors: [], routines: [], computers: { read: () => {}, standing: () => null },
  }
})
const words = (all: Piece[]): unknown[] => all.filter((p) => p.type === 'Text').map((p) => p.props.children)

describe('the page of an agent', () => {
  const page = (a: Agent): Piece[] => {
    team = [a]
    return onScreen(h(AgentScreen, { agentId: 'a' }))
  }
  const CHAT = 'Só conversa: não usa ferramentas.'

  test.each([
    ['read', 'Só lê'],
    ['write', 'Acesso desconhecido'],
  ])('says what it reads of the wiki: %s', (wiki, access) => {
    const said = words(page(agent({ wiki })))
    expect(said.slice(said.indexOf('Wiki'))[1]).toBe(access)
    expect(said).not.toContain(CHAT)
  })

  test('says nothing of the wiki for one that does not read it', () => {
    const said = words(page(agent({ wiki: 'none' })))
    expect(said).not.toContain('Wiki')
    expect(said).toContain(CHAT)
  })

  test('has the pencil only for who may change it', () => {
    const pencil = (): Piece | undefined => page(agent()).find((p) => (p.props as { accessibilityLabel?: string }).accessibilityLabel === 'Editar %@')
    expect(pencil()).toBeUndefined()
    offer = 'edit'
    expect(pencil()).toBeDefined()
  })
})

test('the agents of a channel are picked among those the team has: not one in test, nor in the archive', () => {
  team = [agent(), agent({ id: 'b', name: 'Bia', testing: true }), agent({ id: 'c', name: 'Caio', archived: true })]
  const said = words(onScreen(h(MemberPicker, { selected: new Set<string>(), onChange: () => {} })))
  expect(said).toContain('Lia')
  expect(said).not.toContain('Bia')
  expect(said).not.toContain('Caio')
})

test('the routines say the agents are paused, to everyone, until the pause ends', () => {
  const NOW = 'Os agentes estão pausados agora.'
  const said = (): unknown[] => words(onScreen(h(RoutinesScreen)))
  expect(said()).not.toContain(NOW)
  phone.store.saysPaused = true
  expect(said()).toContain(NOW)
  phone.store.saysPaused = false
  expect(said()).not.toContain(NOW)
})
