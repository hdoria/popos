// My own picture on PostgreSQL's people page: the profile's picture row (MyPictureRow, the same as the SQLite core's
// people page), shown only while the server answers setMyPicture, taking it off with setMyPicture and nothing else;
// and the people list showing a picture only for whom this page was already told of, with it (the 'people' the
// server sent this reader). Made-up people.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

const PIC = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
type P = { id: string; name: string; role: string; about: string; picture?: string }
let state: { you: string; people: P[]; settings: Record<string, unknown>; invitesRev: number }
const setMyPicture = vi.fn(async (_picture?: string) => undefined)
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: unknown) => unknown) => select(state),
  youPerson: (s: typeof state) => s.people.find((p) => p.id === s.you),
  setMyName: vi.fn(),
  setMyPicture: (picture?: string) => setMyPicture(picture),
  updateSettings: vi.fn(),
  setMyTheme: vi.fn(),
  initials: (name: string) => name.slice(0, 1),
  inviteLink: () => '',
  openDialog: vi.fn(),
  roleLabel: (r: string) => r,
  toast: vi.fn()
}))
// What the server says of the reader's access and the people: Bia and Caio; only Bia is in the store's people.
const ACCESS = { id: 'ana', role: 'member', roles: [], permissions: ['post'] }
const VIEW = {
  people: [
    { id: 'ana', name: 'Ana Lima', role: 'member' },
    { id: 'bia', name: 'Bia Souza', role: 'owner' },
    { id: 'caio', name: 'Caio Prado', role: 'member' }
  ],
  roles: [],
  members: []
}
vi.mock('../src/renderer/src/rpc', () => ({ call: async (m: string) => (m === 'myAccess' ? ACCESS : m === 'peopleAndRoles' ? VIEW : new Promise(() => undefined)) }))
vi.mock('../src/renderer/src/picture-file', () => ({ squarePicture: vi.fn() }))
vi.mock('../src/renderer/src/brand', () => ({ productName: () => 'Produto' }))
vi.mock('../src/renderer/src/components/Dialogs', () => ({ confirmDialog: vi.fn() }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: (e: unknown) => (e instanceof Error ? e.message : String(e)) }))
vi.mock('../src/renderer/src/components/InviteFlow', () => ({ inviteDates: () => '' }))
vi.mock('../src/renderer/src/components/Modal', () => ({ Modal: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock('../src/renderer/src/components/ui', () => ({
  Icon: () => null,
  MeAvatar: ({ initials, picture }: { initials: string; picture?: string }) => <i data-face={initials} data-picture={picture ?? ''} />
}))
vi.mock('../src/renderer/src/components/Pages', () => ({
  Page: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  Card: ({ title, children }: { title: string; children: ReactNode }) => <section data-card={title}>{children}</section>,
  Field: ({ label, children }: { label: string; children: ReactNode }) => <label data-field={label}>{children}</label>
}))
const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { setServed } = await import('../src/renderer/src/served')
const { L } = await import('../src/shared/lang')
let root: ReturnType<typeof createRoot>

const profile = (): Element => document.querySelector(`[data-card="${L('ui.people.you2')}"]`) as unknown as Element
const buttons = (): string[] => [...(profile()?.querySelectorAll('.me-photo button') ?? [])].map((b) => b.textContent ?? '')
const draw = async (served: string[]): Promise<void> => {
  setServed({ postgres: { methods: served } } as never)
  await act(async () => root.render(<PeopleRolesPage />))
}
const SERVED = ['myAccess', 'peopleAndRoles', 'setMyTheme', 'setMyName', 'setMyPicture']

beforeEach(() => {
  setMyPicture.mockClear()
  state = {
    you: 'ana',
    people: [
      { id: 'ana', name: 'Ana Lima', role: 'member', about: '' },
      { id: 'bia', name: 'Bia Souza', role: 'owner', about: '', picture: PIC }
    ],
    settings: {},
    invitesRev: 0
  }
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('offers to pick my picture while the server answers setMyPicture, with nothing to take off yet', async () => {
  await draw(SERVED)
  expect(profile().textContent).toContain(L('ui.people.yourPicture'))
  expect(buttons()).toEqual([L('ui.people.pickAPicture')])
  expect(profile().querySelector('input[type="file"]')?.getAttribute('accept')).toBe('image/png,image/jpeg,image/webp')
})

it('shows my picture, and taking it off sends no picture', async () => {
  state.people[0]!.picture = PIC
  await draw(SERVED)
  expect(profile().querySelector('.me-photo [data-picture]')?.getAttribute('data-picture')).toBe(PIC)
  expect(buttons()).toEqual([L('ui.people.change'), L('ui.people.remove2')])
  await act(async () => (profile().querySelectorAll('.me-photo button')[1] as unknown as HTMLButtonElement).click())
  expect(setMyPicture).toHaveBeenCalledWith(undefined)
})

it('leaves the picture out where the server does not answer setMyPicture, and keeps the name form', async () => {
  await draw(SERVED.filter((m) => m !== 'setMyPicture'))
  expect(profile().querySelector('.me-photo')).toBeNull()
  expect(profile().querySelectorAll('input').length).toBe(2)
})

it('shows a picture in the people list only as the people this page was told of carry it', async () => {
  await draw(SERVED)
  const face = (name: string): string | null | undefined => document.querySelector(`[data-person="${name}"] [data-picture]`)?.getAttribute('data-picture')
  expect(face('Bia Souza')).toBe(PIC)
  expect(face('Ana Lima')).toBe('')
  expect(face('Caio Prado')).toBe('') // not among the people this page holds: initials only
})
