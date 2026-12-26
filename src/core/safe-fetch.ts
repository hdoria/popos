// Fetching a link someone typed, from the Tucano's own machine. On a server that machine's network
// isn't the person's: loopback, the LAN, the cloud's metadata (169.254.169.254) must stay out of
// reach. So each hop's name is resolved once, every address it gives is checked, and the connection
// goes to that checked address (a second lookup could answer differently: DNS rebinding);
// redirects are followed by hand, each one checked the same way.
import { lookup } from 'node:dns/promises'
import { request as httpRequest, type IncomingMessage } from 'node:http'
import { request as httpsRequest, type RequestOptions } from 'node:https'
import { isIP } from 'node:net'
import type { DestinationRules } from '../shared/destinations'
import { mayReach, placeOf } from '../shared/destinations'
import { L } from '../shared/lang'
import { InsideNetworkError } from '../shared/errors'
import { blockedAddress } from '../shared/net'
import { MAX_WIKI_FILE } from '../shared/rpc-shapes'

export { blockedAddress } from '../shared/net'
export const MAX_REDIRECTS = 5

type Resolve = (host: string) => Promise<{ address: string; family: number }[]>

const insideError = (): Error =>
  new InsideNetworkError(L('core.safeFetch.thatLinkPointsIntoTheServers'))

// Not among the destinations the team allows: the request stopped before this place, the address asked for or one it
// redirected to.
export class DestinationError extends Error {
  readonly place: string
  constructor(place: string) {
    super('destination not allowed')
    this.name = 'DestinationError'
    this.place = place
  }
}

// A fetch (the parts the wiki uses) that refuses the inside, and whatever `destinations` leaves out. `went` is told each
// address right before it is asked for, redirects included. `resolve` and `blocked` are for tests.
export function safeFetch(opts: { resolve?: Resolve; blocked?: (ip: string) => boolean; standardPortsOnly?: boolean; destinations?: DestinationRules; went?: (at: URL) => void } = {}): (url: string, init?: { headers?: Record<string, string>; signal?: AbortSignal }) => Promise<Response> {
  const resolve: Resolve = opts.resolve ?? ((host) => lookup(host, { all: true, verbatim: true }))
  const blocked = opts.blocked ?? blockedAddress
  return async (url, init = {}) => {
    let at = new URL(url)
    for (let hop = 0; ; hop++) {
      if (at.protocol !== 'http:' && at.protocol !== 'https:') throw new Error(L('core.safeFetch.linkMustStartWithHttpOrHttps'))
      // URL normalizes an explicit default port to ''. Check again after each redirect.
      if (opts.standardPortsOnly && (at.port || at.username || at.password)) throw insideError()
      if (opts.destinations && !mayReach(opts.destinations, at)) {
        throw new DestinationError(placeOf(at))
      }
      const host = at.hostname.replace(/^\[|\]$/g, '')
      const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await resolve(host)
      if (!addrs.length || addrs.some((a) => blocked(a.address))) throw insideError()
      opts.went?.(at)
      const res = await once(at, addrs[0]!, init)
      const location = res.statusCode && res.statusCode >= 300 && res.statusCode < 400 ? res.headers.location : undefined
      if (!location) return toResponse(res, at.href, init.signal)
      res.destroy() // A redirect body has no use and may have no end.
      if (hop >= MAX_REDIRECTS) throw new Error(L('core.safeFetch.pageRedirectsTooManyTimes'))
      at = new URL(location, at)
    }
  }
}

// One request, to the address already checked (the name stays the Host and the TLS name).
function once(at: URL, addr: { address: string; family: number }, init: { headers?: Record<string, string>; signal?: AbortSignal }): Promise<IncomingMessage> {
  const request = at.protocol === 'https:' ? httpsRequest : httpRequest
  const host = at.hostname.replace(/^\[|\]$/g, '')
  return new Promise((ok, fail) => {
    const options: RequestOptions = {
      protocol: at.protocol,
      hostname: host,
      ...(at.port ? { port: Number(at.port) } : {}),
      path: `${at.pathname}${at.search}`,
      method: 'GET',
      ...(init.headers ? { headers: init.headers } : {}),
      ...(init.signal ? { signal: init.signal } : {}),
      ...(isIP(host) ? {} : { servername: host }),
      // Straight to the checked address, never through a proxy (src/core/network.ts): a proxy would look the
      // name up again on its own, and could reach the inside this guard keeps out.
      agent: false,
      lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) => (o?.all ? cb(null, [addr]) : cb(null, addr.address, addr.family))) as unknown as RequestOptions['lookup']
    }
    const req = request(options, ok)
    req.on('error', fail)
    req.end()
  })
}

// How many pieces of a page are kept apart as they came.
const LOOSE = 1024

async function toResponse(res: IncomingMessage, url: string, signal?: AbortSignal): Promise<Response> {
  const tooLarge = (): never => {
    res.destroy()
    throw new Error(L('core.wikiExtract.pageIsOver20Mb'))
  }
  if (Number(res.headers['content-length']) > MAX_WIKI_FILE) tooLarge()
  const chunks: Buffer[] = []
  // Those that came since the last were joined. A site may send its page a byte at a time, and each piece takes some 200
  // bytes besides what is in it: a page of 1 MB took all the memory its reader may have.
  let loose: Buffer[] = []
  let size = 0
  for await (const c of res) {
    signal?.throwIfAborted()
    size += (c as Buffer).length
    if (size > MAX_WIKI_FILE) tooLarge()
    loose.push(c as Buffer)
    if (loose.length === LOOSE) {
      chunks.push(Buffer.concat(loose))
      loose = []
    }
  }
  chunks.push(...loose)
  const headers = new Headers()
  for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : v)
  const status = res.statusCode ?? 500
  // As it came, and joined only when it is read: a Response made from the bytes keeps copies of its own, and a page may
  // wait here for its turn to be opened (src/server/document-reader.ts).
  const pieces = chunks.values()
  const body = new ReadableStream<Uint8Array>({
    pull: (to) => {
      const piece = pieces.next()
      if (piece.done === true) {
        to.close()
      } else {
        to.enqueue(piece.value)
      }
    }
  }, { highWaterMark: 0 })
  const out = new Response([204, 205, 304].includes(status) ? null : body, { status, headers })
  Object.defineProperty(out, 'url', { value: url })
  return out
}
