import { afterEach, describe, expect, test, vi } from 'vitest'
import { InviteDesk } from '../InviteDesk'
import { InviteDraft, InviteRights, InviteTeam } from '../Invites'
import { Agent, type JSON } from '../Models'

const code = 'AbCdEfGhIjKlMnOpQrStUv'
const origin = 'https://ana.example.com'
const owner = new InviteRights({ role: 'owner', permissions: ['invite_members'] })
const inviter = new InviteRights({ role: 'member', permissions: ['invite_members'] })
const here = { agents: [new Agent({ id: 'a1', name: 'Ana' })], channels: [], teams: InviteTeam.list([{ id: 't1', name: 'Vendas', right: 'edit' }]) }
const row = (id: string): Record<string, JSON> => ({ id, role: 'member', name: 'Júlia', about: '', createdBy: 'p1', createdAt: 1, expiresAt: 2, expired: false })
/** What the Store throws (Refusal): the server's no, or no answer at all. */
const no = (offline: boolean, code: string | null = null) => Object.assign(new Error('não'), { offline, code })
const notFound = () => no(false, 'not-found')

/** A server whose answers wait until the test gives them. */
class Server {
  readonly asked: { method: string; params: Readonly<Record<string, JSON>>; ok: (v: JSON) => void; fail: (e: Error) => void }[] = []
  request(method: string, params: Record<string, JSON>): Promise<JSON | null> {
    return new Promise((ok, fail) => this.asked.push({ method, params, ok, fail }))
  }
  get methods(): string[] {
    return this.asked.map((a) => a.method)
  }
  /** The latest call of this method. */
  last(method: string) {
    const found = this.asked.filter((a) => a.method === method).at(-1)
    if (!found) throw new Error(`never asked: ${method}`)
    return found
  }
}
const settled = () => new Promise((r) => setTimeout(r, 0))

async function opened(...ids: string[]) {
  const server = new Server()
  const desk = new InviteDesk(server, origin)
  const reading = desk.read()
  server.last('openInvites').ok(ids.map(row))
  await reading
  return { server, desk }
}
const at = (desk: InviteDesk, id: string) => desk.list!.find((i) => i.id === id)!

afterEach(() => vi.restoreAllMocks())

