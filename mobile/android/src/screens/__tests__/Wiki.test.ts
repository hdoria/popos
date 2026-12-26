import { readFileSync } from 'node:fs'
import { createElement as h } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { Route } from '../../app/Nav'
import { Refusal } from '../../app/Store'
import { type JSON as Json, WikiPage } from '../../core/Models'
import { WikiDesk } from '../../core/WikiDesk'
import { WikiHistoryScreen, WikiPageScreen } from '../Wiki'
import { type Piece, clearScreen, onScreen } from './onScreen'

const { names, phone } = vi.hoisted(() => ({
  names: (...all: string[]) => Object.fromEntries(all.map((name) => [name, name])),
  phone: { store: {} as Record<string, unknown>, nav: {} as Record<string, unknown>, shown: true },
}))
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => names('ActivityIndicator', 'Modal', 'Pressable', 'RefreshControl', 'ScrollView', 'Text', 'View'))
vi.mock('expo-document-picker', () => ({}))
vi.mock('expo-file-system', () => ({}))
vi.mock('../../app/Nav', async (original) => ({ ...(await original<object>()), useNav: () => phone.nav, useTabShown: () => phone.shown }))
vi.mock('../../app/Store', () => ({
  Refusal: class extends Error {
    constructor(readonly why: string, readonly offline = false) { super(why) }
  },
  useStore: () => phone.store,
}))
vi.mock('../../ui/L10n', () => ({ t: (x: string, ...args: unknown[]) => args.reduce<string>((out, arg) => out.replace('%@', String(arg)), x) }))
vi.mock('../../ui/When', () => ({ When: { ago: () => 'agora' } }))
vi.mock('../../ui/Theme', () => ({ alpha: () => '', body: () => ({}), useTheme: () => ({}) }))
vi.mock('../../ui/Components', () => names('MarkdownView'))
vi.mock('../../ui/Design', () => ({ ...names('GroupLabel', 'Icon', 'IconTile', 'Pill', 'PillButton'), Icons: {}, card: () => ({}) }))
vi.mock('../../ui/Scaffolds', () => names('BarAction', 'Confirm', 'Screen', 'Sheet'))
vi.mock('../Connectors', () => names('YouSearchField'))
vi.mock('../YouForms', () => ({
  ...names('YouBarMenu', 'YouDiscardAsk', 'YouField', 'YouList', 'YouRow', 'YouSection', 'YouSpinner', 'YouUnavailable'),
  YouMenuItem: class { constructor(readonly title: string, _icon: unknown, _red: boolean, readonly onClick: () => void) {} },
  YouRows: ({ items, row }: { items: unknown[]; row: (item: unknown) => unknown }) => items.map(row),
  youWords: (e: { why: string }) => e.why,
}))

/** The wiki on the server: what each page is, and what it was sent. */
let page: { body: string; hash: string } | null
let sent: [string, Json][]
let answers: (() => void)[]
let held: boolean
let refused: boolean
const request = async (method: string, params: Record<string, Json>): Promise<Json | null> => {
  if (method === 'wikiPage') return page && { title: 'Hours', ...page }
  if (method === 'wikiHistory') return [{ id: 1, at: 1, action: 'create', after: 'Open at 8' }, { id: 2, at: 2, action: 'edit', after: page?.body ?? 'x' }]
  sent.push([method, params])
  if (held) await new Promise<void>((go) => answers.push(go))
  if (refused) throw new Refusal('Not yours')
  if (params.expectedHash !== (page?.hash ?? '')) throw new Refusal('This page changed')
  page = method === 'wikiRemove' ? null : { body: 'Open at 8', hash: 'restored' }
  return null
}

beforeEach(() => {
  clearScreen()
  page = { body: 'Open at 9', hash: 'h1' }
  sent = []
  answers = []
  held = false
  refused = false
  phone.shown = true
  phone.nav = { back: vi.fn(), close: vi.fn(), open: vi.fn() }
  phone.store = {
    phase: 'live', wikiRevision: 0, problem: null, wikiDesk: new WikiDesk({ request }), agent: () => null,
    wikiPage: async () => WikiPage.decode(await request('wikiPage', {}) as Json),
    saveWikiPage: vi.fn(async () => WikiPage.decode({ title: 'Hours', body: 'Mine', hash: 'h9' })),
    launch: (work: () => Promise<unknown>) => void work(),
  }
})

