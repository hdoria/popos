// Inbox date cards with the real picker and consent dialog. No server, files or agents.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { InboxDocDate } from '../src/shared/docs'
import { L, setLang } from '../src/shared/lang'
import type { Conversation } from '../src/shared/types'
import { setServed } from '../src/renderer/src/served'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node,
  IS_REACT_ACT_ENVIRONMENT: true, innerWidth: 1200, innerHeight: 800,
  ResizeObserver: class { observe() {} disconnect() {} },
  requestAnimationFrame: () => 1, cancelAnimationFrame: () => {}
})
const item: InboxDocDate = {
  date: { id: 'renewal', date: '2027-04-15', what: 'Renew garden lease', docId: 'lease', state: 'open', routineId: null },
  doc: { id: 'lease', folderId: 'mine', name: 'Private lease.pdf', kind: 'pdf' },
  folderPath: ['Personal'], daysLeft: 1
}
const dm = (name: string): Conversation => ({ id: 'dm-' + name, name, kind: 'dm', owner: 'me', members: [name] })
const state = {
  you: 'me', docsRev: 0, conversations: [] as Conversation[],
  agents: [
    { id: 'elm', name: 'Elm' }, { id: 'fir', name: 'Fir' },
    { id: 'gone', name: 'Archived', archived: true }, { id: 'builder', name: 'Tuca', kind: 'tuca' }
  ]
}
const call = vi.fn()
const toast = vi.fn()
vi.mock('../src/renderer/src/store', () => ({ useStore: (select: (s: typeof state) => unknown) => select(state), toast }))
vi.mock('../src/renderer/src/rpc', () => ({ call }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: (e: Error) => e.message }))
vi.mock('../src/renderer/src/components/ui', () => ({ Icon: () => null }))
vi.mock('../src/renderer/src/components/Pages', () => ({ Field: () => null }))

const { createRoot } = await import('react-dom/client')
const { setAgentAccess } = await import('../src/renderer/src/postgres-agents')
const { DocInboxSections } = await import('../src/renderer/src/components/docs/DocInbox')
let root: ReturnType<typeof createRoot>
const zone = 'America/Sao_Paulo'
const show = (date = item) => act(async () => root.render(<DocInboxSections docs={[]} dates={[date]} />))
const find = (selector: string) => document.querySelector<HTMLButtonElement>(selector)
const click = (selector: string) => act(async () => find(selector)!.click())
const start = () => click('.dc-ib__acts .btn--primary')
const pick = async () => {
  await click('[role=combobox]')
  await click('[role=option]')
}
const confirm = '.modal__foot .btn--primary'
const dialog = () => find('[role=dialog]')?.textContent

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2027-04-14T12:00:00Z'))
  state.docsRev = 0
  state.conversations = [dm('elm'), dm('fir')]
  call.mockReset().mockResolvedValue({ routineId: 'scheduled' })
  toast.mockClear()
  setServed({ postgres: { methods: ['docRemind', 'docDateDismiss'], timeZone: zone } })
  setAgentAccess({ service: 'available', manage: false })
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setAgentAccess(undefined)
  setServed({})
  setLang('pt')
  vi.useRealTimers()
})

