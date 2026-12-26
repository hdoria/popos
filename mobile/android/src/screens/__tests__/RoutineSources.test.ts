import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement as h } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import type { Store } from '../../app/Store'
import { type JSON as Json, Routine } from '../../core/Models'
import type { SourcesShelf } from '../../core/RoutineSources'
import { OpenRoutine, opens } from '../OpenRoutine'
import { RoutineSources } from '../RoutineSources'
import { clearScreen, onScreen } from './onScreen'

const { phone } = vi.hoisted(() => ({ phone: { store: {} as Record<string, unknown> } }))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({ Text: 'Text', View: 'View' }))
vi.mock('../../app/Store', () => ({ useStore: () => phone.store }))
vi.mock('../../ui/L10n', () => ({ L10n: { isEnglish: false }, t: (x: string, ...args: unknown[]) => args.reduce<string>((out, arg) => out.replace('%@', String(arg)), x) }))
vi.mock('../../ui/Theme', () => ({ body: () => ({}), useTheme: () => ({}) }))
vi.mock('../RoutineEditor', () => ({ RoutineEditor: 'RoutineEditor' }))
vi.mock('../TeamKit', () => ({ FormColumn: 'FormColumn', FormSection: 'FormSection', FormSheet: 'FormSheet', SmallButton: 'SmallButton' }))

const routine = Routine.decode({ id: 'weekly', name: 'Calls', agentId: 'cedar', conversationId: 'garden', scope: 'channel' })
const NONE = 'Ela não tem nenhuma fonte para consultar sozinha.'
const FAILED = 'Não consegui carregar esta parte.'

let shelves: SourcesShelf[]
let answer: () => Promise<Json>
beforeEach(() => {
  clearScreen()
  shelves = []
  answer = async () => ({ kinds: [] })
  phone.store = {
    routines: [routine], phase: 'live', servesSources: true, canEdit: () => true,
    request: () => answer(),
    showsSources: (shelf: SourcesShelf) => { shelves.push(shelf); return () => {} },
  }
})

const pieces = () => onScreen(h(RoutineSources, { routine }))
const text = (): string => pieces().filter((p) => p.type === 'Text').map((p) => [p.props.children].flat().filter((c) => typeof c === 'string').join('')).join('')
const buttons = () => pieces().filter((p) => p.type === 'SmallButton')

describe('what a routine can look up, on its screen', () => {
  test('its shelf is the Store\'s to tell, once', () => {
    expect(text()).toBe('Carregando…')
    pieces()
    expect(shelves).toHaveLength(1)
  })

  test('a failed read is never shown as none, and is tried again', async () => {
    text()
    answer = async () => { throw new Error('lost') }
    await shelves[0]!.load()
    expect(text()).toBe(FAILED)
    answer = async () => ({ kinds: [] })
    buttons()[0]!.props.onClick!()
    await vi.waitFor(() => expect(text()).toBe(NONE))
    expect(buttons()).toEqual([])
  })

  test('isn\'t there when the server doesn\'t say it', () => {
    phone.store.servesSources = false
    expect(pieces()).toEqual([])
  })
})

describe('a routine opens', () => {
  const store = (edits: boolean, says: boolean) => ({ ...phone.store, canEdit: () => edits, servesSources: says }) as unknown as Store
  const drawn = () => onScreen(h(OpenRoutine, { routine, onDismiss: () => {} })).map((p) => p.type)

  test('for whoever may change it, or when the server says what it can look up', () => {
    expect([store(true, true), store(true, false), store(false, true), store(false, false)].map((s) => opens(s, routine))).toEqual([true, true, true, false])
  })

  test('with its form only for whoever may change it', () => {
    expect(drawn()).toEqual(['RoutineEditor'])
    clearScreen()
    phone.store.canEdit = () => false
    expect(drawn()).not.toContain('RoutineEditor')
    expect(drawn()).toContain('FormSheet')
  })

  test('that way from every list of routines', () => {
    const team = readFileSync(join(__dirname, '../Team.tsx'), 'utf8')
    expect(team.match(/<RoutineEditor existing=\{\w+\}/g)).toEqual(['<RoutineEditor existing={null}'])
    expect(team.match(/<OpenRoutine /g)).toHaveLength(2)
    expect(team.match(/if \(opens\(store, r\)\)/g)).toHaveLength(2)
  })
})
