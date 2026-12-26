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
const computers: { asked: number; fails?: boolean; held?: (() => void)[]; ids: string[] } = { asked: 0, ids: [''] }
const port = {
  onmessage: (_message: { data: object }): void => undefined,
  postMessage: ({ id, method }: { id: number; method: string }): void => {
    const known = method === 'agentsWithComputer'
    computers.asked += known ? 1 : 0
    const data = known && computers.fails !== true ? { id, result: computers.ids } : { error: 'Not here', id }
    const answers = (): void => {
      port.onmessage({ data })
    }
    if (known && computers.held) {
      computers.held.push(answers)
      return
    }
    queueMicrotask(answers)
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
const { stands } = await import('../src/renderer/src/files-choice')
const base = (await vi.importActual<typeof import('../src/renderer/src/store')>('../src/renderer/src/store')).getState()

const lia = { id: 'a1', name: 'Lia', handle: 'lia', role: '', color: 'sky', instructions: '', modelId: '', effort: 'low', limit: 1, used: 0, grants: {}, memory: 'auto', computer: false, archived: false } as Agent
const rex = { ...lia, id: 'a2', name: 'Rex', handle: 'rex' }
const away: Agent = { ...rex, archived: true }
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
  Object.assign(computers, { asked: 0, fails: false, held: undefined, ids: [] })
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
// Focus on the field, as someone has when they press Enter.
const onField = async (): Promise<HTMLTextAreaElement> => {
  const field = document.querySelector('textarea')!
  const proto = window.HTMLTextAreaElement.prototype as unknown as { attachEvent?: () => void; detachEvent?: () => void }
  proto.attachEvent ??= () => {}
  proto.detachEvent ??= () => {}
  await act(async () => {
    field.dispatchEvent(new window.Event('focusin', { bubbles: true }))
  })
  return field
}
const enter = (field: HTMLTextAreaElement): void => {
  const e = new window.Event('keydown', { bubbles: true, cancelable: true })
  Object.assign(e, { key: 'Enter', shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, isComposing: false, preventDefault: () => {} })
  field.dispatchEvent(e)
}
const submit = async (id = dm.id): Promise<void> => {
  const field = await onField()
  await act(async () => {
    enter(field)
    // Enter starts the send without awaiting the attachment digest or the acknowledgement.
    await expect.poll(() => draftFor(id).read().sending).toBe(false)
  })
}
const shareOf = (): unknown => sent[0]?.[8]
// What the option is called, and what it says of itself, as a screen reader hears them.
const named = (): string | undefined => document.querySelector('.composer__bar label')?.textContent ?? undefined
const described = (): HTMLElement | null => document.querySelector(`[id="${document.querySelector('.composer__bar input[type="checkbox"]')?.getAttribute('aria-describedby')}"]`)
const spoken = (): Element | null => document.querySelector('.composer__bar .sr-only[role="status"]')
const withComputers = (ids: string[]): void => {
  setServed({ postgres: { methods: ['snapshot', 'sendMessage', 'agentsWithComputer'] } })
  computers.ids = ids
}
const showDm = async (): Promise<void> => {
  await render('dm1', [lia])
}
// Someone else turned it on or off for an agent.
const nowOn = async (ids: string[], show: () => Promise<void>): Promise<void> => {
  computers.ids = ids
  fake = { ...fake, computersRev: (fake.computersRev ?? 0) + 1 }
  await show()
}
const attachTo = async (id: string, items: Parameters<ReturnType<typeof draftFor>['setItems']>[0]): Promise<void> => {
  await act(async () => {
    draftFor(id).setItems(items)
  })
}
// Someone else archived an agent, restored one or changed its @.
const agentsNow = async (agents: Agent[]): Promise<void> => {
  fake = { ...fake, agents }
  await render('ch1', [])
}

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
    expect(described()?.hasAttribute('hidden')).toBeTruthy()
    await tick()
    // Said in full, where no pointer shows a title.
    expect(described()?.hasAttribute('hidden')).toBeFalsy()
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

  it('is called by its own words, and says apart what it lets go, before it is ticked too', async () => {
    withComputers(['a1'])
    await render('dm1', [lia])
    await act(async () => {
      draftFor('dm1').setItems([notes])
    })
    const words = [L('ui.postgresAgents.shareAllFiles', { name: 'Lia' }), L('ui.postgresAgents.shareAllFilesHint')]
    expect([named(), described()?.textContent]).toStrictEqual(words)
    expect(described()?.closest('label')).toBeNull()
    await tick()
    expect(choice()?.checked).toBeTruthy()
    expect([named(), described()?.textContent]).toStrictEqual(words)
  })

  it('says that one agent at a time runs code only when it calls more than one with a computer', async () => {
    withComputers(['a1', 'a2'])
    await act(async () => {
      draftFor('ch1').setItems([notes, pdf])
    })
    await render('ch1', [lia])
    await type('@lia look')
    expect(named()).toBe(L('ui.postgresAgents.shareAllFiles', { name: 'Lia' }))
    await type('@lia @rex look')
    const names = new Intl.ListFormat('pt-BR', { type: 'conjunction' }).format(['Lia', 'Rex'])
    expect(named()).toBe(L('ui.postgresAgents.shareAllFilesOneRuns', { name: names }))
    expect(described()?.textContent).toBe(L('ui.postgresAgents.shareAllFilesOneRunsHint'))
    // Pictures and PDFs go to no computer.
    await nowOn(['a1'], async () => {
      await render('ch1', [lia])
    })
    expect(named()).toBe(L('ui.postgresAgents.shareFiles', { name: names }))
  })

  it('tells a screen reader why the choice went when what the agent can open changed, and only then', async () => {
    withComputers(['a1'])
    await showDm()
    await act(async () => {
      draftFor('dm1').setItems([notes, pdf])
    })
    // There from before it speaks, or it would say nothing.
    const region = spoken()
    expect(region?.textContent).toBe('')
    // Nothing was chosen: nothing went.
    await nowOn([], showDm)
    expect(region?.textContent).toBe('')
    await tick()
    await nowOn(['a1'], showDm)
    expect(choice()?.checked).toBeFalsy()
    expect(spoken()).toBe(region)
    expect(region?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
    // The same again: the choice doesn't come back by itself, nor does what was said go.
    await nowOn([], showDm)
    expect(choice()?.checked).toBeFalsy()
    expect(region?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
    await tick()
    expect(region?.textContent).toBe('')
    // Their own change says nothing.
    await act(async () => {
      draftFor('dm1').setItems([pdf])
    })
    expect(choice()?.checked).toBeFalsy()
    expect(region?.textContent).toBe('')
  })

  it('says it also when the option goes with the choice, and stops once the files change', async () => {
    withComputers(['a1'])
    await showDm()
    await act(async () => {
      draftFor('dm1').setItems([notes])
    })
    await tick()
    await nowOn([], showDm)
    expect(choice()).toBeNull()
    expect(spoken()?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
    await act(async () => {
      draftFor('dm1').setItems([pdf])
    })
    expect(spoken()?.textContent).toBe('')
  })

  it('takes the choice back, and says so, when the list can no longer be read', async () => {
    withComputers(['a1'])
    await showDm()
    await act(async () => {
      draftFor('dm1').setItems([notes, pdf])
    })
    await tick()
    computers.fails = true
    await nowOn(['a1'], showDm)
    expect(choice()?.checked).toBeFalsy()
    expect(named()).toBe(L('ui.postgresAgents.shareFiles', { name: 'Lia' }))
    expect(spoken()?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
  })

  it('does not come back ticked once the agents answer again', async () => {
    await showDm()
    await act(async () => {
      draftFor('dm1').setItems([picture])
    })
    await tick()
    await act(async () => {
      setAgentAccess({ service: 'unavailable', manage: false })
    })
    expect(choice()).toBeNull()
    expect(spoken()?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
    await act(async () => {
      setAgentAccess({ service: 'available', manage: false })
    })
    expect(choice()?.checked).toBeFalsy()
    await submit()
    expect(shareOf()).toBeFalsy()
  })

  it('says nothing when the choice goes because the message calls someone else', async () => {
    await act(async () => {
      draftFor('ch1').setItems([picture])
    })
    await render('ch1', [lia])
    await type('@lia look')
    await tick()
    await type('@lia @rex look')
    expect(choice()?.checked).toBeFalsy()
    expect(spoken()?.textContent).toBe('')
    await type('@lia look')
    expect(choice()?.checked).toBeFalsy()
    expect(spoken()?.textContent).toBe('')
  })

  it.each([
    ['is archived', [lia, away]],
    ['gets another @', [lia, { ...rex, handle: 'max' }]]
  ])('says why the choice goes when an agent it calls %s and the words are the same', async (_how, agents) => {
    await attachTo('ch1', [picture])
    await render('ch1', [])
    await type('@lia @rex look')
    await tick()
    // Written after the choice, which it leaves as it was.
    await type('@lia @rex look at this')
    expect(choice()?.checked).toBeTruthy()
    expect(spoken()?.textContent).toBe('')
    await agentsNow(agents)
    expect(choice()?.checked).toBeFalsy()
    expect(named()).toBe(L('ui.postgresAgents.shareFiles', { name: 'Lia' }))
    expect(spoken()?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
    await submit('ch1')
    expect(sent).toHaveLength(1)
    expect(shareOf()).toBeFalsy()
  })

  it('says it once, however much is written after', async () => {
    await attachTo('ch1', [picture])
    await render('ch1', [])
    await type('@lia @rex look')
    await tick()
    await agentsNow([lia, away])
    const said = spoken()?.firstChild
    expect(said?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
    await type('@lia @rex look at')
    await type('@lia @rex look at this')
    // The other one leaves too, with nothing ticked any more.
    await agentsNow([{ ...lia, archived: true }, away])
    // The same words, never written again: a screen reader has nothing new to say.
    expect(spoken()?.firstChild).toBe(said)
    // A mention of their own ends it.
    await agentsNow([lia, away])
    expect(spoken()?.firstChild).toBe(said)
    await type('look at this')
    expect(spoken()?.textContent).toBe('')
  })

  it('says why the choice goes when an agent the message names is restored', async () => {
    fake = { ...fake, agents: [lia, away] }
    await attachTo('ch1', [picture])
    await render('ch1', [])
    await type('@lia @rex')
    await type('@lia @rex look')
    await tick()
    await agentsNow([lia, rex])
    // It was for Lia alone.
    expect(choice()?.checked).toBeFalsy()
    expect(named()).toContain('Rex')
    expect(spoken()?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
  })

  it('says it when the last agent goes and takes the option along, and not in the next conversation', async () => {
    await attachTo('dm1', [picture])
    await attachTo('ch1', [picture])
    await render('ch1', [])
    await type('@rex look')
    await tick()
    const region = spoken()
    await agentsNow([lia, away])
    expect(choice()).toBeNull()
    expect(spoken()).toBe(region)
    expect(region?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
    await showDm()
    expect(choice()?.checked).toBeFalsy()
    expect(spoken()?.textContent).toBe('')
    await render('ch1', [])
    expect(spoken()?.textContent).toBe('')
  })

  it('says it when a channel’s one agent, called without an @, is taken out of it', async () => {
    await attachTo('ch1', [picture])
    await render('ch1', [lia])
    await type('what does it say?')
    await tick()
    await render('ch1', [])
    expect(choice()).toBeNull()
    expect(spoken()?.textContent).toBe(L('ui.postgresAgents.shareFilesCleared'))
  })

  it.each([
    ['the mention goes', '@lia look'],
    ['other words come', '@lia @rex look at this']
  ])('says nothing when %s and the agent leaves before either is drawn', async (_how, words) => {
    await attachTo('ch1', [picture])
    await render('ch1', [])
    await type('@lia @rex look')
    await tick()
    await act(async () => {
      draftFor('ch1').setText(words)
      fake = { ...fake, agents: [lia, away] }
      root.render(<Composer conversationId="ch1" members={[]} placeholder="Mensagem" />)
    })
    expect(choice()?.checked).toBeFalsy()
    expect(spoken()?.textContent).toBe('')
  })

  it('says nothing when they open another conversation, and does not keep the choice', async () => {
    // The same files for the same agent: only the conversation is another.
    const items = [picture]
    await attachTo('dm1', items)
    await attachTo('ch1', items)
    await render('ch1', [])
    await type('@lia look')
    await tick()
    await showDm()
    expect(choice()?.checked).toBeFalsy()
    expect(spoken()?.textContent).toBe('')
    await render('ch1', [])
    expect(choice()?.checked).toBeFalsy()
    expect(spoken()?.textContent).toBe('')
  })

  it.each([
    ['gets a computer', [], ['a1']],
    ['loses the computer', ['a1'], []]
  ])('sends without the choice when the agent %s and the screen has yet to say so', async (_how, before, after) => {
    withComputers(before)
    await render('dm1', [lia])
    await act(async () => {
      draftFor('dm1').setText('look')
      draftFor('dm1').setItems([notes, pdf])
    })
    await tick()
    const field = await onField()
    computers.held = []
    await nowOn(after, showDm)
    expect(computers.held).toHaveLength(1)
    // Still being asked: what the screen says holds.
    expect(choice()?.checked).toBeTruthy()
    await act(async () => {
      for (const answers of computers.held ?? []) {
        answers()
      }
      // Heard, and not drawn yet.
      await new Promise((resolve) => {
        setTimeout(resolve, 0)
      })
      expect(choice()?.checked).toBeTruthy()
      enter(field)
      await expect.poll(() => draftFor('dm1').read().sending).toBeFalsy()
    })
    expect(sent).toHaveLength(1)
    expect(shareOf()).toBeFalsy()
  })

  it('holds for those files, those agents and what the option said, and for nothing else', () => {
    const items = [pdf]
    const chosen = { any: true, items, to: 'a1 a2' }
    expect(stands(chosen, { any: true, items, to: 'a1 a2' })).toBeTruthy()
    expect(stands(chosen, { ...chosen, any: false })).toBeFalsy()
    expect(stands({ ...chosen, any: false }, chosen)).toBeFalsy()
    expect(stands(chosen, { ...chosen, items: [pdf] })).toBeFalsy()
    expect(stands(chosen, { ...chosen, to: 'a1' })).toBeFalsy()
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
