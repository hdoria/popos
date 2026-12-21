// The actual profile row and both avatar components, driven by the opening
// and picture events consumed by the renderer. Only the RPC transport is simulated.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CoreEvent, Method } from '../src/shared/rpc'
import { L } from '../src/shared/lang'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
})

const PIC = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
const SERVED: Method[] = ['myAccess', 'peopleAndRoles', 'setMyTheme', 'setMyName', 'setMyPicture']
const ana = { id: 'ana', name: 'Ana Lima', role: 'member', about: '' }
const bia = { id: 'bia', name: 'Bia Souza', role: 'owner', about: '' }
const ACCESS = { id: ana.id, role: ana.role, roles: [], permissions: ['post'] }
// Caio appears in the roles list but the opening did not include him in this reader's roster.
const VIEW = { people: [ana, bia, { id: 'caio', name: 'Caio Prado', role: 'member' }], roles: [], members: [] }
const setMyPicture = vi.fn(async (_params: unknown) => undefined)
let emit: (e: CoreEvent) => void
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: async (method: string, params: unknown) => {
    if (method === 'snapshot') return {
      you: ana.id, people: [ana, { ...bia, picture: PIC }], settings: { language: 'pt', theme: 'system' },
      messages: [], agents: [], conversations: [], memories: [], connectors: [], artifacts: [],
      approvals: [], browsers: [], computers: [], routines: [], skills: [], postgres: { methods: SERVED }
    }
    if (method === 'myAccess') return ACCESS
    if (method === 'peopleAndRoles') return VIEW
    if (method === 'setMyPicture') return setMyPicture(params)
    throw new Error(`Unexpected RPC: ${method}`)
  }
}))

const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { PersonFace } = await import('../src/renderer/src/components/leve/team/bits')
const { PersonAvatar } = await import('../src/renderer/src/components/PersonPicture')
const { setServed } = await import('../src/renderer/src/served')
const store = await import('../src/renderer/src/store')
let root: ReturnType<typeof createRoot>

const profile = () => [...document.querySelectorAll('.card')].find(card => card.querySelector('h2')?.textContent === L('ui.people.you2'))!
const buttons = () => [...profile().querySelectorAll('.me-photo button')].map(b => b.textContent)
const draw = () => act(async () => root.render(<PeopleRolesPage />))
const pictureChanged = (id: string, picture: string | null) => act(async () => emit({ type: 'person_picture', id, picture }))

beforeEach(async () => {
  setMyPicture.mockClear()
  await store.start()
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('offers to pick my picture while the server answers setMyPicture, with nothing to take off yet', async () => {
  await draw()
  expect(profile().textContent).toContain(L('ui.people.yourPicture'))
  expect(buttons()).toEqual([L('ui.people.pickAPicture')])
  expect(profile().querySelector('input[type="file"]')?.getAttribute('accept')).toBe('image/png,image/jpeg,image/webp')
})

it('shows my picture, and taking it off sends no picture', async () => {
  await draw()
  await pictureChanged(ana.id, PIC)
  expect(profile().querySelector('.me-photo img.avatar__photo')?.getAttribute('src')).toBe(PIC)
  expect(buttons()).toEqual([L('ui.people.change'), L('ui.people.remove2')])
  await act(async () => profile().querySelectorAll<HTMLButtonElement>('.me-photo button')[1]!.click())
  expect(setMyPicture).toHaveBeenCalledExactlyOnceWith({})
  await pictureChanged(ana.id, null)
  expect(profile().querySelector('.me-photo .avatar--me')?.textContent).toBe('AL')
})

it('leaves the picture out where the server does not answer setMyPicture, and keeps the name form', async () => {
  setServed({ postgres: { methods: SERVED.filter(m => m !== 'setMyPicture') } })
  await draw()
  expect(profile().querySelector('.me-photo')).toBeNull()
  expect(profile().querySelectorAll('input').length).toBe(2)
})

it('shows a picture in the people list only as the people this page was told of carry it', async () => {
  await draw()
  const face = (name: string) => document.querySelector(`[data-person="${name}"] .avatar--me`)!
  expect(face('Bia Souza').querySelector('img.avatar__photo')?.getAttribute('src')).toBe(PIC)
  expect(face('Ana Lima').textContent).toBe('AL')
  expect(face('Caio Prado').textContent).toBe('CP')
  expect(face('Ana Lima').querySelector('img')).toBeNull()
  expect(face('Caio Prado').querySelector('img')).toBeNull()
})

it('shows the picture in place of the initials in Leve and Completo until its removal', async () => {
  await act(async () => root.render(<>
    <PersonFace id="bia" />
    <PersonFace id="ana" name="Ana Lima" />
    <PersonAvatar id="bia" initials="BS" />
    <PersonAvatar id="ana" initials="AL" />
  </>))
  for (const [face, photo] of [['.lvt-face', 'img.lvt-face__photo'], ['.avatar--me', 'img.avatar__photo']] as const) {
    const [withPhoto, without] = document.querySelectorAll(face)
    expect(withPhoto!.querySelector(photo)?.getAttribute('src')).toBe(PIC)
    expect(withPhoto!.textContent).toBe('')
    expect(without!.textContent).toBe('AL')
  }
  await pictureChanged(bia.id, null)
  expect(document.querySelector('img')).toBeNull()
  for (const face of ['.lvt-face', '.avatar--me']) {
    expect([...document.querySelectorAll(face)].map(el => el.textContent)).toEqual(['BS', 'AL'])
  }
})
