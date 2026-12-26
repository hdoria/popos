import { createElement as h, type ReactElement } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { type AgentFields, JobDraft, agentFields } from '../../core/AgentForm'
import { Agent, Conversation } from '../../core/Models'
import { AgentEditor } from '../AgentEditor'
import { AgentInTest, TestBadge } from '../AgentTest'
import { AgentTemplate, FirstAgentFlow } from '../StartFirstAgent'
import { TeamMeeting } from '../TeamPending'
import { clearScreen, onScreen, type Piece } from './onScreen'

const phone = vi.hoisted(() => {
  class Refusal extends Error { constructor(readonly why: string) { super(why) } }
  return { store: {} as Record<string, unknown>, Refusal, NameTaken: class extends Refusal {}, back: (): void => {} }
})
const named = vi.hoisted(() => (...names: string[]) => Object.fromEntries(names.map((name) => [name, name])))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({
  ...named('ActivityIndicator', 'Modal', 'Pressable', 'ScrollView', 'Text', 'TextInput', 'View'),
  Animated: { View: 'View', createAnimatedComponent: () => 'View', Value: class { interpolate = () => ''; addListener = () => ''; removeListener() {} setValue() {} } },
  BackHandler: { addEventListener: (_: string, back: () => void) => { phone.back = back; return { remove: () => {} } } }, Keyboard: { dismiss: () => {} }, Platform: { OS: 'android' }, StyleSheet: { create: (x: unknown) => x },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}))
vi.mock('react-native-svg', () => ({ default: 'Svg', Rect: 'Rect' }))
vi.mock('expo-haptics', () => ({ performAndroidHapticsAsync: async () => {}, AndroidHaptics: {} }))
vi.mock('expo-image', () => named('Image'))
vi.mock('../../app/Store', () => ({ NameTaken: phone.NameTaken, Refusal: phone.Refusal, useStore: () => phone.store }))
vi.mock('../../ui/Avatars', () => ({ AvatarArt: { image: () => 'art' }, LiveAvatar: 'LiveAvatar' }))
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
vi.mock('../Wiki', () => named('WikiAddMenu', 'WikiScreen'))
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
    agent: (id: string) => team.find((a) => a.id === id) ?? null, conversations: [], people: [], me: null, isAdmin: false, draftsAgents: false, aiRevision: 0, phase: 'live',
    serves: (method: string) => method === 'wiki', madeBefore: () => null, editsChannel: () => false,
    offers: () => (manages ? 'edit' : null), releases: (a: Agent) => manages && a.raw.testing === true, releasing: () => false,
    testsAgents: (first = false) => manages && !first,
    launch: (work: () => Promise<unknown>) => void working.push(work()),
    draftAgent: ask('draft'), createAgent: ask('create'), updateAgent: ask('update'), releaseAgent: ask('release'), archiveAgent: ask('archive'),
  }
})

