// The server's pairing page and POST on loopback with a real code file, PostgreSQL keys and
// signed-in event streams. A preview must leave the code for the person who presses the button.
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Pool } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { PostgresAdministration } from '../src/core/postgres/administration'
import { deviceIdOf, type PostgresDevices } from '../src/core/postgres/devices'
import { PostgresPeople } from '../src/core/postgres/people'
import { answerServer } from '../src/core/postgres/server-messages'
import { redeemCode, thisDevice } from '../src/main/redeem'
import { Doors, MAX_FAILS, signIn } from '../src/server/guard'
import { PairCodes } from '../src/server/pair-codes'
import { pairLinkPage, pairPost, prefetching, type PairDoor } from '../src/server/pair-http'
import { PostgresChatPages } from '../src/server/postgres-chat'
import { serveDevices } from '../src/server/postgres-devices'
import { PRODUCT } from '../src/shared/product'
import type { Snapshot } from '../src/shared/rpc'
import { parsePairing } from '../src/shared/servers'
import type { Device } from '../src/shared/types'
import { openPage, type Page, waitFor } from './helpers/postgres-page'
import { cleanProof, defaultRevocations, discardRevocations, FIXTURE, loadProof, prepareProof, revocationsOf, startInstallation } from './helpers/postgres-proof'

const hashOf = (key: string): string => createHash('sha256').update(key).digest('base64url')

const form = (host: string, code: string, origin = `http://${host}`): RequestInit => ({
  method: 'POST',
  redirect: 'manual',
  headers: { 'content-type': 'application/x-www-form-urlencoded', origin },
  body: new URLSearchParams({ code }).toString()
})

it('knows a prefetch or prerender from a visit', () => {
  const r = (headers: Record<string, string>) => ({ headers })
  expect(prefetching(r({ 'sec-purpose': 'prefetch' }))).toBe(true)
  expect(prefetching(r({ 'sec-purpose': 'prefetch;prerender' }))).toBe(true)
  expect(prefetching(r({ purpose: 'prefetch' }))).toBe(true)
  expect(prefetching(r({ 'x-purpose': 'preview' }))).toBe(true)
  expect(prefetching(r({ 'x-moz': 'prefetch' }))).toBe(true)
  expect(prefetching(r({}))).toBe(false)
})

