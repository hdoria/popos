// A person's devices on PostgreSQL (src/core/postgres/devices.ts, docs/postgres-devices.md), against a real database:
// each person lists and disconnects only their own; a disconnected key opens nothing from the commit on and reads as
// signed out, never as a guess, and its hash, never the key, is what revoked_keys keeps; a person removed has no
// devices to list or take out; two removals of one device let one through. The lines a removal ends are
// test/postgres-devices-web.test.ts. These tests start real PostgreSQL servers in Docker, so they run only with
// POSTGRES_PROOF=1, as the PostgreSQL proof workflow does.
import { existsSync, mkdirSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { hashSecret } from '../src/core/people-rules'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { deviceIdOf, PostgresDevices } from '../src/core/postgres/devices'
import { PostgresPeople } from '../src/core/postgres/people'
import { answerServer } from '../src/core/postgres/server-messages'
import { Doors, signIn } from '../src/server/guard'
import type { Person } from '../src/shared/types'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, type ProofInstallation, startInstallation } from './helpers/postgres-proof'

const PROOF = process.env['POSTGRES_PROOF'] === '1'

describe.skipIf(!PROOF)('a person’s devices on PostgreSQL', () => {
  let root = ''
  let pool: Pool
  let people: PostgresPeople
  let admin: PostgresAdministration
  let devices: PostgresDevices
  let n = 0

  // Someone new, come in through an invite the owner made, with the key the invite's browser got.
  const newcomer = async (): Promise<{ person: Person; key: string }> => {
    const { code } = await admin.createInvite(FIXTURE.owner, { role: 'member' })
    const out = await people.join(code, `Pessoa Ficticia ${++n}`)
    if ('error' in out) throw new Error(out.error)
    return out
  }
  const deviceKey = async (person: Person, label: string): Promise<string> => (await people.deviceKey(person.id, label))!.key

  beforeAll(async () => {
    root = join(mkdtempSync(join(tmpdir(), 'pg-devices-')), 'proof')
    mkdirSync(root)
    await prepareProof(root)
    const [alpha] = loadProof(root) as [ProofInstallation]
    pool = await startInstallation(alpha)
    people = new PostgresPeople(pool)
    admin = new PostgresAdministration(pool)
    devices = new PostgresDevices(pool)
  }, 300_000)

  afterAll(async () => {
    await pool?.end().catch(() => undefined)
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('pairs a phone without a named person as one more device of the owner', async () => {
    const before = await devices.list(FIXTURE.owner)
    const label = 'iPhone de Ana · ios'
    const phone = (await people.deviceKey(null, label))!
    expect(phone.key).toMatch(/^p_[\w-]{43}$/)
    expect(phone.person).toMatchObject({ id: FIXTURE.owner, role: 'owner' })
    expect(await people.authenticate(phone.key)).toEqual(phone.person)
    const after = await devices.list(FIXTURE.owner, deviceIdOf(phone.key))
    expect(after).toHaveLength(before.length + 1)
    expect(after.filter(d => d.current)).toMatchObject([{ id: deviceIdOf(phone.key), label }])
  }, 60_000)

  it('never falls back to the owner for an unknown or malformed person', async () => {
    const before = await devices.list(FIXTURE.owner)
    expect(await people.deviceKey('nobody', 'phone')).toBeUndefined()
    expect(await people.deviceKey(42, 'phone')).toBeUndefined()
    expect(await devices.list(FIXTURE.owner)).toEqual(before)
  }, 60_000)

  it('signs the owner in by the paired key and distinguishes a guess from a disconnected device', async () => {
    const { key } = (await people.deviceKey(null, 'phone'))!
    const lookup = async (cookie: string) => {
      const reply = await answerServer(people, { type: 'auth', key: cookie })
      if (reply?.type !== 'auth-result') throw new Error('Missing authentication reply')
      return reply
    }
    const base = { ip: '192.0.2.1', doors: new Doors(), lookup }
    expect(await signIn({ ...base, cookie: key })).toMatchObject({ status: 'person', person: { id: FIXTURE.owner, role: 'owner' } })
    expect((await signIn({ ...base, cookie: `p_${'x'.repeat(43)}` })).status).toBe('unauthorized')
    expect(await devices.remove(FIXTURE.owner, deviceIdOf(key))).toBe(true)
    expect((await signIn({ ...base, cookie: key })).status).toBe('removed')
  }, 60_000)

  it('lists only the person’s own devices, newest first, marking the asking one, without a key or a hash', async () => {
    const ana = await newcomer()
    const phone = await deviceKey(ana.person, 'iPhone')
    const bia = await newcomer()
    await people.authenticate(ana.key, 5_000)
    const list = await devices.list(ana.person.id, deviceIdOf(ana.key))
    expect(list.map((d) => [d.id, d.label, !!d.current])).toEqual([
      [deviceIdOf(phone), 'iPhone', false],
      [deviceIdOf(ana.key), 'convite', true]
    ])
    expect(list[1]!.seenAt).toBe(5_000)
    expect(list[0]!.seenAt).toBeUndefined()
    const text = JSON.stringify(list)
    for (const k of [ana.key, phone, bia.key]) {
      expect(text).not.toContain(k)
      expect(text).not.toContain(hashSecret(k))
    }
    expect((await devices.list(bia.person.id)).map((d) => d.id)).toEqual([deviceIdOf(bia.key)])
  }, 60_000)

  it('takes out only the person’s own device: someone else’s and a made-up id read as already gone', async () => {
    const ana = await newcomer()
    const bia = await newcomer()
    expect(await devices.remove(ana.person.id, deviceIdOf(bia.key))).toBe(false)
    expect(await devices.remove(ana.person.id, `d_${'x'.repeat(43)}`)).toBe(false)
    expect(await devices.remove(ana.person.id, hashSecret(ana.key))).toBe(false)
    expect(await people.authenticate(bia.key)).toMatchObject({ id: bia.person.id })
    expect(await people.authenticate(ana.key)).toMatchObject({ id: ana.person.id })
  }, 60_000)

  it('a disconnected key opens nothing from the commit on, reads as signed out, and leaves only its hash behind', async () => {
    const ana = await newcomer()
    const phone = await deviceKey(ana.person, 'iPhone')
    expect(await devices.remove(ana.person.id, deviceIdOf(phone), 7_000)).toBe(true)
    expect(await people.authenticate(phone)).toBeUndefined()
    expect(await people.removedKey(phone)).toBe(true)
    expect(await people.removedKey(ana.key)).toBe(false)
    expect(await people.authenticate(ana.key)).toMatchObject({ id: ana.person.id })
    const { rows } = await pool.query<{ hash: string; person_id: string; revoked_at: string }>('SELECT hash, person_id, revoked_at FROM revoked_keys WHERE person_id = $1', [ana.person.id])
    expect(rows).toEqual([{ hash: hashSecret(phone), person_id: ana.person.id, revoked_at: '7000' }])
    expect((await pool.query('SELECT 1 FROM person_keys WHERE hash = $1', [hashSecret(phone)])).rowCount).toBe(0)
    expect(await devices.remove(ana.person.id, deviceIdOf(phone))).toBe(false)
  }, 60_000)

  it('two removals of one device at once: one takes it out, the other finds it gone', async () => {
    const ana = await newcomer()
    const phone = await deviceKey(ana.person, 'iPhone')
    const out = await Promise.all([devices.remove(ana.person.id, deviceIdOf(phone)), devices.remove(ana.person.id, deviceIdOf(phone))])
    expect(out.filter(Boolean)).toHaveLength(1)
    expect((await pool.query('SELECT 1 FROM revoked_keys WHERE hash = $1', [hashSecret(phone)])).rowCount).toBe(1)
  }, 60_000)

  it('pairs an invited member’s phone alongside their browser and ends access on both when they are removed', async () => {
    const ana = await newcomer()
    const phone = await deviceKey(ana.person, 'iPhone · ios')
    expect(await people.authenticate(phone)).toMatchObject({ id: ana.person.id, role: 'member' })
    expect((await devices.list(ana.person.id)).map(d => d.id).sort()).toEqual([deviceIdOf(ana.key), deviceIdOf(phone)].sort())
    await admin.removePerson(FIXTURE.owner, ana.person.id)
    for (const key of [ana.key, phone]) {
      expect(await people.authenticate(key)).toBeUndefined()
      expect(await people.removedKey(key)).toBe(true)
      expect(await devices.remove(ana.person.id, deviceIdOf(key))).toBe(false)
    }
    expect(await people.deviceKey(ana.person.id, 'another phone')).toBeUndefined()
    expect(await devices.list(ana.person.id)).toEqual([])
  }, 60_000)
})
