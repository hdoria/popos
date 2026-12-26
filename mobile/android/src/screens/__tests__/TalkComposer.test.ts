import { createElement as h } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { type AttachedFile, calledBy, fileOffer } from '../../core/AgentFiles'
import { Agent, Conversation } from '../../core/Models'
import { Composer } from '../TalkComposer'
import { clearScreen, onScreen, type Piece } from './onScreen'

/** The field with a file attached: when the option to send it to the agents shows, and what its answer lasts for. */
const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown> }))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({
  Alert: { alert: () => {} },
  Animated: { View: 'Animated.View', Value: class { setValue() {} }, loop: () => ({ start() {}, stop() {} }), sequence: () => null, timing: () => null },
  Easing: { bezier: () => null }, Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', TextInput: 'TextInput', View: 'View',
}))
vi.mock('expo-image', () => ({ Image: 'Image' }))
vi.mock('expo-image-manipulator', () => ({}))
vi.mock('expo-image-picker', () => ({}))
vi.mock('expo-document-picker', () => ({}))
vi.mock('expo-file-system', () => ({}))
vi.mock('../../app/ReadAloud', () => ({ stopReading: () => {} }))
const shown = vi.hoisted(() => ({ now: true }))
vi.mock('../../app/Nav', () => ({ useTabShown: () => shown.now }))
vi.mock('../../app/Store', () => ({ Refusal: class {}, useStore: () => phone.store }))
vi.mock('../../ui/Components', () => ({ AgentFace: 'AgentFace', PersonFace: 'PersonFace' }))
vi.mock('../../ui/Design', () => ({ Field: 'Field', Icon: 'Icon', Icons: { AutoMirrored: { Rounded: {} }, Rounded: {} } }))
vi.mock('../../ui/L10n', () => ({ t: (x: string, ...args: unknown[]) => args.reduce<string>((text, a) => text.replace(/%@|%lld/, String(a)), x) }))
vi.mock('../../ui/Theme', () => ({ alpha: () => '', body: () => ({}), useTheme: () => ({}) }))
vi.mock('../Chat', () => ({
  AnimatedVisibility: 'AnimatedVisibility', DropdownMenu: 'DropdownMenu', MenuItem: 'MenuItem', Spinner: 'Spinner',
  useHapticFeedback: () => ({ performHapticFeedback: () => {} }),
}))
vi.mock('../TalkDictation', () => ({ rememberDictation: () => ({ stop: () => {}, listening: false, problem: null }) }))

const file = (name: string, text: string) => ({ name, mime: '', data: Buffer.from(text).toString('base64'), size: text.length, thumbnail: null })
const PDF = file('a.pdf', '%PDF-1.4')
const NOTES = file('a.txt', 'only notes, no more')

let docs: (typeof PDF)[]
let computing: string[]
let read: ReturnType<typeof vi.fn>
const enqueue = vi.fn<(...sent: unknown[]) => boolean>()
beforeEach(() => {
  clearScreen()
  shown.now = true
  docs = [PDF]
  computing = []
  read = vi.fn(async () => {})
  enqueue.mockReset().mockReturnValue(true)
  const agents = ['Lia', 'Bob', 'Eva'].map((name) => Agent.decode({ id: name.toLowerCase(), name, handle: name.toLowerCase() }))
  const rooms: Record<string, Conversation> = {
    c: Conversation.decode({ id: 'c', kind: 'channel', name: 'team', members: [] }),
    d: Conversation.decode({ id: 'd', kind: 'dm', name: 'lia' }),
    e: Conversation.decode({ id: 'e', kind: 'dm', name: 'lia' }),
  }
  phone.store = {
    draft: () => '', draftsLoaded: true, keepDraft: () => {}, keepMedia: () => {}, people: [], team: agents, phase: 'live',
    offline: { draft: () => ({ images: [], docs }), pending: [] },
    conversation: (id: string) => rooms[id], title: () => '', computers: { read }, enqueue,
    fileOffer: (text: string, id: string, files: AttachedFile[]) =>
      fileOffer(text, files, calledBy(text, rooms[id]!, agents, true), (a) => computing.includes(a.id)),
  }
})

const draw = (conversationId = 'c', thread: string | null = null): Piece[] => onScreen(h(Composer, { conversationId, thread }))
const box = (all = draw()) => all.find((p) => (p.props as { accessibilityRole?: string }).accessibilityRole === 'checkbox')?.props as
  | { accessibilityHint: string; accessibilityState: { checked: boolean }; onPress: () => void } | undefined
