// What keeps the server standing and its token to itself once it's on the internet:
// a request it can't read gets a 400 instead of taking it down, guessing the token is
// slowed to nothing, and the page answers only its own origin, never inside another site's frame.
import type { IncomingMessage } from 'node:http'
import { networkInterfaces } from 'node:os'
import type { Person } from '../shared/types'

// Guessing: after this many wrong tokens from one address in the window, that address waits.
export const MAX_FAILS = 20
export const WINDOW_MS = 10 * 60_000

export class Limiter {
  private fails = new Map<string, { n: number; since: number }>()

  constructor(private now: () => number = Date.now) {}

  blocked(ip: string): boolean {
    const f = this.fails.get(ip)
    if (!f) return false
    if (this.now() - f.since > WINDOW_MS) return void this.fails.delete(ip), false
    return f.n >= MAX_FAILS
  }

  fail(ip: string): void {
    const f = this.fails.get(ip)
    if (!f || this.now() - f.since > WINDOW_MS) this.fails.set(ip, { n: 1, since: this.now() })
    else f.n++
    // An address that only ever fails stays bounded: the oldest go first.
    if (this.fails.size > 10_000) this.fails.delete(this.fails.keys().next().value!)
  }

  // Takes one back, counted before knowing how it would end.
  forgive(ip: string): void {
    const f = this.fails.get(ip)
    if (f === undefined) {
      return
    }
    f.n -= 1
    if (f.n <= 0) {
      this.fails.delete(ip)
    }
  }
}

// Three doors, each with its own count: an invite's page and form (codes tried by whoever has the
// link, or a guesser), everything signed in (the owner's token, a person's key), and the way back from
// the company's account. Wrong invite codes from an address never lock out the owner or a person with
// a key at the same address.
export type Door = 'company' | 'join' | 'signin'

export const doorOf = (pathname: string, method: string | undefined, invite: boolean): 'join' | 'signin' =>
  (pathname === '/join' && method === 'POST') || (invite && method === 'GET' && (pathname === '/' || pathname === '/index.html')) ? 'join' : 'signin'

export class Doors {
  private limiters: Record<Door, Limiter>

  constructor(now: () => number = Date.now) {
    this.limiters = { company: new Limiter(now), join: new Limiter(now), signin: new Limiter(now) }
  }

  blocked(door: Door, ip: string): boolean {
    return this.limiters[door].blocked(ip)
  }

  fail(door: Door, ip: string): void {
    this.limiters[door].fail(ip)
  }

  forgive(door: Door, ip: string): void {
    this.limiters[door].forgive(ip)
  }
}

// Signing in: the cookie a browser carries, a person's key. A valid key always opens, even from an address that
// waits after many wrong guesses (a shared office address, someone's old key retrying): it can't be guessed
// (256 random bits).
// Every wrong credential answers the same: unauthorized, or blocked once the address waits. A ?token= link (the
// SQLite server's) signs no one in and counts as a guess. A removed person's key (the database knows it was one)
// is "signed out": never a guess.
export type SignIn = { status: 'removed' | 'blocked' | 'unauthorized' } | { status: 'person'; person: Person }
export const PERSON_KEY = /^p_[\w-]{43}$/

export async function signIn(o: {
  cookie?: string
  offered?: string
  ip: string
  doors: Doors
  lookup: (key: string) => Promise<{ person?: Person; removed?: boolean } | undefined>
}): Promise<SignIn> {
  const waits = (): boolean => o.doors.blocked('signin', o.ip)
  let guessed = false
  const guess = (): SignIn => {
    if (waits()) return { status: 'blocked' }
    if (!guessed) o.doors.fail('signin', o.ip)
    guessed = true
    return { status: 'unauthorized' }
  }
  if (o.offered !== undefined) {
    const r = guess()
    if (r.status === 'blocked') return r
  }
  const cookie = o.cookie
  if (cookie === undefined) return waits() ? { status: 'blocked' } : { status: 'unauthorized' }
  if (PERSON_KEY.test(cookie)) {
    const found = await o.lookup(cookie)
    if (found?.person) return { status: 'person', person: found.person }
    if (found?.removed) return { status: 'removed' }
  }
  return guess()
}

