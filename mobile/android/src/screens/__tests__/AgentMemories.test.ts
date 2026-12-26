import { createElement as h } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import { AGENT_MEMORY_LIMIT, MemoryShelf } from '../../core/AgentMemories'
import type { JSON as Json } from '../../core/Models'
import { AgentMemories } from '../AgentMemories'
import { clearScreen, onScreen, type Piece } from './onScreen'

const { phone, Refusal } = vi.hoisted(() => ({
  phone: { store: {} as Record<string, unknown> },
  Refusal: class {
    constructor(readonly why: string) {}
  },
}))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({ ActivityIndicator: 'ActivityIndicator', Pressable: 'Pressable', Text: 'Text', View: 'View' }))
vi.mock('../../app/Nav', () => ({ Route: { Chat: (id: string) => id }, useTabShown: () => true }))
vi.mock('../../app/Store', () => ({ Refusal, useStore: () => phone.store }))
vi.mock('../../ui/Design', () => ({ GroupLabel: 'GroupLabel' }))
vi.mock('../../ui/L10n', () => ({ t: (x: string) => x }))
vi.mock('../../ui/Scaffolds', () => ({ Confirm: 'Confirm' }))
vi.mock('../../ui/Theme', () => ({ body: () => ({}), useTheme: () => ({}) }))
vi.mock('../../ui/When', () => ({ When: { ago: () => 'now' } }))
vi.mock('../TeamKit', () => ({
  FormColumn: 'FormColumn', FormError: 'FormError', FormField: 'FormField', FormSection: 'FormSection', FormSheet: 'FormSheet', SmallButton: 'SmallButton',
  rememberHaptics: () => ({ success: () => {} }),
}))

const memory = (id: string, text: string, canEdit: boolean): Json => ({ id, agentId: 'a', conversationId: 'c', text, keptBy: 'me', keptAt: 1, used: true, canEdit })
let asked: [string, Json][]
let working: Promise<void>[]
let shelf: MemoryShelf
beforeEach(async () => {
  clearScreen()
  asked = []
  working = []
  phone.store = {
    agent: () => null, conversation: () => null, name: () => 'Me', phase: 'live', serves: () => true,
    launch: (work: () => Promise<void>) => void working.push(work()),
  }
  shelf = new MemoryShelf({
    you: 'me',
    request: async (method, params = {}) => {
      if (method === 'agentMemories') return { memories: [memory('m1', 'We open\n at nine', true), memory('m2', 'Not mine', false), memory('m3', 'Closed on Monday', true)], more: false }
      asked.push([method, params])
      return null
    },
  })
  await shelf.load()
})
const screen = (): Piece[] => onScreen(h(AgentMemories, { shelf, named: true }))
const buttons = (title: string): Piece[] => screen().filter((p) => p.type === 'SmallButton' && p.props.title === title)

test('only what this person may change has its buttons, and each says which one it is for', () => {
  expect(buttons('Editar').map((b) => b.props.label)).toEqual(['Editar. We open at nine', 'Editar. Closed on Monday'])
  expect(buttons('Apagar').map((b) => b.props.label)).toEqual(['Apagar. We open at nine', 'Apagar. Closed on Monday'])
})

test('one is deleted only after the person says yes', async () => {
  buttons('Apagar')[1]!.props.onClick!()
  const [question] = screen().filter((p) => p.type === 'Confirm')
  expect([question!.props.title, asked]).toEqual(['Apagar esta memória?', []])
  question!.props.onDismiss!()
  expect([screen().some((p) => p.type === 'Confirm'), asked]).toEqual([false, []])

  buttons('Apagar')[1]!.props.onClick!()
  screen().find((p) => p.type === 'Confirm')!.props.onConfirm!()
  await Promise.all(working)
  expect(asked).toEqual([['removeAgentMemory', { id: 'm3' }]])
})

test('the editor takes as much as the server does, and changes the one it was opened for', async () => {
  buttons('Editar')[1]!.props.onClick!()
  const field = screen().find((p) => p.type === 'FormField')!.props
  expect([field.value, field.maxLength]).toEqual(['Closed on Monday', AGENT_MEMORY_LIMIT])
  field.onValueChange!(' Closed on Friday ')
  screen().find((p) => p.type === 'FormSheet')!.props.onConfirm!()
  await Promise.all(working)
  expect(asked).toEqual([['editAgentMemory', { id: 'm3', text: 'Closed on Friday' }]])
})
