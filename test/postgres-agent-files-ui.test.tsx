// The composer's choice to send a message's pictures and PDFs to an agent on PostgreSQL (src/shared/agent-files.ts):
// offered only where the message calls an agent that answers, once a picture or PDF is attached; off until the person
// ticks it, for that message and those agents alone. The server decides what goes; this checks only what the page offers and sends.
import { parseHTML } from 'linkedom'
import { act } from 'react'
import type { Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Agent, Conversation, Person } from '../src/shared/types'
import type { State } from '../src/renderer/src/store'
import { setServed } from '../src/renderer/src/served'
import { setAgentAccess } from '../src/renderer/src/postgres-agents'
import { draftFor } from '../src/renderer/src/composer-drafts'
import { L } from '../src/shared/lang'

const { window, document } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true, matchMedia: () => ({ matches: false }) })
// Which agents have a computer is all the server answers here.
const computers = { asked: 0, ids: [''] }
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id, method }: { id: number; method: string }): void => {
    const known = method === 'agentsWithComputer'
    computers.asked += known ? 1 : 0
    const data = known ? { id, result: computers.ids } : { error: 'Not here', id }
    queueMicrotask(() => {
      port.onmessage({ data })
    })
  }
}
const joins = (): void => {
  const event = new window.Event('message')
  Object.assign(event, { data: 'core:port', ports: [port], source: window })
  window.dispatchEvent(event)
}
Object.assign(window, { tucano: { connect: joins } })
Object.assign(globalThis, { ResizeObserver: class { observe(): void {} unobserve(): void {} disconnect(): void {} } })

let fake: State
const { sent } = vi.hoisted(() => ({ sent: [] as unknown[][] }))
vi.mock('../src/renderer/src/store', async (original) => {
  const real = await original<typeof import('../src/renderer/src/store')>()
  return {
    ...real,
    useStore: <T,>(select: (s: State) => T): T => select(fake),
    getState: () => fake,
    voiceStatus: vi.fn(() => new Promise(() => {})),
    sendMessage: async (...args: unknown[]): Promise<boolean> => (sent.push(args), true)
  }
})
const { createRoot } = await import('react-dom/client')
const { connect } = await import('../src/renderer/src/rpc')
await connect(() => {})
const { Composer } = await import('../src/renderer/src/components/Conversation')
const base = (await vi.importActual<typeof import('../src/renderer/src/store')>('../src/renderer/src/store')).getState()

const lia = { id: 'a1', name: 'Lia', handle: 'lia', role: '', color: 'sky', instructions: '', modelId: '', effort: 'low', limit: 1, used: 0, grants: {}, memory: 'auto', computer: false, archived: false } as Agent
const rex = { ...lia, id: 'a2', name: 'Rex', handle: 'rex' }
const dm = { id: 'dm1', kind: 'dm', name: 'a1', members: ['a1'] } as unknown as Conversation
const channel = { id: 'ch1', kind: 'channel', name: 'geral', members: [] } as unknown as Conversation
const pair: Conversation = { ...channel, id: 'par', name: '', pair: true, people: [{ id: 'ana', since: 0 }, { id: 'bia', since: 0 }] }
const ana: Person = { id: 'ana', name: 'Ana', role: 'member', about: '' }
const bia: Person = { id: 'bia', name: 'Bia', role: 'member', about: '' }
const picture = { name: 'foto.png', mime: 'image/png', data: 'iVBORw0KGgo=', url: 'blob:foto' }
const notes = { name: 'notas.txt', mime: '', data: 'eA==', url: '' }
const pdf = { name: 'nota.pdf', mime: '', data: 'JVBERi0=', url: '' }

let root: Root
beforeEach(() => {
  fake = { ...base, ready: true, people: [ana], you: 'ana', agents: [lia, rex], conversations: [dm, channel, pair], messages: {}, settings: {} } as unknown as State
  sent.length = 0
  Object.assign(computers, { asked: 0, ids: [] })
  setServed({ postgres: { methods: ['snapshot', 'sendMessage'] } } as never)
  setAgentAccess({ service: 'available', manage: false })
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  for (const id of ['dm1', 'ch1', 'par']) {
    draftFor(id).setItems([])
    draftFor(id).setText('')
  }
  setServed({})
  setAgentAccess(undefined)
})

