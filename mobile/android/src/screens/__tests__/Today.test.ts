import { createElement as h, type ComponentProps, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { Question, WaitingDocument, type JSON as Json } from '../../core/Models'
import { AgentReply } from '../../core/Replies'
import { InboxScreen, NeedsYou } from '../Today'
import { clearScreen, onScreen, type Piece } from './onScreen'

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown> }))
const named = vi.hoisted(() => (...names: string[]) => Object.fromEntries(names.map((name) => [name, name])))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({
  ...named('ActivityIndicator', 'Pressable', 'RefreshControl', 'ScrollView', 'Text', 'View', 'KeyboardAvoidingView', 'TextInput'),
  Animated: {}, AppState: {}, Easing: {}, Keyboard: {}, Linking: {}, StyleSheet: { create: (x: unknown) => x }, Platform: { OS: 'android' },
  useWindowDimensions: () => ({ width: 400, height: 800 }),
}))
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {} }))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({}) }))
vi.mock('expo-application', () => ({}))
vi.mock('expo-haptics', () => ({ performAndroidHapticsAsync: async () => {}, AndroidHaptics: {} }))
vi.mock('expo-notifications', () => ({}))
vi.mock('../../app/Nav', () => ({ Route: {}, useNav: () => ({ back: () => {} }) }))
vi.mock('../../app/Notifications', () => ({ Notifications: {} }))
vi.mock('../../app/Store', () => ({ Refusal: class {}, useStore: () => phone.store, useStoreRef: () => phone.store }))
vi.mock('../../app/TabBar', () => ({ Emphasized: 'Emphasized', emphasized: (x: string) => x, markdownSafe: (x: string) => x }))
vi.mock('../../ui/Components', () => named('AgentFace', 'MarkdownView'))
vi.mock('../../ui/Design', () => ({ ...named('BigButton', 'Field', 'Icon', 'IconTile', 'Pill', 'PillButton', 'QuietButton', 'SoftButton'), Icons: { AutoMirrored: { Rounded: {} } }, card: () => ({}) }))
vi.mock('../../ui/L10n', () => ({ L10n: { locale: 'en' }, t: (x: string) => x }))
vi.mock('../../ui/Markdown', () => named('MarkdownView'))
vi.mock('../../ui/Scaffolds', () => ({ ...named('Screen', 'Sheet'), useKeyboardHeight: () => 0 }))
vi.mock('../../ui/Theme', () => ({ alpha: () => '', body: () => ({}), display: () => ({}), softShadow: () => ({}), useTheme: () => ({}) }))
vi.mock('../../ui/When', () => ({ When: {} }))
vi.mock('../ActivityFeed', () => named('ActivityFeed', 'WorkSummary'))
vi.mock('../Approvals', () => named('ApprovalCard', 'ApprovalSheet'))
vi.mock('../Artifacts', () => ({ absolute: () => '', ArtifactKinds: { icon: () => '' } }))
vi.mock('../Asked', () => named('AnswerSheet', 'AskedRow'))
vi.mock('../Chat', () => ({ useHapticFeedback: () => ({ performHapticFeedback: () => {} }) }))
vi.mock('../StartFirstSteps', () => named('FirstSteps'))
vi.mock('../TalkDictation', () => ({ rememberDictation: () => ({}) }))
vi.mock('../TeamKit', () => ({ ...named('FormColumn', 'FormError', 'FormField', 'FormSection', 'FormSheet'), rememberHaptics: () => ({ success: () => {} }) }))

const proposal = (id: string): AgentReply =>
  AgentReply.list([{ id: `r-${id}`, agentId: 'a', conversationId: 'c', status: 'done', proposal: { id, tool: 'remember', status: 'pending', createdAt: 1, expiresAt: 9, text: `words of ${id}` } }])[0]!
const paper = (id: string): WaitingDocument => WaitingDocument.decode({ doc: { id, name: `${id}.md`, version: 1 }, folderPath: [] })
const question = (id: string, more: Record<string, Json> = {}): Question => Question.decode({ id, conversationId: 'c', agentId: 'a', text: 'Which?\n- Red\n- Blue', ...more })
const PAIR = { question: 'Which?', kind: 'single', options: [{ label: 'Red' }, { label: 'Blue' }] }
/** All answered and not sent yet: it opens on the review. */
const ANSWERED = { decisions: [PAIR, PAIR], answers: [{ chosen: [0] }, { chosen: [1] }] }
const CHOICE = { decisions: [{ question: 'Which?', kind: 'single', options: [{ label: 'Red' }, { label: 'Blue' }] }] }

