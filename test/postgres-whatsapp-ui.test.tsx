// People and roles with a fake server. No phone, network, model or credentials.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setServed } from '../src/renderer/src/served'
import type { State } from '../src/renderer/src/store'
import { L } from '../src/shared/lang'
import type { Method } from '../src/shared/rpc'
import type { Agent, Person } from '../src/shared/types'
import { defaultSettings, type WhatsAppAccess, type WhatsAppNumber } from '../src/shared/whatsapp'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(document, { oninput: null })
Object.assign(window, { tucano: {}, innerWidth: 1200, innerHeight: 800 })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} disconnect() {} }, requestAnimationFrame: () => 0, cancelAnimationFrame: () => {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
})
vi.mock('open-bot-avatar/dom', () => ({ mountAvatar: () => new Proxy({}, { get: () => () => {} }) }))

const reader: Person = { id: 'reader', role: 'admin', name: 'Teste', about: '' }
const agent = { id: 'agent', name: 'Agente de teste', role: '', archived: false, color: 'sky' } as Agent
const contact = { id: 'sample@lid', name: 'Contato de teste' }
const number: WhatsAppNumber = {
  id: 'n1', revision: 'r1', kind: 'qr', status: 'pairing', qr: 'test-qr', phone: '10000000000', name: 'Loja fictícia', description: '',
  settings: defaultSettings(), access: [], chats: [], createdAt: 1, sentToday: 0, newToday: 0
}
const methods: Method[] = ['whatsappState', 'whatsappAdd', 'whatsappUpdate', 'whatsappConnect', 'whatsappDisconnect', 'whatsappRemove', 'whatsappChats', 'whatsappSetAccess', 'whatsappHistory']
let state: State
let numbers: WhatsAppNumber[]
const access = vi.fn(async () => ({ id: reader.id, role: state.people[0]!.role, permissions: [], roles: [] }))
const read = vi.fn(async () => ({ numbers }))
const chats = vi.fn(async () => [contact])
const rpc = vi.fn(async (method: Method, params?: unknown): Promise<unknown> => {
  if (method === 'myAccess') return access()
  if (method === 'peopleAndRoles') return { people: state.people, roles: [], members: [] }
  if (method === 'whatsappState') return read()
  if (method !== 'whatsappAdd' && (params as WhatsAppNumber).revision !== numbers[0]?.revision) throw new Error(L('shared.whatsapp.changed'))
  if (method === 'whatsappChats') return chats()
  const revision = 'r' + (Number(numbers[0]?.revision?.slice(1)) + 1)
  if (method === 'whatsappAdd') numbers = [number]
  else if (method === 'whatsappConnect') numbers = [{ ...number, revision, qr: undefined, pairingCode: 'TEST2222' }]
  else if (method === 'whatsappSetAccess') numbers = [{ ...numbers[0]!, revision, access: (params as { access: WhatsAppAccess[] }).access, chats: [contact] }]
  else if (method === 'whatsappUpdate') numbers = [{ ...numbers[0]!, ...params as { name: string }, revision }]
  else if (method === 'whatsappDisconnect') numbers = [{ ...number, revision, status: 'disconnected', qr: undefined, phone: undefined }]
  else if (method === 'whatsappRemove') numbers = []
  else if (method !== 'whatsappHistory') throw new Error(method)
  return numbers[0]
})
vi.mock('../src/renderer/src/rpc', () => ({ call: (m: Method, p?: unknown) => rpc(m, p), connect: vi.fn(), disconnect: vi.fn() }))
vi.mock('../src/renderer/src/store', async (original) => ({
  ...await original<typeof import('../src/renderer/src/store')>(),
  useStore: <T,>(select: (s: State) => T) => select(state)
}))

const { createRoot } = await import('react-dom/client')
const { getState } = await import('../src/renderer/src/store')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
let root: Root
const draw = async (available = methods): Promise<void> => {
  setServed({ postgres: { methods: ['myAccess', 'peopleAndRoles', 'setMyTheme', ...available] } })
  await act(async () => root.render(<PeopleRolesPage />))
}
const click = (selector: string) => act(async () => document.querySelector<HTMLElement>(selector)!.click())
const button = (key: string) => act(async () => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === L(key))!.click())
const fill = (selector: string, value: string) => act(async () => {
  const field = document.querySelector<HTMLInputElement>(selector)!
  field.type = 'text'
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(field, value)
  field.dispatchEvent(new window.Event('input', { bubbles: true }))
})
const open = async () => { await draw(); await click('.wa-row') }
const refresh = async () => { state.whatsappRev++; await draw() }
const text = () => document.body.textContent
const qr = () => document.querySelector('.device-qr')
const dialog = () => document.querySelector('[role="dialog"]')
const submitNumber = () => act(async () => void document.querySelector('form.wa-modal__body')!.dispatchEvent(new window.Event('submit', { bubbles: true })))
const rename = async (newName: string) => {
  const field = 'input[aria-label="' + L('ui.whatsApp.name') + '"]'
  await fill(field, newName)
  await act(async () => void document.querySelector(field)!.dispatchEvent(new window.Event('focusout', { bubbles: true })))
}

