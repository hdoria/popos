import { createElement as h } from 'react'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { InviteRights } from '../../core/Invites'
import type { JSON as Json } from '../../core/Models'
import { InviteMaker, InvitesCard } from '../Invites'
import { clearScreen, onScreen, type Piece } from './onScreen'

const phone = vi.hoisted(() => ({ store: {} as Record<string, unknown>, copied: [] as string[], shared: [] as string[] }))
const named = vi.hoisted(() => (...names: string[]) => Object.fromEntries(names.map((name) => [name, name])))
const Refusal = vi.hoisted(
  () =>
    class extends Error {
      constructor(readonly why: string, readonly offline = false, readonly code: string | null = null) {
        super(why)
      }
    },
)
vi.mock('react', async (original) => ({ ...(await original<object>()), ...(await import('./onScreen')).hooks }))
vi.mock('react-native', () => ({
  ...named('Pressable', 'ScrollView', 'Text', 'View'),
  Share: { share: async ({ message }: { message: string }) => void phone.shared.push(message) },
}))
vi.mock('react-native-qrcode-svg', () => ({ default: 'QRCode' }))
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }))
vi.mock('../../app/Store', () => ({ Refusal, useStore: () => phone.store }))
vi.mock('../../ui/Design', () => ({ ...named('BigButton', 'GroupLabel', 'Icon', 'Pill', 'QuietButton', 'SoftButton'), card: () => ({}), Icons: {} }))
vi.mock('../../ui/L10n', () => ({
  L10n: { locale: 'pt-BR' },
  t: (x: string, ...args: unknown[]) => args.reduce<string>((text, a) => text.replace('%@', String(a)), x),
}))
vi.mock('../../ui/Scaffolds', () => named('Confirm', 'Sheet'))
vi.mock('../../ui/Theme', () => ({ alpha: () => '', body: () => ({}), display: () => ({}), useTheme: () => ({}) }))
vi.mock('../TeamKit', () => ({
  ...named('FormColumn', 'FormError', 'FormField', 'FormSection', 'FormSheet', 'FormToggle'),
  rememberHaptics: () => ({ success: () => {}, selection: () => {} }),
}))
vi.mock('../YouForms', () => ({ youCopy: (text: string) => void phone.copied.push(text) }))

const CODE = 'AbCdEfGhIjKlMnOpQrStUv'
const LINK = `https://ana.example.com/?invite=${CODE}`
const owner = { role: 'owner', permissions: ['invite_members'] }
const inviter = { role: 'member', permissions: ['invite_members'] }
const row = (id: string, more: Record<string, Json> = {}): Json => ({ id, role: 'member', name: 'Júlia', about: '', createdBy: 'p1', createdAt: 1, expiresAt: 2, expired: false, ...more })
const made = (id: string, code = CODE): Json => ({ id, code, expiresAt: 9 })
const no = (offline: boolean, code: string | null = null) => new Refusal(offline ? 'Sem conexão' : 'Não pode', offline, code)

type Answer = Json | Error
let asked: { method: string; params: Record<string, Json> }[]
/** What the server says to each method: the same always, or by the order they are asked. */
let answers: Record<string, Answer | Answer[]>
let screen: ReturnType<typeof h>
let closed: number

const said = (method: string): Answer => {
  const all = answers[method] ?? null
  if (!Array.isArray(all) || method === 'openInvites' && !Array.isArray(all[0])) return all as Answer
  return (all.length > 1 ? all.shift() : all[0]) as Answer
}
const settled = () => new Promise<void>((done) => setTimeout(done))
const shown = async (): Promise<Piece[]> => {
  onScreen(screen)
  await settled()
  onScreen(screen)
  await settled()
  return onScreen(screen)
}
const methods = () => asked.map((a) => a.method)
const texts = (all: Piece[]) => all.filter((p) => p.type === 'Text').map((p) => p.props.children)
const of = (all: Piece[], type: string, title?: string): Piece[] => all.filter((p) => p.type === type && (title === undefined || p.props.title === title))
const only = (all: Piece[], type: string, title?: string): Piece => {
  const found = of(all, type, title)
  expect(found, `${type} ${title ?? ''}`).toHaveLength(1)
  return found[0]!
}
/** The link is there to be read by a camera, sent or copied. */
const links = (all: Piece[]) => [...of(all, 'QRCode'), ...of(all, 'BigButton', 'Mandar o convite'), ...of(all, 'QuietButton', 'Copiar o link')].length
const change = (now: object): void => {
  phone.store = Object.assign(Object.create(Object.getPrototypeOf(phone.store)), phone.store, now)
}

