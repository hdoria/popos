// A person's devices on PostgreSQL through the web server's lines, without a database (docs/postgres-devices.md):
// device ids never carry a key or its hash; myDevices and removeDevice answer for the person the sign-in found and
// mark the asking device; once a removal committed, that device's lines (its event stream included) end, after the
// answer went out down them, and its requests are refused, while its person's other devices and everyone else's stay.
// The store's SQL against a real PostgreSQL is test/postgres-devices.test.ts.
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Pool } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { deviceIdFromHash, deviceIdOf, isDeviceId } from '../src/core/postgres/devices'
import type { RevocationLog } from '../src/core/postgres/revocations'
import { hashSecret, newKey } from '../src/core/people-rules'
import { PostgresChatPages } from '../src/server/postgres-chat'
import { serveDevices } from '../src/server/postgres-devices'
import { L } from '../src/shared/lang'
import type { Device, Person } from '../src/shared/types'
import { openPage, waitFor, type Page } from './helpers/postgres-page'

const gone = (): string => L('core.index.thatDeviceWasAlreadyDisconnected')

interface KeyRow {
  hash: string
  person_id: string
  label: string | null
  created_at: string
  last_seen: string | null
}

// Just the statements PostgresDevices sends, over rows in memory, with each transaction's statements in order.
function fakePool(keys: KeyRow[], revoked: string[], log: string[]): Pool {
  const run = async (text: string, values: unknown[] = []): Promise<{ rows: unknown[] }> => {
    const sql = text.trim().replace(/\s+/g, ' ')
    log.push(sql.split(' ')[0]!.toUpperCase())
    if (sql.startsWith('SELECT k.hash, k.label')) return { rows: keys.filter((k) => k.person_id === values[0]).sort((a, b) => Number(b.created_at) - Number(a.created_at)) }
    if (sql.startsWith('SELECT 1 FROM people')) return { rows: [{}] }
    if (sql.startsWith('SELECT hash FROM person_keys')) return { rows: keys.filter((k) => k.person_id === values[0]).map((k) => ({ hash: k.hash })) }
    if (sql.startsWith('INSERT INTO revoked_keys')) return void revoked.push(String(values[0])), { rows: [] }
    if (sql.startsWith('DELETE FROM person_keys')) {
      const at = keys.findIndex((k) => k.hash === values[0] && k.person_id === values[1])
      if (at >= 0) keys.splice(at, 1)
      return { rows: [] }
    }
    return { rows: [] }
  }
  return { query: run, connect: async () => ({ query: run, release: () => undefined }), on: () => undefined } as unknown as Pool
}