describe.skipIf(process.env['POSTGRES_PROOF'] !== '1')('pairing links and devices on PostgreSQL', () => {
  const owner = FIXTURE.owner
  const ip = '10.0.0.1'
  const tabs: Page[] = []
  let dir = ''
  let root = ''
  let pool: Pool
  let server: Server
  let chat: PostgresChatPages
  let people: PostgresPeople
  let devices: PostgresDevices
  let guest: string
  let base: string
  let host: string
  let codes: PairCodes
  let doors: Doors
  let door: PairDoor

  async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', base)
    if (url.pathname === '/pair' && req.method === 'POST') return pairPost(door, req, res, ip)
    const code = url.searchParams.get('code')
    if (code !== null && req.method === 'GET' && url.pathname === '/') return pairLinkPage(door, req, res, ip, code)
    if (!chat.handles(url.pathname)) return void res.writeHead(404).end()
    const cookie = /(?:^|;\s*)tucano=([^;]+)/.exec(req.headers.cookie ?? '')?.[1]
    const auth = await signIn({
      cookie, doors, ip,
      lookup: async (key) => {
        const answer = await answerServer(people, { type: 'auth', key })
        return answer?.type === 'auth-result' ? answer : undefined
      }
    })
    if (auth.status !== 'person') return void res.writeHead(auth.status === 'blocked' ? 429 : 401).end()
    chat.handle(req, res, url, auth.person, deviceIdOf(cookie))
  }

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'pg-pair-link-'))
    root = join(dir, 'proof')
    await prepareProof(root)
    const installation = loadProof(root)[0]!
    pool = await startInstallation(installation)
    people = new PostgresPeople(pool)
    await new PostgresAdministration(pool).renameSelf(owner, { name: 'Ana' })
    const invite = await people.createInvite({ id: owner }, { role: 'member' })
    const joined = await people.join(invite.code, 'Bia')
    if ('error' in joined) throw new Error(joined.error)
    guest = joined.person.id
    chat = new PostgresChatPages(pool, revocationsOf(installation), { installation: { name: installation.identity.name } })
    devices = serveDevices(chat, pool)
    await chat.start()
    server = createServer((req, res) => {
      void serve(req, res).catch(() => res.writeHead(500).end())
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    host = `127.0.0.1:${(server.address() as AddressInfo).port}`
    base = `http://${host}`
  }, 300_000)

  beforeEach(async () => {
    codes = new PairCodes(join(dir, 'pair-codes.json'))
    doors = new Doors()
    const names = new Map((await people.people()).map(p => [p.id, p.name]))
    door = {
      base: '/', codes, doors,
      mint: async (person, label) => {
        const answer = await answerServer(people, { type: 'device-key', person, label })
        return answer?.type === 'device-key-result' ? answer.data.key : undefined
      },
      owner: () => names.get(owner)!,
      nameOf: person => names.get(person ?? owner)
    }
  })

  afterEach(async () => {
    for (const page of tabs.splice(0)) page.close()
    rmSync(join(dir, 'pair-codes.json'), { force: true })
    for (const device of await devices.list(owner)) await devices.remove(owner, device.id)
  })

  afterAll(async () => {
    await chat?.stop()
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
    await pool?.end()
    if (root && existsSync(join(root, 'proof.json'))) await cleanProof(root)
    if (root) discardRevocations(defaultRevocations(root))
  }, 120_000)

  it('a plain GET, a prefetch and a link preview spend nothing and make no device', async () => {
    const { code } = codes.make(null)
    const plain = await fetch(`${base}/?code=${code}`, { redirect: 'manual' })
    expect(plain.status).toBe(200)
    expect(plain.headers.get('set-cookie')).toBeNull()
    expect(plain.headers.get('cache-control')).toBe('no-store, no-transform')
    const html = await plain.text()
    expect(html).toContain(`Entrar no ${PRODUCT.displayName} de Ana`)
    expect(html).toContain('Entrar neste navegador · Sign in on this browser')
    expect(html).toContain('method="post" action="./pair"')
    for (const headers of <Record<string, string>[]>[{ 'sec-purpose': 'prefetch;prerender' }, { purpose: 'prefetch' }, { 'user-agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' }, { 'user-agent': 'WhatsApp/2.23.20.0' }, { 'user-agent': 'facebookexternalhit/1.1' }]) {
      const r = await fetch(`${base}/?code=${code}`, { headers, redirect: 'manual' })
      expect(r.headers.get('set-cookie')).toBeNull()
      expect([200, 503]).toContain(r.status)
    }
    expect(await devices.list(owner)).toHaveLength(0)
    expect(codes.peek(code)).toMatchObject({ person: null }) // still good
  })

  it("says whom the browser signs in as, someone invited's code included", async () => {
    const { code } = codes.make(guest)
    const html = await (await fetch(`${base}/?code=${code}`)).text()
    expect(html).toContain('<b>Bia</b>')
    const paired = await fetch(`${base}/pair`, form(host, code))
    const key = /tucano=(p_[\w-]{43})/.exec(paired.headers.get('set-cookie') ?? '')?.[1]
    expect((await people.authenticate(key))?.id).toBe(guest)
    expect(await devices.list(owner)).toHaveLength(0)
  })

  it('the POST spends it once: a cookie and a device; a second POST gets 410', async () => {
    const { code } = codes.make(null)
    await fetch(`${base}/?code=${code}`) // a preview got there first
    const r = await fetch(`${base}/pair`, form(host, code))
    expect(r.status).toBe(302)
    expect(r.headers.get('location')).toBe('/')
    const key = /tucano=(p_[\w-]{43})/.exec(r.headers.get('set-cookie') ?? '')?.[1]
    expect(key).toBeDefined()
    expect((await people.authenticate(key))?.id).toBe(owner)
    expect(await devices.list(owner)).toHaveLength(1)
    const again = await fetch(`${base}/pair`, form(host, code))
    expect(again.status).toBe(410)
    expect(again.headers.get('set-cookie')).toBeNull()
    expect(await devices.list(owner)).toHaveLength(1)
    // And now the link itself says so.
    const used = await fetch(`${base}/?code=${code}`)
    expect(used.status).toBe(410)
    expect(await used.text()).toContain('já foi usado ou passou do prazo')
  })

  it("refuses another site's form, and spends nothing", async () => {
    const { code } = codes.make(null)
    expect((await fetch(`${base}/pair`, form(host, code, 'https://evil.example'))).status).toBe(403)
    expect((await fetch(`${base}/pair`, form(host, code, 'null'))).status).toBe(403)
    expect(await devices.list(owner)).toHaveLength(0)
    expect(codes.peek(code)).toBeDefined()
  })

  it('counts a wrong or late code as a guess, the same at the link and at the form; a good one costs none', async () => {
    const { code } = codes.make(null)
    for (let i = 0; i < MAX_FAILS + 3; i++) expect((await fetch(`${base}/?code=${code}`)).status).toBe(200)
    expect(doors.blocked('join', ip)).toBe(false)
    for (let i = 0; i < MAX_FAILS / 2; i++) expect((await fetch(`${base}/?code=${'x'.repeat(24)}`)).status).toBe(410)
    for (let i = 0; i < MAX_FAILS / 2 - 1; i++) expect((await fetch(`${base}/pair`, form(host, 'y'.repeat(24)))).status).toBe(410)
    expect((await fetch(`${base}/?code=short`)).status).toBe(410)
    expect(doors.blocked('join', ip)).toBe(true)
    expect((await fetch(`${base}/?code=${code}`)).status).toBe(429) // a waiting address reads nothing, not even a good code
    expect((await fetch(`${base}/pair`, form(host, code))).status).toBe(429)
    // And the good code is still unspent.
    expect(codes.peek(code)).toBeDefined()
  })

  it('a prefetch costs no guess, even with a wrong code', async () => {
    for (let i = 0; i < MAX_FAILS + 1; i++) expect((await fetch(`${base}/?code=${'z'.repeat(24)}`, { headers: { 'sec-purpose': 'prefetch' } })).status).toBe(503)
    expect(doors.blocked('join', ip)).toBe(false)
  })

  it("the phone's JSON POST still trades it for a key, once", async () => {
    const { code } = codes.make(null)
    const post = () => fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'iPhone de Ana', platform: 'ios' }) })
    const r = await post()
    expect(r.status).toBe(200)
    const { key } = (await r.json()) as { key: string }
    expect((await people.authenticate(key))?.id).toBe(owner)
    expect((await devices.list(owner))[0]!.label).toBe('iPhone de Ana · ios')
    const again = await post()
    expect(again.status).toBe(410)
    expect(((await again.json()) as { error: string }).error).toContain('já foi usado')
    expect((await fetch(`${base}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status).toBe(400)
    expect(await devices.list(owner)).toHaveLength(1)
  })

  it('the desktop app trades a code like the phone, once, and its link alone spends nothing', async () => {
    const { code } = codes.make(null)
    // Reading the link (as the app does before asking "Conectar?") spends nothing.
    const p = parsePairing(`tucano://connect?url=${encodeURIComponent('https://ana.example.com')}&code=${code}`)
    expect(p).toEqual({ origin: 'https://ana.example.com', code })
    expect(parsePairing(`https://ana.example.com/?code=${code}`)).toEqual({ origin: 'https://ana.example.com', code })
    expect(codes.peek(code)).toMatchObject({ person: null })
    expect(await devices.list(owner)).toHaveLength(0)
    // The click: a key of the computer's own, named after it.
    const got = await redeemCode(base, code, thisDevice('MacBook-de-Ana.local', 'darwin'))
    expect('key' in got && (await people.authenticate(got.key))?.id).toBe(owner)
    expect((await devices.list(owner)).map((k) => k.label)).toContain('MacBook-de-Ana · macos')
    expect(await redeemCode(base, code, thisDevice('MacBook-de-Ana', 'darwin'))).toEqual({ error: 'used' })
    expect(await redeemCode('http://127.0.0.1:1', code, thisDevice('x', 'linux'))).toEqual({ error: 'unreachable' })
    // The server's token still pairs as it always did.
    expect(parsePairing(`tucano://connect?url=https%3A%2F%2Fana.example.com&token=${'t'.repeat(32)}`)).toEqual({ origin: 'https://ana.example.com', token: 't'.repeat(32) })
  })

  it('lists the devices, marks a never-used one and disconnects just that one', async () => {
    const used = (await people.deviceKey(null, 'Chrome · macOS · browser'))!.key
    const orphan = (await people.deviceKey(null, 'Discordbot · browser'))!.key
    await people.authenticate(used)
    const list = await devices.list(owner)
    expect(list.map(d => d.label).sort()).toEqual(['Chrome · macOS · browser', 'Discordbot · browser'])
    expect(list.find(d => d.id === deviceIdOf(used))!.seenAt).toBeGreaterThan(0)
    expect(list.find(d => d.id === deviceIdOf(orphan))!.seenAt).toBeUndefined()
    for (const key of [used, orphan]) {
      expect(JSON.stringify(list).includes(key)).toBe(false)
      expect(JSON.stringify(list).includes(hashOf(key))).toBe(false)
    }
    expect(await devices.remove(owner, deviceIdOf(orphan))).toBe(true)
    expect(await devices.remove(owner, deviceIdOf(orphan))).toBe(false)
    expect(await people.authenticate(orphan)).toBeUndefined()
    expect(await people.removedKey(orphan)).toBe(true)
    expect((await pool.query('SELECT 1 FROM revoked_keys WHERE person_id = $1 AND hash = $2', [owner, hashOf(orphan)])).rowCount).toBe(1)
    expect((await people.authenticate(used))?.id).toBe(owner)
    expect(await devices.list(owner)).toHaveLength(1)
  })

  it("no one disconnects someone else's device by its id", async () => {
    const ana = (await people.deviceKey(null, 'phone'))!.key
    expect(await devices.remove(guest, deviceIdOf(ana))).toBe(false)
    expect((await people.authenticate(ana))?.id).toBe(owner)
  })

  it.each(['desktop', 'phone'])('closes both streams of the disconnected %s while the other device stays signed in', async (kind) => {
    const pair = async (name: string): Promise<string> => {
      const got = await redeemCode(base, codes.make(null).code, thisDevice(name, 'linux'))
      if ('error' in got) throw new Error(got.error)
      return got.key
    }
    const open = async (key: string) => {
      const page = await openPage(base, { cookie: `tucano=${key}` })
      tabs.push(page)
      return page
    }
    const phone = async () => {
      const { code } = codes.make(null)
      const response = await fetch(`${base}/pair`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, name: 'Telefone', platform: 'ios' })
      })
      expect(response.status).toBe(200)
      return (await response.json() as { key: string }).key
    }
    const revoked = kind === 'phone' ? await phone() : await pair('Notebook')
    const tablet = await pair('Tablet')
    const a = await open(revoked)
    const another = await open(revoked)
    const b = await open(tablet)
    for (const [page, key] of [[a, revoked], [another, revoked], [b, tablet]] as const) {
      const list = await page.call<Device[]>('myDevices')
      expect(list.filter(d => d.current).map(d => d.id)).toEqual([deviceIdOf(key)])
    }
    if (kind === 'phone') {
      const devices = await b.call<Device[]>('myDevices')
      expect(devices.find(d => d.id === deviceIdOf(revoked))?.label).toBe('Telefone · ios')
    }
    await b.call('removeDevice', { id: deviceIdOf(revoked) })
    await waitFor('both pages of the disconnected device to close', () => a.ended() && another.ended())
    await expect(a.call('snapshot', {})).rejects.toThrow('/rpc answered 401')
    await expect(another.call('snapshot', {})).rejects.toThrow('/rpc answered 401')
    expect(await people.authenticate(revoked)).toBeUndefined()
    expect(await people.removedKey(revoked)).toBe(true)
    expect(b.ended()).toBe(false)
    expect((await b.call<Snapshot>('snapshot', {})).you).toBe(owner)
    expect(await b.call<Device[]>('myDevices')).toMatchObject([{ id: deviceIdOf(tablet), current: true }])
  }, 60_000)
})