// The address the connection came from. Any of 127.0.0.0/8 is this machine, and a program on it could ask from a new
// one each time: they count as one.
const LOOPBACK = '127.0.0.1'
function peer(req: Pick<IncomingMessage, 'socket'>): string {
  const address = req.socket.remoteAddress ?? ''
  return /^(?:::ffff:)?127\./iu.test(address) ? LOOPBACK : address
}

// Who is asking. Behind a reverse proxy (TUCANO_TRUST_PROXY=1) every request comes from the
// proxy, so the address it was asked from is the last one it added to X-Forwarded-For. Without
// it, that header is the asker's own word and counts for nothing.
export function clientIp(req: Pick<IncomingMessage, 'headers' | 'socket'>, trustProxy: boolean): string {
  const direct = peer(req)
  if (!trustProxy) return direct
  const fwd = req.headers['x-forwarded-for']
  const last = (Array.isArray(fwd) ? fwd.join(',') : (fwd ?? '')).split(',').pop()?.trim()
  return last || direct
}

const ownAddresses = (): string[] => Object.values(networkInterfaces()).flatMap((nets) => (nets ?? []).map((n) => n.address))

// The same, as the settings say. With the proxy in another container or machine (TUCANO_PROXY_ELSEWHERE=1), what
// connects from this one is not it, such as a program an agent's subscription runs here: it counts as this machine,
// one visitor by whichever of its addresses, and what it says of the address is not read.
export function visitorAddress(env: NodeJS.ProcessEnv, own: () => string[] = ownAddresses): (req: Pick<IncomingMessage, 'headers' | 'socket'>) => string {
  const trust = env.TUCANO_TRUST_PROXY === '1'
  if (!trust || env.TUCANO_PROXY_ELSEWHERE !== '1') {
    return (req) => clientIp(req, trust)
  }
  return (req) => {
    const from = peer(req)
    // From and to the same address is this machine too: an interface that is down isn't in its list, and still answers.
    const here = from === LOOPBACK || from === req.socket.localAddress || own().includes(from.replace(/^::ffff:(?=\d+\.)/iu, '').replace(/%.*$/u, ''))
    return here ? LOOPBACK : clientIp(req, true)
  }
}

// A page of another origin (another person's Tucano on a sibling subdomain, for one) may not
// talk to this one. A browser always says where a fetch or an EventSource comes from; with no
// Origin it's a navigation or a program, which the token alone decides.
export function sameOrigin(req: Pick<IncomingMessage, 'headers'>): boolean {
  const origin = req.headers.origin
  if (!origin) return true
  try {
    return new URL(origin).host === req.headers.host
  } catch {
    return false
  }
}

// On every answer. The app's page can't be framed by any site (an approval clicked through a
// frame); an agent's page can only be framed by the app, which shows it in its panel.
export const BASE_HEADERS: Record<string, string> = { 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' }
export const PAGE_HEADERS: Record<string, string> = { ...BASE_HEADERS, 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'" }
export const ARTIFACT_CSP = "sandbox allow-scripts allow-popups; frame-ancestors 'self'"

// The header that saves a file under its own name instead of showing it: a plain-ASCII name for
// old clients, and the real one (accents, spaces) as RFC 6266 spells it for the rest. Nothing in a
// name can end the header or add another (quotes, backslashes and line breaks become _).
export function attachment(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const utf8 = encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="${ascii}"; filename*=UTF-8''${utf8}`
}

// A path out of the address, or undefined when it can't be read (a stray % from a scanner).
export function decodedPath(raw: string): string | undefined {
  try {
    return decodeURIComponent(raw)
  } catch {
    return undefined
  }
}

// A request's body, up to `max` bytes (past it: an error).
// `more`: what it may reach instead, from how it starts, asked once it passes `max`.
export function body(req: IncomingMessage, max = 64 * 1024 * 1024, more?: (start: string) => number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    let start = ''
    let most = max
    let over = false
    req.on('data', (c: Buffer) => {
      // The rest may still be read (too-large.ts): it costs nothing here, however small its pieces.
      if (over) {
        return
      }
      size += c.length
      if (more && start.length < 200) {
        start += c.toString('latin1', 0, 200)
      }
      if (size > most && more && most === max) {
        most = more(start)
      }
      if (size > most) {
        over = true
        chunks.length = 0
        return reject(new Error('too large'))
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}