describe('devices on PostgreSQL through the web server', () => {
  const ana: Person = { id: 'ana', name: 'Ana Ficticia', role: 'owner', about: '' }
  const bia: Person = { id: 'bia', name: 'Bia Ficticia', role: 'member', about: '' }
  const people = new Map([ana, bia].map((p) => [p.id, p]))
  const key = { laptop: newKey(), phone: newKey(), bia: newKey() }
  const keys: KeyRow[] = [
    { hash: hashSecret(key.laptop), person_id: 'ana', label: 'Notebook', created_at: '1000', last_seen: '5000' },
    { hash: hashSecret(key.phone), person_id: 'ana', label: 'iPhone', created_at: '2000', last_seen: null },
    { hash: hashSecret(key.bia), person_id: 'bia', label: 'convite', created_at: '3000', last_seen: '4000' }
  ]
  const owners = new Map(keys.map((k) => [k.hash, k.person_id]))
  const revoked: string[] = []
  const log: string[] = []
  let server: Server
  let base = ''
  const pages: Page[] = []
  // A page signed in with this key: whom it opens, and the device it is, as the server's sign-in says them.
  const signedIn = (k: string): Record<string, string> => ({ cookie: `tucano=${k}` })
  const open = async (k: string): Promise<Page> => {
    const page = await openPage(base, signedIn(k), true)
    pages.push(page)
    return page
  }
  const status = async (path: string, k: string): Promise<number> => (await fetch(`${base}${path}`, { headers: { ...signedIn(k), origin: base } })).status

  beforeAll(async () => {
    const pool = fakePool(keys, revoked, log)
    const chat = new PostgresChatPages(pool, {} as RevocationLog, { installation: { name: 'Pomar' }, log: () => undefined })
    serveDevices(chat, pool)
    server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://x')
      const cookie = /(?:^|;\s*)tucano=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
      // Whom a key opened when the test began: a sign-in checked just before a removal committed.
      const who = cookie ? people.get(owners.get(hashSecret(cookie)) ?? '') : undefined
      if (!who || !chat.handles(url.pathname)) return void res.writeHead(401).end()
      chat.handle(req, res, url, who, deviceIdOf(cookie))
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    for (const page of pages) page.close()
    server?.closeAllConnections()
    await new Promise((r) => server?.close(r))
  })

  it('keeps the event stream retryable if a sign-in finishes during shutdown', async () => {
    const chat = new PostgresChatPages(fakePool([], [], []), {} as RevocationLog, { installation: { name: 'Pomar' } })
    await chat.stop()
    const draining = createServer((req, res) => chat.handle(req, res, new URL(req.url!, base), ana))
    await new Promise<void>((resolve) => draining.listen(0, '127.0.0.1', resolve))
    try {
      const origin = 'http://127.0.0.1:' + (draining.address() as AddressInfo).port
      const line = await fetch(origin + '/events', { headers: { origin } })
      expect(line.status).toBe(200)
      expect(line.headers.get('content-type')).toBe('text/event-stream')
      expect(line.headers.get('connection')).toBe('close')
      expect(await line.text()).toBe('retry: 1000\n\n')
      expect((await fetch(origin + '/rpc', { method: 'POST', headers: { origin } })).status).toBe(503)
    } finally {
      draining.closeAllConnections()
      await new Promise<void>((resolve) => draining.close(() => resolve()))
    }
  })

  it('names a device by an id that is neither its key nor its key’s hash, the same each time', () => {
    const id = deviceIdOf(key.laptop)!
    expect(isDeviceId(id)).toBe(true)
    expect(id).toBe(deviceIdFromHash(hashSecret(key.laptop)))
    expect(id).not.toContain(key.laptop)
    expect(id).not.toContain(hashSecret(key.laptop))
    expect(deviceIdOf(key.phone)).not.toBe(id)
    expect(deviceIdOf('not a key')).toBeUndefined()
    expect(deviceIdOf(undefined)).toBeUndefined()
  })

  it('lists only the asking person’s own devices, newest first, marking the one asking, with no hash or key', async () => {
    const laptop = await open(key.laptop)
    const list = await laptop.call<Device[]>('myDevices')
    expect(list).toEqual([
      { id: deviceIdOf(key.phone), label: 'iPhone', createdAt: 2000 },
      { id: deviceIdOf(key.laptop), label: 'Notebook', createdAt: 1000, seenAt: 5000, current: true }
    ])
    const text = JSON.stringify(list)
    for (const k of Object.values(key)) {
      expect(text).not.toContain(k)
      expect(text).not.toContain(hashSecret(k))
    }
    const theirs = await (await open(key.bia)).call<Device[]>('myDevices')
    expect(theirs.map((d) => d.id)).toEqual([deviceIdOf(key.bia)])
  })

  it('refuses someone else’s device, a made-up id and an id that isn’t one, the same way, and changes nothing', async () => {
    const laptop = await open(key.laptop)
    const before = keys.length
    for (const id of [deviceIdOf(key.bia), `d_${'x'.repeat(43)}`, hashSecret(key.phone)]) {
      await expect(laptop.call('removeDevice', { id })).rejects.toThrow(gone())
    }
    await expect(laptop.call('removeDevice', {})).rejects.toThrow()
    expect(keys.length).toBe(before)
    expect(revoked).toEqual([])
  })

  it('ends a disconnected device’s lines after the commit, and keeps its person’s other devices and everyone else’s', async () => {
    const laptop = await open(key.laptop)
    const phone = await open(key.phone)
    const phoneAgain = await open(key.phone)
    const bia = await open(key.bia)
    log.length = 0
    await laptop.call('removeDevice', { id: deviceIdOf(key.phone) })
    // One transaction: the key went to revoked_keys and left person_keys, its browser stopped counting apart in the
    // sign-in limits, then committed, before any line ended.
    expect(log).toEqual(['BEGIN', 'SELECT', 'SELECT', 'INSERT', 'DELETE', 'DELETE', 'COMMIT'])
    expect(revoked).toEqual([hashSecret(key.phone)])
    await waitFor('the phone’s lines end', () => phone.ended() && phoneAgain.ended())
    expect(laptop.ended()).toBe(false)
    expect(bia.ended()).toBe(false)
    // A request the disconnected device's sign-in let through just before the commit opens nothing.
    expect(await status('/events', key.phone)).toBe(401)
    expect((await laptop.call<Device[]>('myDevices')).map((d) => d.id)).toEqual([deviceIdOf(key.laptop)])
    await expect(laptop.call('removeDevice', { id: deviceIdOf(key.phone) })).rejects.toThrow(gone())
  })

  it('disconnects the device it is asked from: the answer goes out down its own line, then the line ends', async () => {
    const laptop = await open(key.laptop)
    const id = deviceIdOf(key.laptop)!
    await expect(laptop.call('removeDevice', { id })).resolves.toBeUndefined()
    await waitFor('the laptop’s line ends', () => laptop.ended())
    expect(revoked).toContain(hashSecret(key.laptop))
  })
})
