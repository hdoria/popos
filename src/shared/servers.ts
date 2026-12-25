// A server opened from this app: the link that pairs it, and what belongs to it.
//
//   popos://connect?url=https://ana.example.com&code=…     (a one-time code: `server.js pair`, for a browser or this app)
//   popos://connect?url=https://ana.example.com&token=…    (a server's own key, from before people had theirs)
//   popos://connect?url=https://ana.example.com&invite=…   (someone new: the invite's page offers it, src/server/people.ts)
//
// The same links with the scheme this app had before (tucano://) still pair when pasted, and are the only ones the
// phone apps read (mobile/).

// origin: https://ana.example.com, nothing after it. A token (the server's own, `server.js link`)
// signs in as it; a code (`server.js pair`, Settings › Pessoas › Conectar um celular) is traded,
// once, for a key of this device's own (redeemCode, src/main/redeem.ts).
import { basePath } from './base-path'
import { IDENTITY, TUCANO_SCHEME } from './identity'
import { L } from './lang'
import { PRODUCT } from './product'
import { safeOrigin } from './server-address'
import { isWorkspacePicture } from './workspace-picture'

export type Pairing = { origin: string } & ({ token: string } | { code: string } | { invite: string })

const CODE = /^[A-Za-z0-9_-]{16,64}$/ // src/server/pair-codes.ts CODE_SHAPE

// What a link carries: a one-time code, or an invite's.
function offered(params: URLSearchParams, origin: string): Pairing | null {
  const code = params.get('code')
  const invite = params.get('invite')
  if (code !== null) {
    return CODE.test(code) ? { code, origin } : null
  }
  return invite !== null && CODE.test(invite) ? { invite, origin } : null
}

// A link from anywhere (a chat, a web page) can ask the system to open this one, so it's read
// strictly: only https, or http on this machine's loopback (a server under test), and a token
// or a code of the shape the server makes. Anything else is not a pairing.
export function parsePairing(link: string): Pairing | null {
  let u: URL
  try {
    u = new URL(link.trim())
  } catch {
    return null
  }
  // The browser's line of `server.js pair` (https://ana.example.com/?code=…) pairs too: the same
  // code, so the welcome email's one link opens in a browser or here. An invite's link as well.
  if (u.protocol === 'https:' && u.pathname === '/' && !u.username && !u.password) {
    return offered(u.searchParams, u.origin)
  }
  if ((u.protocol !== `${IDENTITY.scheme}:` && u.protocol !== `${TUCANO_SCHEME}:`) || u.hostname !== 'connect') return null
  const address = u.searchParams.get('url') ?? ''
  const origin = safeOrigin(address)
  const token = u.searchParams.get('token')
  // A server in a folder of an address is not one this app reaches: it keeps the host alone, where another system answers.
  if (origin === undefined || new URL(address).pathname !== '/' || (token !== null && !/^[A-Za-z0-9_-]{16,256}$/.test(token))) return null
  if (token !== null) {
    return { origin, token }
  }
  return offered(u.searchParams, origin)
}

// An invite as a link this app opens, on the invite's own page: only from an address the app would connect to.
export const inviteLink = (origin: string, invite: string): string | undefined => {
  const url = `${IDENTITY.scheme}://connect?url=${encodeURIComponent(origin)}&invite=${encodeURIComponent(invite)}`
  return parsePairing(url) ? url : undefined
}

// A one-time code as links: the one the desktop app opens, a phone's, and the browser's. The apps reach no server in a
// folder of an address, so that one has only the browser's.
export interface PairingLinks {
  link?: string
  phone?: string
  browser: string
}

// What a page shows of one.
export interface PairingLink extends PairingLinks {
  code: string
  expiresAt: number
}

// The link that pairs it: with the server's token (`server.js link`), or with a one-time code
// (`server.js pair`, Settings › Pessoas › Conectar um celular) that the phone trades for a key of its own.
// The old home network bridge used `fp` to pin its certificate. Server links omit it.
export const pairingLink = (p: { origin: string; fp?: string } & ({ token: string } | { code: string }), scheme: string = IDENTITY.scheme): string =>
  `${scheme}://connect?url=${encodeURIComponent(p.origin)}&${'code' in p ? `code=${encodeURIComponent(p.code)}` : `token=${encodeURIComponent(p.token)}`}${p.fp ? `&fp=${encodeURIComponent(p.fp)}` : ''}`

