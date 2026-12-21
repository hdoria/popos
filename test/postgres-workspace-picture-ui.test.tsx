// The people page and store use the real permission checks and events. Simulate the wire and the canvas resize.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { L } from '../src/shared/lang'
import type { CoreEvent, Method } from '../src/shared/rpc'
import type { Person } from '../src/shared/types'

const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(window, { tucano: { onNavigate() {}, viewing() {} } })
Object.assign(globalThis, {
  window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true,
  localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
})

const pic = 'data:image/webp;base64,UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA=='
const methods: Method[] = ['myAccess', 'peopleAndRoles', 'setMyTheme', 'setWorkspacePicture']
const owner: Person = { id: 'a', name: 'Ana', role: 'owner', about: '' }
let me = owner
let emit: (event: CoreEvent) => void
const write = vi.fn(async (_method: string, _params: unknown) => undefined)
const resize = vi.fn(async (_file: File): Promise<string> => pic)
vi.mock('../src/renderer/src/picture-file', () => ({ squarePicture: (file: File) => resize(file) }))
vi.mock('../src/renderer/src/rpc', () => ({
  connect: async (apply: typeof emit) => void (emit = apply),
  disconnect() {},
  call: async (method: string, params: unknown) => {
    if (method === 'snapshot') return {
      you: me.id, people: [me], postgres: { methods }, settings: { ...settings, workspacePicture: pic },
      messages: [], agents: [], conversations: [], memories: [], connectors: [], artifacts: [],
      approvals: [], browsers: [], computers: [], routines: [], skills: []
    }
    if (method === 'myAccess') return { ...me, roles: [], permissions: me.role === 'member' ? ['manage_members'] : [] }
    if (method === 'peopleAndRoles') return { people: [me], roles: [], members: [] }
    return write(method, params)
  }
}))
const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { ServerPictureRow } = await import('../src/renderer/src/components/Pages')
const { setServed } = await import('../src/renderer/src/served')
const store = await import('../src/renderer/src/store')
const settings = { ...store.getState().settings, workspaceLabel: 'Ateliê' }
let root: ReturnType<typeof createRoot>
beforeEach(async () => {
  me = owner
  await store.start()
  write.mockClear()
  resize.mockClear()
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})
const draw = () => act(async () => root.render(<PeopleRolesPage />))
const row = () => document.querySelector('.server-picture')
const mark = () => row()!.querySelector('.server-picture__mark')!
const remove = () => act(async () => row()!.querySelector<HTMLButtonElement>('button.btn--ghost')!.click())
const changed = (picture: string | null) => act(async () => emit({ type: 'workspace_picture', picture }))
const changeRole = (role: Person['role']) => act(async () => {
  me = { ...me, role }
  emit({ type: 'people', people: [me] })
})
const pick = () => act(async () => {
  const input = row()!.querySelector<HTMLInputElement>('input[type=file]')!
  Object.defineProperty(input, 'files', { configurable: true, value: [new File(['example'], 'example.png', { type: 'image/png' })] })
  input.dispatchEvent(new window.Event('change', { bubbles: true }))
})

it('shows the audience to an owner and leaves the shared image alone on a personal theme change', async () => {
  await draw()
  expect(row()?.textContent).toContain(L('ui.pages.workspacePictureAudience'))
  expect(mark().querySelector('img')?.getAttribute('src')).toBe(pic)
  await act(async () => emit({ type: 'settings', settings: { ...settings, theme: 'dark' } }))
  expect(mark().querySelector('img')?.getAttribute('src')).toBe(pic)
  await remove()
  expect(write).toHaveBeenCalledExactlyOnceWith('setWorkspacePicture', {})
  expect(mark().querySelector('img')).not.toBeNull()
  await changed(null)
  expect(mark().textContent).toBe('A')
  expect(row()?.textContent).toContain(L('ui.pages.pickAPicture'))
})

it('lets an admin send the resized file and waits for the installation event', async () => {
  await changeRole('admin')
  await changed(null)
  await draw()
  expect(row()?.querySelector('input')?.getAttribute('accept')).toBe('image/png,image/jpeg,image/webp')
  await pick()
  expect(resize).toHaveBeenCalledOnce()
  expect(write).toHaveBeenCalledExactlyOnceWith('setWorkspacePicture', { picture: pic })
  expect(mark().textContent).toBe('A')
  await changed(pic)
  expect(mark().querySelector('img')?.getAttribute('src')).toBe(pic)
})

it('reports a refusal and keeps the last confirmed picture', async () => {
  await draw()
  write.mockRejectedValueOnce(new Error('Please try again'))
  await remove()
  expect(store.getState().toasts.at(-1)?.text).toContain('Please try again')
  expect(mark().querySelector('img')?.getAttribute('src')).toBe(pic)
})

it.each(['refresh', 'leave'])('saves a pending resize for the same admin after a page change: %s', async action => {
  await changeRole('admin')
  await draw()
  const original = row()
  let finish!: (picture: string) => void
  resize.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve }))
  await pick()
  if (action === 'refresh') await changeRole('admin')
  else await act(async () => root.render(null))
  expect(row()).not.toBe(original)
  await act(async () => finish(pic))
  expect(write).toHaveBeenCalledExactlyOnceWith('setWorkspacePicture', { picture: pic })
})

it('keeps a newer removal when a resize from the previous picker finishes last', async () => {
  await draw()
  let finish!: (picture: string) => void
  resize.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve }))
  await pick()
  await changeRole('owner')
  await remove()
  await act(async () => finish(pic))
  expect(write).toHaveBeenCalledExactlyOnceWith('setWorkspacePicture', {})
})

it('never carries a pending resize to another administrator', async () => {
  await draw()
  let finish!: (picture: string) => void
  resize.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve }))
  await pick()
  me = { ...owner, id: 'b', role: 'admin' }
  await act(async () => store.start())
  await act(async () => finish(pic))
  expect(write).not.toHaveBeenCalled()
})

it('removes the picker on demotion, even with manage_members, and discards a pending resize', async () => {
  await draw()
  let finish!: (picture: string) => void
  resize.mockReturnValueOnce(new Promise<string>(resolve => { finish = resolve }))
  await pick()
  await changeRole('member')
  expect(row()).toBeNull()
  await act(async () => finish(pic))
  expect(write).not.toHaveBeenCalled()
})

it('offers no workspace picker on an older server', async () => {
  setServed({ postgres: { methods: methods.filter(m => m !== 'setWorkspacePicture') } })
  await draw()
  expect(row()).toBeNull()
})

it('keeps the local settings patch and the local visibility hint', async () => {
  setServed({})
  await act(async () => root.render(<ServerPictureRow />))
  expect(row()?.textContent).toContain(L('ui.pages.showsAtTheTopOfEveryones'))
  await remove()
  expect(write).toHaveBeenCalledExactlyOnceWith('updateSettings', { patch: { workspacePicture: null } })
})
