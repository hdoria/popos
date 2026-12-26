// The composer's leave for the DM's agent to read the text of the person's personal Documents for one request, on
// PostgreSQL where Documentos is served: apart from sending the message's pictures and PDFs, off until ticked, taken
// back by any change to the request, and a send asked again keeps its id only with the same choice.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Conversation } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'
import { setServed } from '../src/renderer/src/served'
import { setAgentAccess } from '../src/renderer/src/postgres-agents'
import { draftFor } from '../src/renderer/src/composer-drafts'
import { L } from '../src/shared/lang'

const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true, matchMedia: () => ({ matches: false }) })
Object.assign(window, { tucano: {} })
Object.assign(globalThis, { ResizeObserver: class { observe(): void {} unobserve(): void {} disconnect(): void {} } })

let fake: State
const { sent, answer } = vi.hoisted(() => ({ sent: [] as unknown[][], answer: { ok: true } }))
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T => select(fake),
    getState: () => fake,
    voiceStatus: vi.fn(() => new Promise(() => {})),
    sendMessage: async (...args: unknown[]): Promise<boolean> => (sent.push(args), answer.ok)
  }
})
const { createRoot } = await import('react-dom/client')
const { Composer } = await import('../src/renderer/src/components/Conversation')
const base = (await vi.importActual<typeof import('../src/renderer/src/store')>('../src/renderer/src/store')).getState()

const lia = { id: 'a1', name: 'Lia', handle: 'lia', role: '', color: 'sky', instructions: '', modelId: '', effort: 'low', limit: 1, used: 0, grants: {}, memory: 'auto', computer: false, archived: false } as Agent
const leo = { ...lia, id: 'a2', name: 'Leo', handle: 'leo' } as Agent
const dm = { id: 'dm1', kind: 'dm', name: 'a1', members: ['a1'] } as unknown as Conversation
const dm2 = { id: 'dm2', kind: 'dm', name: 'a2', members: ['a2'] } as unknown as Conversation
const channel = { id: 'ch1', kind: 'channel', name: 'geral', members: ['a1'] } as unknown as Conversation
const picture = { name: 'foto.png', mime: 'image/png', data: 'iVBORw0KGgo=', url: 'blob:foto' }
const notes = { name: 'notas.txt', mime: '', data: 'eA==', url: '' }
const DOCS = { postgres: { methods: ['snapshot', 'sendMessage', 'docs'] } } as never

let root: Root
beforeEach(() => {
  fake = { ...base, ready: true, people: [{ id: 'ana', name: 'Ana', role: 'member', about: '' }], you: 'ana', agents: [lia, leo], conversations: [dm, dm2, channel], messages: {}, settings: {} } as unknown as State
  sent.length = 0
  answer.ok = true
  setServed(DOCS)
  setAgentAccess({ service: 'available', manage: false })
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  for (const id of ['dm1', 'dm2', 'ch1']) {
    draftFor(id).setItems([])
    draftFor(id).setText('')
    draftFor(id).forgetAttempt()
  }
  setServed({})
  setAgentAccess(undefined)
})