it.each([['en', '04/15/2027'], ['pt', '15/04/2027']])('shows the complete reminder in %s and requires a fresh choice after cancel', async (language, date) => {
  setLang(language)
  state.conversations.push(dm('gone'), dm('absent'), dm('builder'),
    { ...dm('elm'), id: 'theirs', owner: 'other' }, { ...dm('elm'), id: 'no-owner', owner: undefined },
    { ...dm('fir'), id: 'old', archived: true }, { ...dm('elm'), id: 'public', kind: 'channel' })
  await show()
  await start()
  for (const text of ['2027-04-15 · Renew garden lease', date, '09:00', zone, L('ui.docs.dateReminder.independent')]) {
    expect(dialog()).toContain(text)
  }
  expect(dialog()).not.toContain(item.doc.name)
  expect(find(confirm)?.disabled).toBe(true)
  await click('[role=combobox]')
  expect([...document.querySelectorAll('[role=option]')].map((o) => o.textContent)).toEqual(['Elm', 'Fir'])
  await click('[role=option]')
  await click('.modal__foot .btn--ghost')
  expect(dialog()).toBeUndefined()
  await start()
  expect(find(confirm)?.disabled).toBe(true)
  await click('[role=combobox]')
  await click('[role=option]:last-child')
  expect(call).not.toHaveBeenCalled()
  await act(async () => {
    const button = find(confirm)!
    button.click()
    button.click()
  })
  expect(call.mock.calls).toEqual([['docRemind', { id: 'renewal', conversationId: 'dm-fir', consent: true }]])
  expect(dialog()).toBeUndefined()
  expect(toast).toHaveBeenCalledWith(L('ui.docs.dateReminder.created'))
})

it('never silently switches DMs or sends after the service becomes unavailable', async () => {
  await show()
  await start()
  await pick()
  state.conversations = [dm('fir')]
  await show()
  expect(find(confirm)?.disabled).toBe(true)
  state.conversations.push(dm('elm'))
  await show()
  expect(find(confirm)?.disabled).toBe(true)
  await pick()
  await act(async () => setAgentAccess({ service: 'unavailable', manage: false }))
  expect(dialog()).toBeUndefined()
  expect(find('.dc-ib__acts .btn--primary')).toBeNull()
  expect(document.body.textContent).toContain(L('ui.postgresAgents.serviceOffMention'))
  await act(async () => setAgentAccess({ service: 'available', manage: false }))
  expect(dialog()).toBeUndefined()
  expect(call).not.toHaveBeenCalled()
})

it('drops consent after a revision and starts over if the server refuses a reminder', async () => {
  await show()
  await start()
  await pick()
  state.docsRev++
  await show()
  expect(dialog()).toBeUndefined()
  expect(call).not.toHaveBeenCalled()
  await start()
  await pick()
  call.mockRejectedValueOnce(new Error('Date expired'))
  await click(confirm)
  expect(toast).toHaveBeenCalledWith(expect.stringContaining('Date expired'))
  expect(dialog()).toBeUndefined()
  await start()
  expect(find(confirm)?.disabled).toBe(true)
  expect(call).toHaveBeenCalledTimes(1)
})

it('explains how to start without a DM and still allows dismissal', async () => {
  state.conversations = [dm('absent'), dm('builder'), dm('gone')]
  await show()
  expect(document.body.textContent).toContain(L('ui.docs.dateReminder.noDm'))
  expect(find('.dc-ib__acts .btn--primary')).toBeNull()
  await click('.dc-ib__acts .btn--ghost')
  expect(call.mock.calls).toEqual([['docDateDismiss', { id: 'renewal' }]])
})

it('respects the server clock and offered methods independently', async () => {
  const today = { ...item, daysLeft: 0 }
  vi.setSystemTime(new Date('2027-04-15T11:59:00Z'))
  await show(today)
  expect(find('.dc-ib__acts .btn--primary')).toBeTruthy()
  vi.setSystemTime(new Date('2027-04-15T12:00:00Z'))
  await show(today)
  expect(find('.dc-ib__acts .btn--primary')).toBeNull()
  expect(find('.dc-ib__acts .btn--ghost')).toBeTruthy()
  setServed({ postgres: { methods: ['docDateDismiss'] } })
  await show()
  expect(find('.dc-ib__acts .btn--primary')).toBeNull()
  expect(find('.dc-ib__acts .btn--ghost')).toBeTruthy()
})

it('keeps immediate SQLite reminders with just the date id', async () => {
  setServed({})
  setAgentAccess(undefined)
  await show()
  await start()
  expect(dialog()).toBeUndefined()
  expect(call.mock.calls).toEqual([['docRemind', { id: 'renewal' }]])
  expect(toast).toHaveBeenCalledWith(L('ui.docs.docInbox.reminderCreatedYouGetThe'))
})