/** Making, renewing and taking back invites, and the list of the ones open. */
describe('InviteDeskTests', () => {
  test("a member's invite says what they see, picked or not, and two taps send it once", async () => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    const first = desk.make(new InviteDraft(), owner, owner, here)
    expect(desk.sending).toBe(true)
    expect(await desk.make(new InviteDraft(), owner, owner, here)).toBeNull()
    expect(server.asked.map((a) => [a.method, a.params])).toEqual([
      ['invitePerson', { role: 'member', access: { mode: 'picked', sectors: [], agents: [], channels: [] } }],
    ])
    server.last('invitePerson').ok({ id: 'h9', code, expiresAt: 9, mail: 'waiting' })
    const made = await first
    expect([made?.link, made?.mail]).toEqual([`${origin}/?invite=${code}`, 'waiting'])
    // Made: this desk's form is over, whatever is tapped before it closes.
    expect(await desk.make(new InviteDraft(), owner, owner, here)).toBeNull()
    expect(server.methods).toEqual(['invitePerson', 'openInvites'])
  })

  test('nothing goes up while the choices or the rights are not the ones on screen', async () => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    const gone = new InviteDraft({ agents: ['a2'] })
    expect(desk.blocked(gone, owner, owner, here)).toBe('choices')
    const now = [null, new InviteRights({ role: 'admin', permissions: ['invite_members'] }), new InviteRights({ role: 'owner' }), owner.within(true)]
    for (const r of now) expect(desk.blocked(new InviteDraft(), owner, r, here)).toBe('rights')
    expect(desk.blocked(new InviteDraft(), owner, owner, here)).toBeNull()
    // Opened by a member, who says no access: as an administrator now, that would open everything.
    expect(await desk.make(new InviteDraft(), inviter, owner, here)).toBeNull()
    expect(await desk.make(gone, owner, owner, here)).toBeNull()
    expect(server.asked).toEqual([])
  })

  test("the server's no lets the person try again", async () => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    const first = desk.make(new InviteDraft(), owner, owner, here)
    server.last('invitePerson').fail(no(false))
    await expect(first).rejects.toThrow('não')
    expect([desk.sending, desk.unsure]).toEqual([false, false])
    void desk.make(new InviteDraft(), owner, owner, here)
    expect(server.methods).toEqual(['invitePerson', 'invitePerson'])
  })

  test.each([
    ['no answer', (s: Server) => s.last('invitePerson').fail(no(true))],
    ['an answer that cannot be read', (s: Server) => s.last('invitePerson').ok({ id: 'h9' })],
  ])('after %s the invite may be there: the list first, and the person says to go on', async (_, answer) => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    const first = desk.make(new InviteDraft(), owner, owner, here)
    answer(server)
    await settled()
    expect(server.methods).toEqual(['invitePerson', 'openInvites'])
    server.last('openInvites').ok([row('h9')])
    expect(await first).toBeNull()
    expect([desk.unsure, desk.sending, desk.list?.length]).toEqual([true, false, 1])
    expect(await desk.make(new InviteDraft(), owner, owner, here)).toBeNull()
    expect(server.methods).toHaveLength(2)
    desk.checked()
    void desk.make(new InviteDraft(), owner, owner, here)
    expect(server.methods).toEqual(['invitePerson', 'openInvites', 'invitePerson'])
  })

  test('without the list there is nothing checked', async () => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    const first = desk.make(new InviteDraft(), owner, owner, here)
    server.last('invitePerson').fail(no(true))
    await settled()
    server.last('openInvites').fail(no(true))
    await first
    desk.checked()
    expect([desk.unsure, desk.lost]).toEqual([true, true])
  })

  test('an invite being renewed stays held through another one failing, until the list has its new id', async () => {
    const { server, desk } = await opened('A', 'B')
    const renewing = desk.renew(at(desk, 'A'))
    const canceling = desk.revoke(at(desk, 'B'))
    server.last('openInvites').ok([row('A'), row('B')])
    await settled()
    expect(server.asked.slice(1).map((a) => [a.method, a.params])).toEqual([['renewInvite', { id: 'A' }], ['openInvites', {}], ['revokeInvite', { id: 'B' }]])
    server.last('revokeInvite').fail(no(false))
    await expect(canceling).rejects.toThrow('não')
    // B failed, and the list was read again: B is free, A still on its way.
    server.last('openInvites').ok([row('A'), row('B')])
    await settled()
    expect([desk.holds('A'), desk.holds('B')]).toEqual([true, false])
    await desk.revoke(at(desk, 'A'))
    expect(server.methods.filter((m) => m === 'revokeInvite')).toHaveLength(1)

    server.last('renewInvite').ok({ id: 'A2', code, expiresAt: 9 })
    expect((await renewing)?.link).toContain(code)
    expect(desk.holds('A')).toBe(true) // the row still has the id from before
    server.last('openInvites').ok([row('A2'), row('B')])
    await settled()
    expect([desk.holds('A'), desk.holds('A2')]).toEqual([false, false])
    void desk.revoke(at(desk, 'A2'))
    server.last('openInvites').ok([row('A2'), row('B')])
    await settled()
    expect(server.last('revokeInvite').params).toEqual({ id: 'A2' })
  })

  test('a renewal with no answer holds the invite until a list from after it', async () => {
    const { server, desk } = await opened('A')
    const early = desk.read() // asked before the answer is lost
    const before = server.last('openInvites')
    const renewing = desk.renew(at(desk, 'A'))
    server.last('renewInvite').fail(no(true))
    await expect(renewing).rejects.toThrow('não')
    before.ok([row('A')])
    await settled()
    expect(desk.holds('A')).toBe(true)
    server.last('openInvites').ok([row('A2')]) // it had been made
    await early
    expect(desk.list?.map((i) => i.id)).toEqual(['A2'])
    expect(desk.holds('A')).toBe(false)
  })

  test('a burst of news is one reading on its way and one more, and each ends with the last', async () => {
    const { server, desk } = await opened('A')
    const all = Promise.all([desk.read(), desk.read(), desk.read()])
    expect(server.methods).toHaveLength(2)
    server.last('openInvites').ok([row('A')])
    await settled()
    expect(server.methods).toHaveLength(3)
    server.last('openInvites').ok([row('B')])
    await all
    expect(desk.list?.map((i) => i.id)).toEqual(['B'])
    expect(server.methods).toHaveLength(3)
  })

  test('a list asked before the doubt settles nothing', async () => {
    const { server, desk } = await opened()
    void desk.read()
    const before = server.last('openInvites')
    const first = desk.make(new InviteDraft(), owner, owner, here)
    server.last('invitePerson').fail(no(true))
    await settled()
    before.ok([])
    await settled()
    desk.checked()
    expect([desk.unsure, desk.sending]).toEqual([true, true])
    server.last('openInvites').ok([row('h9')])
    expect(await first).toBeNull()
    expect([desk.unsure, desk.sending, desk.list?.length]).toEqual([true, false, 1])
  })

  test('taking one back looks at the list, asks the server, and reads the list again', async () => {
    const { server, desk } = await opened('A')
    const work = desk.revoke(at(desk, 'A'))
    expect([server.methods, desk.holds('A')]).toEqual([['openInvites', 'openInvites'], true])
    server.last('openInvites').ok([row('A')])
    await settled()
    expect(server.last('revokeInvite').params).toEqual({ id: 'A' })
    server.last('revokeInvite').ok(null)
    expect(await work).toBe('done')
    server.last('openInvites').ok([])
    await settled()
    expect(desk.list).toEqual([])
  })

  test('taking back one that got another link somewhere else says so, and asks nothing', async () => {
    const { server, desk } = await opened('A')
    const work = desk.revoke(at(desk, 'A'))
    server.last('openInvites').ok([row('A2')])
    expect(await work).toBe('gone')
    expect(server.methods).toEqual(['openInvites', 'openInvites'])
    expect([desk.list?.map((i) => i.id), desk.holds('A')]).toEqual([['A2'], false])
  })

  test('one that got another link between the look and the asking says so, with the list of now', async () => {
    const { server, desk } = await opened('A')
    const work = desk.revoke(at(desk, 'A'))
    server.last('openInvites').ok([row('A')])
    await settled()
    server.last('revokeInvite').fail(notFound())
    await settled()
    expect(desk.holds('A')).toBe(true) // the list on screen is still the one from before
    server.last('openInvites').ok([row('A2')])
    expect(await work).toBe('gone')
    expect([desk.list?.map((i) => i.id), desk.holds('A'), server.methods.length]).toEqual([['A2'], false, 4])
  })

  test('refused for another reason, the person hears that reason', async () => {
    const { server, desk } = await opened('A')
    const work = desk.revoke(at(desk, 'A'))
    server.last('openInvites').ok([row('A')])
    await settled()
    server.last('revokeInvite').fail(no(false, 'not-allowed'))
    await expect(work).rejects.toThrow('não')
  })

  test('whoever cancelled it once is never told that nothing was cancelled', async () => {
    const { server, desk } = await opened('A')
    const a = at(desk, 'A')
    const work = desk.revoke(a)
    expect(await desk.revoke(a)).toBeNull() // two taps
    server.last('openInvites').ok([row('A')])
    await settled()
    server.last('revokeInvite').ok(null)
    expect(await work).toBe('done')
    server.last('openInvites').ok([])
    await settled()
    expect(await desk.revoke(a)).toBe('done') // a tap on what was still drawn
    expect(server.methods).toEqual(['openInvites', 'openInvites', 'revokeInvite', 'openInvites'])
  })

  test.each([
    ['the list', async (server: Server) => server.last('openInvites').ok([])],
    [
      "the server's no",
      async (server: Server) => {
        server.last('openInvites').ok([row('A')])
        await settled()
        server.last('revokeInvite').fail(notFound())
        await settled()
        server.last('openInvites').ok([])
      },
    ],
  ])('cancelled again after a lost answer, and closed by %s: it is closed, and no one says that nothing was cancelled', async (_, closed) => {
    const { server, desk } = await opened('A')
    const first = desk.revoke(at(desk, 'A'))
    server.last('openInvites').ok([row('A')])
    await settled()
    server.last('revokeInvite').fail(no(true))
    await expect(first).rejects.toThrow('não')
    server.last('openInvites').ok([row('A')]) // the server hadn't got to it yet
    await settled()
    const again = desk.revoke(at(desk, 'A'))
    await closed(server)
    expect(await again).toBe('closed')
  })

  test('without the list nothing is taken back, and the person hears why', async () => {
    const { server, desk } = await opened('A')
    const work = desk.revoke(at(desk, 'A'))
    server.last('openInvites').fail(no(true))
    await expect(work).rejects.toThrow('não')
    expect(server.methods).toEqual(['openInvites', 'openInvites'])
    expect([desk.lost, desk.holds('A')]).toEqual([true, false])
  })

  test('each link waits its turn on screen, in the order they came', async () => {
    const { server, desk } = await opened('A', 'B')
    const both = [desk.renew(at(desk, 'A')), desk.renew(at(desk, 'B'))]
    const [a, b] = server.asked.slice(1)
    b.ok({ id: 'B2', code: code.replace('A', 'B'), expiresAt: 9 })
    await both[1]
    a.ok({ id: 'A2', code, expiresAt: 9 })
    await both[0]
    expect(desk.ready).toEqual([await both[1], await both[0]])
    expect(new Set(desk.ready.map((m) => m.id)).size).toBe(2)
    const [shown, next] = desk.ready
    desk.sent(shown!.id)
    desk.sent(shown!.id) // two taps close one, not the next unseen
    expect(desk.ready.map((m) => m.link)).toEqual([`${origin}/?invite=${code}`])
    desk.sent(next!.id)
    expect(desk.ready).toEqual([])
  })

  test('a link ready to send says whom it is for: the role, what they do, what they see and their teams', async () => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    const making = desk.make(new InviteDraft({ about: ' financeiro ', teams: ['t1'] }), owner, owner, here)
    server.last('invitePerson').ok({ id: 'h9', code, expiresAt: 9 })
    expect((await making)?.summary).toEqual({ role: 'member', about: 'financeiro', sees: 'picked', teams: ['Vendas'] })
    server.last('openInvites').ok([{ ...row('A'), about: 'vendas', teams: ['Suporte'] }])
    await settled()
    const renewing = desk.renew(at(desk, 'A'))
    server.last('renewInvite').ok({ id: 'A2', code, expiresAt: 9 })
    expect((await renewing)?.summary).toEqual({ role: 'member', about: 'vendas', sees: null, teams: ['Suporte'] })
  })

  test('a link just made says what the server kept: the names as it writes them, and the teams as they are called now', async () => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    const making = desk.make(new InviteDraft({ name: ' Ana \u200b  Prado ', about: 'cuida  de tudo', email: 'Ana@Example.com', teams: ['t1'] }), owner, owner, here)
    server.last('invitePerson').ok({ id: 'h9', code, expiresAt: 9 })
    const made = await making
    // Until the list comes, the rule the server has for names.
    expect([made?.name, made?.summary.teams]).toEqual(['Ana Prado', ['Vendas']])
    server.last('openInvites').ok([row('A'), { ...row('h9'), name: 'Ana Prado', about: 'cuida  de tudo', email: 'ana@example.com', teams: ['Comercial'] }])
    await settled()
    expect(desk.ready).toHaveLength(1)
    const [kept] = desk.ready
    expect(kept).toMatchObject({ id: made?.id, name: 'Ana Prado', email: 'ana@example.com', summary: { role: 'member', about: 'cuida  de tudo', sees: 'picked', teams: ['Comercial'] } })
    expect(kept?.link).toBe(made?.link)
  })

  test('a list that does not have it yet, or never came, leaves what is said of a link', async () => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    const making = desk.make(new InviteDraft({ name: 'Ana' }), owner, owner, here)
    server.last('invitePerson').ok({ id: 'h9', code, expiresAt: 9 })
    await making
    server.last('openInvites').ok([row('A')])
    await settled()
    void desk.read()
    server.last('openInvites').fail(no(true))
    await settled()
    expect(desk.ready.map((m) => m.name)).toEqual(['Ana'])
  })

  test.each([
    ['may invite no more', new InviteRights({ role: 'owner' }), 'member', true],
    ['sees less now', inviter.within(true), 'member', true],
    ['is no longer the owner', new InviteRights({ role: 'admin', permissions: ['invite_members'] }), 'admin', false],
    ['may not say what others see', inviter, 'member', false],
  ] as const)('whoever %s loses the link on screen, and it does not come back', async (_, after, role, seesAll) => {
    const server = new Server()
    let drawn = 0
    const desk = new InviteDesk(server, origin, () => (drawn += 1))
    desk.follow(owner)
    const making = desk.make(new InviteDraft({ role, seesAll }), owner, owner, here)
    expect(desk.face).toBe('form')
    server.last('invitePerson').ok({ id: 'h9', code, expiresAt: 9 })
    const made = await making
    expect([desk.face, desk.link]).toEqual([made, made])
    // While no one knows what they may do, the link doesn't show.
    desk.follow(null)
    expect([desk.face, desk.link]).toEqual(['waiting', null])
    desk.follow(owner)
    expect(desk.face).toBe(made)
    const before = drawn
    desk.follow(after)
    desk.follow(after)
    expect([desk.face, desk.link, desk.ready, drawn]).toEqual(['taken', null, [], before + 1])
    desk.follow(owner)
    expect(desk.face).toBe('taken')
  })

  test('a link that comes after the right to make it is gone never shows', async () => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    desk.follow(owner)
    const making = desk.make(new InviteDraft(), owner, owner, here)
    desk.follow(new InviteRights({ role: 'owner' }))
    server.last('invitePerson').ok({ id: 'h9', code, expiresAt: 9 })
    expect(await making).toBeNull()
    expect([desk.face, desk.ready]).toEqual(['taken', []])
  })

  test('a link that whoever made it could still make stays', async () => {
    const server = new Server()
    const desk = new InviteDesk(server, origin)
    desk.follow(owner)
    const making = desk.make(new InviteDraft({ seesAll: true }), owner, owner, here)
    server.last('invitePerson').ok({ id: 'h9', code, expiresAt: 9 })
    const made = await making
    desk.follow(inviter)
    expect(desk.face).toBe(made)
  })

  test('signed out, nothing stays: not the list, not a link, not one still on its way', async () => {
    const { server, desk } = await opened('A', 'B', 'C')
    const first = desk.renew(at(desk, 'A'))
    server.last('renewInvite').ok({ id: 'A2', code, expiresAt: 9 })
    await first
    const late = desk.renew(at(desk, 'B'))
    const refusedLate = desk.renew(at(desk, 'C'))
    const asked = server.asked.length
    desk.close()
    expect([desk.list, desk.ready, desk.lost, desk.holds('A'), desk.holds('B')]).toEqual([null, [], false, false, false])
    server.asked.filter((a) => a.method === 'renewInvite')[1].ok({ id: 'B2', code, expiresAt: 9 })
    server.last('renewInvite').fail(no(false))
    server.last('openInvites').ok([row('A2'), row('B2')])
    expect([await late, await refusedLate]).toEqual([null, null])
    await settled()
    expect([desk.list, desk.ready, server.asked.length]).toEqual([null, [], asked])
    // Signed in again, the desk works.
    const reading = desk.read()
    server.last('openInvites').ok([row('Z')])
    await reading
    expect(desk.list?.map((i) => i.id)).toEqual(['Z'])
  })

  test('signed out while an invite is made or taken back, nothing follows', async () => {
    for (const answer of [(s: Server) => s.last('invitePerson').ok({ id: 'h9', code, expiresAt: 9 }), (s: Server) => s.last('invitePerson').fail(no(true))]) {
      const server = new Server()
      const desk = new InviteDesk(server, origin)
      const making = desk.make(new InviteDraft(), owner, owner, here)
      desk.close()
      answer(server)
      expect(await making).toBeNull()
      expect([desk.ready, desk.unsure, desk.sending, server.methods]).toEqual([[], false, false, ['invitePerson']])
    }
    const { server, desk } = await opened('A')
    const work = desk.revoke(at(desk, 'A'))
    desk.close()
    server.last('openInvites').ok([row('A')])
    expect(await work).toBeNull()
    expect(server.methods).toEqual(['openInvites', 'openInvites'])
  })

  test('offline the last list stays; refused, it goes', async () => {
    const { server, desk } = await opened('A')
    let reading = desk.read()
    server.last('openInvites').fail(no(true))
    await reading
    expect([desk.list?.length, desk.lost]).toEqual([1, true])
    reading = desk.read()
    server.last('openInvites').fail(no(false))
    await reading
    expect([desk.list, desk.lost]).toEqual([null, true])
  })

  test('the code goes to no log and shows in nothing printed', async () => {
    const said: unknown[] = []
    for (const kind of ['log', 'info', 'warn', 'error', 'debug'] as const) vi.spyOn(console, kind).mockImplementation((...all) => void said.push(...all))
    const { server, desk } = await opened('A')
    const making = desk.make(new InviteDraft(), owner, owner, here)
    server.last('invitePerson').ok({ id: 'h9', code, expiresAt: 9 })
    const renewing = desk.renew(at(desk, 'A'))
    server.last('renewInvite').ok({ id: 'A2', code, expiresAt: 9 })
    const both = [await making, await renewing]
    expect(both.map((m) => m?.link.includes(code))).toEqual([true, true])
    expect(said).toEqual([])
    expect(JSON.stringify([both, desk])).not.toContain(code)
  })

  test('each change is told, so the screen draws it', async () => {
    const server = new Server()
    const seen: boolean[] = []
    const desk: InviteDesk = new InviteDesk(server, origin, () => seen.push(desk.sending))
    const first = desk.make(new InviteDraft(), owner, owner, here)
    server.last('invitePerson').fail(no(false))
    await first.catch(() => {})
    expect(seen).toEqual([true, false])
  })
})
