import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, get } from 'node:http'
import type { IncomingMessage, Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { networkInterfaces } from 'node:os'
import { text } from 'node:stream/consumers'
import { describe, expect, it } from 'vitest'
import { Forwarder, isPrivate } from '../src/server/forward'
import { clientIp, decodedPath, Doors, doorOf, Limiter, MAX_FAILS, PAGE_HEADERS, sameOrigin, visitorAddress, WINDOW_MS } from '../src/server/guard'
import { vault } from '../src/server/vault'

describe('the server vault', () => {
  it('opens what it sealed, and nothing sealed with another key', () => {
    const v = vault(randomBytes(32))
    const sealed = v.seal('bot-token:123 ção')
    expect(sealed).not.toContain('bot-token')
    expect(v.open(sealed)).toBe('bot-token:123 ção')
    expect(() => vault(randomBytes(32)).open(sealed)).toThrow()
  })

  it('refuses a tampered secret and a key of the wrong size', () => {
    const v = vault(randomBytes(32))
    const b = Buffer.from(v.seal('x'), 'base64')
    b[b.length - 1]! ^= 1
    expect(() => v.open(b.toString('base64'))).toThrow()
    expect(() => vault(randomBytes(16))).toThrow()
  })
})

describe('passing services through on a private address', () => {
  it('knows a private address from a public one', () => {
    for (const h of ['100.86.178.43', '100.64.0.1', '192.168.3.1', '10.0.0.2', '172.20.1.1']) expect(isPrivate(h)).toBe(true)
    for (const h of ['0.0.0.0', '116.203.200.219', '100.63.0.1', '100.128.0.1', '172.32.0.1', '127.0.0.1']) expect(isPrivate(h)).toBe(false)
  })

  // Needs an address of this machine on a private network to listen on.
  const lan = Object.values(networkInterfaces())
    .flat()
    .find((i) => i && i.family === 'IPv4' && !i.internal && isPrivate(i.address))?.address
  // The port the system picks for loopback can already be taken on the private address: a runner's own
  // outgoing connections leave from it. The forwarder drops a port it cannot take, so a test that sleeps
  // and then asks is racing the machine. Wait for the page instead, and take another port when it stays shut.
  const served = async (url: string, within: number): Promise<string | undefined> => {
    const until = Date.now() + within
    for (;;) {
      try {
        return await (await fetch(url)).text()
      } catch (e) {
        if (Date.now() > until) return undefined
        await new Promise((r) => setTimeout(r, 25))
      }
    }
  }
  const refused = async (url: string, within: number): Promise<void> => {
    const until = Date.now() + within
    for (;;) {
      try {
        await (await fetch(url)).text()
      } catch (e) {
        return
      }
      if (Date.now() > until) throw new Error(`still answering at ${url}`)
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  it.skipIf(!lan)('serves a loopback page at the private address, then stops', async () => {
    let picked: { page: Server; f: Forwarder; p: number } | undefined
    for (let tries = 0; tries < 5 && !picked; tries++) {
      const page = createServer((_q, r) => void r.end('do serviço'))
      await new Promise<void>((r) => page.listen(0, '127.0.0.1', r))
      const p = (page.address() as AddressInfo).port
      const f = new Forwarder(lan!)
      f.set(new Set([p]))
      if ((await served(`http://${lan}:${p}/`, 3_000)) === 'do serviço') picked = { page, f, p }
      else {
        f.set(new Set())
        await new Promise((r) => page.close(r))
      }
    }
    if (!picked) throw new Error(`no port was free on both 127.0.0.1 and ${lan}`)
    const { page, f, p } = picked
    expect(await served(`http://${lan}:${p}/`, 3_000)).toBe('do serviço')
    f.set(new Set())
    await refused(`http://${lan}:${p}/`, 5_000)
    await new Promise((r) => page.close(r))
  }, 30_000)
})

const portOf = (server: Server): number => {
  const at = server.address()
  if (at === null || typeof at === 'string') {
    throw new Error('not listening')
  }
  return at.port
}

describe('the server on the internet', () => {
  const req = (headers: Record<string, string | string[]>, remoteAddress = '10.0.0.9', localAddress = '10.0.0.1') => ({ headers, socket: { localAddress, remoteAddress } }) as never
  // The address a visitor counts as, on a machine with these four of its own.
  const from = (address: string, env: Record<string, string>): string =>
    visitorAddress(env, () => ['127.0.0.1', '::1', '172.20.0.3', 'fe80::1'])(req({ 'x-forwarded-for': '203.0.113.7' }, address))

  it('slows a guesser to nothing, one address at a time, and forgets after the window', () => {
    let now = 0
    const l = new Limiter(() => now)
    for (let i = 0; i < MAX_FAILS - 1; i++) l.fail('1.1.1.1')
    expect(l.blocked('1.1.1.1')).toBe(false)
    l.fail('1.1.1.1')
    expect(l.blocked('1.1.1.1')).toBe(true)
    // Someone else, from another address, still gets in.
    expect(l.blocked('2.2.2.2')).toBe(false)
    now += WINDOW_MS + 1
    expect(l.blocked('1.1.1.1')).toBe(false)
  })

  it('takes back what was counted before knowing how it would end', () => {
    const d = new Doors()
    d.forgive('company', '1.1.1.1')
    for (let i = 0; i < MAX_FAILS; i += 1) {
      d.fail('company', '1.1.1.1')
    }
    expect(d.blocked('company', '1.1.1.1')).toBeTruthy()
    d.forgive('company', '1.1.1.1')
    expect(d.blocked('company', '1.1.1.1')).toBeFalsy()
    d.fail('company', '1.1.1.1')
    expect(d.blocked('company', '1.1.1.1')).toBeTruthy()
  })

  // Someone at the same address (an office, a phone network) trying invite codes doesn't lock the
  // owner or a person with a key out: invite codes are counted on their own door.
  it('counts wrong invite codes apart from wrong tokens and keys', () => {
    const d = new Doors()
    for (let i = 0; i < MAX_FAILS; i++) d.fail('join', '1.1.1.1')
    expect(d.blocked('join', '1.1.1.1')).toBe(true)
    expect(d.blocked('signin', '1.1.1.1')).toBe(false)
    for (let i = 0; i < MAX_FAILS; i++) d.fail('signin', '2.2.2.2')
    expect(d.blocked('signin', '2.2.2.2')).toBe(true)
    expect(d.blocked('join', '2.2.2.2')).toBe(false)
  })

  it('knows the invite door from the rest', () => {
    expect(doorOf('/join', 'POST', false)).toBe('join')
    expect(doorOf('/', 'GET', true)).toBe('join')
    expect(doorOf('/index.html', 'GET', true)).toBe('join')
    expect(doorOf('/', 'GET', false)).toBe('signin')
    expect(doorOf('/rpc', 'POST', false)).toBe('signin')
    expect(doorOf('/join', 'GET', false)).toBe('signin')
  })

  it('the server asks the door before refusing, and counts a wrong code on the invite door', () => {
    const src = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'index.ts'), 'utf8')
    expect(src).toMatch(/doorOf\(url\.pathname, req\.method, url\.searchParams\.has\('invite'\)\) === 'join'/)
    expect(src).toMatch(/doors\.blocked\('join', ip\)/)
    expect(src).toMatch(/void signIn\(\{ cookie: cookieKey\(req\), offered: url\.searchParams\.get\('token'\) \?\? undefined, ip, doors,/) // the sign-in door: see signIn (team-round2.test.ts)
    expect(src).not.toMatch(/guesses\.blocked\(ip\)/)
    expect(src).toMatch(/doors\.fail\('join', ip\)/)
    // Opening an invite's page with a code that lets no one in counts too (the page shows nothing of the team then).
    expect(src).toMatch(/if \(!info\.role\) doors\.fail\('join', ip\)/)
    // Both doors count the address the settings say, not the one the visitor claims.
    expect(src).toMatch(/const addressOf = visitorAddress\(process\.env\)\n/u)
    expect(src).toMatch(/const ip = addressOf\(req\)\n/u)
  })

  it("takes the proxy's word for the address only when told to", () => {
    const r = req({ 'x-forwarded-for': '6.6.6.6, 203.0.113.7' }, '127.0.0.1')
    expect(clientIp(r, true)).toBe('203.0.113.7') // the one the proxy itself added
    expect(clientIp(r, false)).toBe('127.0.0.1') // without a proxy, the header is the asker's own word
    expect(clientIp(req({}, '127.0.0.1'), true)).toBe('127.0.0.1')
  })

  // Every address of 127.0.0.0/8 is this machine: a program here could ask from a new one on each guess.
  it('counts all of loopback as one address', () => {
    for (const address of ['127.0.0.1', '127.0.0.2', '::ffff:127.9.9.9']) {
      expect(clientIp(req({}, address), false)).toBe('127.0.0.1')
      expect(clientIp(req({}, address), true)).toBe('127.0.0.1')
    }
    expect(clientIp(req({}, '128.0.0.1'), false)).toBe('128.0.0.1')
  })

  it("doesn't take this machine's word for the address when the proxy runs elsewhere", () => {
    const behind = { TUCANO_TRUST_PROXY: '1', TUCANO_PROXY_ELSEWHERE: '1' }
    const asked = ['172.20.0.2', '::ffff:172.20.0.2', '127.0.0.1', '127.0.0.2', '::ffff:127.0.0.3', '::1', '172.20.0.3', '::ffff:172.20.0.3', 'fe80::1%eth0']
    // The first two are the proxy, in its own container. The rest are here, and one visitor among them all.
    expect(asked.map((address) => from(address, behind))).toStrictEqual(['203.0.113.7', '203.0.113.7', ...asked.slice(2).map(() => '127.0.0.1')])
    // An interface that is down isn't in this machine's list, and still answers it: from and to the same address.
    const down = req({ 'x-forwarded-for': '203.0.113.7' }, '172.17.0.1', '172.17.0.1')
    expect(visitorAddress(behind, () => ['127.0.0.1'])(down)).toBe('127.0.0.1')
    // A proxy on this same machine asks from loopback, and is the one to believe.
    expect(from('127.0.0.1', { TUCANO_TRUST_PROXY: '1' })).toBe('203.0.113.7')
    // Where it runs says nothing of whether to believe it.
    expect(from('172.20.0.2', { TUCANO_PROXY_ELSEWHERE: '1' })).toBe('172.20.0.2')
  })

  it("knows this machine's own addresses on a real connection, whichever way it comes in", async () => {
    const read = visitorAddress({ TUCANO_TRUST_PROXY: '1', TUCANO_PROXY_ELSEWHERE: '1' })
    const page = createServer((r, res) => {
      res.end(read(r))
    }).listen(0)
    // From an address to itself, and from it to loopback: both are this machine asking.
    const ask = async (host: string, localAddress?: string): Promise<string> => {
      const asked = get({ headers: { 'x-forwarded-for': '203.0.113.7' }, host, localAddress, port: portOf(page), signal: AbortSignal.timeout(5000) })
      const answer = await new Promise<IncomingMessage>((resolve, reject) => {
        asked.once('response', resolve).once('error', reject)
      })
      return await text(answer)
    }
    try {
      await once(page, 'listening')
      const nets = Object.values(networkInterfaces()).flatMap((n) => n ?? [])
      const own = nets.filter((n) => n.family === 'IPv4').map((n) => n.address)
      // Windows lets nothing leave for loopback from another address, and on macOS one from a VPN's address hangs.
      const toLoopback = process.platform === 'linux' ? own : ['127.0.0.1']
      const answers = await Promise.all([
        ...own.map(async (address) => await ask(address)),
        ...toLoopback.map(async (address) => await ask('127.0.0.1', address)),
        ...nets.filter((n) => n.address === '::1').map(async (n) => await ask(n.address))
      ])
      expect(own).toContain('127.0.0.1')
      expect(new Set(answers)).toStrictEqual(new Set(['127.0.0.1']))
    } finally {
      page.close()
    }
  })

  it("answers its own page, not a sibling subdomain's", () => {
    expect(sameOrigin(req({ host: 'ana.pro.example', origin: 'https://ana.pro.example' }))).toBe(true)
    expect(sameOrigin(req({ host: 'ana.pro.example', origin: 'https://bruno.pro.example' }))).toBe(false)
    expect(sameOrigin(req({ host: 'ana.pro.example', origin: 'null' }))).toBe(false)
    expect(sameOrigin(req({ host: 'ana.pro.example' }))).toBe(true) // a navigation, or a program
  })

  it("can't be framed by another site, and reads a broken path as nothing", () => {
    expect(PAGE_HEADERS['x-frame-options']).toBe('DENY')
    expect(PAGE_HEADERS['content-security-policy']).toContain("frame-ancestors 'none'")
    expect(decodedPath('/a%20b.png')).toBe('/a b.png')
    expect(decodedPath('/%E0%A4%A')).toBeUndefined()
  })
})