// `address`: the one people open, with no slash at the end.
export const pairingLinks = (address: string, code: string): PairingLinks => ({
  browser: `${address}/?code=${code}`,
  ...(basePath(address) === '/' ? { link: pairingLink({ origin: address, code }), phone: pairingLink({ origin: address, code }, TUCANO_SCHEME) } : {})
})

// Where a server's window may go: its own pages, and nothing else.
export function onServer(url: string, origin: string): boolean {
  try {
    return new URL(url).origin === origin
  } catch {
    return false
  }
}

// A file the server serves at an address of its own: an artifact, a document, a file an agent cited
// (/artifact/, /doc/, /local/). Shown in the app's window it would replace the server's page with the
// file (a PDF, say) and there's no way back, so the app opens it in a window of its own.
// With ?download on the artifact and /local/ routes it's saved, not shown, and the page stays.
export function isServerFile(url: string, origin: string): boolean {
  try {
    const u = new URL(url)
    if (u.origin !== origin) return false
    const m = /^\/(artifact|doc|local)\//.exec(u.pathname)
    return !!m && (m[1] === 'doc' || !u.searchParams.has('download'))
  } catch {
    return false
  }
}

// What a server's page already has, asked by the page (Notification.permission). Electron gives
// the origin with a slash at the end (https://ana.example.com/): compared as an origin, or the page
// is told no to all of these, notifications included.
export const serverMayHave = (permission: string, requestingOrigin: string, origin: string): boolean =>
  onServer(requestingOrigin, origin) && ['notifications', 'clipboard-sanitized-write', 'media', 'fullscreen'].includes(permission)

// One of a server's preview addresses (src/server/preview.ts): https://5173-ana.example.com for https://ana.example.com.
export function isPreviewOf(url: string, origin: string): boolean {
  try {
    const u = new URL(url)
    const host = new URL(origin).host
    return u.protocol === 'https:' && new RegExp(`^\\d{2,5}-${host.replace(/[.]/g, '\\.')}$`, 'i').test(u.host)
  } catch {
    return false
  }
}