type Box = { checked: boolean; dispatchEvent: (e: unknown) => boolean }
const docsBox = (): Box | null => document.querySelector('.composer__bar input[name="sharePersonalDocs"]') as never
const filesBox = (): Box | null => document.querySelector('.composer__bar input[type="checkbox"]:not([name="sharePersonalDocs"])') as never
const hint = (): unknown => document.querySelector('[data-hint="personal-docs"]:not([hidden])')
// What the option is called, and what it says of itself outside its name, as a screen reader hears them.
const said = (): (string | undefined)[] => {
  const input = document.querySelector('input[name="sharePersonalDocs"]')
  const about = document.querySelector(`[id="${input?.getAttribute('aria-describedby')}"]`)
  return [input?.closest('label')?.textContent, about?.closest('label') ? undefined : about?.textContent]
}
const render = async (conversationId: string, members: Agent[]): Promise<void> => {
  await act(async () => root.render(<Composer conversationId={conversationId} members={members} placeholder="Mensagem" />))
}
const click = async (box: Box, on: boolean): Promise<void> => {
  await act(async () => {
    box.checked = on
    box.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
}
const write = async (id: string, text: string, items: unknown[] = []): Promise<void> => {
  await act(async () => {
    draftFor(id).setText(text)
    draftFor(id).setItems(items as never)
  })
}
const submit = async (id = 'dm1'): Promise<void> => {
  const field = document.querySelector('textarea')!
  const proto = window.HTMLTextAreaElement.prototype as unknown as { attachEvent?: () => void; detachEvent?: () => void }
  proto.attachEvent ??= () => {}
  proto.detachEvent ??= () => {}
  await act(async () => {
    field.dispatchEvent(new window.Event('focusin', { bubbles: true }))
  })
  const e = new window.Event('keydown', { bubbles: true, cancelable: true })
  Object.assign(e, { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, preventDefault: () => {} })
  await act(async () => {
    field.dispatchEvent(e)
    await expect.poll(() => draftFor(id).read().sending).toBe(false)
  })
}
// sendMessage(conversationId, text, images, threadId, files, mode, steerTo, clientId, shareFiles, sharePersonalDocs)
const clientIdOf = (n: number): unknown => sent[n]?.[7]
const filesOf = (n: number): unknown => sent[n]?.[8]
const docsOf = (n: number): unknown => sent[n]?.[9]

describe('letting a DM agent read my personal Documents for one request', () => {
  it('is offered in a DM with an active agent where Documentos is served, and starts off', async () => {
    await render('dm1', [lia])
    expect(docsBox()?.checked).toBe(false)
    expect(hint()).toBeNull()
    expect(document.querySelector('.composer__bar')?.textContent).toContain(L('ui.agentKnowledge.sharePersonal'))
  })

  it('is not offered in a channel, without Documentos, on SQLite, when agents don’t answer, or with an archived agent', async () => {
    await render('ch1', [lia])
    expect(docsBox()).toBeNull()
    await act(async () => root.unmount())

    setServed({ postgres: { methods: ['snapshot', 'sendMessage'] } } as never)
    root = createRoot(document.getElementById('root')!)
    await render('dm1', [lia])
    expect(docsBox()).toBeNull()
    await act(async () => root.unmount())

    setServed({})
    root = createRoot(document.getElementById('root')!)
    await render('dm1', [lia])
    expect(docsBox()).toBeNull()
    await act(async () => root.unmount())

    setServed(DOCS)
    setAgentAccess({ service: 'unavailable', manage: false })
    root = createRoot(document.getElementById('root')!)
    await render('dm1', [lia])
    expect(docsBox()).toBeNull()
    await act(async () => root.unmount())

    setAgentAccess({ service: 'available', manage: false })
    root = createRoot(document.getElementById('root')!)
    await render('dm1', [{ ...lia, archived: true }])
    expect(docsBox()).toBeNull()
  })

  it('goes only when ticked, says what leaves, and only for that message', async () => {
    await render('dm1', [lia])
    await write('dm1', 'o que diz meu contrato?')
    await submit()
    expect(sent).toHaveLength(1)
    expect(docsOf(0)).toBe(false)

    await write('dm1', 'e o aditivo?')
    await click(docsBox()!, true)
    expect(docsBox()?.checked).toBe(true)
    expect((hint() as { textContent: string }).textContent).toBe(L('ui.agentKnowledge.personalHint'))
    await submit()
    expect(sent).toHaveLength(2)
    expect(docsOf(1)).toBe(true)
    // Sent: the field emptied, and the leave went with it.
    expect(docsBox()?.checked).toBe(false)
    await write('dm1', 'e o aditivo?')
    expect(docsBox()?.checked).toBe(false)
  })

  it('is called by its own words, and says apart what leaves, before it is ticked too', async () => {
    await render('dm1', [lia])
    await write('dm1', 'o que diz meu contrato?')
    const words = [L('ui.agentKnowledge.sharePersonal'), L('ui.agentKnowledge.personalHint')]
    expect(said()).toStrictEqual(words)
    expect(hint()).toBeNull()
    await click(docsBox()!, true)
    expect(said()).toStrictEqual(words)
    expect(hint()).not.toBeNull()
  })

  it('is taken back when the text, the attachments or the place change', async () => {
    await render('dm1', [lia])
    await write('dm1', 'resuma')
    await click(docsBox()!, true)
    await act(async () => draftFor('dm1').setText('resuma o contrato'))
    expect(docsBox()?.checked).toBe(false)
    // Back to the same words: still a new request, still off.
    await act(async () => draftFor('dm1').setText('resuma'))
    expect(docsBox()?.checked).toBe(false)

    await click(docsBox()!, true)
    await act(async () => draftFor('dm1').setItems([notes] as never))
    expect(docsBox()?.checked).toBe(false)

    await click(docsBox()!, true)
    await write('dm2', 'resuma', [notes])
    await render('dm2', [leo])
    expect(docsBox()?.checked).toBe(false)
  })

  it('is its own choice, apart from sending pictures and PDFs', async () => {
    await render('dm1', [lia])
    await write('dm1', 'o que tem aqui?', [picture])
    await click(docsBox()!, true)
    expect(filesBox()?.checked).toBe(false)
    await submit()
    expect(filesOf(0)).toBe(false)
    expect(docsOf(0)).toBe(true)

    await write('dm1', 'e aqui?', [picture])
    await click(filesBox()!, true)
    expect(docsBox()?.checked).toBe(false)
    await submit()
    expect(filesOf(1)).toBe(true)
    expect(docsOf(1)).toBe(false)
  })

  it('keeps the id when the same request is asked again with the same choice, and never sends by itself', async () => {
    answer.ok = false
    await render('dm1', [lia])
    await write('dm1', 'procure nos meus documentos')
    await click(docsBox()!, true)
    await submit()
    expect(sent).toHaveLength(1)
    // It didn't go: the request and the leave stay as they were.
    expect(docsBox()?.checked).toBe(true)
    await submit()
    expect(sent).toHaveLength(2)
    expect(clientIdOf(1)).toBe(clientIdOf(0))
    expect(docsOf(1)).toBe(true)
  })

  it('takes a new id once the choice changes after an attempt, even back to the same', async () => {
    answer.ok = false
    await render('dm1', [lia])
    await write('dm1', 'procure nos meus documentos')
    await click(docsBox()!, true)
    await submit()
    await click(docsBox()!, false)
    // Changing the choice sends nothing.
    expect(sent).toHaveLength(1)
    await submit()
    expect(sent).toHaveLength(2)
    expect(docsOf(1)).toBe(false)
    expect(clientIdOf(1)).not.toBe(clientIdOf(0))

    await click(docsBox()!, true)
    await click(docsBox()!, false)
    await click(docsBox()!, true)
    expect(sent).toHaveLength(2)
    await submit()
    expect(docsOf(2)).toBe(true)
    expect(new Set([clientIdOf(0), clientIdOf(1), clientIdOf(2)]).size).toBe(3)
  })

  it('takes a new id when the choice is undone and made again with no send between', async () => {
    answer.ok = false
    await render('dm1', [lia])
    await write('dm1', 'procure nos meus documentos')
    await click(docsBox()!, true)
    await submit()
    await click(docsBox()!, false)
    await click(docsBox()!, true)
    await submit()
    expect(sent).toHaveLength(2)
    expect(docsOf(1)).toBe(true)
    expect(clientIdOf(1)).not.toBe(clientIdOf(0))
  })
})

describe('the draft remembers the choice with the attempt', () => {
  it('a kept attempt names whether it carried the leave', async () => {
    const { MessageDraft } = await import('../src/renderer/src/components/Attachments')
    const draft = new MessageDraft()
    draft.setText('oi')
    const ids: string[] = []
    const deliver = async (_t: string, _u: unknown, id: string): Promise<boolean> => (ids.push(id), false)
    await draft.send(deliver, false, true)
    expect(draft.kept()).toMatchObject({ text: 'oi', personalDocs: true })
    const again = new MessageDraft()
    again.restore(draft.kept())
    await again.send(deliver, false, true)
    expect(ids[1]).toBe(ids[0])
    await again.send(deliver, false, false)
    expect(ids[2]).not.toBe(ids[0])
    expect(again.kept().personalDocs).toBeUndefined()
  })
})
