import { describe, expect, test } from 'vitest'
import { InviteAccess } from '../InviteAccess'
import type { JSON } from '../Models'

/** A server whose answers wait until the test gives them. */
class Server {
  readonly asked: { method: string; ok: (v: JSON) => void; fail: () => void }[] = []
  request(method: string): Promise<JSON | null> {
    return new Promise((ok, fail) => this.asked.push({ method, ok, fail: () => fail(new Error('não')) }))
  }
}
const settled = () => new Promise((r) => setTimeout(r, 0))
const said = (role: string, permissions = ['invite_members']): JSON => ({ role, permissions })
const me = (role: string, limited = false) => ({ role, limited })

async function reading(...answers: (JSON | null)[]) {
  const server = new Server()
  const access = new InviteAccess()
  for (const a of answers) {
    const work = access.read(server)
    const asked = server.asked.at(-1)!
    if (a === null) asked.fail()
    else asked.ok(a)
    await work
  }
  return { server, access }
}

/** What someone may do about invites, and when it stops counting. */
describe('InviteAccessTests', () => {
  test('no one has rights before the server says them, whatever their role', async () => {
    const server = new Server()
    const access = new InviteAccess()
    void access.read(server)
    expect(server.asked.map((a) => a.method)).toEqual(['myAccess'])
    expect([access.rights(me('owner')), access.form(me('owner'), true)]).toEqual([null, 'waiting'])
  })

  test('the rights stop with the role they were said for, and with the person signed out', async () => {
    const { access } = await reading(said('admin'))
    expect(access.rights(me('admin'))?.issues).toBe(true)
    expect(access.rights(me('member'))).toBeNull()
    expect(access.rights(null)).toBeNull()
  })

  test('someone who sees less than all makes no invite', async () => {
    const { access } = await reading(said('member'))
    expect(access.rights(me('member', true))?.issues).toBe(false)
    expect(access.form(me('member', true), true)).toBe('refused')
  })

  test('the form waits for what is on screen to be live, and for the rights', async () => {
    const { access } = await reading(said('owner'))
    expect(access.form(me('owner'), false)).toBe('waiting')
    expect(access.form(me('owner'), true)).toEqual(access.rights(me('owner')))
    expect((await reading(said('owner', []))).access.form(me('owner'), true)).toBe('refused')
    expect((await reading(null)).access.form(me('owner'), true)).toBe('lost')
  })

  test('a reading that fails leaves what was said, and the next one clears it', async () => {
    const { access, server } = await reading(said('owner'), null)
    expect([access.lost, access.rights(me('owner'))?.issues]).toEqual([true, true])
    const again = access.read(server)
    server.asked.at(-1)!.ok(said('owner', []))
    await again
    expect([access.lost, access.rights(me('owner'))?.issues]).toEqual([false, false])
  })

  test('news while a reading is on its way asks again, and the older answer is not shown', async () => {
    const server = new Server()
    let drawn = 0
    const access = new InviteAccess(() => drawn++)
    const all = Promise.all([access.read(server), access.read(server), access.read(server)])
    expect(server.asked).toHaveLength(1)
    server.asked[0].ok(said('owner'))
    await settled()
    expect([server.asked.length, access.rights(me('owner')), drawn]).toEqual([2, null, 0])
    server.asked[1].ok(said('owner', []))
    await all
    expect([server.asked.length, access.rights(me('owner'))?.reads, drawn]).toEqual([2, false, 1])
  })

  test('signed out, what was said is forgotten, and an answer still on its way comes to nothing', async () => {
    const { access, server } = await reading(said('owner'))
    void access.read(server)
    const late = server.asked.at(-1)!
    access.close()
    expect(access.rights(me('owner'))).toBeNull()
    // Someone else signs in: they wait for their own.
    const theirs = access.read(server)
    expect(server.asked).toHaveLength(3)
    late.ok(said('owner'))
    await settled()
    expect(access.rights(me('owner'))).toBeNull()
    server.asked[2].ok(said('owner', []))
    await theirs
    expect(access.rights(me('owner'))?.reads).toBe(false)
  })
})
