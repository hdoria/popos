// The page's side of sending a message again (src/core/postgres/message-receipts.ts): the composer's draft keeps the
// id of a send that got no word back, so pressing send again on the same thing asks for the same send; a send that
// went, or other content, gets a new id, even with the same words. Nothing asks again by itself. The drafts, and the
// id of a send still waiting, belong to the account that typed them, also across the page's reload. And the store
// passes the id to the server, one of its own per call when the caller gives none.
import { parseHTML } from 'linkedom'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { State } from '../src/renderer/src/store'

const { window, document } = parseHTML('<!doctype html><html><body></body></html>')
const memory = (): Storage => {
  const m = new Map<string, string>()
  return { get length() { return m.size }, clear: () => m.clear(), getItem: (k) => m.get(k) ?? null, key: (i) => [...m.keys()][i] ?? null, removeItem: (k) => void m.delete(k), setItem: (k, v) => void m.set(k, String(v)) }
}
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, sessionStorage: memory(), localStorage: memory() })
Object.assign(window, { tucano: {} })

const rpc = vi.hoisted(() => vi.fn())
vi.mock('../src/renderer/src/rpc', async (original) => ({ ...(await original<typeof import('../src/renderer/src/rpc')>()), call: rpc }))
let you = 'ana'
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return { ...real, getState: (): State => ({ ...real.getState(), you }) }
})
const { MessageDraft } = await import('../src/renderer/src/components/Attachments')
const drafts = await import('../src/renderer/src/composer-drafts')
const { sendMessage } = await import('../src/renderer/src/store')

const UUID = /^[0-9a-f-]{36}$/

describe('the composer draft asking again for a send', () => {
  // A server that took each send, answering as told: true (written, answer arrived) or false (no answer).
  const sends = (...answers: boolean[]) => {
    const ids: string[] = []
    const deliver = async (_text: string, _uploads: unknown, clientId: string): Promise<boolean> => (ids.push(clientId), answers.shift() ?? true)
    return { ids, deliver }
  }

  it('asks again with the same id after the answer was lost, and clears the field once it went', async () => {
    const draft = new MessageDraft()
    const { ids, deliver } = sends(false, true)
    draft.setText('Fechamos amanhã')
    expect(await draft.send(deliver)).toBe(false)
    expect(draft.read().text).toBe('Fechamos amanhã')
    expect(await draft.send(deliver)).toBe(true)
    expect(ids[0]).toMatch(UUID)
    expect(ids[1]).toBe(ids[0])
    expect(draft.read().text).toBe('')
  })

  it('gives a new send of the same words a new id once the first one went', async () => {
    const draft = new MessageDraft()
    const { ids, deliver } = sends(true, true)
    draft.setText('ok')
    await draft.send(deliver)
    draft.setText('ok')
    await draft.send(deliver)
    expect(ids).toHaveLength(2)
    expect(ids[1]).not.toBe(ids[0])
  })

  it('makes a distinct attempt when the person changes whether the agent receives the file', async () => {
    const draft = new MessageDraft()
    const { ids, deliver } = sends(false, false, false, true)
    draft.setText('imagem')
    draft.setItems([{ name: 'a.png', mime: 'image/png', data: 'AAAA', url: 'blob:a' }])
    await draft.send(deliver)
    await draft.send(deliver, true)
    await draft.send(deliver, true)
    await draft.send(deliver, false)
    expect(ids[1]).not.toBe(ids[0])
    expect(ids[2]).toBe(ids[1])
    expect(ids[3]).not.toBe(ids[2])
  })

  it('gives other content a new id: the text edited, or an attachment added or taken out', async () => {
    const draft = new MessageDraft()
    const { ids, deliver } = sends(false, false, false, false)
    const picture = { name: 'a.png', mime: 'image/png', data: 'AAAA', url: 'blob:a' }
    draft.setText('relatório')
    await draft.send(deliver)
    draft.setText('relatório final')
    await draft.send(deliver)
    draft.setItems([picture])
    await draft.send(deliver)
    await draft.send(deliver) // the same text and the same picture: the same send
    expect(new Set(ids.slice(0, 3)).size).toBe(3)
    expect(ids[3]).toBe(ids[2])
  })

  it('never sends by itself: one press, one call, whatever the answer', async () => {
    const draft = new MessageDraft()
    const { ids, deliver } = sends(false)
    draft.setText('sem resposta')
    await draft.send(deliver)
    await new Promise((r) => setTimeout(r, 20))
    expect(ids).toHaveLength(1)
  })

  it('recognizes reattached bytes after a reload without storing the file, even without a caption', async () => {
    const picture = { name: 'receipt.png', mime: 'image/png', data: 'cGljdHVyZQ==', url: 'blob:first' }
    const draft = new MessageDraft()
    const { ids, deliver } = sends(false, false, true)
    draft.setItems([picture])
    await draft.send(deliver)
    const kept = draft.kept()
    expect(JSON.stringify(kept)).not.toContain(picture.data)
    expect(JSON.stringify(kept)).not.toContain(picture.name)
    const next = new MessageDraft()
    next.restore(kept)
    expect(next.read().items).toEqual([])
    next.setItems([{ ...picture, url: 'blob:second' }])
    await next.send(deliver)
    expect(ids[1]).toBe(ids[0])
    next.setItems([{ ...picture, data: 'b3RoZXI=' }])
    await next.send(deliver)
    expect(ids[2]).not.toBe(ids[1])
  })

  it('keeps the waiting send id for the reload only while the text is what was sent, and without attachments', async () => {
    const draft = new MessageDraft()
    const { ids, deliver } = sends(false, true)
    draft.setText('antes de recarregar')
    await draft.send(deliver)
    expect(draft.kept()).toEqual({ text: 'antes de recarregar', clientId: ids[0] })
    const after = new MessageDraft()
    after.restore(draft.kept())
    await after.send(deliver)
    expect(ids[1]).toBe(ids[0])
    draft.setText('mudou')
    expect(draft.kept()).toEqual({ text: 'mudou' })
  })
})