const ticked = (all = draw()) => box(all)?.accessibilityState.checked
const said = (all = draw()) => all.filter((p) => p.type === 'Text').map((p) => p.props.children)
const type = (text: string, ...where: Parameters<typeof draw>) => draw(...where).find((p) => p.type === 'Field')!.props.onValueChange!(text)
const labelled = (label: string, all = draw()) => all.find((p) => (p.props as { accessibilityLabel?: string }).accessibilityLabel === label)!.props

const ONE = 'Enviar imagens e PDFs para Lia'
const CLEARED = 'Mudou quem receberia os arquivos ou o que pode ir, e a opção de enviar os arquivos foi desmarcada.'
const HINT = 'Vão para o serviço de IA só com esta mensagem, nunca com as anteriores.'

describe('the option to send the files', () => {
  test('shows once an agent is called, off, and says who gets them', () => {
    expect(box()).toBeUndefined()
    type('@lia read')
    expect(ticked()).toBe(false)
    expect(said()).toContain(ONE)
    expect(said()).not.toContain(HINT)
    // A screen reader says it before the person chooses.
    expect(box()!.accessibilityHint).toBe(HINT)
    box()!.onPress()
    expect(ticked()).toBe(true)
    expect(said()).toContain(HINT)
    type('@lia @bob @eva read')
    expect(said()).toContain('Enviar imagens e PDFs para Lia, Bob e Eva')
  })

  test('off, sends the files with no leave', () => {
    type('@lia read')
    labelled('Enviar').onPress!()
    expect(enqueue).toHaveBeenCalledWith('c', null, '@lia read', { images: [], docs }, null)
  })

  test('on, sends what was ticked, in a thread too, and only with that message', () => {
    type('@lia read', 'c', 'root')
    box(draw('c', 'root'))!.onPress()
    labelled('Enviar', draw('c', 'root')).onPress!()
    expect(enqueue).toHaveBeenCalledWith('c', 'root', '@lia read', { images: [], docs }, { any: false, to: ['lia'] })
    type('@lia thanks', 'c', 'root')
    expect(box(draw('c', 'root'))).toBeUndefined()
  })

  test('is taken back by another agent, and doesn’t return with the first', () => {
    type('@lia read')
    box()!.onPress()
    type('@lia read it all')
    expect(ticked()).toBe(true)
    type('@lia @bob read')
    expect(ticked()).toBe(false)
    type('@lia read')
    expect(ticked()).toBe(false)
  })

  test('is taken back by leaving the screen, for another tab or one over it', () => {
    type('@lia read')
    box()!.onPress()
    expect(ticked()).toBe(true)
    shown.now = false
    draw()
    shown.now = true
    expect(ticked()).toBe(false)
  })

  test('is taken back by other files', () => {
    docs = [NOTES, PDF]
    type('@lia read')
    box()!.onPress()
    expect(ticked()).toBe(true)
    labelled('Tirar o arquivo').onPress!()
    expect(ticked()).toBe(false)
  })

  test('is taken back when the agent’s computer comes or goes, and says each', () => {
    type('@lia read')
    expect(read).toHaveBeenCalledTimes(1)
    box()!.onPress()
    computing = ['lia']
    expect(ticked()).toBe(false)
    expect(said()).toContain('Enviar os arquivos para Lia')
    box()!.onPress()
    expect(said()).toContain('Vão para o computador do agente só com esta mensagem. O serviço de IA recebe as imagens, os PDFs e o que o agente ler nos outros arquivos.')
    computing = []
    expect(ticked()).toBe(false)
  })

  test('says that only one of several agents runs code, when they have a computer', () => {
    computing = ['lia', 'bob']
    type('@lia @bob read')
    expect(said()).toContain('Enviar os arquivos para Lia e Bob. Só um por vez roda código')
    expect(box()!.accessibilityHint).toBe('Vão para o computador dos agentes só com esta mensagem. Enquanto um usa, o outro responde sem rodar código. O serviço de IA recebe as imagens, os PDFs e o que eles lerem nos outros arquivos.')
    computing = ['lia']
    expect(said()).toContain('Enviar imagens e PDFs para Lia e Bob')
  })

  test('says that it went when someone else changed what could go, also once it isn’t there', () => {
    const region = () => draw().find((p) => p.type === 'View' && (p.props as { accessibilityLiveRegion?: string }).accessibilityLiveRegion === 'polite')
    type('@lia read')
    // There before it speaks, or a screen reader says nothing.
    expect(region()).toBeDefined()
    box()!.onPress()
    expect(said()).not.toContain(CLEARED)
    computing = ['lia']
    expect(said()).toContain(CLEARED)
    expect(draw().find((p) => p.type === 'Text' && p.props.children === CLEARED)!.within.some((p) => (p.props as { accessibilityLiveRegion?: string }).accessibilityLiveRegion === 'polite')).toBe(true)
    type('@lia read it')
    expect(said()).toContain(CLEARED)
    box()!.onPress()
    expect(said()).not.toContain(CLEARED)
    const offered = phone.store.fileOffer
    phone.store.fileOffer = () => null
    expect(box()).toBeUndefined()
    expect(said()).toContain(CLEARED)
    phone.store.fileOffer = offered
    expect(ticked()).toBe(false)
    labelled('Enviar').onPress!()
    expect(said()).not.toContain(CLEARED)
  })

  test.each([
    ['wrote for another agent', () => type('@lia @bob read')],
    ['took the words away', () => type('')],
    ['took the tick away', () => box()!.onPress()],
    ['left the screen', () => { shown.now = false; draw(); shown.now = true }],
  ])('says nothing of it to whoever %s', (_what, change) => {
    type('@lia read')
    box()!.onPress()
    expect(ticked()).toBe(true)
    change()
    expect(ticked()).not.toBe(true)
    expect(said()).not.toContain(CLEARED)
  })

  test('sends nothing when what it says changed after the last drawing', () => {
    type('@lia read')
    box()!.onPress()
    const { onPress } = labelled('Enviar')
    computing = ['lia']
    onPress!()
    expect(enqueue).toHaveBeenCalledWith('c', null, '@lia read', { images: [], docs }, null)
  })

  test('given in a conversation, isn’t given in another with the same agent', () => {
    type('read', 'd')
    box(draw('d'))!.onPress()
    expect(ticked(draw('d'))).toBe(true)
    expect(ticked(draw('e'))).toBe(false)
    expect(ticked(draw('d'))).toBe(false)
  })

  test.each([
    ['too many', [1, 1, 1, 1], 'Até 3 imagens e PDFs por mensagem vão para o agente.'],
    ['one too big', [5.1], 'Cada imagem ou PDF enviado ao agente pode ter até 5 MB.'],
    ['too much in all', [3, 3, 3], 'As imagens e os PDFs enviados ao agente somam no máximo 8 MB.'],
  ])('gives way to the reason when there are %s', (_what, sizes, reason) => {
    docs = sizes.map((mb) => ({ ...PDF, size: mb * 1024 * 1024 }))
    type('@lia read')
    expect(box()).toBeUndefined()
    expect(said()).toContain(reason)
  })

  test('is not offered for a file the server would leave in the chat, nor without words', () => {
    docs = [NOTES]
    type('@lia read')
    expect(box()).toBeUndefined()
    clearScreen()
    docs = [PDF]
    expect(box(draw('d'))).toBeUndefined()
  })
})

test('two quick taps send once, and the same words can go again later', () => {
  type('@lia read')
  const { onPress } = labelled('Enviar')
  onPress!()
  onPress!()
  expect(enqueue).toHaveBeenCalledTimes(1)
  type('@lia read')
  labelled('Enviar').onPress!()
  expect(enqueue).toHaveBeenCalledTimes(2)
})

test('a message brought back to the field can be sent, and asks again about its files', () => {
  type('@lia read')
  box()!.onPress()
  labelled('Enviar').onPress!()
  const [, , text, media, leave] = enqueue.mock.calls[0]!
  const back = { id: 'p', conversation: 'c', thread: null, text, ...(media as object), leave, state: 'failed' }
  phone.store.offline = { ...(phone.store.offline as object), pending: [back] }
  phone.store.removePending = () => { phone.store.offline = { ...(phone.store.offline as object), pending: [] } }
  const edit = draw().find((p) => p.type === 'Text' && p.props.children === 'Editar')!.within.at(-1)!
  edit.props.onPress!()
  expect(ticked()).toBe(false)
  labelled('Enviar').onPress!()
  expect(enqueue).toHaveBeenLastCalledWith('c', null, '@lia read', { images: [], docs }, null)
})