interface Shown { title?: string; checked?: boolean; enabled?: boolean; onChange?: (on: boolean) => void; onClick?: () => void; onConfirm?: () => void; onDismiss?: () => void; onValueChange?: (text: string) => void; onSelect?: (id: string) => void; options?: [string, string][]; footer?: string | null; message?: string; confirmEnabled?: boolean }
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
    const wiki = (): Shown => find(onScreen(changing(a)), 'FormPicker', 'Wiki da equipe')!
    expect(says(onScreen(changing(a)), 'O app não conhece a escolha atual')).toBe(true)
    expect(await saved()).toEqual(was)
    // Not reading it is one choice, and the one it had is another.
    expect(wiki().options!.map(([id]) => id)).toEqual(['write', 'none', 'read'])
    wiki().onSelect!('none')
    expect((await saved()).wiki).toBe('none')
    wiki().onSelect!('write')
    expect(await saved()).toEqual(was)
  })

  test('a wiki choice the app knows is on or off', async () => {
    const a = agent({ wiki: 'read' })
    find(onScreen(changing(a)), 'FormToggle', WIKI)!.onChange!(false)
    expect(find(onScreen(changing(a)), 'FormPicker', 'Wiki da equipe')).toBeUndefined()
    find(onScreen(changing(a)), 'FormSheet')!.onConfirm!()
    await Promise.all(working)
    expect((sent[0]![3] as AgentFields).wiki).toBe('none')
  })

  const type = (place: ReactElement, was: string, now: string): void =>
    (onScreen(place).find((p) => p.type === 'FormField' && p.props.value === was)!.props as Shown).onValueChange!(now)
  const save = async (place: ReactElement): Promise<Piece[]> => {
    find(onScreen(place), 'FormSheet')!.onConfirm!()
    await Promise.all(working)
    return onScreen(place)
  }

  test('a name the server says is in use is told by the name, until it changes', async () => {
    answer = async () => { throw new phone.NameTaken('in use') }
    const told = (all: Piece[]): boolean => all.some((p) => p.type === 'FormSection' && (p.props as Shown).footer === 'in use')
    name(making())
    const refused = await save(making())
    expect([told(refused), find(refused, 'Notice')]).toEqual([true, undefined])
    type(making(), 'Ana', 'Bia')
    expect(told(onScreen(making()))).toBe(false)
  })

  test('what someone else changed meanwhile is told by its names, and replaced only when the person chooses', async () => {
    const theirs = (more: object): void => { team = [agent({ role: 'Vendas', ...more })] }
    team = [agent({ role: 'Pesquisa' })]
    const place = (): ReactElement => changing(agent({ role: 'Pesquisa' }))
    type(place(), 'Pesquisa', 'Redação')
    type(place(), 'Lia', 'Lia Nova')
    theirs({ name: 'Lia Dela' })
    const asked = find(await save(place()), 'Confirm', 'Este agente mudou')!
    expect(sent).toEqual([])
    expect(asked.message).toBe('Alguém mudou isto enquanto você editava: %@. Salvar troca o da outra pessoa pelo seu.')
    // Changed once more with the question open: it is asked again.
    theirs({ name: 'Lia Outra' })
    asked.onConfirm!()
    expect(sent).toEqual([])
    find(onScreen(place()), 'Confirm', 'Este agente mudou')!.onConfirm!()
    await Promise.all(working)
    expect(sent.map((s) => (s[3] as AgentFields).role)).toEqual(['Redação'])
  })

  test('what this form saved itself is not someone else: a channel that failed can be asked for again', async () => {
    team = [agent({ role: 'Pesquisa' })]
    const place = (): ReactElement => changing(agent({ role: 'Pesquisa' }))
    answer = async () => {
      team = [agent({ role: 'Redação' })]
      ;(sent.at(-1)![4] as () => void)()
      throw new phone.Refusal('channel')
    }
    type(place(), 'Pesquisa', 'Redação')
    await save(place())
    type(place(), 'Redação', 'Revisão')
    expect(find(await save(place()), 'Confirm', 'Este agente mudou')).toBeUndefined()
    expect(sent.map((s) => (s[3] as AgentFields).role)).toEqual(['Redação', 'Revisão'])
  })

  test('what the server refused was never saved: the same from someone else is asked about', async () => {
    team = [agent({ role: 'Pesquisa' })]
    const place = (): ReactElement => changing(agent({ role: 'Pesquisa' }))
    answer = async () => { throw new phone.Refusal('no') }
    type(place(), 'Pesquisa', 'Redação')
    await save(place())
    team = [agent({ role: 'Redação' })]
    type(place(), 'Redação', 'Revisão')
    expect(find(await save(place()), 'Confirm', 'Este agente mudou')).toBeDefined()
    expect(sent).toHaveLength(1)
  })

  test('only what the question named may be replaced: another field they changed is asked about too', async () => {
    const theirs = agent({ role: 'Dela', instructions: 'As dela.' })
    team = [agent({ role: 'Pesquisa', instructions: 'Pesquise.' })]
    const place = (): ReactElement => changing(agent({ role: 'Pesquisa', instructions: 'Pesquise.' }))
    type(place(), 'Pesquise.', 'As minhas.')
    team = [theirs]
    answer = async () => { throw new phone.Refusal('no') }
    find(await save(place()), 'Confirm', 'Este agente mudou')!.onConfirm!()
    find(onScreen(place()), 'Confirm', 'Este agente mudou')!.onDismiss!()
    await Promise.all(working)
    expect(sent).toHaveLength(1)
    // The instructions were agreed to. The role never was.
    await save(place())
    expect(sent).toHaveLength(2)
    type(place(), 'Pesquisa', 'Meu')
    expect(find(await save(place()), 'Confirm', 'Este agente mudou')).toBeDefined()
    expect(sent).toHaveLength(2)
  })

  describe('while it is saved', () => {
    interface Control { act: () => void; locked: boolean; chosen: boolean }
    /** Everything the person can change or open in the form, whatever it is: all but saving it and leaving it. */
    const controls = (all: Piece[]): Control[] =>
      all.flatMap(({ type: kind, props }): Control[] => {
        const p = props as Shown & { value: string; selected: string; accessibilityState?: { selected?: boolean }; disabled?: boolean; onPress: () => void }
        const control = (act: () => void): Control[] => [{ act, locked: p.enabled === false || p.disabled === true, chosen: p.accessibilityState?.selected === true }]
        switch (kind) {
          case 'FormField': return control(() => p.onValueChange!(`${p.value}x`))
          case 'FormToggle': return control(() => p.onChange!(!p.checked))
          case 'FormPicker': return control(() => p.onSelect!(p.options!.find(([id]) => id !== p.selected)![0]))
          case 'FormButton': return control(() => p.onClick!())
          case 'Pressable': return control(() => p.onPress())
          default: return []
        }
      })
    /** What the form holds and has open. */
    const holds = (all: Piece[]): unknown[] =>
      all.filter((p) => /^(Form(Field|Toggle|Picker|Button)|Pressable|Confirm|Sheet)$/.test(p.type)).map(({ type: kind, props }) => {
        const p = props as Shown & { value?: string; selected?: string; accessibilityState?: { selected?: boolean } }
        return [kind, p.title, p.value, p.checked, p.selected, p.accessibilityState?.selected]
      })
    const settled = (): Promise<void> => new Promise((done) => setTimeout(done))
    const picker = 'Toque pra escolher o personagem'
    const press = (place: ReactElement, label: string): void => onScreen(place).find((p) => (p.props as { accessibilityLabel?: string }).accessibilityLabel === label)!.props.onPress!()
    let refuse: (e: Error) => void
    beforeEach(() => {
      phone.store.isAdmin = true
      phone.store.conversations = [new Conversation({ id: 'c', name: 'vendas' })]
      phone.store.editsChannel = () => true
      phone.store.serves = () => true
      const choices = [{ key: 'one', value: { provider: 'openai', model: 'one' } }, { key: 'two', value: { provider: 'openai', model: 'two' } }]
      phone.store.aiOptions = async () => ({ offers: () => true, note: () => null, entries: () => choices.map((c) => ({ ...c, name: c.key, from: 'OpenAI', gone: false })), efforts: () => ['low', 'medium', 'high'] })
      answer = () => new Promise((_, no) => { refuse = no })
    })

    test.each([
      ['one being made', true],
      ['one being changed', false],
    ])('nothing in the form moves, from the tap on, and all of it does again when refused: %s', async (_, made) => {
      phone.store.draftsAgents = made
      const place = (): ReactElement => (made ? making() : changing(agent()))
      onScreen(place())
      await settled()
      if (made) {
        name(making())
        find(onScreen(making()), 'FormToggle', TEST)!.onChange!(false)
        onScreen(making()).find((p) => (p.props as { placeholder?: string }).placeholder?.startsWith('Ex.: responder'))!.props.onValueChange!('responder dúvidas de clientes')
      } else type(place(), 'Lia', 'Lia Nova')
      // Open already in one, and closed in the other: it doesn't open.
      if (made) press(place(), picker)
      const before = onScreen(place())
      const held = holds(before)
      expect(find(before, 'Sheet') !== undefined).toBe(made)

      find(before, 'FormSheet')!.onConfirm!()
      // Before the next drawing, and after it.
      for (const c of controls(before)) c.act()
      const during = onScreen(place())
      expect(holds(during)).toEqual(held)
      expect(controls(during).filter((c) => !c.locked)).toEqual([])
      for (const c of controls(during)) c.act()
      expect(holds(onScreen(place()))).toEqual(held)
      expect(sent).toHaveLength(1)

      refuse(new phone.Refusal('no'))
      await settled()
      const after = onScreen(place())
      expect(holds(after)).toEqual(held)
      expect(controls(after).filter((c) => c.locked)).toEqual([])
      find(after, 'Sheet')?.onConfirm!()
      const count = controls(onScreen(place())).length
      expect(count).toBeGreaterThan(made ? 18 : 17)
      for (let i = 0; i < count; i++) {
        const now = onScreen(place())
        const control = controls(now)[i]!
        if (control.chosen || control.locked) continue // taken already, or the channels, held once it is in test again
        control.act()
        expect(holds(onScreen(place()))).not.toEqual(holds(now))
      }
    })

    test('the archive asked for right before is not sent with it', () => {
      const place = (): ReactElement => changing(agent())
      const { onConfirm } = find(onScreen(place()), 'FormSheet')!
      find(onScreen(place()), 'FormButton', 'Arquivar %@')!.onClick!()
      onConfirm!()
      find(onScreen(place()), 'Confirm', 'Arquivar %@')?.onConfirm!()
      expect(sent.map(([method]) => method)).toEqual(['update'])
    })

    test('a draft asked for right before holds it', () => {
      phone.store.draftsAgents = true
      name(making())
      onScreen(making()).find((p) => (p.props as { placeholder?: string }).placeholder?.startsWith('Ex.: responder'))!.props.onValueChange!('responder dúvidas de clientes')
      const all = onScreen(making())
      find(all, 'FormButton', 'Escrever um rascunho')!.onClick!()
      find(all, 'FormSheet')!.onConfirm!()
      expect(sent.map(([method]) => method)).toEqual(['draft'])
    })

    test('a name in use takes the cursor once the field can hold it', async () => {
      name(making())
      const took: unknown[] = []
      const field = (): Shown & { inputRef: { current: unknown } } => onScreen(making()).find((p) => p.type === 'FormField' && p.props.value === 'Ana')!.props as never
      let enabled: boolean | undefined
      field().inputRef.current = { focus: () => took.push(enabled) }
      find(onScreen(making()), 'FormSheet')!.onConfirm!()
      enabled = field().enabled
      refuse(new phone.NameTaken('in use'))
      await settled()
      expect([took, enabled]).toEqual([[], false])
      expect(field().enabled).toBe(true)
      expect(took).toHaveLength(1)
    })
  })

  describe('while a draft is written', () => {
    let arrive: ((d: JobDraft) => void)[]
    let fail: ((e: Error) => void)[]
    beforeEach(() => {
      arrive = []
      fail = []
      phone.store.draftsAgents = true
      answer = () => new Promise((done, no) => { arrive.push(done as (d: JobDraft) => void); fail.push(no) })
      name(making())
      const field = onScreen(making()).find((p) => (p.props as { placeholder?: string }).placeholder?.startsWith('Ex.: responder'))!
      field.props.onValueChange!('responder dúvidas de clientes')
    })
    const button = (title: string): Shown | undefined => find(onScreen(making()), 'FormButton', title)
    const settled = (): Promise<void> => new Promise((done) => setTimeout(done))
    const draft = (role: string): JobDraft => new JobDraft(role, `${role}.`, [])
    const holds = (text: string): boolean => onScreen(making()).some((p) => p.type === 'FormField' && p.props.value === text)
    const canSave = (): boolean => find(onScreen(making()), 'FormSheet')!.confirmEnabled!

    test('two quick taps ask for one, and it holds the saving', async () => {
      const { onClick } = button('Escrever um rascunho')!
      onClick!()
      onClick!()
      expect(sent).toHaveLength(1)
      expect(canSave()).toBe(false)
      arrive[0]!(draft('Suporte'))
      await settled()
      expect([holds('Suporte'), canSave()]).toEqual([true, true])
    })

    test('the person may stop waiting: the form is free at once, and the draft that comes later stays out of it', async () => {
      button('Escrever um rascunho')!.onClick!()
      button('Parar de esperar')!.onClick!()
      expect([canSave(), button('Parar de esperar')]).toEqual([true, undefined])
      // Another is asked for: the first one doesn't pass for it, nor lets it go.
      button('Escrever um rascunho')!.onClick!()
      arrive[0]!(draft('Antigo'))
      await settled()
      expect([holds('Antigo'), canSave(), sent.length]).toEqual([false, false, 2])
      arrive[1]!(draft('Suporte'))
      await settled()
      expect([holds('Suporte'), canSave()]).toEqual([true, true])
    })

    test('the failure of one no longer waited for is not told', async () => {
      button('Escrever um rascunho')!.onClick!()
      button('Parar de esperar')!.onClick!()
      fail[0]!(new phone.Refusal('late'))
      await settled()
      expect(find(onScreen(making()), 'Notice')).toBeUndefined()
    })
  })

  test('only an administrator is offered the web', () => {
    const web = (): Shown | undefined => find(onScreen(changing(agent())), 'FormToggle', 'Abrir páginas da web')
    expect(web()).toBeUndefined()
    phone.store.isAdmin = true
    expect(web()).toBeDefined()
  })

  test('the channels are held while the agent is in test', () => {
    phone.store.conversations = [new Conversation({ id: 'c', name: 'vendas' })]
    phone.store.editsChannel = () => true
    phone.store.serves = () => true
    phone.store.aiOptions = () => new Promise(() => {})
    const channel = (place: ReactElement): Shown => find(onScreen(place), 'FormToggle', '# vendas')!
    expect(channel(making()).enabled).toBe(false)
    find(onScreen(making()), 'FormToggle', TEST)!.onChange!(false)
    expect(channel(making()).enabled).toBe(true)
    clearScreen()
    expect([agent({ testing: true }), agent()].map((a) => { clearScreen(); return channel(changing(a)).enabled })).toEqual([false, true])
  })

  test('saving follows the rule of the form', () => {
    const saves = (): boolean => find(onScreen(making()), 'FormSheet')!.confirmEnabled!
    expect(saves()).toBe(false)
    name(making())
    expect(saves()).toBe(true)
    type(making(), 'Ana', 'Lia')
    expect(saves()).toBe(false)
  })
})