const settled = (): Promise<void> => new Promise((done) => setTimeout(done))
const find = (pieces: Piece[], type: string): Record<string, never> | undefined => pieces.find((p) => p.type === type)?.props as never
const call = (props: Record<string, unknown> | undefined, what: string): unknown => (props![what] as () => unknown)()

describe('a page on screen', () => {
  const draw = () => onScreen(h(WikiPageScreen, { title: 'Hours' }))
  const asks = () => find(draw(), 'Confirm') as { title: string; action: string } | undefined
  const pick = (title: string): void => {
    const menu = (find(draw(), 'Screen') as unknown as { actions: { props: { items: { title: string; onClick: () => void }[] } } }).actions
    menu.props.items.find((i) => i.title === title)!.onClick()
  }
  /** The news of a change: the page behind whatever is open is read again. */
  const news = async (body: string, hash: string): Promise<void> => {
    page = { body, hash }
    phone.store.wikiRevision = (phone.store.wikiRevision as number) + 1
    draw()
    await settled()
  }

  test('is deleted as it was when that was asked for, even when news of it came meanwhile', async () => {
    draw()
    await settled()
    pick('Apagar página')
    await news('Open at 10', 'h2')
    call(find(draw(), 'Confirm'), 'onConfirm')
    call(find(draw(), 'Confirm'), 'onDismiss')
    await settled()
    expect(sent).toEqual([['wikiRemove', { title: 'Hours', expectedHash: 'h1' }]])
    expect(phone.nav.close).not.toHaveBeenCalled()
    expect(asks()).toMatchObject({ title: 'A página mudou', action: 'Apagar mesmo assim' })
    call(find(draw(), 'Confirm'), 'onConfirm')
    await settled()
    expect(sent[1]).toEqual(['wikiRemove', { title: 'Hours', expectedHash: 'h2' }])
    expect(phone.nav.close).toHaveBeenCalledExactlyOnceWith(Route.Wiki('Hours'))
    expect(phone.store.problem).toBeNull()
  })

  test('two quick taps delete it once, and the wait lasts until the answer', async () => {
    draw()
    await settled()
    held = true
    pick('Apagar página')
    const ask = find(draw(), 'Confirm')
    call(ask, 'onConfirm')
    call(ask, 'onConfirm')
    await settled()
    expect(sent).toHaveLength(1)
    const actions = () => (find(draw(), 'Screen') as unknown as { actions: { type: string } }).actions.type
    expect(actions()).toBe('YouSpinner')
    answers[0]!()
    await settled()
    expect(actions()).toBe('YouBarMenu')
    expect(phone.nav.close).toHaveBeenCalledTimes(1)
  })

  test('that changed asks nothing over another page opened from it, and says which one it was', async () => {
    draw()
    await settled()
    held = true
    pick('Apagar página')
    const ask = find(draw(), 'Confirm')
    call(ask, 'onConfirm')
    call(ask, 'onDismiss')
    // A link of the page is tapped: this screen stays alive under the other.
    phone.shown = false
    draw()
    page = { body: 'Open at 10', hash: 'h2' }
    answers[0]!()
    await settled()
    expect(asks()).toBeUndefined()
    expect(phone.store.problem).toBe('Não consegui apagar Hours. A página mudou depois que você a abriu.')
    // Nor does it wait there to come up on the way back, where the page is read as it is now.
    phone.shown = true
    draw()
    await settled()
    expect(asks()).toBeUndefined()
    expect(find(draw(), 'MarkdownView')).toMatchObject({ text: 'Open at 10' })
  })

  test('is saved over the copy that was opened to edit, not over one that came meanwhile', async () => {
    draw()
    await settled()
    pick('Editar')
    draw()
    await news('Open at 10', 'h2')
    call(find(draw(), 'Sheet'), 'onConfirm')
    expect(phone.store.saveWikiPage).toHaveBeenCalledWith('Hours', 'Open at 9', '', 'h1')
  })
})

