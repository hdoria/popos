import { createElement as h, type ReactElement } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { type AgentFields, agentFields } from '../../core/AgentForm'
import { Agent } from '../../core/Models'
import { AgentEditor } from '../AgentEditor'
import { AgentInTest, TestBadge } from '../AgentTest'
import { AgentTemplate, FirstAgentFlow } from '../StartFirstAgent'
import { clearScreen, onScreen, type Piece } from './onScreen'

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown>, Refusal: class extends Error { constructor(readonly why: string) { super(why) } } }))
const named = vi.hoisted(() => (...names: string[]) => Object.fromEntries(names.map((name) => [name, name])))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks, useContext: () => null }))
vi.mock('react-native', () => ({
  ...named('ActivityIndicator', 'Pressable', 'ScrollView', 'Text', 'TextInput', 'View'),
  Animated: { View: 'View', createAnimatedComponent: () => 'View', Value: class { interpolate = () => ''; addListener = () => ''; removeListener() {} setValue() {} } },
  BackHandler: { addEventListener: () => ({ remove: () => {} }) }, Keyboard: { dismiss: () => {} }, Platform: { OS: 'android' }, StyleSheet: { create: (x: unknown) => x },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}))
vi.mock('react-native-svg', () => ({ default: 'Svg', Rect: 'Rect' }))
vi.mock('expo-haptics', () => ({ performAndroidHapticsAsync: async () => {}, AndroidHaptics: {} }))
vi.mock('expo-image', () => named('Image'))
vi.mock('../../app/Store', () => ({ Refusal: phone.Refusal, useStore: () => phone.store }))
vi.mock('../../ui/Avatars', () => ({ AvatarArt: {}, LiveAvatar: 'LiveAvatar' }))
vi.mock('../../ui/Design', () => ({ ...named('BigButton', 'Field', 'Icon', 'QuietButton'), Icons: { AutoMirrored: { Rounded: {} } } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
vi.mock('../../ui/Scaffolds', () => named('Confirm', 'Notice', 'Sheet'))
vi.mock('../../ui/Theme', () => ({
  alpha: () => '', body: () => ({}), display: () => ({}), lerp: () => '', Theme: { agent: () => '', hex: () => '' }, useTheme: () => ({ agent: () => '', agentSoft: () => '', agentText: () => '' }),
}))
vi.mock('../StartPieces', () => ({
  ...named('ToucanTile'), animate: () => ({ start: () => {}, stop: () => {} }), shadow: () => ({}),
  AnimatedContent: ({ targetState, children }: { targetState: unknown; children: (state: unknown) => unknown }) => children(targetState),
}))
vi.mock('../TalkDictation', () => ({ rememberDictation: () => ({ problem: null, stop: () => {} }) }))
vi.mock('../TeamKit', () => ({
  ...named('FormButton', 'FormColumn', 'FormField', 'FormPicker', 'FormSection', 'FormSheet', 'FormToggle', 'SmallButton'),
  rememberHaptics: () => ({ selection: () => {}, success: () => {} }),
}))

const TEST = 'Testar antes de liberar para a equipe'
const WIKI = 'Permitir que este agente consulte a wiki da equipe pelo serviço de IA'
const RELEASE = 'Liberar para a equipe'
const agent = (more: object = {}): Agent => Agent.decode({ id: 'a', name: 'Lia', handle: 'lia', wiki: 'none', ...more })

let team: Agent[]
let lacks: boolean
let manages: boolean
/** What left the phone, in order. */
let sent: unknown[][]
let working: Promise<unknown>[]
let answer: () => Promise<unknown>
beforeEach(() => {
  clearScreen()
  team = [agent()]
  lacks = false
  manages = true
  sent = []
  working = []
  answer = async () => 'novo'
  const ask = (name: string) => async (...args: unknown[]) => { sent.push([name, ...args]); return answer() }
  phone.store = {
    get agents() { return team }, get team() { return team }, get managesAgents() { return manages }, get lacksFirstAgent() { return lacks },
    conversations: [], people: [], me: null, isAdmin: false, draftsAgents: false, aiRevision: 0, phase: 'live',
    serves: (method: string) => method === 'wiki', madeBefore: () => null, editsChannel: () => false,
    offers: () => (manages ? 'edit' : null), releases: (a: Agent) => manages && a.raw.testing === true, releasing: () => false,
    testsAgents: (first = false) => manages && !first,
    launch: (work: () => Promise<unknown>) => void working.push(work()),
    createAgent: ask('create'), updateAgent: ask('update'), releaseAgent: ask('release'),
  }
})

interface Shown { title?: string; checked?: boolean; enabled?: boolean; onChange?: (on: boolean) => void; onClick?: () => void; onConfirm?: () => void; onValueChange?: (text: string) => void }
const find = (all: Piece[], type: string, title?: string): Shown | undefined =>
  all.find((p) => p.type === type && (title === undefined || p.props.title === title))?.props as Shown | undefined
const says = (all: Piece[], text: string): boolean => JSON.stringify(all.map((p) => ({ ...p.props, children: typeof p.props.children === 'string' ? p.props.children : null }))).includes(text)

describe('the form of an agent', () => {
  const left = vi.fn()
  beforeEach(() => left.mockReset())
  const making = (first = false): ReactElement => h(AgentEditor, { existing: null, first, onDismiss: left })
  const changing = (a: Agent): ReactElement => h(AgentEditor, { existing: a, onDismiss: left })
  const name = (place: ReactElement): void => (onScreen(place).find((p) => p.type === 'FormField' && p.props.value === '')!.props as Shown).onValueChange!('Ana')

  test('two quick taps save it once, and one refused can be tapped again', async () => {
    answer = async () => { throw new phone.Refusal('no') }
    name(making())
    const { onConfirm } = find(onScreen(making()), 'FormSheet')!
    onConfirm!()
    onConfirm!()
    await Promise.all(working)
    expect(sent).toHaveLength(1)
    const refused = onScreen(making())
    // Said, with what was typed still there.
    expect(says(refused, '"message":"no"')).toBe(true)
    expect(refused.some((p) => p.type === 'FormField' && p.props.value === 'Ana')).toBe(true)
    expect(left).not.toHaveBeenCalled()
    find(refused, 'FormSheet')!.onConfirm!()
    await Promise.all(working)
    expect(sent).toHaveLength(2)
  })

  test.each([['making one', () => making()], ['changing one', () => changing(agent())]])('who may no longer do it stops seeing it: %s', (_, place) => {
    expect(find(onScreen(place()), 'FormSheet')).toBeDefined()
    manages = false
    expect(onScreen(place())).toEqual([])
    expect(left).toHaveBeenCalledOnce()
  })

  test('it says whether the agent starts in test, but for the first of all', async () => {
    expect(find(onScreen(making()), 'FormToggle', TEST)).toMatchObject({ checked: true })
    clearScreen()
    expect(find(onScreen(making(true)), 'FormToggle', TEST)).toBeUndefined()
    name(making(true))
    find(onScreen(making(true)), 'FormSheet')!.onConfirm!()
    await Promise.all(working)
    expect(sent[0]!.at(-1)).toBe(true)
  })

  test('a wiki choice the app does not know is said, and stays when something else changes', async () => {
    const a = agent({ wiki: 'write' })
    const was = agentFields(a, [])
    const saved = async (): Promise<AgentFields> => {
      find(onScreen(changing(a)), 'FormSheet')!.onConfirm!()
      await Promise.all(working)
      return sent.at(-1)![3] as AgentFields
    }
    expect(says(onScreen(changing(a)), 'O app não conhece a escolha atual')).toBe(true)
    expect(await saved()).toEqual(was)
    // On and off again is no choice.
    const wiki = (on: boolean): void => find(onScreen(changing(a)), 'FormToggle', WIKI)!.onChange!(on)
    wiki(true)
    expect((await saved()).wiki).toBe('read')
    wiki(true)
    wiki(false)
    expect((await saved()).wiki).toBe('write')
  })
})

describe('an agent made with the Tuca', () => {
  const done = vi.fn()
  beforeEach(() => done.mockReset())
  const flow = (): ReactElement => h(FirstAgentFlow, { done })
  const pick = (): Piece[] => {
    const all = onScreen(flow())
    const { choice } = AgentTemplate.all[0]!
    all.find((p) => p.type === 'Text' && p.props.children === choice)!.within.findLast((p) => p.props.onPress)!.props.onPress!()
    return onScreen(flow())
  }
  const call = async (): Promise<unknown[]> => {
    find(onScreen(flow()), 'BigButton')!.onClick!()
    await vi.waitFor(() => expect(done).toHaveBeenCalled())
    return sent[0]!
  }

  test.each([true, false])('goes as the person chose, in test: %s', async (testing) => {
    find(pick(), 'FormToggle', TEST)!.onChange!(testing)
    const [, fields, , first] = await call()
    expect([(fields as AgentFields).testing, first]).toEqual([testing, false])
  })

  test('two quick taps make one', async () => {
    pick()
    const { onClick } = find(onScreen(flow()), 'BigButton')!
    onClick!()
    onClick!()
    await vi.waitFor(() => expect(done).toHaveBeenCalled())
    expect(sent).toHaveLength(1)
  })

  test('the first of all is for the team: the test is not offered', async () => {
    team = []
    lacks = true
    expect(find(pick(), 'FormToggle', TEST)).toBeUndefined()
    // It stays the first while it is being made, when it is on the team already.
    team = [agent()]
    lacks = false
    expect(find(onScreen(flow()), 'FormToggle', TEST)).toBeUndefined()
    expect((await call()).at(-1)).toBe(true)
  })

  test('an empty team alone does not make it the first: the server says so', async () => {
    team = []
    expect(find(pick(), 'FormToggle', TEST)).toBeDefined()
    expect((await call()).at(-1)).toBe(false)
  })

  test('who may no longer make one stops seeing it', () => {
    pick()
    manages = false
    expect(onScreen(flow())).toEqual([])
    expect(done).toHaveBeenCalledOnce()
  })
})

describe('an agent in test', () => {
  const card = (a: Agent): Piece[] => onScreen(h(AgentInTest, { agent: a }))

  test('says so, and is released only by who may', async () => {
    const a = agent({ testing: true })
    expect(says(onScreen(h(TestBadge, { agent: a })), 'Em teste')).toBe(true)
    find(card(a), 'SmallButton', RELEASE)!.onClick!()
    await Promise.all(working)
    expect(sent).toEqual([['release', 'a']])
    expect(phone.store.notice).toBe('%@ já está disponível para a equipe.')
    manages = false
    expect(says(card(a), 'Em teste')).toBe(true)
    expect(find(card(a), 'SmallButton')).toBeUndefined()
  })

  test('a refusal is said', async () => {
    answer = async () => { throw new phone.Refusal('no') }
    find(card(agent({ testing: true })), 'SmallButton', RELEASE)!.onClick!()
    await Promise.all(working)
    expect([phone.store.problem, phone.store.notice]).toEqual(['no', undefined])
  })

  test.each([['on the team', {}], ['in the archive', { testing: true, archived: true }]])('one %s says nothing of it', (_, more) => {
    expect([...card(agent(more)), ...onScreen(h(TestBadge, { agent: agent(more) }))]).toEqual([])
  })
})
