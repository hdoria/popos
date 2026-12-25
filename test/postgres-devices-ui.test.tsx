// My devices on PostgreSQL's people page (docs/postgres-devices.md): the same list Settings shows on SQLite
// (MyDevices), offered only while the server answers both myDevices and removeDevice, marking the device this page is
// on, disconnecting another at once and this one only after a confirmation, each of them once however many times it is
// clicked, and with a place for the keyboard once its row is gone. Made-up people and devices.
import { parseHTML } from 'linkedom'
import { act, type ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
const { window, document } = parseHTML('<html><body><div id="root"></div></body></html>')
Object.assign(globalThis, { window, document, HTMLElement: window.HTMLElement, Node: window.Node, IS_REACT_ACT_ENVIRONMENT: true })

// linkedom keeps no focus: what has it here, as in a browser. What is gone or disabled has none, and only a button or
// what has a `tabindex` takes it.
let focused: HTMLElement | undefined
const focusOn = (el: HTMLElement | undefined): void => {
  focused = el
}
Object.assign(window.HTMLElement.prototype, {
  focus(this: HTMLElement) {
    if (this.matches('button, [tabindex]')) {
      focusOn(this)
    }
  }
})
Object.defineProperty(document, 'activeElement', {
  get: () => (focused?.isConnected === true && !focused.hasAttribute('disabled') ? focused : document.body)
})

const DEVICES = [
  { id: `d_${'a'.repeat(43)}`, label: 'Notebook', createdAt: 1_000, seenAt: 2_000, current: true },
  { id: `d_${'b'.repeat(43)}`, label: 'iPhone', createdAt: 500 }
]
let state: { you: string; people: { id: string; name: string; role: string; about: string }[]; settings: Record<string, unknown>; invitesRev: number }
const myDevices = vi.fn(async () => DEVICES)
const removeDevice = vi.fn(async (_id: string) => undefined)
const confirmDialog = vi.fn(async () => true)
const toast = vi.fn<(text: string) => void>()
vi.mock('../src/renderer/src/store', () => ({
  useStore: (select: (s: unknown) => unknown) => select(state),
  youPerson: (s: typeof state) => s.people.find((p) => p.id === s.you),
  myDevices: () => myDevices(),
  removeDevice: (id: string) => removeDevice(id),
  setMyTheme: vi.fn(),
  initials: () => '',
  inviteLink: () => '',
  openDialog: vi.fn(),
  roleLabel: (r: string) => r,
  toast: (text: string) => {
    toast(text)
  }
}))
vi.mock('../src/renderer/src/rpc', () => ({ call: () => new Promise(() => undefined) }))
vi.mock('../src/renderer/src/brand', () => ({ productName: () => 'Produto' }))
vi.mock('../src/renderer/src/components/Dialogs', () => ({ confirmDialog: () => confirmDialog() }))
vi.mock('../src/renderer/src/components/Invite', () => ({ message: (e: unknown) => (e instanceof Error ? e.message : String(e)) }))
vi.mock('../src/renderer/src/components/InviteFlow', () => ({ inviteDates: () => '' }))
vi.mock('../src/renderer/src/components/Modal', () => ({ Modal: ({ children }: { children: ReactNode }) => <div>{children}</div> }))
vi.mock('../src/renderer/src/components/ui', () => ({ Icon: () => null, MeAvatar: () => null, ago: () => 'agora', time: () => '' }))
vi.mock('../src/renderer/src/components/Pages', () => ({
  Page: ({ children }: { children: ReactNode }) => <main>{children}</main>,
  Card: ({ title, children }: { title: string; children: ReactNode }) => <section data-card={title}>{children}</section>,
  Field: ({ label, children }: { label: string; children: ReactNode }) => <label data-field={label}>{children}</label>
}))
const { createRoot } = await import('react-dom/client')
const { PeopleRolesPage } = await import('../src/renderer/src/components/PeopleRoles')
const { setServed } = await import('../src/renderer/src/served')
const { L } = await import('../src/shared/lang')
const { NoAnswer, Refused } = await import('../src/renderer/src/rpc-errors')
let root: ReturnType<typeof createRoot>

const card = (): Element | null => document.querySelector(`[data-card="${L('ui.leve.team.sharedDevices.yourDevices')}"]`)
const rows = (): Element[] => [...(card()?.querySelectorAll('.table__row') ?? [])]
const draw = async (): Promise<void> => act(async () => root.render(<PeopleRolesPage />))
const disconnect = async (row: Element): Promise<void> => act(async () => (row.querySelector('button') as unknown as HTMLButtonElement).click())

beforeEach(() => {
  myDevices.mockReset()
  removeDevice.mockReset()
  confirmDialog.mockReset()
  toast.mockClear()
  state = { you: 'ana', people: [{ id: 'ana', name: 'Ana Lima', role: 'member', about: '' }], settings: {}, invitesRev: 0 }
  setServed({ postgres: { methods: ['peopleAndRoles', 'setMyTheme', 'myDevices', 'removeDevice'] } } as never)
  root = createRoot(document.getElementById('root')!)
})
afterEach(async () => {
  await act(async () => root.unmount())
  setServed({})
})

it('lists my devices, marking the one this page is on', async () => {
  await draw()
  expect(myDevices).toHaveBeenCalled()
  expect(rows().map((r) => r.textContent)).toEqual([expect.stringContaining('Notebook'), expect.stringContaining('iPhone')])
  expect(rows()[0]!.textContent).toContain(L('ui.people.thisOne'))
  expect(rows()[1]!.textContent).not.toContain(L('ui.people.thisOne'))
})

it('disconnects another device at once, and reads the list again', async () => {
  await draw()
  const before = myDevices.mock.calls.length
  await disconnect(rows()[1]!)
  expect(confirmDialog).not.toHaveBeenCalled()
  expect(removeDevice).toHaveBeenCalledWith(DEVICES[1]!.id)
  expect(myDevices.mock.calls.length).toBeGreaterThan(before)
})

it('asks before disconnecting the device this page is on', async () => {
  await draw()
  await disconnect(rows()[0]!)
  expect(confirmDialog).toHaveBeenCalledTimes(1)
  expect(removeDevice).toHaveBeenCalledWith(DEVICES[0]!.id)
})

it('is not offered where the server does not answer both methods', async () => {
  setServed({ postgres: { methods: ['peopleAndRoles', 'setMyTheme', 'myDevices'] } } as never)
  await draw()
  expect(card()).toBeNull()
  expect(myDevices).not.toHaveBeenCalled()
})

// Something asked for and not answered yet: the test says when, and what.
const held = <Answer,>(): { answer: (value: Answer) => Promise<void>; asked: () => Promise<Answer>; fail: (why: Error) => Promise<void> } => {
  let settle: { reject: (error: Error) => void; resolve: (value: Answer) => void } | undefined
  const promise = new Promise<Answer>((resolve, reject) => {
    settle = { reject, resolve }
  })
  return {
    answer: async (value) => {
      await act(async () => {
        settle?.resolve(value)
        await promise
      })
    },
    asked: async () => await promise,
    fail: async (why) => {
      await act(async () => {
        settle?.reject(why)
        await Promise.resolve()
      })
    }
  }
}
const button = (label: string): Element => {
  const found = rows().find((row) => row.textContent.includes(label))?.querySelector('button')
  if (!found) {
    throw new Error(`no button for ${label}`)
  }
  return found
}
const waits = (label: string): boolean => button(label).getAttribute('aria-disabled') === 'true'
// Every click before the page draws again. `detail`: which click of a double click it is.
const click = async (on: Element, times = 1, detail = 1): Promise<void> => {
  await act(async () => {
    for (let n = 0; n < times; n += 1) {
      on.dispatchEvent(Object.assign(new window.Event('click', { bubbles: true }), { detail }))
    }
    await Promise.resolve()
  })
}
const isOut = (deviceName: string): string => L('ui.leve.team.sharedDevices.devicenameIsSignedOutOfYour', { deviceName })
const idsAsked = (): string[] => removeDevice.mock.calls.map(([id]) => id)

describe('a second click on Disconnect', () => {
  const TABLET = { createdAt: 400, id: `d_${'c'.repeat(43)}`, label: 'Tablet' }

  it('asks nothing more of a device that is on its way out', async () => {
    const removal = held<undefined>()
    removeDevice.mockImplementationOnce(removal.asked)
    await draw()
    await click(button('iPhone'), 2)
    expect(idsAsked()).toStrictEqual([DEVICES[1]?.id])
    await click(button('iPhone'))
    expect(idsAsked()).toHaveLength(1)
    await removal.answer(undefined)
    expect(rows()).toHaveLength(1)
    expect(toast.mock.calls).toStrictEqual([[isOut('iPhone')]])
  })

  it.each<[string, Error]>([
    ['nobody answered', new NoAnswer('lost')],
    ['the server refused', new Refused('no', 'not-allowed')]
  ])('can try again when %s', async (_name, error) => {
    const removal = held<undefined>()
    removeDevice.mockImplementationOnce(removal.asked)
    await draw()
    await click(button('iPhone'))
    expect(waits('iPhone')).toBeTruthy()
    await removal.fail(error)
    expect(toast.mock.calls).toStrictEqual([[error.message]])
    expect(waits('iPhone')).toBeFalsy()
    await click(button('iPhone'))
    expect(idsAsked()).toHaveLength(2)
  })

  it('can try again when the person did not confirm leaving this device', async () => {
    const question = held<boolean>()
    confirmDialog.mockImplementationOnce(question.asked)
    await draw()
    await click(button('Notebook'), 2)
    expect(confirmDialog).toHaveBeenCalledOnce()
    expect(waits('Notebook')).toBeTruthy()
    await question.answer(false)
    expect(idsAsked()).toHaveLength(0)
    expect(waits('Notebook')).toBeFalsy()
    await click(button('Notebook'))
    expect(confirmDialog).toHaveBeenCalledTimes(2)
    expect(idsAsked()).toStrictEqual([DEVICES[0]?.id])
  })

  it('leaves the other devices free to go', async () => {
    myDevices.mockResolvedValueOnce([...DEVICES, TABLET])
    const phone = held<undefined>()
    const tablet = held<undefined>()
    removeDevice.mockImplementationOnce(phone.asked).mockImplementationOnce(tablet.asked)
    await draw()
    await click(button('iPhone'))
    expect([waits('iPhone'), waits('Tablet')]).toStrictEqual([true, false])
    await click(button('Tablet'))
    expect(idsAsked()).toStrictEqual([DEVICES[1]?.id, TABLET.id])
    // Read again once that try failed: the tablet is still there, on its way out.
    myDevices.mockResolvedValueOnce([...DEVICES, TABLET])
    await phone.fail(new NoAnswer('lost'))
    expect([waits('iPhone'), waits('Tablet')]).toStrictEqual([false, true])
    await tablet.answer(undefined)
  })

  it('keeps the keyboard where it was', async () => {
    const removal = held<undefined>()
    removeDevice.mockImplementationOnce(removal.asked)
    await draw()
    const pressed = button('iPhone')
    await click(pressed)
    expect(waits('iPhone')).toBeTruthy()
    // A browser takes the focus from a button that is `disabled`.
    expect(pressed.hasAttribute('disabled')).toBeFalsy()
    expect(button('iPhone')).toBe(pressed)
    await removal.answer(undefined)
  })

  it('does not disconnect the device that took the place of the one that left', async () => {
    myDevices.mockResolvedValueOnce([...DEVICES, TABLET]).mockResolvedValueOnce([...DEVICES, TABLET])
    await draw()
    await click(button('iPhone'))
    expect(rows()).toHaveLength(2)
    await click(button('Tablet'), 1, 2)
    expect(idsAsked()).toStrictEqual([DEVICES[1]?.id])
    await click(button('Tablet'))
    expect(idsAsked()).toStrictEqual([DEVICES[1]?.id, TABLET.id])
  })
})

const rowOf = (label: string): Element | undefined => rows().find((row) => row.textContent.includes(label))
// Enter on what has the focus: a browser clicks it when it is a button, and does nothing on a row or a title.
const enter = async (): Promise<void> => {
  if (document.activeElement?.localName === 'button') {
    await click(document.activeElement, 1, 0)
  }
}
const reach = (label: string): void => {
  const found = button(label)
  if (found instanceof HTMLElement) {
    found.focus()
  }
}

describe('the keyboard, once a device is out', () => {
  const TABLET = { createdAt: 400, id: `d_${'c'.repeat(43)}`, label: 'Tablet' }
  const [NOTEBOOK, PHONE] = DEVICES
  const lists = (...all: ((typeof DEVICES)[number] | undefined)[]): void => {
    myDevices.mockResolvedValue(all.filter((d) => d !== undefined))
  }

  it.each([
    ['the next one', 'iPhone', 'Tablet'],
    ['the one before when it was the last', 'Tablet', 'iPhone']
  ])('goes to %s, where Enter does nothing', async (_where, leaves, next) => {
    lists(NOTEBOOK, PHONE, TABLET)
    await draw()
    reach(leaves)
    await enter()
    expect(rowOf(leaves)).toBeUndefined()
    expect(document.activeElement).toBe(rowOf(next))
    expect(rowOf(next)?.getAttribute('aria-label')).toBe(next)
    await enter()
    await enter()
    expect(idsAsked()).toHaveLength(1)
    expect(rowOf(next)).toBeDefined()
  })

  it('goes to what is above the list when no device is left', async () => {
    lists(PHONE)
    await draw()
    reach('iPhone')
    await enter()
    expect(rows()).toHaveLength(0)
    expect(document.activeElement?.textContent).toBe(L('ui.leve.team.sharedDevices.whereYouAreSignedInADevice'))
    expect(document.activeElement?.getAttribute('tabindex')).toBe('-1')
  })

  it('goes on when the server says the device was out already', async () => {
    lists(NOTEBOOK, PHONE, TABLET)
    removeDevice.mockRejectedValueOnce(new Error(L('shared.devices.alreadyDisconnected')))
    await draw()
    reach('iPhone')
    await enter()
    expect(document.activeElement).toBe(rowOf('Tablet'))
    expect(toast.mock.calls).toStrictEqual([[L('shared.devices.alreadyDisconnected')]])
  })

  it('stays where the person went while the device was on its way out', async () => {
    lists(NOTEBOOK, PHONE, TABLET)
    const removal = held<undefined>()
    removeDevice.mockImplementationOnce(removal.asked)
    await draw()
    reach('iPhone')
    await enter()
    reach('Notebook')
    await removal.answer(undefined)
    expect(rowOf('iPhone')).toBeUndefined()
    expect(document.activeElement).toBe(button('Notebook'))
  })

  it('is not taken from the page by someone who has nothing in focus', async () => {
    lists(NOTEBOOK, PHONE, TABLET)
    await draw()
    focusOn(undefined)
    await click(button('iPhone'))
    expect(rowOf('iPhone')).toBeUndefined()
    expect(document.activeElement).toBe(document.body)
  })
})

describe('what is said once a device is out', () => {
  it('names the one that left, once', async () => {
    myDevices.mockResolvedValueOnce(DEVICES)
    await draw()
    await click(button('iPhone'))
    await draw()
    expect(toast.mock.calls).toStrictEqual([[isOut('iPhone')]])
  })

  it('calls the browser of an invite by what the list calls it', async () => {
    myDevices.mockResolvedValue([{ createdAt: 1, id: 'd_invite', label: 'convite' }])
    await draw()
    await click(button(L('ui.people.browserFromTheInvite')))
    expect(toast.mock.calls).toStrictEqual([[isOut(L('ui.people.browserFromTheInvite'))]])
  })

  it('is nothing for the device this page is on, which ends with it', async () => {
    await draw()
    await click(button('Notebook'))
    expect(idsAsked()).toStrictEqual([DEVICES[0]?.id])
    expect(toast).not.toHaveBeenCalled()
  })
})