describe('a version of a page', () => {
  const draw = () => onScreen(h(WikiHistoryScreen, { title: 'Hours' }))
  const rows = () => draw().filter((p) => p.type === 'YouRow')

  test('goes back over the page read with the history, and asks when it changed after', async () => {
    draw()
    await settled()
    rows()[1]!.props.onClick!()
    page = { body: 'Open at 10', hash: 'h2' }
    call(find(draw(), 'Sheet'), 'onConfirm')
    await settled()
    expect(sent).toEqual([['wikiRestore', { id: 1, expectedHash: 'h1' }]])
    expect(find(draw(), 'Confirm')).toMatchObject({ title: 'A página mudou', action: 'Voltar mesmo assim' })
    // Not over it: nothing else is sent, and asked for again it asks again.
    call(find(draw(), 'Confirm'), 'onDismiss')
    call(find(draw(), 'Sheet'), 'onConfirm')
    await settled()
    expect(sent).toHaveLength(2)
    expect(page.body).toBe('Open at 10')
    call(find(draw(), 'Confirm'), 'onConfirm')
    await settled()
    expect(sent[2]).toEqual(['wikiRestore', { id: 1, expectedHash: 'h2' }])
    expect(phone.nav.close).toHaveBeenCalledExactlyOnceWith(Route.WikiHistory('Hours'))
  })

  test('of a page deleted after says so, and makes it again only when told to', async () => {
    draw()
    await settled()
    rows()[1]!.props.onClick!()
    page = null
    call(find(draw(), 'Sheet'), 'onConfirm')
    await settled()
    expect(find(draw(), 'Confirm')).toMatchObject({ title: 'A página foi apagada' })
    call(find(draw(), 'Confirm'), 'onConfirm')
    await settled()
    expect(sent[1]).toEqual(['wikiRestore', { id: 1, expectedHash: '' }])
  })
})

describe('two screens of the same page', () => {
  const second = 'Já há outra mudança desta página a caminho. Espere ela terminar e tente de novo.'
  const both = () => onScreen([h(WikiPageScreen, { key: 'one', title: 'Hours' }), h(WikiPageScreen, { key: 'two', title: 'Hours' })])
  type Bar = { actions: { type: string; props: { items: { title: string; onClick: () => void }[] } } }
  const bar = (i: number): Bar['actions'] => (both().filter((p) => p.type === 'Screen')[i]!.props as unknown as Bar).actions
  const remove = (i: number): void => {
    bar(i).props.items.find((item) => item.title === 'Apagar página')!.onClick()
    const ask = find(both(), 'Confirm')
    call(ask, 'onConfirm')
    call(ask, 'onDismiss')
  }

  test('the second says that a change is on its way and answers again, whatever comes of the first', async () => {
    both()
    await settled()
    held = true
    remove(0)
    remove(1)
    await settled()
    expect(sent).toHaveLength(1)
    expect([bar(0).type, bar(1).type]).toEqual(['YouSpinner', 'YouBarMenu'])
    expect(phone.store.problem).toBe(second)

    refused = true
    answers[0]!()
    await settled()
    expect(phone.store.problem).toBe('Não consegui apagar. Not yours')
    expect([bar(0).type, bar(1).type]).toEqual(['YouBarMenu', 'YouBarMenu'])
    refused = false
    held = false
    remove(1)
    await settled()
    expect(sent).toHaveLength(2)
    expect(page).toBeNull()
  })

  test('that a change is on its way is said no more once it is done', async () => {
    both()
    await settled()
    held = true
    remove(0)
    remove(1)
    await settled()
    expect(phone.store.problem).toBe(second)
    answers[0]!()
    await settled()
    expect(page).toBeNull()
    expect(phone.store.problem).toBeNull()
  })

  test('nor once the version that was on its way is back', async () => {
    const draw = () => onScreen([h(WikiPageScreen, { key: 'page', title: 'Hours' }), h(WikiHistoryScreen, { key: 'history', title: 'Hours' })])
    draw()
    await settled()
    held = true
    draw().filter((p) => p.type === 'YouRow')[1]!.props.onClick!()
    call(find(draw(), 'Sheet'), 'onConfirm')
    ;(draw().find((p) => p.type === 'Screen')!.props as unknown as Bar).actions.props.items.find((item) => item.title === 'Apagar página')!.onClick()
    const ask = find(draw(), 'Confirm')
    call(ask, 'onConfirm')
    call(ask, 'onDismiss')
    await settled()
    expect(phone.store.problem).toBe(second)
    answers[0]!()
    await settled()
    expect(sent.map(([method]) => method)).toEqual(['wikiRestore'])
    expect(phone.store.problem).toBeNull()
  })

  test('a problem of something else stays when the change is done', async () => {
    both()
    await settled()
    held = true
    remove(0)
    phone.store.problem = 'Something else'
    answers[0]!()
    await settled()
    expect(page).toBeNull()
    expect(phone.store.problem).toBe('Something else')
  })

  test('a version asked for while the page is being deleted says so in its sheet, which closes', async () => {
    const draw = () => onScreen([h(WikiPageScreen, { key: 'page', title: 'Hours' }), h(WikiHistoryScreen, { key: 'history', title: 'Hours' })])
    draw()
    await settled()
    held = true
    ;(draw().find((p) => p.type === 'Screen')!.props as unknown as Bar).actions.props.items.find((item) => item.title === 'Apagar página')!.onClick()
    const ask = find(draw(), 'Confirm')
    call(ask, 'onConfirm')
    call(ask, 'onDismiss')
    draw().filter((p) => p.type === 'YouRow')[1]!.props.onClick!()
    call(find(draw(), 'Sheet'), 'onConfirm')
    await settled()
    expect(sent.map(([method]) => method)).toEqual(['wikiRemove'])
    expect(find(draw(), 'Sheet')).toMatchObject({ busy: false, dismissable: true })
    expect(draw().some((p) => p.type === 'Text' && p.props.children === second)).toBe(true)
  })

  test('two quick taps on a version send it once, and the sheet waits for the answer', async () => {
    const draw = () => onScreen(h(WikiHistoryScreen, { title: 'Hours' }))
    draw()
    await settled()
    held = true
    draw().filter((p) => p.type === 'YouRow')[1]!.props.onClick!()
    const sheet = find(draw(), 'Sheet')
    call(sheet, 'onConfirm')
    call(sheet, 'onConfirm')
    await settled()
    expect(sent).toHaveLength(1)
    expect(find(draw(), 'Sheet')).toMatchObject({ busy: true, dismissable: false })
    expect(draw().some((p) => p.type === 'Text' && p.props.children === second)).toBe(false)
    answers[0]!()
    await settled()
    expect(phone.nav.close).toHaveBeenCalledExactlyOnceWith(Route.WikiHistory('Hours'))
  })
})

