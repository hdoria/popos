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
  id: 'n1', kind: 'qr', status: 'pairing', qr: 'test-qr', phone: '10000000000', name: 'Loja fictícia', description: '',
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
  if (method === 'whatsappChats') return chats()
  if (method === 'whatsappAdd') numbers = [number]
  else if (method === 'whatsappConnect') numbers = [{ ...number, qr: undefined, pairingCode: 'TEST2222' }]
  else if (method === 'whatsappSetAccess') numbers = [{ ...numbers[0]!, access: (params as { access: WhatsAppAccess[] }).access, chats: [contact] }]
  else if (method === 'whatsappUpdate') numbers = [{ ...numbers[0]!, ...params as { name: string } }]
  else if (method === 'whatsappDisconnect') numbers = [{ ...number, status: 'disconnected', qr: undefined }]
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
  expect(rpc).toHaveBeenCalledWith('whatsappConnect', { id: number.id, phone: '10000000000' })
  expect(text()).toContain('TEST2222')
  numbers = [{ ...number, status: 'connected', qr: undefined }]
  await refresh()
  expect(text()).not.toContain('TEST2222')
  const name = 'input[aria-label="' + L('ui.whatsApp.name') + '"]'
  await fill(name, 'Novo nome')
  await act(async () => void document.querySelector(name)!.dispatchEvent(new window.Event('focusout', { bubbles: true })))
  expect(rpc).toHaveBeenCalledWith('whatsappUpdate', { id: number.id, name: 'Novo nome' })
  await button('ui.whatsApp.disconnect')
  expect(dialog()?.textContent).toContain(L('ui.whatsApp.disconnectNotice'))
  await click('.modal__foot button:last-child')
  expect(rpc).toHaveBeenCalledWith('whatsappDisconnect', { id: number.id })
  await button('ui.whatsApp.removeNumber')
  await click('.modal__foot button:last-child')
  expect(rpc).toHaveBeenCalledWith('whatsappRemove', { id: number.id })
  expect(text()).toContain(L('ui.whatsApp.noNumberYet'))
})

it('reserves read access for specific contacts, requests history and revokes it', async () => {
  const row = { agentId: agent.id, chat: 'other@lid', level: 'read', send: 'ask' } as const
  numbers = [{ ...number, status: 'connected', qr: undefined, access: [row] }]
  await open()
  await button('ui.whatsAppParts.allowAConversation')
  expect(dialog()?.textContent).toContain(L('ui.whatsApp.readOnlyNotice'))
  expect(dialog()?.textContent).not.toContain(L('ui.whatsAppAdd.everyConversation'))
  expect(dialog()?.querySelector('[role="radio"]')).toBeNull()
  await click('.wa-picker .member')
  await click('.wa-picker .btn--primary')
  expect(rpc).toHaveBeenCalledWith('whatsappSetAccess', { id: number.id, access: [row, { ...row, chat: contact.id }] })
  expect(text()).toContain(L('ui.whatsAppParts.readOnly'))
  expect(text()).not.toContain(L('ui.whatsAppParts.readAndReply'))
  await click('.wa-chat:last-child button[aria-label="' + L('ui.whatsAppParts.bringEarlierMessages') + '"]')
  expect(rpc).toHaveBeenCalledWith('whatsappHistory', { id: number.id, chat: contact.id })
  await click('.wa-chat:last-child button[aria-label="' + L('ui.whatsAppParts.removeThisConversation') + '"]')
  expect(rpc).toHaveBeenCalledWith('whatsappSetAccess', { id: number.id, access: [row] })
  await click('button[aria-label="' + L('ui.whatsAppParts.removeThisAgent') + '"]')
  await click('.modal__foot button:last-child')
  expect(rpc).toHaveBeenCalledWith('whatsappSetAccess', { id: number.id, access: [] })
})