// What the person sees for a server: its address, without the scheme.
export const serverName = (origin: string): string => origin.replace(/^https?:\/\//, '')

// Why a pairing didn't happen, in the person's words: the app's window and the system's dialog say the same.
export function pairProblem(r: 'invalid' | 'used' | 'unreachable'): { title: string; detail: string } {
  if (r === 'used')
    return {
      title: L('shared.servers.thatLinkWasAlreadyUsed'),
      detail: L('shared.servers.eachConnectionLinkWorksOnce')
    }
  if (r === 'unreachable')
    return {
      title: L('shared.servers.serverDidntAnswer'),
      detail: L('shared.servers.checkTheInternetAndTheAddress')
    }
  return {
    title: L('shared.servers.thatsNotATucanoConnection'),
    detail: L('shared.servers.connectionLinkStartsWith')
  }
}

// A notification a server's page hands the app (src/preload/server.ts), to show as the app's own.
// The page is the server's, which could be anyone's: only text of a sane size, ids of the shape
// the core makes, and nothing else comes through.
export interface ServerNote {
  title: string
  body: string
  conversationId?: string
  threadId?: string
  page?: 'skills' | 'connectors'
  kind?: 'approval' | 'question' | 'done'
  sound?: boolean
}
const NOTE_ID = /^[A-Za-z0-9_-]{1,80}$/
export function serverNote(raw: unknown): ServerNote | null {
  if (!raw || typeof raw !== 'object') return null
  const n = raw as Record<string, unknown>
  if (typeof n.title !== 'string' || !n.title.trim()) return null
  const id = (v: unknown): string | undefined => (typeof v === 'string' && NOTE_ID.test(v) ? v : undefined)
  const conversationId = id(n.conversationId)
  const threadId = conversationId ? id(n.threadId) : undefined
  const kind = n.kind === 'approval' || n.kind === 'question' || n.kind === 'done' ? n.kind : undefined
  return {
    title: n.title.slice(0, 200),
    body: typeof n.body === 'string' ? n.body.slice(0, 500) : '',
    ...(conversationId ? { conversationId } : {}),
    ...(threadId ? { threadId } : {}),
    ...(n.page === 'skills' || n.page === 'connectors' ? { page: n.page } : {}),
    ...(kind ? { kind } : {}),
    ...(typeof n.sound === 'boolean' ? { sound: n.sound } : {})
  }
}

// Where a server's page in the desktop app can take the person, from its own workspace menu: one
// of this computer's workspaces, or a server (that one, or another). The page gets the ids,
// the addresses and how each server shows (DesktopPlaces), and what it asks for comes through here, so nothing else does. Or the app's
// own page (connect), to add a server.
export type Place = { kind: 'workspace'; id: string } | { kind: 'server'; id: string } | { kind: 'connect' }
export interface DesktopPlaces {
  workspaces: { id: string; name: string }[] // this computer's
  servers: { id: string; name: string; open: boolean; face?: ServerFace }[] // open: the one on screen
  // On a Mac, in an app that takes its bar away once the page draws the way back: whether the window's buttons are
  // over the page then (not in full screen). Absent: the app keeps its bar, and the buttons in it.
  windowButtons?: boolean
}
// How a server shows among the others: its workspace's name and picture, as its own page tells the app.
export interface ServerFace {
  name: string
  picture?: string
}
// The page could be anyone's, and what it says is drawn in the other servers' pages: a short name, and a picture that
// is an inline image. Not an address, which would have those pages call wherever it points.
export function serverFace(raw: unknown): ServerFace | undefined {
  if (typeof raw !== 'object' || raw === null || !('name' in raw) || typeof raw.name !== 'string') {
    return undefined
  }
  const name = raw.name.trim().slice(0, 80)
  if (name === '') {
    return undefined
  }
  const picture = 'picture' in raw ? raw.picture : undefined
  return isWorkspacePicture(picture) && picture.startsWith('data:') ? { name, picture } : { name }
}
const PLACE_ID = /^[A-Za-z0-9-]{1,64}$/ // workspaces: uuid7; servers: randomUUID
export function placeOf(raw: unknown): Place | null {
  if (!raw || typeof raw !== 'object') return null
  const p = raw as Record<string, unknown>
  if (p.kind === 'connect') {
    return { kind: 'connect' }
  }
  if ((p.kind !== 'workspace' && p.kind !== 'server') || typeof p.id !== 'string' || !PLACE_ID.test(p.id)) return null
  return { kind: p.kind, id: p.id }
}

// A server's page that didn't load (the computer just woke, the network is still coming back, the
// server is restarting): tried again by itself, sooner first, then every 30 s at most.
export const retryIn = (attempt: number): number => [1, 2, 3, 5, 8, 13, 20][attempt] ?? 30

// After this long still not loading, the page stops saying it's reconnecting and says the server
// didn't answer (the network or the server is really down, not just waking up).
export const CALM_MS = 30_000

// What that window shows meanwhile. The first seconds, that it's reconnecting (what a wake looks
// like, nothing to do); after CALM_MS, that the server didn't answer. Both try again by themselves
// and link to try now, at the same address.
export function unreachablePage(name: string, origin: string, url: string, seconds: number, long: boolean): string {
  const esc = (t: string): string => t.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!)
  const again = onServer(url, origin) ? url : `${origin}/`
  const title = long ? L('shared.servers.tucanoAtNameDidntAnswer', { name }) : L('shared.servers.reconnectingToTheTucanoAt', { name })
  const text = long
    ? L('shared.servers.checkTheInternetAndWhether', { seconds })
    : L('shared.servers.pageComesBackByItselfAsSoon')
  return `<!doctype html><meta charset="utf-8"><title>${esc(PRODUCT.displayName)}</title><style>body{font:15px system-ui;margin:0;display:grid;place-items:center;height:100vh;background:#f6f3ee;color:#1d1a16}@media(prefers-color-scheme:dark){body{background:#1a1917;color:#f1ece4}}main{max-width:440px;padding:24px}p{opacity:.75;line-height:1.5}a{color:inherit;font-weight:600}</style><main><h2>${esc(title)}</h2><p>${esc(text)}</p><p><a href="${esc(again)}">${esc(L('shared.servers.tryNow'))}</a></p>${long ? `<p><small>${esc(url)}</small></p>` : ''}</main>`
}