/** The iPhone's screens have no tests of their own: the same, read in their code. */
test.each([
  ['WikiScreens.swift', 'remove(page)', 'store.problem = WikiVersionSheet.onItsWay'],
  ['WikiMore.swift', 'restore(title, version, over: page)', 'error = Self.onItsWay'],
])('on the iPhone (%s), the screen waits only for its own change', (file, change, says) => {
  const code = readFileSync(new URL(`../../../../ios/Tucano/${file}`, import.meta.url), 'utf8')
  const asked = code.slice(0, code.indexOf(`if end == .busy { return ${says} }`))
  expect(asked.trimEnd().endsWith(`let end = try await store.wikiDesk.${change}`)).toBe(true)
  expect(asked.slice(asked.lastIndexOf('private func'))).toMatch(/guard !busy else \{ return \}\s+busy = true\s+defer \{ busy = false \}/)
})

/** Backlinks open other pages over this one while the answer is on its way: `dismiss()` there takes nothing out, or takes the page above. */
test.each([
  ['WikiScreens.swift', 'struct WikiPageScreen', 'closeRoute(.wiki(title))'],
  ['WikiMore.swift', 'struct WikiHistoryScreen', 'closeRoute(.wikiHistory(title))'],
])('on the iPhone (%s), a change that is done takes its own screen out, and no other', (file, screen, close) => {
  const code = readFileSync(new URL(`../../../../ios/Tucano/${file}`, import.meta.url), 'utf8')
  const start = code.indexOf(screen)
  const body = code.slice(start, code.indexOf('\n}\n', start))
  expect(body).toContain(close)
  expect(body).not.toContain('dismiss()')
})

test.each(['WikiScreens.swift', 'WikiMore.swift'])('on the iPhone (%s), that a change is on its way is said no more once it is done', (file) => {
  const code = readFileSync(new URL(`../../../../ios/Tucano/${file}`, import.meta.url), 'utf8')
  expect(code).toMatch(/if end == \.busy \{[^\n]*\}\n\s+if store\.problem == \S*onItsWay \{ store\.problem = nil \}/)
})
