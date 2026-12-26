import type { ReactElement, ReactNode } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { JSON as Json } from '../../core/Models'
import { cardOf } from '../../core/Proposals'
import { AgentReply } from '../../core/Replies'
import { ChatProposal, Proposal } from '../Proposals'

/**
 * What is on screen where a proposal can be approved. The components run as functions, without a phone: each piece of
 * React Native is only its name, and a state keeps the value it starts with.
 */
const { phone } = vi.hoisted(() => ({ phone: { store: {} as Record<string, unknown> } }))
vi.mock('react', async (original) => ({
  ...(await original<object>()),
  useState: (first: unknown) => [typeof first === 'function' ? (first as () => unknown)() : first, () => {}],
}))
vi.mock('react-native', () => ({
  Platform: { OS: 'android' }, ScrollView: 'ScrollView', Text: 'Text', View: 'View', useWindowDimensions: () => ({ height: 800 }),
}))
vi.mock('../../app/Store', () => ({ Refusal: class {}, useStore: () => phone.store }))
vi.mock('../../ui/Components', () => ({ AgentFace: 'AgentFace' }))
vi.mock('../../ui/Design', () => ({ QuietButton: 'QuietButton', SoftButton: 'SoftButton' }))
vi.mock('../../ui/L10n', () => ({ L10n: { locale: 'en' }, t: (x: string) => x }))
vi.mock('../../ui/Scaffolds', () => ({ Sheet: 'Sheet' }))
vi.mock('../../ui/Theme', () => ({ body: () => ({}), useTheme: () => ({}) }))
vi.mock('../TeamKit', () => ({ FormColumn: '', FormError: '', FormField: '', FormSection: '', FormSheet: '', rememberHaptics: () => ({}) }))

type Props = { children?: ReactNode; title?: string; numberOfLines?: number; style?: unknown }
/** A piece on screen, in reading order, and all it is inside of. */
type Piece = { type: string; props: Props; within: Piece[] }

function pieces(node: ReactNode, within: Piece[] = []): Piece[] {
  if (Array.isArray(node)) return node.flatMap((n: ReactNode) => pieces(n, within))
  if (node === null || typeof node !== 'object') return []
  const { type, props } = node as ReactElement<Props>
  if (typeof type === 'function') return pieces((type as (p: Props) => ReactNode)(props), within)
  const piece = { type: String(type), props, within }
  return [piece, ...pieces(props.children, [...within, piece])]
}

const TOOLS: Record<string, [text: string, fields: Record<string, Json>]> = {
  create_channel: ['channelTopic', { channelName: 'launch' }],
  create_task: ['notes', { title: 'Call the printer' }],
  create_routine: ['prompt', { name: 'Morning news', schedule: { days: [1], time: '09:00' } }],
  create_wiki_page: ['body', { title: 'Holidays' }],
  edit_wiki_page: ['after', { title: 'Holidays', before: 'Closed on Monday' }],
  create_document: ['content', { name: 'plan.md', folder: 'Plans' }],
  remember: ['text', {}],
  service_propose: ['arguments', { service: 'Mail', call: 'send_message' }],
}
const asking = (tool: string, words: string): AgentReply => {
  const [key, fields] = TOOLS[tool]!
  return AgentReply.list([{
    id: 'r', agentId: 'a', conversationId: 'c', requestId: 'm', status: 'done', createdAt: 1,
    proposal: { id: 'p', tool, status: 'pending', createdAt: 1, expiresAt: 9, ...fields, [key]: words },
  }])[0]!
}
const SHORT = 'It fits'
const LONG = 'It does not fit. '.repeat(40)

let reply: AgentReply
beforeEach(() => {
  phone.store = {
    agent: () => null, isDeciding: () => false, wordsOver: () => null, serverZone: 'UTC',
    proposals: () => [reply], endedProposal: () => null,
  }
})
const places: [where: string, show: () => ReactNode][] = [
  ['a list', () => Proposal({ reply })],
  ['the conversation', () => ChatProposal({ conversationId: 'c', threadRootId: null })],
]
const height = (p: Piece): boolean => /"(maxH|h)eight"/.test(JSON.stringify(p.props.style ?? null))

/** The words, and the button that approves them, as they are on screen. */
function screen(node: ReactNode, words: string) {
  const all = pieces(node)
  const said = all.findIndex((p) => p.type === 'Text' && p.props.children === words)
  const yes = all.findIndex((p) => p.props.title === 'Aprovar')
  return { all, said, yes }
}

describe.each(Object.keys(TOOLS))('%s', (tool) => {
  test.each(places)('in %s, is approved below all of its words', (_, show) => {
    reply = asking(tool, SHORT)
    const { all, said, yes } = screen(show(), SHORT)
    expect(said).toBeGreaterThan(-1)
    expect(yes).toBeGreaterThan(said)
    const text = all[said]!
    expect(text.props.numberOfLines).toBeUndefined()
    // What limits the height of the words scrolls, and has the button in it: reaching it goes past them all.
    for (const box of text.within.filter(height)) {
      expect(box.type).toBe('ScrollView')
      expect(all[yes]!.within).toContain(box)
    }
  })

  test.each(places)('in %s, too long to show, says so and offers no yes', (_, show) => {
    reply = asking(tool, LONG)
    const { all, said, yes } = screen(show(), LONG)
    expect(all[said]!.props.numberOfLines).toBeGreaterThan(0)
    expect(yes).toBe(-1)
    expect(all.some((p) => p.props.title === 'Ver e aprovar')).toBe(true)
  })

  test('opened whole, is approved below all of its words, and not once they are others', () => {
    reply = asking(tool, LONG)
    const wholeOf = cardOf(reply.proposal!)!.words
    const { all, said, yes } = screen(Proposal({ reply, wholeOf }), LONG)
    expect(all[said]!.props.numberOfLines).toBeUndefined()
    expect(yes).toBeGreaterThan(said)
    reply = asking(tool, LONG + 'And more.')
    expect(screen(Proposal({ reply, wholeOf }), LONG).yes).toBe(-1)
  })
})