describe('an agent made with the Tuca', () => {
  const done = vi.fn()
  beforeEach(() => done.mockReset())
  const flow = (): ReactElement => h(FirstAgentFlow, { done })
  const pick = (place = flow()): Piece[] => {
    const all = onScreen(place)
    const { choice } = AgentTemplate.all[0]!
    all.find((p) => p.type === 'Text' && p.props.children === choice)!.within.findLast((p) => p.props.onPress)!.props.onPress!()
    return onScreen(place)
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

  test('what is on screen is what was sent, from the tap on, and all of it moves again when refused', async () => {
    let refuse: (e: Error) => void = () => {}
    answer = () => new Promise((_, no) => { refuse = no })
    interface Held { accessibilityLabel?: string; accessibilityState?: { selected?: boolean }; checked?: boolean; disabled?: boolean; editable?: boolean; enabled?: boolean; onChange?: (on: boolean) => void; onClick?: () => void; onPress?: () => void; onValueChange?: (text: string) => void; value?: string }
    /** All there is to change or to leave by, but for making it. */
    const controls = (all: Piece[]): { act: () => void; locked: boolean }[] =>
      all.flatMap(({ type: kind, props }) => {
        const p = props as Held
        const locked = p.enabled === false || p.disabled === true || p.editable === false
        switch (kind) {
          case 'Field': return [{ act: () => p.onValueChange!(`${p.value}x`), locked }]
          case 'FormToggle': return [{ act: () => p.onChange!(!p.checked), locked }]
          case 'Pressable': return [{ act: () => p.onPress!(), locked }]
          case 'QuietButton': return [{ act: () => p.onClick!(), locked }]
          default: return []
        }
      })
    const holds = (all: Piece[]): unknown[] =>
      all.filter((p) => /^(Field|FormToggle|Pressable|QuietButton)$/.test(p.type)).map(({ type: kind, props }) => {
        const p = props as Held
        return [kind, p.value, p.checked, p.accessibilityLabel, p.accessibilityState?.selected]
      })
    const press = (label: string): void => (onScreen(flow()).find((p) => (p.props as Held).accessibilityLabel === label)!.props as Held).onPress!()
    pick()
    press('Mudar o nome')
    const before = onScreen(flow())
    const held = holds(before)
    // The name and its button, five colors, the test and the way back.
    expect(controls(before).filter((c) => !c.locked)).toHaveLength(9)

    find(before, 'BigButton')!.onClick!()
    // Before the next drawing, and after it. The phone's own back is one of the ways out.
    for (const c of controls(before)) c.act()
    phone.back()
    const during = onScreen(flow())
    expect(holds(during)).toEqual(held)
    expect(controls(during).filter((c) => !c.locked)).toEqual([])
    for (const c of controls(during)) c.act()
    phone.back()
    expect(holds(onScreen(flow()))).toEqual(held)

    refuse(new phone.Refusal('no'))
    await vi.waitFor(() => expect(onScreen(flow()).some((p) => p.props.children === 'no')).toBe(true))
    expect(holds(onScreen(flow()))).toEqual(held)
    expect(controls(onScreen(flow())).filter((c) => c.locked)).toEqual([])
    press('Azul')
    find(onScreen(flow()), 'FormToggle', TEST)!.onChange!(false)
    ;(onScreen(flow()).find((p) => p.type === 'Field')!.props as Held).onValueChange!('Rita')
    answer = async () => 'novo'
    await call()
    expect(sent.map(([, fields]) => fields as AgentFields).map((f) => [f.name, f.look.color, f.testing])).toEqual([['Ana', 'violet', true], ['Rita', 'sky', false]])
    expect(sent).toHaveLength(2)
  })

  test('the phone goes back to the choices once it is not being made', () => {
    pick()
    phone.back()
    expect(find(onScreen(flow()), 'BigButton')).toBeUndefined()
  })

  // Android gives a Modal's back to the Modal alone: BackHandler hears nothing of it.
  test('on the Time tab, the back waits for the agent being made, and its refusal is said there', async () => {
    let refuse: (e: Error) => void = () => {}
    answer = () => new Promise((_, no) => { refuse = no })
    const meeting = h(TeamMeeting, { done })
    const back = (): void => (find(onScreen(meeting), 'Modal') as { onRequestClose: () => void }).onRequestClose()
    const birth = (): Shown | undefined => find(onScreen(meeting), 'BigButton')
    pick(meeting)
    birth()!.onClick!()
    back()
    birth()!.onClick!()
    back()
    expect([birth() !== undefined, sent.length]).toEqual([true, 1])
    expect(done).not.toHaveBeenCalled()

    refuse(new phone.Refusal('no'))
    await vi.waitFor(() => expect(onScreen(meeting).some((p) => p.props.children === 'no')).toBe(true))
    back()
    expect(birth()).toBeUndefined()
    expect(done).not.toHaveBeenCalled()
    back()
    expect(done).toHaveBeenCalledOnce()
  })

  test('on the Time tab, the back closes it while there is only the choosing', () => {
    ;(find(onScreen(h(TeamMeeting, { done })), 'Modal') as { onRequestClose: () => void }).onRequestClose()
    expect(done).toHaveBeenCalledOnce()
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
