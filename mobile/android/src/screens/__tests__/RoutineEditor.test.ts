import { createElement as h } from 'react'
import { beforeEach, expect, test, vi } from 'vitest'
import { type JSON as Json, Routine } from '../../core/Models'
import { RoutineEditor } from '../RoutineEditor'
import { clearScreen, onScreen } from './onScreen'

const { names, phone } = vi.hoisted(() => ({
  names: (...all: string[]) => Object.fromEntries(all.map((name) => [name, name])),
  phone: { store: {} as Record<string, unknown> },
}))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({ ...names('Modal', 'Pressable', 'ScrollView', 'Text', 'View'), Platform: { select: () => '' }, useWindowDimensions: () => ({ width: 400 }) }))
vi.mock('../../app/Store', () => ({
  Refusal: class extends Error {
    constructor(readonly why: string) { super(why) }
  },
  useStore: () => phone.store,
}))
vi.mock('../../ui/L10n', () => ({ L10n: { locale: 'en' }, t: (x: string) => x }))
vi.mock('../../ui/Theme', () => ({ alpha: () => '', body: () => ({}), display: () => ({}), useTheme: () => ({}) }))
vi.mock('../../ui/Design', () => ({ Icons: {} }))
vi.mock('../../ui/Scaffolds', () => names('Confirm'))
vi.mock('../RoutineSources', () => names('RoutineSources'))
vi.mock('../TeamKit', () => ({
  ...names('FormButton', 'FormColumn', 'FormError', 'FormField', 'FormPicker', 'FormRow', 'FormSection', 'FormSheet', 'FormToggle', 'SegmentedTrack'),
  rememberHaptics: () => ({ selection: () => {}, success: () => {} }),
}))

const HOUR = 3_600_000
/** The server runs six hours ahead of this phone, and no routine says so yet. */
const ahead = -new Date().getTimezoneOffset() + 6 * 60
let sent: Record<string, Json>[]
let done: ReturnType<typeof vi.fn<() => void>>

beforeEach(() => {
  clearScreen()
  sent = []
  done = vi.fn<() => void>()
  const store = {
    team: [{ id: 'a', name: 'Ana' }], conversations: [{ id: 'c', name: 'sales', isChannel: true, members: ['a'] }], connectors: [], routines: [] as Routine[],
    conversation: () => ({ isChannel: true }), agent: () => ({ id: 'a' }), dm: async () => 'dm', serves: () => false,
    launch: (work: () => Promise<unknown>) => void work(),
    request: async (_: string, { routine }: { routine: Record<string, Json> }) => {
      sent.push(routine)
      const [hour, minute] = (routine.schedule as { time: string }).time.split(':').map(Number)
      const saved = { ...routine, id: 'new', nextAt: 100 * 24 * HOUR + (hour! * 60 + minute! - ahead) * 60_000 }
      // The news of it comes before its answer.
      store.routines = [Routine.decode(saved)]
      return saved
    },
  }
  phone.store = store
})

const draw = () => onScreen(h(RoutineEditor, { existing: null, onDismiss: done }))
const settled = (): Promise<void> => new Promise((end) => setTimeout(end))
const type = (n: number, text: string): void => (draw().filter((p) => p.type === 'FormField')[n]!.props as unknown as { onValueChange: (x: string) => void }).onValueChange(text)

test("a first routine is put right on the server's clock, even when its news comes before its answer", async () => {
  draw()
  type(0, 'Morning')
  type(1, 'Sum up')
  const save = draw().find((p) => p.type === 'FormSheet')!.props as unknown as { confirmEnabled: boolean; onConfirm: () => void }
  expect(save.confirmEnabled).toBe(true)
  save.onConfirm()
  save.onConfirm()
  await settled()
  expect(sent.map((r) => [r.id, r.conversationId, (r.schedule as { time: string }).time])).toEqual([[undefined, 'dm', '09:00'], ['new', 'dm', '15:00']])
  expect(done).toHaveBeenCalledTimes(1)
})
