// Pick a folder using the actual picker and confirmation dialog. No real conversation or database.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { setServed } from '../src/renderer/src/served'
import type { State } from '../src/renderer/src/store'
import { noAccess, type DocFolder, type DocsTree } from '../src/shared/docs'
import { L } from '../src/shared/lang'
import type { Artifact } from '../src/shared/types'

const { document, window } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })
Object.assign(window, { tucano: {}, __TUCANO_WEB__: true })
let state: State
const { docs, links, save, toast, navigate } = vi.hoisted(() => ({ docs: vi.fn(), links: vi.fn(), save: vi.fn(), toast: vi.fn(), navigate: vi.fn() }))
vi.mock('../src/renderer/src/rpc', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/rpc')>()),
  call: (method: 'docs' | 'docByArtifact' | 'docSaveArtifact', params: unknown) => ({ docs, docByArtifact: links, docSaveArtifact: save })[method](params)
}))
vi.mock('../src/renderer/src/store', async (original) => ({
  ...(await original<typeof import('../src/renderer/src/store')>()), toast, navigate, useStore: <T,>(select: (s: State) => T): T => select(state)
}))
const { createRoot } = await import('react-dom/client')
const { SaveToDocs } = await import('../src/renderer/src/components/docs/SaveToDocs')
const { Dialogs } = await import('../src/renderer/src/components/Dialogs')
const { getState } = await import('../src/renderer/src/store')
const file: Artifact = { id: 'file', name: 'notes.txt', title: 'notes.txt', kind: 'text', conversationId: 'chat', messageId: 'message', agentId: '', source: 'anexo', size: 10, createdAt: 1 }
const team: DocFolder = { id: 'team', name: 'Project', parentId: null, privateTo: null, rule: '', access: noAccess(), needsApproval: false, createdAt: 1, createdBy: 'person:one', audience: 'first' }
const mine: DocFolder = { ...team, id: 'mine', name: 'Personal', privateTo: 'one', audience: undefined }
const tree: DocsTree = { folders: [team, mine], docs: [], can: { team: 'edit', mine: 'edit' }, dates: [], forAll: [] }
const kept = { file: { docId: 'existing', folderId: mine.id } }
const host = document.getElementById('root')!
let root: Root
let revision = 0
const render = async (artifact = file) => {
  await act(async () => root.render(<><SaveToDocs artifact={artifact} /><Dialogs /></>))
}
const click = async (selector: string) => { await act(async () => document.querySelector<HTMLButtonElement>(selector)!.click()) }
const choose = async (shared: boolean) => {
  await click('button.btn--primary')
  if (shared) await click('.dc-pick:not(.is-on)')
  await click('.dc-picker .btn--primary')
}
const confirmation = '.modal__card:not(.dc-picker)'
const confirm = () => click(confirmation + ' .btn--primary')
const another = `button[aria-label="${L('ui.saveAttachment.another')}"]`

