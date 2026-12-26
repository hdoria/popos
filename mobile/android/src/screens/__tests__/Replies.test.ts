import { type ReactElement, createElement as h } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { type JSON as Json, Message } from '../../core/Models'
import { AgentReply } from '../../core/Replies'
import { NoNews, ReplyAttempts } from '../Replies'
import { clearScreen, onScreen } from './onScreen'

const { phone } = vi.hoisted(() => ({ phone: { store: {} as Record<string, unknown> } }))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({ Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View' }))
vi.mock('../../app/Nav', () => ({ Route: {} }))
vi.mock('../../app/Store', () => ({ Refusal: class {}, useStore: () => phone.store }))
vi.mock('../../ui/Components', () => ({ AgentFace: 'AgentFace' }))
vi.mock('../../ui/Design', () => ({ Field: 'Field', Icon: 'Icon', Icons: {}, PillButton: 'PillButton', WorkingDots: 'WorkingDots' }))
vi.mock('../../ui/L10n', () => ({ t: (x: string, ...args: unknown[]) => args.reduce<string>((out, arg) => out.replace('%@', String(arg)), x) }))
vi.mock('../../ui/Scaffolds', () => ({ Sheet: 'Sheet' }))
vi.mock('../../ui/Theme', () => ({ body: () => ({}), useTheme: () => ({}) }))
vi.mock('../TalkText', () => ({ TalkText: 'TalkText' }))

const text = (node: ReactElement): string[] => onScreen(node).filter((p) => p.type === 'Text').map((p) => String(p.props.children))

beforeEach(clearScreen)

describe('a reply the server cancelled', () => {
  const said = (reason: string | null): string[] => {
    clearScreen()
    const over = AgentReply.decode({ id: 'r', agentId: 'a', conversationId: 'c', requestId: 'm', status: 'refused', reason })
    phone.store = { agent: () => ({ name: 'Ana' }), replyAttempts: () => [], replyOver: () => over }
    const node = h(ReplyAttempts, { conversationId: 'c', threadRootId: null })
    expect(onScreen(node).filter((p) => p.type === 'PillButton')).toEqual([])
    return text(node)
  }

  test('says that the routine changed, or the access, and claims neither when the reason is one it does not know', () => {
    expect(said('interrupted')).toEqual(['A resposta de Ana foi cancelada porque a rotina mudou, foi desligada ou foi apagada.'])
    expect(said('revoked')).toEqual(['A resposta de Ana foi cancelada porque o acesso ou as informações consultadas mudaram.'])
    expect(said('something-new')).toEqual(['Ana não conseguiu responder.'])
    expect(said(null)).toEqual(['Ana não conseguiu responder.'])
  })
})

test("under a routine's request, that its run found nothing new; under any other message, nothing", () => {
  const request = (more: Record<string, Json> = {}): Message => Message.decode({ id: 'm', author: { kind: 'routine', id: 'daily' }, text: 'Any news?', ...more })
  expect(text(h(NoNews, { message: request({ noNews: true }) }))).toEqual(['Sem novidade.'])
  expect(text(h(NoNews, { message: request() }))).toEqual([])
  expect(text(h(NoNews, { message: request({ noNews: 'yes' }) }))).toEqual([])
})
