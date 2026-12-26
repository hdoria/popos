import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createElement as h, type ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { JSON as Json } from '../../core/Models'
import { cardOf, type OwnTexts } from '../../core/Proposals'
import { AgentReply } from '../../core/Replies'
import { ChatProposal, Proposal } from '../Proposals'
import { clearScreen, onScreen, type Piece } from './onScreen'

const { phone, Refusal } = vi.hoisted(() => ({
  phone: { store: {} as Record<string, unknown> },
  Refusal: class {
    constructor(readonly why: string) {}
  },
}))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({
  Platform: { OS: 'android' }, ScrollView: 'ScrollView', Text: 'Text', View: 'View', useWindowDimensions: () => ({ height: 800 }),
}))
vi.mock('../../app/Store', () => ({ Refusal, useStore: () => phone.store }))
vi.mock('../../ui/Components', () => ({ AgentFace: 'AgentFace' }))
vi.mock('../../ui/Design', () => ({ QuietButton: 'QuietButton', SoftButton: 'SoftButton' }))
vi.mock('../../ui/L10n', () => ({ L10n: { locale: 'en' }, t: (x: string) => x }))
vi.mock('../../ui/Scaffolds', () => ({ Sheet: 'Sheet' }))
vi.mock('../../ui/Theme', () => ({ body: () => ({}), useTheme: () => ({}) }))
vi.mock('../TeamKit', () => ({
  FormColumn: 'FormColumn', FormError: 'FormError', FormField: 'FormField', FormSection: 'FormSection', FormSheet: 'FormSheet',
  rememberHaptics: () => ({ success: () => {} }),
}))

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
const asking = (tool: string, words: string, more: Record<string, Json> = {}, id = 'p'): AgentReply => {
  const [key, fields] = TOOLS[tool]!
  return AgentReply.list([{
    id: `r-${id}`, agentId: 'a', conversationId: 'c', requestId: 'm', status: 'done', createdAt: 1,
    proposal: { id, tool, status: 'pending', createdAt: 1, expiresAt: 9, ...fields, [key]: words, ...more },
  }])[0]!
}
const SHORT = 'It fits'
const LONG = 'It does not fit. '.repeat(40)
const task = (id = 'p') => asking('create_task', SHORT, { editable: { tool: 'create_task', args: { title: 'Call the printer', notes: SHORT } } }, id)

let waiting: AgentReply[]
let used: Map<string, OwnTexts>
let typed: Map<string, OwnTexts>
let now: number
let working: Promise<void>[]
const decided = vi.fn<(r: AgentReply, approve: boolean, texts: OwnTexts | null) => Promise<unknown>>()
beforeEach(() => {
  clearScreen()
  waiting = []
  used = new Map()
  typed = new Map()
  working = []
  now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => now)
  decided.mockReset().mockResolvedValue(null)
  const keep = (all: Map<string, OwnTexts>) => (id: string, texts: OwnTexts | null) => void (texts === null ? all.delete(id) : all.set(id, texts))
  phone.store = {
    agent: () => null, isDeciding: () => false, serverZone: 'UTC',
    proposals: () => waiting, endedProposal: () => null,
    wordsOver: (id: string) => used.get(id) ?? null, writeOver: keep(used),
    wordsTyped: (id: string) => typed.get(id) ?? null, typeOver: keep(typed),
    decideProposal: decided,
    tell: (words: string, well: boolean) => void (phone.store[well ? 'notice' : 'problem'] = words),
    launch: (work: () => Promise<void>) => void working.push(work()),
  }
})
afterEach(() => vi.restoreAllMocks())

type Place = () => ReactElement
const list: Place = () => h('List', null, waiting.map((r) => h(Proposal, { key: r.id, reply: r, among: waiting.map((w) => w.id).join() })))
const chat: Place = () => h(ChatProposal, { conversationId: 'c', threadRootId: null })
const places: [where: string, place: Place][] = [['a list', list], ['the conversation', chat]]