beforeEach(() => {
  setServed({ postgres: { methods: ['docs', 'docSaveArtifact', 'docByArtifact'] } })
  state = { ...getState(), you: 'one', docsRev: ++revision, conversations: [{ kind: 'channel', name: 'General', id: file.conversationId, members: [] }], artifacts: [file] }
  root = createRoot(host)
  docs.mockReset().mockResolvedValue(tree)
  links.mockReset().mockResolvedValue({})
  save.mockReset().mockResolvedValue({ id: 'existing', folderId: mine.id })
  toast.mockClear()
  navigate.mockClear()
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('names the attachment and destination and warns that the copy remains readable before saving', async () => {
  await render()
  await choose(true)
  const dialog = host.querySelector(confirmation)!
  expect(dialog.textContent).toContain(L('ui.saveAttachment.confirm', { name: file.name, folder: team.name }))
  expect(dialog.textContent).toContain(L('ui.saveAttachment.copy'))
  expect(dialog.textContent).toContain(L('ui.saveAttachment.team'))
  expect(document.querySelector('.dc-picker')?.closest('[hidden]')).toBeTruthy()
  expect(save).not.toHaveBeenCalled()
  await click(confirmation + ' .btn--ghost')
  expect(save).not.toHaveBeenCalled()
  expect(toast).not.toHaveBeenCalled()

  await choose(true)
  await confirm()
  expect(save.mock.calls).toEqual([[{ artifactId: file.id, folderId: team.id, consent: true, audience: team.audience }]])
  expect(toast).toHaveBeenCalledWith(L('ui.docs.saveToDocs.keptInWhere', { where: mine.name }), expect.anything())
  toast.mock.calls[0]![1].run()
  expect(navigate).toHaveBeenCalledWith({ kind: 'documents', folder: mine.id, doc: 'existing' })
})

it('also asks before a personal copy and reports a refusal without claiming success', async () => {
  save.mockRejectedValueOnce(new Error('Unavailable'))
  await render()
  await choose(false)
  expect(host.querySelector(confirmation)?.textContent).toContain(mine.name)
  expect(host.querySelector(confirmation)?.textContent).toContain(L('ui.docs.docAccess.onlyYouCanSeeThisFolder'))
  expect(host.querySelector(confirmation)?.textContent).not.toContain(L('ui.saveAttachment.team'))
  expect(save).not.toHaveBeenCalled()
  await confirm()
  expect(save).toHaveBeenCalledWith({ artifactId: file.id, folderId: mine.id, consent: true, audience: undefined })
  expect(document.querySelector('.dc-picker')?.textContent).toContain('Unavailable')
  expect(toast).not.toHaveBeenCalled()
})

it('keeps Open available and allows a separate, confirmed copy only in another folder', async () => {
  links.mockResolvedValue(kept)
  save.mockResolvedValue({ id: 'other', folderId: team.id })
  await render()
  expect(host.textContent).toContain(L('ui.docs.saveToDocs.openInDocuments'))
  await click(another)
  await click('.dc-pick:last-child') // personal, where this copy already is
  expect(document.querySelector('.dc-pick.is-on')?.textContent).toContain(L('ui.docs.docUi.isHere'))
  expect(document.querySelector<HTMLButtonElement>('.dc-picker .btn--primary')?.disabled).toBe(true)
  await click('.dc-pick:first-child')
  await click('.dc-picker .btn--primary')
  expect(host.querySelector(confirmation)?.textContent).toContain(team.name)
  expect(save).not.toHaveBeenCalled()
  await confirm()
  expect(save.mock.calls).toEqual([[{ artifactId: file.id, folderId: team.id, consent: true, audience: team.audience }]])
  expect(toast).toHaveBeenCalledWith(L('ui.docs.saveToDocs.keptInWhere', { where: team.name }), expect.anything())
})

it('names visible people and agents from the inherited grant, without describing them as the only readers', async () => {
  state.people = [{ id: 'one', name: 'Sam', role: 'owner', about: '' }, { id: 'two', name: 'Alex', role: 'member', about: '' }]
  state.agents = [{ id: 'bot', name: 'Orion' } as State['agents'][number]]
  const parent = { ...team, access: { ...noAccess(), people: { two: 'view' }, agents: { bot: 'read', unseen: 'read' } } }
  const child = { ...team, id: 'child', name: 'Notes', parentId: team.id, access: null }
  docs.mockResolvedValue({ ...tree, folders: [parent, child, mine], can: { ...tree.can, child: 'edit' } })
  await render()
  await click('button.btn--primary')
  await click('.dc-pick:nth-child(2)') // the child under Project
  await click('.dc-picker .btn--primary')
  const text = host.querySelector(confirmation)?.textContent
  expect(text).toContain('Project › Notes')
  expect(text).toContain(L('ui.saveAttachment.readers', { names: 'Alex' }))
  expect(text).toContain(L('ui.saveAttachment.agents', { names: 'Orion' }))
  expect(text).not.toContain('unseen')
  expect(text).toContain(L('ui.docs.docFolder.comesFromTheFolderAbove'))
  expect(text).toContain(L('ui.saveAttachment.team'))
  await click(confirmation + ' .btn--ghost')
})

it('describes team and agent grants when the whole team and all agents have access', async () => {
  docs.mockResolvedValue({ ...tree, folders: [{ ...team, access: { ...noAccess(), everyone: 'edit', allAgents: 'read' } }, mine] })
  await render()
  await choose(true)
  const text = host.querySelector(confirmation)?.textContent
  expect(text).toContain(L('shared.docAccess.wholeTeamSeesAndEdits'))
  expect(text).toContain(L('shared.docAccess.everyAgentReads'))
  await click(confirmation + ' .btn--ghost')
})

it('does not infer restricted access when a parent grant is hidden', async () => {
  docs.mockResolvedValue({ ...tree, folders: [{ ...team, access: null }, mine] })
  await render()
  await choose(true)
  const text = host.querySelector(confirmation)?.textContent
  expect(text).toContain(L('ui.saveAttachment.copy'))
  expect(text).toContain(L('ui.saveAttachment.team'))
  expect(text).not.toContain(L('shared.docAccess.onlyTheAdminsSeeThis'))
  expect(text).not.toContain(L('ui.docs.docAccess.onlyYouCanSeeThisFolder'))
  await click(confirmation + ' .btn--ghost')
})

it('never silently substitutes a new audience while the confirmation is open', async () => {
  await render()
  await choose(true)
  docs.mockResolvedValue({ ...tree, folders: [{ ...team, audience: 'second' }, mine] })
  state.docsRev = ++revision
  await render()
  await confirm()
  expect(save).toHaveBeenCalledWith({ artifactId: file.id, folderId: team.id, consent: true, audience: 'first' })
})

it('refuses a shared folder without its audience', async () => {
  docs.mockResolvedValue({ ...tree, folders: [{ ...team, audience: undefined }, mine] })
  await render()
  await choose(true)
  expect(document.querySelector('.note--error')).toBeTruthy()
  expect(save).not.toHaveBeenCalled()
  expect(host.querySelector(confirmation)).toBeNull()
})

it('hides saved links during a refresh, after an error and on losing access to the chat', async () => {
  links.mockResolvedValue(kept)
  await render()
  await click('button')
  expect(navigate).toHaveBeenCalledWith({ kind: 'documents', folder: mine.id, doc: 'existing' })
  let fail!: (e: Error) => void
  links.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
  state.docsRev = ++revision
  await render()
  expect(host.querySelector('.dc-saved')).toBeNull()
  await act(async () => fail(new Error('Unavailable')))
  expect(host.querySelector('.dc-saved')).toBeNull()
  state.docsRev = ++revision
  await render()
  expect(host.querySelector('.dc-saved')).toBeTruthy()
  state.conversations = []
  await render()
  expect(host.textContent).toBe('')
})

it('hides unsupported files, agent files and the action on older PostgreSQL servers', async () => {
  await render({ ...file, name: 'notes.zip', kind: 'file' })
  expect(host.textContent).toBe('')
  await render({ ...file, agentId: 'bot' })
  expect(host.textContent).toBe('')
  setServed({ postgres: { methods: ['docs'] } })
  await render()
  expect(host.textContent).toBe('')
  expect(links).not.toHaveBeenCalled()
  expect(save).not.toHaveBeenCalled()
})

it('preserves the SQLite action and payload for an agent file', async () => {
  setServed({})
  await render({ ...file, agentId: 'bot' })
  await choose(true)
  expect(host.querySelector(confirmation)).toBeNull()
  expect(save.mock.calls).toEqual([[{ artifactId: file.id, folderId: team.id }]])
  links.mockResolvedValue(kept)
  state.docsRev = ++revision
  await render({ ...file, agentId: 'bot' })
  expect(host.querySelector('.dc-saved')).toBeTruthy()
  expect(host.querySelector(another)).toBeNull()
})

it('ignores an old link that arrives after the server has revoked access', async () => {
  let finish!: (result: typeof kept) => void
  links.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
  await render()
  state.docsRev = ++revision
  await render()
  await act(async () => finish(kept))
  expect(host.querySelector('.dc-saved')).toBeNull()
  expect(host.textContent).not.toContain(L('ui.docs.saveToDocs.openInDocuments'))
})