describe('the drafts of each account', () => {
  beforeEach(() => {
    sessionStorage.clear()
    you = 'ana'
  })

  it('never shows one account what another typed, nor reuses its waiting send', async () => {
    drafts.setComposerDraft('general', 'rascunho da Ana')
    const ids: string[] = []
    await drafts.draftFor('general').send(async (_t, _u, id) => (ids.push(id), false))
    you = 'bia'
    expect(drafts.composerDraft('general')).toBe('')
    drafts.setComposerDraft('general', 'rascunho da Ana')
    await drafts.draftFor('general').send(async (_t, _u, id) => (ids.push(id), false))
    expect(ids[1]).not.toBe(ids[0])
    you = 'ana'
    expect(drafts.composerDraft('general')).toBe('rascunho da Ana')
  })

  it('brings back after a reload only the same account drafts, with the id of the send that got no answer', async () => {
    you = 'carla'
    drafts.setComposerDraft('room', 'enviado sem resposta')
    const ids: string[] = []
    await drafts.draftFor('room').send(async (_t, _u, id) => (ids.push(id), false))
    drafts.keepForReload()
    const kept = JSON.parse(sessionStorage.getItem('tucano-drafts')!)
    expect(kept.drafts).toEqual({ room: { text: 'enviado sem resposta', clientId: ids[0] } })
    expect(JSON.stringify(kept)).not.toContain('rascunho da Ana')

    // A fresh page, signed in as someone else: nothing comes back, and the kept drafts are gone.
    vi.resetModules()
    you = 'dani'
    const other = await import('../src/renderer/src/composer-drafts')
    expect(other.composerDraft('room')).toBe('')
    expect(sessionStorage.getItem('tucano-drafts')).toBeNull()

    // The same account after a reload: the text, and pressing send asks for the same send.
    sessionStorage.setItem('tucano-drafts', JSON.stringify(kept))
    vi.resetModules()
    you = 'carla'
    const same = await import('../src/renderer/src/composer-drafts')
    expect(same.composerDraft('room')).toBe('enviado sem resposta')
    await same.draftFor('room').send(async (_t, _u, id) => (ids.push(id), true))
    expect(ids[1]).toBe(ids[0])
  })

  it('leaves nothing in the tab once this device is signed out, and keeps again after they sign in', async () => {
    you = 'fabio'
    vi.resetModules()
    const out = await import('../src/renderer/src/composer-drafts')
    out.setComposerDraft('room', 'antes de sair')
    out.keepForReload()
    out.forgetComposerDrafts()
    expect(out.composerDraft('room')).toBe('')
    expect(sessionStorage.getItem('tucano-drafts')).toBeNull()
    // Typed before the page went.
    out.setComposerDraft('room', 'depois de sair')
    out.keepForReload()
    expect(sessionStorage.getItem('tucano-drafts')).toBeNull()

    // Another page of the same tab.
    vi.resetModules()
    const back = await import('../src/renderer/src/composer-drafts')
    expect(back.composerDraft('room')).toBe('')
    back.setComposerDraft('room', 'de volta')
    back.keepForReload()
    vi.resetModules()
    const next = await import('../src/renderer/src/composer-drafts')
    expect(next.composerDraft('room')).toBe('de volta')
  })

  // The server refuses the same id without the leave the first send carried, and the draft would keep asking with it.
  it('after a reload, gives a new id to a send that no longer carries the leave to read personal documents', async () => {
    you = 'elisa'
    drafts.setComposerDraft('dm', 'resuma as minhas notas')
    const ids: string[] = []
    const deliver = async (_text: string, _uploads: unknown, id: string): Promise<boolean> => {
      ids.push(id)
      return false
    }
    await drafts.draftFor('dm').send(deliver, false, true)
    drafts.keepForReload()
    vi.resetModules()
    const page = await import('../src/renderer/src/composer-drafts')
    expect(page.composerDraft('dm')).toBe('resuma as minhas notas')
    await page.draftFor('dm').send(deliver)
    await page.draftFor('dm').send(deliver)
    expect(ids[1]).not.toBe(ids[0])
    expect(ids[2]).toBe(ids[1])
  })
})

describe('the store sending a message', () => {
  beforeEach(() => rpc.mockReset().mockResolvedValue(undefined))

  it('passes the id it is given, and one of its own per call otherwise', async () => {
    expect(await sendMessage('c1', 'oi', [], undefined, [], undefined, undefined, 'page-id-1')).toBe(true)
    await sendMessage('c1', 'oi')
    await sendMessage('c1', 'oi')
    const [given, first, second] = rpc.mock.calls.map((c) => c[1] as { clientId: string })
    expect(given).toEqual({ conversationId: 'c1', text: 'oi', clientId: 'page-id-1' })
    expect(first!.clientId).toMatch(UUID)
    expect(second!.clientId).not.toBe(first!.clientId)
  })

  it('asks once when the answer is lost: the failure is told, not retried', async () => {
    rpc.mockRejectedValueOnce(new Error('no confirmation'))
    expect(await sendMessage('c1', 'oi', [], undefined, [], undefined, undefined, 'page-id-2')).toBe(false)
    expect(rpc).toHaveBeenCalledTimes(1)
  })
})