const texts = (all: Piece[]) => all.filter((p) => p.type === 'Text').map((p) => p.props.children)
const buttons = (all: Piece[], title: string) => all.filter((p) => p.props.title === title && p.props.onClick !== undefined)
/** Draws it, waits for it to settle, and taps. */
const tap = async (place: Place, title: string, wait = 600): Promise<void> => {
  onScreen(place())
  now += wait
  buttons(onScreen(place()), title).at(-1)!.props.onClick!()
  await Promise.all(working)
}
const height = (p: Piece): boolean => /"(maxH|h)eight"/.test(JSON.stringify(p.props.style ?? null))
/** Where the words are on screen, and the button that approves them. */
const screen = (place: Place, words: string) => {
  const all = onScreen(place())
  return { all, said: all.findIndex((p) => p.type === 'Text' && p.props.children === words), yes: all.findIndex((p) => p.props.title === 'Aprovar') }
}

describe.each(Object.keys(TOOLS))('%s', (tool) => {
  test.each(places)('in %s, is approved below all of its words', (_, place) => {
    waiting = [asking(tool, SHORT)]
    const { all, said, yes } = screen(place, SHORT)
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

  test.each(places)('in %s, too long to show, says so and offers no yes', (_, place) => {
    waiting = [asking(tool, LONG)]
    const { all, said, yes } = screen(place, LONG)
    expect(all[said]!.props.numberOfLines).toBeGreaterThan(0)
    expect(yes).toBe(-1)
    expect(buttons(all, 'Ver e aprovar')).toHaveLength(1)
  })

  test('opened whole, is approved below all of its words, and not once they are others', async () => {
    waiting = [asking(tool, LONG)]
    await tap(list, 'Ver e aprovar')
    const all = onScreen(list())
    const said = all.findLastIndex((p) => p.type === 'Text' && p.props.children === LONG)
    expect(all[said]!.within.some((p) => p.type === 'Sheet')).toBe(true)
    expect(all[said]!.props.numberOfLines).toBeUndefined()
    expect(all.findIndex((p) => p.props.title === 'Aprovar')).toBeGreaterThan(said)

    const other = LONG + 'And more.'
    waiting = [asking(tool, other)]
    expect(screen(list, other).yes).toBe(-1)
    expect(onScreen(list()).some((p) => p.type === 'Sheet')).toBe(false)
    waiting = [asking(tool, LONG)]
    expect(screen(list, LONG).yes).toBe(-1)
  })

  test('says before the decision what it would mean', () => {
    waiting = [asking(tool, SHORT)]
    const notes = cardOf(waiting[0]!.proposal!)!.notes
    const said = texts(onScreen(list()))
    // Its heading, whose it is, and each field with its name come first; then one text for each note.
    expect(notes.length).toBeGreaterThan(0)
    expect(said.slice(-notes.length).every((x) => typeof x === 'string' && x.endsWith('.'))).toBe(true)
    expect(new Set(said.slice(-notes.length)).size).toBe(notes.length)
  })

  test('each button says which one it is for', () => {
    waiting = [asking(tool, SHORT)]
    const all = onScreen(list())
    const first = cardOf(waiting[0]!.proposal!)!.fields[0] as { text: string }
    for (const title of ['Aprovar', 'Recusar']) {
      const label = buttons(all, title)[0]!.props.label!
      expect(label.startsWith(`${title}. `)).toBe(true)
      expect(label.endsWith(`: ${first.text}`)).toBe(true)
    }
  })
})

test('what a page says now and what it would say are each under its own name', () => {
  waiting = [asking('edit_wiki_page', 'Closed on Friday')]
  const said = texts(onScreen(list()))
  expect(said[said.indexOf('Antes') + 1]).toBe('Closed on Monday')
  expect(said[said.indexOf('Depois') + 1]).toBe('Closed on Friday')
})

describe('a second quick tap', () => {
  test.each(places)('in %s, decides nothing of the one that took the place of the first', async (_, place) => {
    const [first, second] = [task('p1'), task('p2')]
    waiting = [first, second]
    decided.mockImplementation(async (r) => {
      waiting = waiting.filter((w) => w !== r)
      return null
    })
    onScreen(place())
    now += 600
    buttons(onScreen(place()), 'Aprovar')[0]!.props.onClick!()
    await Promise.all(working)
    expect(decided).toHaveBeenCalledTimes(1)

    for (const title of ['Aprovar', 'Recusar']) {
      buttons(onScreen(place()), title)[0]!.props.onClick!()
      now += 250
    }
    expect(decided).toHaveBeenCalledTimes(1)
    now += 100
    buttons(onScreen(place()), 'Recusar')[0]!.props.onClick!()
    expect(decided).toHaveBeenLastCalledWith(second, false, null)
  })
})

describe('the words of whoever asked', () => {
  test('are what the card shows and sends, and not the agent’s', async () => {
    waiting = [task()]
    used.set('p', { title: 'Call them' })
    expect(texts(onScreen(list()))).toContain('Call them')
    expect(texts(onScreen(list()))).not.toContain('Call the printer')
    await tap(list, 'Aprovar')
    expect(decided).toHaveBeenCalledWith(waiting[0], true, { title: 'Call them' })
  })

  test('still being typed when the card goes are there when it comes back', async () => {
    waiting = [task()]
    await tap(list, 'Editar o texto')
    onScreen(list()).find((p) => p.type === 'FormField')!.props.onValueChange!('Call th')
    const all = waiting
    waiting = []
    onScreen(list())
    waiting = all
    await tap(list, 'Editar o texto')
    expect(onScreen(list()).find((p) => p.type === 'FormField')!.props.value).toBe('Call th')
  })

  test('are used or thrown away only by them', async () => {
    waiting = [task()]
    const field = () => onScreen(list()).find((p) => p.type === 'FormField')!.props
    const sheet = () => onScreen(list()).find((p) => p.type === 'FormSheet')?.props
    await tap(list, 'Editar o texto')
    field().onValueChange!('Not this')
    sheet()!.onDismiss!()
    expect(sheet()).toBeUndefined()
    await tap(list, 'Editar o texto')
    expect(field().value).toBe('Call the printer')
    field().onValueChange!('Call them')
    sheet()!.onConfirm!()
    expect([used.get('p'), typed.get('p'), sheet()]).toEqual([{ title: 'Call them' }, undefined, undefined])
  })
})

test('what the server refused is said in the sheet it was approved in', async () => {
  waiting = [asking('remember', LONG)]
  decided.mockRejectedValue(new Refusal('No longer yours.'))
  await tap(list, 'Ver e aprovar')
  await tap(list, 'Aprovar')
  const said = onScreen(list()).filter((p) => p.props.children === 'No longer yours.')
  expect(said).toHaveLength(1)
  expect(said[0]!.within.some((p) => p.type === 'Sheet')).toBe(true)
  expect(phone.store.problem).toBe('No longer yours.')
})

test('a decision with no answer is said as such', async () => {
  waiting = [task()]
  decided.mockResolvedValue('unconfirmed')
  await tap(list, 'Aprovar')
  expect(phone.store.problem).toMatch(/^Sua decisão foi enviada, mas não consegui ver como terminou/)
})

// The page has the data below its sentence, and the card above it.
describe('what was read before a call to a service is said as on the page', () => {
  const root = join(__dirname, '../../../../..')
  const from = (path: string) => readFileSync(join(root, path), 'utf8')
  const page = (language: string, name: string): string =>
    (JSON.parse(from(`locales/${language}.json`)) as Record<string, string>)[`ui.toolApprovals.${name}`]!.replace(/ (abaixo|below)\.$/, '.')

  test.each([
    ['serviceAfterCode', { ranCode: true }],
    ['serviceAfterReading', { readOutside: true }],
    ['serviceAfterBoth', { ranCode: true, readOutside: true }],
  ])('%s', (name, before) => {
    const words = page('pt', name)
    waiting = [asking('service_propose', SHORT, before)]
    const said = texts(onScreen(list()))
    expect(said.at(-1)).toBe(words)
    expect(said.filter((x) => typeof x === 'string' && x.startsWith('Um agente pode ter'))).toHaveLength(1)
    // The iPhone's screens have no tests: its words by their source.
    expect(from('mobile/ios/Tucano/Proposals.swift')).toContain(`case .${name}: String(localized: "${words}")`)
    const catalog = JSON.parse(from('mobile/ios/Tucano/Localizable.xcstrings')) as { strings: Record<string, { localizations: Record<string, { stringUnit: { value: string } }> }> }
    expect(catalog.strings[words]!.localizations.en!.stringUnit.value).toBe(page('en', name))
  })
})