beforeEach(() => {
  clearScreen()
  asked = []
  closed = 0
  phone.copied = []
  phone.shared = []
  answers = { myAccess: owner, openInvites: [], teams: [], invitePerson: made('h9') }
  phone.store = {
    me: { role: 'owner', limited: false }, people: [], agents: [], conversations: [], invitesRevision: 0, loaded: true, phase: 'live', problem: null,
    server: { origin: 'https://ana.example.com' },
    serves: () => true,
    request: async (method: string, params: Record<string, Json> = {}, decode: (v: Json) => unknown = (v) => v) => {
      asked.push({ method, params })
      const answer = said(method)
      if (answer instanceof Error) throw answer
      return decode(answer)
    },
  }
})

describe('inviting someone', () => {
  const role = (r: string) => ({ role: r, limited: false })
  beforeEach(() => {
    screen = h(InviteMaker, { onDismiss: () => (closed += 1) })
  })
  const create = async () => {
    only(await shown(), 'FormSheet').props.onConfirm!()
    return shown()
  }

  test('the form waits for the live snapshot and for the rights the server says', async () => {
    change({ loaded: false })
    expect(of(await shown(), 'FormSheet')).toEqual([])
    change({ loaded: true })
    expect(of(await shown(), 'FormSheet')).toHaveLength(1)

    clearScreen()
    answers.myAccess = no(true)
    expect(of(await shown(), 'FormSheet')).toEqual([])
    answers.myAccess = { role: 'owner', permissions: [] }
    change({ people: [] })
    const all = await shown()
    expect(of(all, 'FormSheet')).toEqual([])
    expect(texts(all)).toContain('Você não pode convidar pessoas agora.')
  })

  test('what the person sees is asked of whoever may say it, and only of them', async () => {
    expect(of(await shown(), 'FormToggle', 'Todos os agentes e canais abertos')).toHaveLength(1)
    clearScreen()
    answers.myAccess = inviter
    change({ me: role('member') })
    const all = await shown()
    expect(of(all, 'FormToggle')).toEqual([])
    expect(texts(all)).toContain('A pessoa vai ver todos os agentes e canais abertos.')
  })

  test('two taps make one, whose link says what it gives and goes only where the person sends it', async () => {
    answers.openInvites = [row('h9', { name: 'Ana Prado', about: 'financeiro', teams: ['Comercial'] })]
    const form = only(await shown(), 'FormSheet')
    form.props.onConfirm!()
    form.props.onConfirm!() // before the next drawing
    const all = await shown()
    expect(methods().filter((m) => m === 'invitePerson')).toHaveLength(1)
    expect(texts(all)).toEqual(expect.arrayContaining(['Convite pra Ana Prado pronto', 'Membro · financeiro · vê só o que você escolheu · Equipes: Comercial']))
    expect(only(all, 'QRCode').props.value).toBe(LINK)
    expect([phone.copied, phone.shared]).toEqual([[], []])
    only(all, 'QuietButton', 'Copiar o link').props.onClick!()
    only(all, 'BigButton').props.onClick!()
    expect([phone.copied, phone.shared.map((m) => m.endsWith(LINK))]).toEqual([[LINK], [true]])
  })

  test.each([
    ['the permission goes', { role: 'owner', permissions: [] }, {}],
    ['what they see is cut down', inviter, { me: { role: 'member', limited: true } }],
  ])('the link goes from the screen when %s, and the sheet can be closed', async (_, access, now) => {
    if ('me' in now) {
      answers.myAccess = inviter
      change({ me: role('member') })
    }
    expect(links(await create())).toBe(3)
    answers.myAccess = access
    change({ ...now, people: [] })
    const all = await shown()
    expect(links(all)).toBe(0)
    expect(texts(all)).toEqual(['O que você pode fazer aqui mudou. Feche e abra o formulário de novo.'])
    only(all, 'Sheet').props.onDismiss!()
    expect(closed).toBe(1)
    // The right back does not bring a link the server already took back.
    answers.myAccess = 'me' in now ? inviter : owner
    change({ me: role('me' in now ? 'member' : 'owner'), invitesRevision: 9 })
    expect(links(await shown())).toBe(0)
  })

  test('with another role the link waits for the server to say what they may do', async () => {
    await create()
    let say!: (v: Json) => void
    const { request } = phone.store as { request: (m: string, p?: Record<string, Json>, d?: (v: Json) => unknown) => Promise<unknown> }
    change({ me: role('admin'), people: [], request: (m: string, ...rest: []) => (m === 'myAccess' ? new Promise((ok) => { say = ok as typeof say }) : request(m, ...rest)) })
    const all = await shown()
    expect([links(all), texts(all)]).toEqual([0, ['Carregando…']])
    say({ ...owner, role: 'admin' })
    expect(links(await shown())).toBe(3)
  })

  test('signed out, the sheet goes and its link with it', async () => {
    expect(links(await create())).toBe(3)
    change({ phase: 'signedOut' })
    expect(links(await shown())).toBe(0)
    expect(closed).toBe(1)
  })

  test("signed out, what the last person could do doesn't open a form", async () => {
    change({ loaded: false })
    await shown()
    answers.myAccess = no(true)
    change({ phase: 'signedOut', people: [] })
    await shown()
    change({ phase: 'live', loaded: true })
    expect(of(await shown(), 'FormSheet')).toEqual([])
  })
})