beforeEach(() => {
  vi.clearAllMocks()
  numbers = [number]
  state = { ...getState(), ready: true, people: [reader], you: reader.id, agents: [agent] }
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('asks only for a verified owner or admin on a server that offers the panel', async () => {
  await draw([])
  state.people = [{ ...reader, role: 'member' }]
  await draw()
  state.people = [reader]
  access.mockResolvedValueOnce({ id: reader.id, role: 'member', roles: [], permissions: [] })
  await draw()
  expect(read).not.toHaveBeenCalled()
  expect(text()).not.toContain(L('ui.whatsApp.whatsappNumbers'))
  state.people = [{ ...reader, role: 'owner' }]
  await draw(['whatsappState'])
  expect(text()).toContain(number.name)
  expect(text()).not.toContain(L('ui.whatsApp.addANumber'))
})

it('closes the QR and confirmation immediately on revalidation, ignoring an old response', async () => {
  await open()
  expect(qr()).toBeTruthy()
  await button('ui.whatsApp.removeNumber')
  expect(dialog()?.getAttribute('aria-label')).toContain(number.name)
  let finish!: (v: { numbers: WhatsAppNumber[] }) => void
  read.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await refresh()
  state.people = [reader]
  access.mockReturnValueOnce(new Promise(() => {}))
  await draw()
  expect(dialog()).toBeNull()
  expect(qr()).toBeNull()
  expect(text()).not.toContain(number.phone)
  state.people = [{ ...reader, role: 'member' }]
  await draw()
  await act(async () => finish({ numbers: [number] }))
  expect(text()).not.toContain(number.name)
  expect(read).toHaveBeenCalledTimes(2)
})

it('clears the phone, code and raw error on refusal and retries only the read', async () => {
  await open()
  read.mockRejectedValueOnce(new Error('private server detail'))
  await refresh()
  expect(qr()).toBeNull()
  expect(text()).not.toContain(number.phone)
  expect(text()).not.toContain('private server detail')
  numbers = []
  await button('ui.whatsApp.tryAgain')
  expect(text()).toContain(L('ui.whatsApp.noNumberYet'))
  expect(read).toHaveBeenCalledTimes(3)
})

it('clears a contact picker when the linked account changes and when access is refused', async () => {
  numbers = [{ ...number, status: 'connected', qr: undefined }]
  chats.mockResolvedValueOnce([contact, { id: 'group@g.us', name: 'Group' }, { id: '*', name: 'Wildcard' }])
  await open()
  await click('.wa-select--add button')
  await click('[role="option"]')
  expect(dialog()?.textContent).toContain(contact.name)
  expect(dialog()?.querySelectorAll('.member')).toHaveLength(1)
  await click('.wa-picker .member')
  numbers = [{ ...numbers[0]!, phone: '10000000001' }]
  await refresh()
  expect(dialog()).toBeNull()
  expect(text()).not.toContain(contact.name)
  chats.mockRejectedValueOnce(new Error('private detail'))
  await click('.wa-select--add button')
  await click('[role="option"]')
  expect(text()).not.toContain(number.name)
  expect(text()).not.toContain('private detail')
  expect(dialog()).toBeNull()
  expect(rpc.mock.calls.some(([method]) => method === 'whatsappSetAccess')).toBe(false)
})

it('never leaves an old confirmation or opens a replacement slot without a new click', async () => {
  await open()
  await button('ui.whatsApp.removeNumber')
  numbers = [{ ...number, name: 'Outra loja', createdAt: number.createdAt + 1 }]
  await refresh()
  expect(dialog()).toBeNull()
  expect(qr()).toBeNull()
  expect(text()).toContain('Outra loja')
})

it('keeps the draft for a full installation, then discards it on a change of reader', async () => {
  numbers = []
  await draw()
  await button('ui.whatsApp.addANumber')
  await fill('.wa-modal input', number.name)
  rpc.mockRejectedValueOnce(new Error(L('shared.whatsapp.noQrSlot')))
  await submitNumber()
  expect(dialog()?.textContent).toContain(L('shared.whatsapp.noQrSlot'))
  expect(document.querySelector<HTMLInputElement>('.wa-modal input')!.value).toBe(number.name)
  state.you = 'other'
  await draw()
  expect(dialog()).toBeNull()
  expect(text()).not.toContain(L('ui.whatsApp.whatsappNumbers'))
})

it('links by QR or phone, edits, disconnects and removes without cloud or sending controls', async () => {
  numbers = []
  await draw()
  expect(text()).toContain(L('ui.whatsApp.readOnlyNotice'))
  await button('ui.whatsApp.addANumber')
  expect(dialog()?.textContent).not.toContain(L('ui.whatsAppAdd.metasOfficialApi'))
  await fill('.wa-modal input', number.name)
  await submitNumber()
  expect(rpc).toHaveBeenCalledWith('whatsappAdd', { number: { name: number.name, description: '', kind: 'qr' } })
  expect(qr()).toBeTruthy()
  expect(text()).not.toContain(L('ui.whatsAppParts.whenAMessageArrives'))
  expect(text()).not.toContain(L('ui.whatsAppParts.limits'))
  await button('ui.whatsApp.connectWithAn8CharacterCode')
  await fill('.wa-phone input', '10000000000')
  await button('ui.whatsApp.getCode')
  expect(rpc).toHaveBeenCalledWith('whatsappConnect', { id: number.id, revision: 'r1', phone: '10000000000' })
  expect(text()).toContain('TEST2222')
  numbers = [{ ...number, status: 'connected', qr: undefined, revision: 'r3' }]
  await refresh()
  expect(text()).not.toContain('TEST2222')
  await rename('Novo nome')
  expect(rpc).toHaveBeenCalledWith('whatsappUpdate', { id: number.id, revision: 'r3', name: 'Novo nome' })
  await button('ui.whatsApp.disconnect')
  expect(dialog()?.textContent).toContain(L('ui.whatsApp.disconnectNotice'))
  await click('.modal__foot button:last-child')
  expect(rpc).toHaveBeenCalledWith('whatsappDisconnect', { id: number.id, revision: 'r4' })
  await button('ui.whatsApp.removeNumber')
  await click('.modal__foot button:last-child')
  expect(rpc).toHaveBeenCalledWith('whatsappRemove', { id: number.id, revision: 'r5' })
  expect(text()).toContain(L('ui.whatsApp.noNumberYet'))
})

it('reserves read access for specific contacts, requests history and revokes it', async () => {
  const row = { agentId: agent.id, chat: 'other@lid', level: 'read', send: 'ask' } as const
  numbers = [{ ...number, status: 'connected', qr: undefined, access: [row] }]
  await open()
  await button('ui.whatsAppParts.allowAConversation')
  expect(rpc).toHaveBeenCalledWith('whatsappChats', { id: number.id, revision: 'r1' })
  expect(dialog()?.textContent).toContain(L('ui.whatsApp.readOnlyNotice'))
  expect(dialog()?.textContent).not.toContain(L('ui.whatsAppAdd.everyConversation'))
  expect(dialog()?.querySelector('[role="radio"]')).toBeNull()
  await click('.wa-picker .member')
  await click('.wa-picker .btn--primary')
  expect(rpc).toHaveBeenCalledWith('whatsappSetAccess', { id: number.id, revision: 'r1', access: [row, { ...row, chat: contact.id }] })
  expect(text()).toContain(L('ui.whatsAppParts.readOnly'))
  expect(text()).not.toContain(L('ui.whatsAppParts.readAndReply'))
  await click('.wa-chat:last-child button[aria-label="' + L('ui.whatsAppParts.bringEarlierMessages') + '"]')
  expect(rpc).toHaveBeenCalledWith('whatsappHistory', { id: number.id, revision: 'r2', chat: contact.id })
  await click('.wa-chat:last-child button[aria-label="' + L('ui.whatsAppParts.removeThisConversation') + '"]')
  expect(rpc).toHaveBeenCalledWith('whatsappSetAccess', { id: number.id, revision: 'r2', access: [row] })
  await click('button[aria-label="' + L('ui.whatsAppParts.removeThisAgent') + '"]')
  await click('.modal__foot button:last-child')
  expect(rpc).toHaveBeenCalledWith('whatsappSetAccess', { id: number.id, revision: 'r3', access: [] })
})

it('keeps a selection on contact arrivals but closes it and pending confirmations on a new revision', async () => {
  numbers = [{ ...number, status: 'connected', qr: undefined }]
  await open()
  await click('.wa-select--add button')
  await click('[role="option"]')
  await click('.wa-picker .member')
  numbers = [{ ...numbers[0]! }]
  await refresh()
  expect(document.querySelector('.wa-picker .member')?.getAttribute('aria-pressed')).toBe('true')
  expect(chats).toHaveBeenCalledTimes(2)
  numbers = [{ ...numbers[0]!, revision: 'r2' }]
  await refresh()
  expect(dialog()).toBeNull()
  expect(chats).toHaveBeenCalledTimes(2)
  await button('ui.whatsApp.disconnect')
  expect(dialog()).toBeTruthy()
  numbers = [{ ...numbers[0]!, revision: 'r3' }]
  await refresh()
  expect(dialog()).toBeNull()
  expect(rpc.mock.calls.some(([method]) => method === 'whatsappSetAccess' || method === 'whatsappDisconnect')).toBe(false)
})

it('reconnects from the list with the revision the admin saw', async () => {
  numbers = [{ ...number, qr: undefined, status: 'disconnected' }]
  await draw()
  await button('ui.whatsApp.reconnect')
  expect(rpc).toHaveBeenCalledWith('whatsappConnect', { id: number.id, revision: 'r1' })
  await button('ui.whatsApp.removeNumber')
  await click('.modal__foot button:last-child')
  expect(rpc).toHaveBeenCalledWith('whatsappRemove', { id: number.id, revision: 'r2' })
})

it('chains local edits using the revision returned by the preceding write', async () => {
  await open()
  let finish!: (reply: WhatsAppNumber) => void
  rpc.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await rename('Primeira')
  await rename('Segunda')
  expect(rpc.mock.calls.filter(([m]) => m === 'whatsappUpdate')).toHaveLength(1)
  numbers = [{ ...number, name: 'Primeira', revision: 'r2' }]
  await act(async () => finish(numbers[0]!))
  expect(rpc).toHaveBeenCalledWith('whatsappUpdate', { id: number.id, name: 'Segunda', revision: 'r2' })
  expect(numbers[0]?.name).toBe('Segunda')
})

it('keeps a draft when the same phone reconnects without a revision change', async () => {
  numbers = [{ ...number, status: 'connecting', qr: undefined }]
  await open()
  const field = 'input[aria-label="' + L('ui.whatsApp.name') + '"]'
  const input = document.querySelector<HTMLInputElement>(field)!
  await act(async () => void input.dispatchEvent(new window.Event('focusin', { bubbles: true })))
  await fill(field, 'Rascunho')
  numbers = [{ ...numbers[0]!, status: 'connected' }]
  await refresh()
  expect(text()).toContain(L('ui.whatsAppParts.connected'))
  expect(document.querySelector<HTMLInputElement>(field)!.value).toBe('Rascunho')
  await act(async () => void input.dispatchEvent(new window.Event('focusout', { bubbles: true })))
  expect(rpc).toHaveBeenCalledWith('whatsappUpdate', { id: number.id, revision: 'r1', name: 'Rascunho' })
})

it.each(['event', 'write reply'])('keeps queued saves when reconnection arrives in the %s', async via => {
  numbers = [{ ...number, status: 'connecting', qr: undefined }]
  await open()
  let finish!: (reply: WhatsAppNumber) => void
  rpc.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await rename('Primeira')
  await rename('Segunda')
  numbers = [{ ...numbers[0]!, status: 'connected' }]
  if (via === 'event') await refresh()
  numbers = [{ ...numbers[0]!, name: 'Primeira', revision: 'r2' }]
  await act(async () => finish(numbers[0]!))
  expect(text()).not.toContain(L('shared.whatsapp.changed'))
  expect(rpc.mock.calls.filter(([m]) => m === 'whatsappUpdate')).toEqual([
    ['whatsappUpdate', { id: number.id, name: 'Primeira', revision: 'r1' }],
    ['whatsappUpdate', { id: number.id, name: 'Segunda', revision: 'r2' }]
  ])
  expect(document.querySelector('.wa-saved')?.textContent).toBe(L('ui.whatsApp.saved'))
  expect(numbers[0]?.name).toBe('Segunda')
})

it.each([
  { phone: '10000000001' },
  { revision: 'r3', phone: '10000000001' },
  { revision: 'r3', status: 'disconnected' as const },
  { revision: 'r3' }
])('never transfers a queued edit to a changed link or a remote revision (%o)', async change => {
  await open()
  let finish!: (reply: WhatsAppNumber) => void
  rpc.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await rename('Primeira')
  await rename('Segunda')
  numbers = [{ ...number, ...change }]
  await refresh()
  await act(async () => finish({ ...number, name: 'Primeira', revision: 'r2' }))
  expect(rpc.mock.calls.filter(([m]) => m === 'whatsappUpdate')).toHaveLength(1)
  expect(text()).toContain('+' + numbers[0]!.phone)
})

it('does not retry a stale removal against the new revision', async () => {
  await open()
  await button('ui.whatsApp.removeNumber')
  numbers = [{ ...number, revision: 'r2' }]
  await click('.modal__foot button:last-child')
  expect(dialog()).toBeNull()
  expect(text()).toContain(L('shared.whatsapp.changed'))
  await button('ui.whatsApp.tryAgain')
  expect(rpc.mock.calls.filter(([m]) => m === 'whatsappRemove')).toEqual([
    ['whatsappRemove', { id: number.id, revision: 'r1' }]
  ])
  expect(text()).toContain(number.name)
})

it('does not restore an earlier revocation when new contacts arrive during two local changes', async () => {
  const granted = { agentId: agent.id, chat: contact.id, level: 'read', send: 'ask' } as const
  const other = { ...granted, chat: 'other@lid' }
  numbers = [{ ...number, status: 'connected', qr: undefined, access: [granted, other], chats: [contact] }]
  await open()
  let finish!: (reply: WhatsAppNumber) => void
  rpc.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  const remove = 'button[aria-label="' + L('ui.whatsAppParts.removeThisConversation') + '"]'
  await click(remove)
  numbers = [{ ...numbers[0]! }]
  await refresh()
  expect(document.querySelectorAll('.wa-chat')).toHaveLength(1)
  await click(remove)
  numbers = [{ ...numbers[0]!, access: [other], revision: 'r2' }]
  await act(async () => finish(numbers[0]!))
  expect(rpc.mock.calls.filter(([m]) => m === 'whatsappSetAccess')).toEqual([
    ['whatsappSetAccess', { id: number.id, revision: 'r1', access: [other] }],
    ['whatsappSetAccess', { id: number.id, revision: 'r2', access: [] }]
  ])
})

it('drops a draft started against an older revision instead of overwriting another edit on blur', async () => {
  await open()
  const field = 'input[aria-label="' + L('ui.whatsApp.name') + '"]'
  const input = document.querySelector<HTMLInputElement>(field)!
  await act(async () => void input.dispatchEvent(new window.Event('focusin', { bubbles: true })))
  await fill(field, 'Nome em rascunho')
  numbers = [{ ...number, revision: 'r2', name: 'Nome em outra aba' }]
  await refresh()
  expect(document.querySelector<HTMLInputElement>(field)!.value).toBe(numbers[0]!.name)
  await act(async () => void input.dispatchEvent(new window.Event('focusout', { bubbles: true })))
  expect(rpc.mock.calls.some(([method]) => method === 'whatsappUpdate')).toBe(false)
})

it('drops queued edits on a new pairing attempt even when the phone and status stay the same', async () => {
  await open()
  let finish!: (reply: WhatsAppNumber) => void
  rpc.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
  await rename('Primeira')
  await rename('Segunda')
  await button('ui.whatsApp.connectWithAn8CharacterCode')
  await fill('.wa-phone input', number.phone!)
  await button('ui.whatsApp.getCode')
  expect(text()).toContain('TEST2222')
  await act(async () => finish({ ...number, name: 'Primeira', revision: 'r2' }))
  expect(rpc.mock.calls.filter(([m]) => m === 'whatsappUpdate')).toHaveLength(1)
})

it('never dispatches a number operation without a revision', async () => {
  numbers = [{ ...number, revision: undefined }]
  await open()
  await button('ui.whatsApp.removeNumber')
  await click('.modal__foot button:last-child')
  expect(rpc.mock.calls.some(([method]) => method === 'whatsappRemove')).toBe(false)
  expect(text()).toContain(L('shared.whatsapp.changed'))
})
