import { afterEach, describe, expect, test, vi } from 'vitest'
import { InviteDesk } from '../InviteDesk'
import { InviteDraft, InviteRights } from '../Invites'
import { Agent, type JSON } from '../Models'

const code = 'AbCdEfGhIjKlMnOpQrStUv'
const origin = 'https://ana.example.com'
const owner = new InviteRights({ role: 'owner', permissions: ['invite_members'] })
const inviter = new InviteRights({ role: 'member', permissions: ['invite_members'] })
const here = { agents: [new Agent({ id: 'a1', name: 'Ana' })], channels: [] }
const row = (id: string): Record<string, JSON> => ({ id, role: 'member', name: 'Júlia', about: '', createdBy: 'p1', createdAt: 1, expiresAt: 2, expired: false })
/** What the Store throws (Refusal): the server's no, or no answer at all. */
const no = (offline: boolean) => Object.assign(new Error('não'), { offline })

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
    expect(server.asked).toHaveLength(1)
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
    expect(server.asked.slice(1).map((a) => [a.method, a.params])).toEqual([['renewInvite', { id: 'A' }], ['revokeInvite', { id: 'B' }]])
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

  test('taking one back asks the server, and reads the list again', async () => {
    const { server, desk } = await opened('A')
    const work = desk.revoke(at(desk, 'A'))
    expect(server.last('revokeInvite').params).toEqual({ id: 'A' })
    server.last('revokeInvite').ok(null)
    await work
    server.last('openInvites').ok([])
    await settled()
    expect(desk.list).toEqual([])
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