describe('the open invites', () => {
  const rights = new InviteRights(owner)
  const card = (r = rights) => {
    screen = h(InvitesCard, { rights: r })
  }
  const cancel = async () => {
    only(await shown(), 'SoftButton', 'Cancelar convite').props.onClick!()
    return only(await shown(), 'Confirm').props as { onConfirm: () => void; onDismiss: () => void; title: string }
  }
  /** As Confirm does with a tap. */
  const confirm = (ask: Awaited<ReturnType<typeof cancel>>) => {
    ask.onDismiss()
    ask.onConfirm()
  }
  beforeEach(() => {
    card()
    answers.openInvites = [row('A')]
  })

  test('are read again at the news of them', async () => {
    await shown()
    answers.openInvites = [row('A2', { name: 'Bia' })]
    change({ invitesRevision: 1 })
    expect(texts(await shown())).toContain('Bia')
  })

  test('cancelling asks first, and takes that one back once', async () => {
    answers.openInvites = [[row('A')], [row('A')], []] as unknown as Answer[]
    const ask = await cancel()
    expect(ask.title).toBe('Cancelar o convite pra Júlia?')
    expect(methods()).not.toContain('revokeInvite')
    confirm(ask)
    confirm(ask) // two taps
    const all = await shown()
    expect(asked.filter((a) => a.method === 'revokeInvite').map((a) => a.params)).toEqual([{ id: 'A' }])
    expect(of(all, 'Confirm')).toEqual([])
    expect(texts(all)).toContain('Nenhum convite pendente.')
    expect(phone.store.problem).toBeNull()
  })

  test('one renewed meanwhile: the person hears that nothing was cancelled, and sees the one there is now', async () => {
    answers.openInvites = [[row('A')], [row('A')], [row('A2', { name: 'Júlia, de novo' })]] as unknown as Answer[]
    answers.revokeInvite = no(false, 'not-found')
    confirm(await cancel())
    const all = await shown()
    expect(phone.store.problem).toMatch(/^Nada foi cancelado/)
    expect(texts(all)).toContain('Júlia, de novo')
    expect(only(all, 'SoftButton', 'Cancelar convite').props.enabled).toBe(true)
  })

  test('cancelled again after a lost answer: it is closed, and no one says that nothing was cancelled', async () => {
    answers.revokeInvite = [no(true), no(false, 'not-found')]
    confirm(await cancel())
    await shown()
    expect(phone.store.problem).toBe('Sem conexão')
    confirm(await cancel())
    await shown()
    expect(phone.store.problem).toMatch(/^Este convite já não está aberto/)
  })

  test('each link comes on its own, and closing one twice does not lose the next', async () => {
    answers.openInvites = [row('A'), row('B', { name: 'Bia' })]
    answers.renewInvite = [made('A2'), made('B2', CODE.replace('A', 'B'))]
    for (const again of of(await shown(), 'SoftButton', 'Gerar outro link')) again.props.onClick!()
    let all = await shown()
    expect(only(all, 'QRCode').props.value).toBe(LINK)
    const close = only(all, 'Sheet').props.onDismiss!
    close()
    close()
    all = await shown()
    expect(only(all, 'QRCode').props.value).toBe(LINK.replace('=A', '=B'))
    only(all, 'Sheet').props.onDismiss!()
    expect(links(await shown())).toBe(0)
  })

  test('a link made here goes with the right to make it', async () => {
    answers.renewInvite = made('A2')
    only(await shown(), 'SoftButton', 'Gerar outro link').props.onClick!()
    expect(links(await shown())).toBe(3)
    card(new InviteRights(inviter).within(true))
    expect(links(await shown())).toBe(0)
  })

  test('a screen reader hears whose invite each button is about', async () => {
    answers.openInvites = [row('A'), row('B', { name: null, email: 'bia@example.com' })]
    expect(of(await shown(), 'SoftButton').map((p) => p.props.label)).toEqual([
      'Gerar outro link: Júlia', 'Cancelar convite: Júlia', 'Gerar outro link: bia@example.com', 'Cancelar convite: bia@example.com',
    ])
  })

  test('signed out, nothing stays: not the list, not a link, not a question', async () => {
    answers.renewInvite = made('A2')
    only(await shown(), 'SoftButton', 'Gerar outro link').props.onClick!()
    await shown()
    await cancel()
    change({ phase: 'signedOut' })
    const all = await shown()
    expect([links(all), of(all, 'Confirm').length, of(all, 'SoftButton').length]).toEqual([0, 0, 0])
  })
})