const choice = (): { checked: boolean; dispatchEvent: (e: unknown) => boolean } | null => document.querySelector('.composer__bar input[type="checkbox"]') as never
const render = async (conversationId: string, members: Agent[]): Promise<void> => {
  await act(async () => root.render(<Composer conversationId={conversationId} members={members} placeholder="Mensagem" />))
}
const tick = async (): Promise<void> => {
  const box = choice()!
  await act(async () => {
    box.checked = true
    box.dispatchEvent(new window.Event('click', { bubbles: true }))
  })
}
const type = async (text: string): Promise<void> => {
  await act(async () => {
    draftFor('ch1').setText(text)
  })
}
const submit = async (id = dm.id): Promise<void> => {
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
    // Enter starts the send without awaiting the attachment digest or the acknowledgement.
    await expect.poll(() => draftFor(id).read().sending).toBe(false)
  })
}
const shareOf = (): unknown => sent[0]?.[8]

describe('sending pictures and PDFs to an agent', () => {
  it('is offered in an agent DM once a picture or PDF is attached, and starts off', async () => {
    await render('dm1', [lia])
    expect(choice()).toBeNull()
    await act(async () => draftFor('dm1').setItems([notes]))
    expect(choice()).toBeNull()
    await act(async () => draftFor('dm1').setItems([notes, pdf]))
    expect(choice()?.checked).toBe(false)
    expect(document.querySelector('.composer__bar')?.textContent).toContain('Lia')
  })

  it('asks again when an attachment changes while the option stays available', async () => {
    await render('dm1', [lia])
    await act(async () => draftFor('dm1').setItems([picture]))
    await tick()
    expect(choice()?.checked).toBe(true)
    await act(async () => draftFor('dm1').setItems([picture, pdf]))
    expect(choice()?.checked).toBe(false)
  })

  it('sends without the choice unless it was ticked, and only for that message', async () => {
    await render('dm1', [lia])
    await act(async () => {
      draftFor('dm1').setText('o que diz?')
      draftFor('dm1').setItems([picture])
    })
    await submit()
    expect(sent).toHaveLength(1)
    expect(shareOf()).toBe(false)

    sent.length = 0
    await act(async () => {
      draftFor('dm1').setText('e esta?')
      draftFor('dm1').setItems([picture])
    })
    await tick()
    expect(choice()?.checked).toBe(true)
    await submit()
    expect(shareOf()).toBe(true)
    // Sent: the attachments left the field, and the choice with them.
    expect(choice()).toBeNull()
    await act(async () => draftFor('dm1').setItems([picture]))
    expect(choice()?.checked).toBe(false)
  })

  it('is offered in a channel only while the message calls an agent, for the ones it calls', async () => {
    fake = { ...fake, people: [ana, bia] }
    await act(async () => {
      draftFor('ch1').setItems([picture])
    })
    await render('ch1', [lia])
    expect(choice()).toBeNull()
    await type('look, everyone')
    expect(choice()).toBeNull()
    await type('@nobody look')
    expect(choice()).toBeNull()
    await type('@lia look')
    expect(choice()?.checked).toBeFalsy()
    expect(document.querySelector('.composer__bar')?.textContent).toContain('Lia')
    await tick()
    // More words for the same agent keep it; another agent, or none, needs a new click.
    await type('@lia look at this')
    expect(choice()?.checked).toBeTruthy()
    await type('@lia @rex look at this')
    expect(choice()?.checked).toBeFalsy()
    expect(document.querySelector('.composer__bar')?.textContent).toMatch(/Lia.+Rex/u)
    await type('@lia look at this')
    expect(choice()?.checked).toBeFalsy()
    await tick()
    await type('look at this')
    expect(choice()).toBeNull()
    await type('@lia look at this')
    expect(choice()?.checked).toBeFalsy()
    await tick()
    await submit('ch1')
    expect(shareOf()).toBeTruthy()
  })

  it('is offered for any file when the agent has a computer to open it on, and sends it', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentsWithComputer'] } })
    computers.ids = ['a1']
    await render('dm1', [lia])
    // Nothing attached: nobody asks.
    expect(computers.asked).toBe(0)
    await act(async () => {
      draftFor('dm1').setText('soma a coluna')
      draftFor('dm1').setItems([notes])
    })
    expect(computers.asked).toBe(1)
    expect(choice()?.checked).toBeFalsy()
    expect(document.querySelector('.composer__bar')?.textContent).toContain(L('ui.postgresAgents.shareAllFiles', { name: 'Lia' }))
    const hint = L('ui.postgresAgents.shareAllFilesHint')
    expect(document.querySelector('.composer__bar')?.textContent).not.toContain(hint)
    await tick()
    // Said in full, where no pointer shows a title.
    expect(document.querySelector('.composer__bar')?.textContent).toContain(hint)
    await submit()
    expect(shareOf()).toBe('any')
  })

  it('asks again when the agent gets a computer after the choice, which said pictures and PDFs only', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentsWithComputer'] } })
    computers.ids = []
    await render('dm1', [lia])
    await act(async () => {
      draftFor('dm1').setItems([notes, pdf])
      draftFor('dm1').setText('look')
    })
    await tick()
    expect(document.querySelector('.composer__bar')?.textContent).toContain(L('ui.postgresAgents.shareFilesHint'))
    computers.ids = ['a1']
    fake = { ...fake, computersRev: 1 }
    await render('dm1', [lia])
    expect(choice()?.checked).toBeFalsy()
    await submit()
    expect(shareOf()).toBeFalsy()
  })

  it('takes the choice back when the agent no longer has the computer', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentsWithComputer'] } })
    computers.ids = ['a1']
    await render('dm1', [lia])
    await act(async () => {
      draftFor('dm1').setItems([notes, pdf])
    })
    await tick()
    expect(choice()?.checked).toBeTruthy()
    computers.ids = []
    fake = { ...fake, computersRev: 1 }
    await render('dm1', [lia])
    // The PDF alone may still go, which is another choice.
    expect(choice()?.checked).toBeFalsy()
    expect(document.querySelector('.composer__bar')?.textContent).toContain(L('ui.postgresAgents.shareFiles', { name: 'Lia' }))
  })

  it('is offered for any file in a channel only when all of those it calls have one', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentsWithComputer'] } })
    computers.ids = ['a1']
    await act(async () => {
      draftFor('ch1').setItems([notes])
    })
    await render('ch1', [lia])
    await type('@lia look')
    expect(choice()?.checked).toBeFalsy()
    await type('@lia @rex look')
    expect(choice()).toBeNull()
  })

  // It answers only in a DM until it is released, so a channel never sends it anything.
  it('is not offered in a channel for an agent still in test', async () => {
    fake = { ...fake, agents: [lia, { ...rex, testing: true }] }
    await act(async () => {
      draftFor('ch1').setItems([picture])
    })
    await render('ch1', [lia])
    await type('@rex look')
    expect(choice()).toBeNull()
    await type('@lia @rex look')
    expect(choice()?.checked).toBeFalsy()
    expect(document.querySelector('.composer__bar')?.textContent).toContain('Lia')
    expect(document.querySelector('.composer__bar')?.textContent).not.toContain('Rex')
  })

  it('is offered without an @ where a channel’s one agent answers someone alone', async () => {
    await act(async () => {
      draftFor('ch1').setItems([picture])
      draftFor('ch1').setText('what does it say?')
    })
    await render('ch1', [lia, rex])
    expect(choice()).toBeNull()
    await render('ch1', [lia])
    expect(choice()?.checked).toBeFalsy()
    expect(document.querySelector('.composer__bar')?.textContent).toContain('Lia')
    // No words, nobody called.
    await type('')
    expect(choice()).toBeNull()
  })

  // The server calls no one with the files there, and would refuse the message (channel-routing.ts).
  it('is offered only with an @ where someone chose who answers', async () => {
    setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'setChannelAnswers'] } })
    fake = { ...fake, conversations: [dm, { ...channel, members: ['a1'], answers: 'lead', lead: 'a1' }, pair] }
    await act(async () => {
      draftFor('ch1').setItems([picture])
      draftFor('ch1').setText('what does it say?')
    })
    await render('ch1', [lia])
    expect(choice()).toBeNull()
    await type('@lia what does it say?')
    expect(choice()?.checked).toBeFalsy()
    fake = { ...fake, conversations: [dm, { ...channel, members: ['a1'], answers: 'mention' }, pair] }
    await type('what does it say?')
    expect(choice()).toBeNull()
  })

  it('is not offered between two people, on SQLite, or when agents don’t answer here', async () => {
    await act(async () => {
      draftFor('par').setItems([picture])
      draftFor('par').setText('@lia look')
    })
    await render('par', [])
    expect(choice()).toBeNull()
    await act(async () => root.unmount())

    await act(async () => draftFor('dm1').setItems([picture]))
    setAgentAccess({ service: 'unavailable', manage: false })
    root = createRoot(document.getElementById('root')!)
    await render('dm1', [lia])
    expect(choice()).toBeNull()
    await act(async () => root.unmount())

    setServed({})
    setAgentAccess(undefined)
    root = createRoot(document.getElementById('root')!)
    await render('dm1', [lia])
    expect(choice()).toBeNull()
  })
})