let waits: { asked: Question[]; proposals: AgentReply[]; documents: WaitingDocument[] }
let now: number
/** Every decision that left the phone, in order. */
let sent: unknown[]
let working: Promise<unknown>[]
beforeEach(() => {
  clearScreen()
  waits = { asked: [], proposals: [], documents: [] }
  sent = []
  working = []
  now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  phone.store = {
    agent: () => null, conversation: () => null, isDeciding: () => false, serverZone: 'UTC', wordsOver: () => null, wordsTyped: () => null,
    pendingApprovals: [], proposals: () => waits.proposals,
    get asked() { return waits.asked },
    get waitingDocuments() { return waits.documents },
    launch: (work: () => Promise<unknown>) => void working.push(work()),
    decideProposal: async (r: AgentReply) => {
      sent.push(r.proposal!.id)
      waits.proposals = waits.proposals.filter((w) => w !== r)
      return null
    },
    decideDocument: async (d: WaitingDocument) => {
      sent.push(d.id)
      waits.documents = waits.documents.filter((w) => w !== d)
    },
    answer: async (q: Question, text: string) => void sent.push([q.id, text]),
    answerDecision: async (id: string, _: number, answer: { chosen: number[] | null }) => void sent.push([id, answer.chosen]),
    submitDecisions: async (id: string) => void sent.push([id, 'sent']),
    dismissQuestion: async (q: Question) => void sent.push([q.id, 'dismissed']),
  }
})
afterEach(() => vi.restoreAllMocks())

const today = (): ReactElement => {
  const all: ComponentProps<typeof NeedsYou>['all'] = [
    ...waits.asked.map((q) => ({ kind: 'ask', q }) as const),
    ...waits.proposals.map((r) => ({ kind: 'proposal', r }) as const),
    ...waits.documents.map((d) => ({ kind: 'document', d }) as const),
  ]
  return h(NeedsYou, { all, openConversation: () => {}, decide: () => {}, answer: () => {} })
}
const inbox = (): ReactElement => h(InboxScreen)

/** The buttons with this title, in reading order: ours, or whatever is pressed with those words in it. */
const taps = (all: Piece[], title: string): (() => void)[] =>
  all.flatMap((p) => {
    if (p.props.title === title && p.props.onClick) return [p.props.onClick]
    const says = all.some((x) => x.type === 'Text' && x.props.children === title && x.within.at(-1) === p || (x.type === 'Text' && x.props.children === title && x.within.findLast((w) => w.props.onPress) === p))
    return p.props.onPress && says ? [p.props.onPress] : []
  })
const tap = async (place: () => ReactElement, title: string): Promise<void> => {
  taps(onScreen(place()), title)[0]!()
  await Promise.all(working)
  onScreen(place())
}

describe.each([['Today', today], ['the inbox', inbox]] as const)('in %s, a second quick tap', (_, place) => {
  test.each([
    ['another proposal', () => { waits.proposals.push(proposal('second')) }],
    ['a document', () => { waits.documents.push(paper('second')) }],
  ])('decides nothing of %s that took the place of the first', async (_what, add) => {
    waits.proposals = [proposal('first')]
    add()
    onScreen(place())
    now += 600
    await tap(place, 'Aprovar')
    expect(sent).toEqual(['first'])
    now += 100
    await tap(place, 'Aprovar')
    expect(sent).toEqual(['first'])
    now += 500
    await tap(place, 'Aprovar')
    expect(sent).toEqual(['first', 'second'])
  })

  test('decides nothing of the document after another', async () => {
    waits.documents = [paper('first'), paper('second')]
    onScreen(place())
    now += 600
    await tap(place, 'Aprovar')
    now += 100
    await tap(place, 'Aprovar')
    expect(sent).toEqual(['first'])
  })
})

// Today goes back to its first card when the one on screen is decided, and the questions come first.
describe('in Today, a question that took the place of a proposal', () => {
  test.each([
    ['with its choices in the text', {}, 'Red', [['q', 'Red']]],
    ['with one decision', CHOICE, 'Red', [['q', [0]], ['q', 'sent']]],
    ['dismissed', {}, 'Dispensar', [['q', 'dismissed']]],
    ['skipped', CHOICE, 'Pular', [['q', null], ['q', 'sent']]],
    ['answered before and only to send', ANSWERED, 'Enviar', [['q', 'sent']]],
  ] as const)('%s, takes no answer from a second quick tap', async (_what, more, title, answered) => {
    waits.proposals = [proposal('first')]
    waits.asked = [question('q', more as Record<string, Json>)]
    onScreen(today())
    now += 600
    await tap(today, 'Aprovar')
    now += 100
    await tap(today, title)
    expect(sent).toEqual(['first'])
    now += 500
    await tap(today, title)
    expect(sent).toEqual(['first', ...answered])
  })
})
