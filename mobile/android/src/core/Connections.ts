import { type JSON, DecodingError, arr, at, listOf, num, obj, parseJSON, str } from './Models'
import { Pairing } from './Pairing'
import { asServerKeeps } from './Preferences'
import { Reread } from './Reread'
import { type URI, parseURI } from './URI'

/**
 * The outside services connected here (Linear, Notion…), as the page shows and changes them
 * (docs/postgres-connectors.md): what the server says of each, what to say of it, and what is sent to
 * connect one. Nothing here keeps a key: what is typed goes up and never comes back. (Connections.swift)
 */

/** How a service signs in: with nothing, with a token, or at its own page. */
export type ConnectionAuth = 'none' | 'token' | 'oauth'
/** What one agent may do with a service. */
export type ConnectionLevel = 'none' | 'read' | 'write'

const AUTHS = ['none', 'token', 'oauth'] as const
const STATES = ['ready', 'review', 'signin', 'unreadable'] as const
/** A word of a newer server's that this app hasn't met: it says so of that service, and the others go on. */
type Unknown = 'unknown'

export type Connection = {
  readonly id: string
  readonly name: string
  readonly origin: string
  /** Its id in the catalog; null for one connected by its address. */
  readonly catalog: string | null
  readonly auth: ConnectionAuth | Unknown
  readonly state: (typeof STATES)[number] | Unknown
  readonly checkedAt: number
  /** How many of its tools only read, how many change things, and how many were left out. */
  readonly reads: number
  readonly writes: number
  readonly leftOut: number
  /** By agent. One that isn't here has no access. */
  readonly access: Readonly<Record<string, ConnectionLevel>>
  /** The places it needs that the team's list of destinations keeps out. */
  readonly blocked: readonly string[] | null
}

const text = (json: JSON | undefined, name: string): string => {
  const v = str(at(obj(json), name))
  if (v === undefined) throw new DecodingError(`no ${name}`)
  return v
}

const oneOf = <T extends string>(all: readonly T[], v: string): T | Unknown => all.find((x) => x === v) ?? 'unknown'

const texts = (json: JSON | undefined): string[] => (arr(json) ?? []).map(str).filter((x) => x !== undefined)

function decodeConnection(json: JSON): Connection {
  const o = obj(json)
  const access: Record<string, ConnectionLevel> = {}
  for (const a of arr(at(o, 'access')) ?? []) {
    const level = str(at(obj(a), 'level'))
    if (level === 'read' || level === 'write') access[text(a, 'agentId')] = level
  }
  const blocked = arr(at(o, 'blocked'))
  return {
    id: text(json, 'id'),
    name: text(json, 'name'),
    origin: text(json, 'origin'),
    catalog: str(at(o, 'catalog')) ?? null,
    auth: oneOf(AUTHS, text(json, 'auth')),
    state: oneOf(STATES, text(json, 'state')),
    checkedAt: num(at(o, 'checkedAt')) ?? 0,
    reads: num(at(o, 'reads')) ?? 0,
    writes: num(at(o, 'writes')) ?? 0,
    leftOut: num(at(o, 'leftOut')) ?? 0,
    access,
    blocked: blocked === undefined ? null : texts(blocked),
  }
}

/** The answer to `connections`: the services, where a sign-in comes back to, and which of this person's sign-ins ended, connected or refused. */
export class Connections {
  constructor(
    readonly list: readonly Connection[],
    readonly callback: string,
    readonly signedIn: readonly string[],
    readonly refused: readonly string[] = [], // an older server says nothing of these
  ) {}

  /** An answer without the list is refused: read as an empty one, it would say that nothing is connected. */
  static decode(json: JSON): Connections {
    const o = obj(json)
    return new Connections(listOf(decodeConnection)(at(o, 'connections') ?? null), str(at(o, 'callback')) ?? '', texts(at(o, 'signedIn')), texts(at(o, 'refused')))
  }

  find(id: string): Connection | null {
    return this.list.find((c) => c.id === id) ?? null
  }
}

/**
 * What is under way with the services: one read at a time, and one change at a time to each thing. It starts over
 * with each session and each time the right to them is lost: an answer to something older is let go, and holds
 * nothing back.
 */
export class ConnectionWork {
  private _session = 0
  private _hearer = 0
  private managed = false
  private reads = new Reread()
  private changing = new Set<string>()
  private readonly finishing = new Set<string>()
  private turns = 0
  private shown = 0

  get session(): number { return this._session }
  /** Who hears how a sign-in ended: another one once somebody who managed the services lost the right, or left. Whoever never managed them is told all the same. */
  get hearer(): number { return this._hearer }

  forget({ left = false }: { left?: boolean } = {}): void {
    if (this.managed || left) this._hearer += 1
    this.managed = false
    this._session += 1
    this.reads = new Reread()
    this.changing = new Set()
  }

  /** Asks for a read, which only who manages the services does. False: one is on its way, and another follows it. */
  read(): boolean {
    this.managed = true
    return this.reads.ask()
  }
  /** The read asked for in that session ended: whether to ask for another now. Null: it is an older one's. */
  ended(session: number): boolean | null { return session === this._session ? this.reads.ended().again : null }

  /** The place of one read among all, taken as it is asked for. */
  turn(): number { return ++this.turns }
  /** Whether what that read brought may be shown. False: one asked for after it already is. */
  stands(turn: number): boolean {
    if (turn < this.shown) return false
    this.shown = turn
    return true
  }

  isChanging(key: string): boolean { return this.changing.has(key) }
  /** False: it is being changed already. */
  change(key: string): boolean {
    if (this.changing.has(key)) return false
    this.changing.add(key)
    return true
  }
  /** The change begun in that session ended. False: it is an older one's. */
  changed(key: string, session: number): boolean {
    if (session !== this._session) return false
    this.changing.delete(key)
    return true
  }

  /** False: the same way back came twice, and the first is still being finished: that one says how it ends. */
  finish(state: string): boolean {
    if (this.finishing.has(state)) return false
    this.finishing.add(state)
    return true
  }
  finished(state: string): void { this.finishing.delete(state) }
}

/** What was asked of the server, for when its answer never comes. `since`: when it had last checked the service; `had`: what was connected, or null when that was never read. */
export type AskedOfConnections =
  | { readonly kind: 'check' | 'again'; readonly id: string; readonly since: number }
  | { readonly kind: 'rename'; readonly id: string; readonly name: string }
  | { readonly kind: 'remove'; readonly id: string }
  | { readonly kind: 'access'; readonly id: string; readonly agentId: string; readonly level: ConnectionLevel }
  | { readonly kind: 'connect'; readonly catalog: string | null; readonly origin: string | null; readonly had: readonly string[] | null }

/**
 * Whether it went through, by what the server has now (null: it couldn't be read). `undone`: it can't happen any more,
 * because the service is gone. `unknown`: nobody can tell; with the list as it was, the server may still be at it.
 */
export function howItWent(asked: AskedOfConnections, has: Connections | null): 'done' | 'undone' | 'unknown' {
  if (has === null) return 'unknown'
  if (asked.kind === 'connect') {
    const { had, catalog, origin } = asked
    if (had === null) return 'unknown'
    const isIt = (c: Connection): boolean => !had.includes(c.id) && (catalog === null ? c.catalog === null && c.origin === origin : c.catalog === catalog)
    return has.list.some(isIt) ? 'done' : 'unknown'
  }
  const c = has.find(asked.id)
  if (asked.kind === 'remove') return c === null ? 'done' : 'unknown'
  if (c === null) return 'undone'
  switch (asked.kind) {
    case 'rename': return c.name === asServerKeeps(asked.name) ? 'done' : 'unknown'
    case 'access': return (c.access[asked.agentId] ?? 'none') === asked.level ? 'done' : 'unknown'
    default: return c.checkedAt > asked.since ? 'done' : 'unknown'
  }
}

/** One of a service's tools. */
export type ConnectionTool = { readonly name: string; readonly description: string; readonly reads: boolean }
export const ConnectionTool = {
  list: listOf((json: JSON): ConnectionTool => ({ name: text(json, 'name'), description: str(at(obj(json), 'description')) ?? '', reads: at(obj(json), 'reads') === true })),
}

/** Where a service is: its name and its port, without the rest of its address. */
export const connectionPlace = (c: Connection): string => c.origin.replace(/^[a-z]+:\/\//i, '').replace(/\/.*$/, '')

/**
 * What to say of a service. `nowSignsIn`: it was connected with no sign-in and now wants one, so there is
 * none to do again. `blocked`: the team's list of destinations keeps every agent away from it;
 * `renewalBlocked`: only from where its sign-in is renewed, so it works until then.
 */
export type ConnectionStatus = Connection['state'] | 'nowSignsIn' | 'blocked' | 'renewalBlocked'
export function connectionStatus(c: Connection): ConnectionStatus {
  if (c.state === 'ready' && c.blocked !== null) return c.blocked.includes(connectionPlace(c)) ? 'blocked' : 'renewalBlocked'
  // It asks to connect again, and how isn't known here.
  if (c.auth === 'unknown' && (c.state === 'signin' || c.state === 'unreadable')) return 'unknown'
  return c.state === 'signin' && c.auth === 'none' ? 'nowSignsIn' : c.state
}

/** What may be asked of a service: with no sign-in there is none to do again, and one that can't be read can't be checked. */
export const reconnects = (c: Connection): boolean => c.auth !== 'none' && c.auth !== 'unknown'
export const checks = (c: Connection): boolean => c.state !== 'unreadable'

// MARK: connecting

/** Something asked before connecting. `label`: null when only the app has words for it (a token). */
export type ServiceField = { readonly id: string; readonly label: string | null; readonly placeholder: string; readonly hint: string | null; readonly secret: boolean }

/** What the form connects: a service of the catalog, one by its address, or again one that is there. */
export type ServiceTarget =
  | { readonly kind: 'service'; readonly entry: CatalogService }
  | { readonly kind: 'address' }
  | { readonly kind: 'again'; readonly connection: Connection; readonly entry: CatalogService | null }

/** What was typed, by field. It lives in the form and goes with it. */
export type Typed = Readonly<Record<string, string>>
export const APP_ID = 'app.id'
export const APP_SECRET = 'app.secret'

const TOKEN: ServiceField = { id: 'token', label: null, placeholder: '', hint: null, secret: true }

/** The fields of a service: by its address, a token when that is how it signs in; connecting again asks only for the token. */
export function serviceFields(target: ServiceTarget, typed: Typed = {}): readonly ServiceField[] {
  if (target.kind === 'address') return typed.auth === 'token' ? [TOKEN] : []
  if (target.kind === 'service') return target.entry.fields
  if (target.connection.auth !== 'token') return []
  const known = (target.entry?.fields ?? []).filter((f) => f.id === 'token')
  return known.length > 0 ? known : [TOKEN]
}

/** What the company's own app has to be known by, in the words of its provider's guide. */
export function ownAppFields(guide: OwnAppGuide | null): readonly (ServiceField & { readonly label: string })[] {
  const notes = guide === null || guide.notes.length === 0 ? null : guide.notes.join('\n\n')
  return [
    { id: APP_ID, label: guide?.idLabel ?? 'Client ID', placeholder: guide?.idPlaceholder ?? '', hint: null, secret: false },
    { id: APP_SECRET, label: guide?.secretLabel ?? 'Client Secret', placeholder: guide?.secretPlaceholder ?? '', hint: notes, secret: true },
  ]
}

/** The parameters of `connectService`, or of `reconnectService` for one that is there. */
export function connectParams(target: ServiceTarget, typed: Typed): Record<string, JSON> {
  const clientId = (typed[APP_ID] ?? '').trim()
  const clientSecret = (typed[APP_SECRET] ?? '').trim()
  const app: Record<string, JSON> = clientId === '' ? {} : { app: { clientId, ...(clientSecret !== '' && { clientSecret }) } }
  const token = { token: typed.token ?? '' }
  switch (target.kind) {
    case 'service':
      return { ...app, catalog: target.entry.id, values: Object.fromEntries(target.entry.fields.map((f) => [f.id, typed[f.id] ?? ''])) }
    case 'address': {
      const auth = AUTHS.find((a) => a === typed.auth) ?? 'oauth'
      return { ...app, url: typed.url ?? '', name: typed.name ?? '', auth, ...(auth === 'token' && token) }
    }
    case 'again':
      return { ...app, id: target.connection.id, ...(target.connection.auth === 'token' && token) }
  }
}

/** The same, for when its answer never comes; `has`: what was connected before it, null when that was never read. */
export function askedToConnect(target: ServiceTarget, typed: Typed, has: Connections | null): AskedOfConnections {
  if (target.kind === 'again') {
    const { id, checkedAt } = target.connection
    return { kind: 'again', id, since: has?.find(id)?.checkedAt ?? checkedAt }
  }
  const had = has === null ? null : has.list.map((c) => c.id)
  if (target.kind === 'service') return { kind: 'connect', catalog: target.entry.id, origin: null, had }
  return { kind: 'connect', catalog: null, origin: placeOf((typed.url ?? '').trim()), had }
}

/** Where an address is, as the server writes it: scheme://host[:port]. */
function placeOf(address: string): string | null {
  const place = /^https?:\/\/[^/?#\s]+/i.exec(address)?.[0]
  return place === undefined ? null : Pairing.origin(place)
}

/** Connected; or the service's page to sign in at, and this sign-in's name on the server; or it needs the company's own app. */
export type ConnectOutcome = { readonly kind: 'connected' } | { readonly kind: 'page'; readonly page: string; readonly signIn: string } | { readonly kind: 'needsApp' }
export function connectOutcome(json: JSON): ConnectOutcome {
  const o = obj(json)
  if (at(o, 'needsApp') === true) return { kind: 'needsApp' }
  if (at(o, 'page') !== undefined) return { kind: 'page', page: text(json, 'page'), signIn: text(json, 'signIn') }
  text(json, 'id')
  return { kind: 'connected' }
}

/**
 * A sign-in page and where it is, when it may be opened: on https, with no user or password in it (the server's
 * own rule), and with nothing a browser would read as another place than the one shown. Null: it isn't opened.
 */
export function signInPage(page: string): { readonly url: string; readonly host: string } | null {
  const host = /^https:\/\/([a-z0-9.-]+(?::\d{1,5})?)(?:[/?#][!-[\]-~]*)?$/i.exec(page)?.[1]
  return host === undefined ? null : { url: page, host: host.toLowerCase() }
}

/** A sign-in the form waits for: the service's page, its name on the server, and when it was asked for. */
export type WaitedSignIn = { readonly page: string; readonly signIn: string; readonly since: number }
/** One the server refused to finish, by the state it came back with. */
export type RefusedSignIn = { readonly state: string; readonly why: string }
/** The first no to a sign-in is the one that says why: the server knows nothing more of it, and to the same link again says only that. */
export const refusedSignIn = (last: RefusedSignIn | null, state: string, why: string): RefusedSignIn => (last?.state === state ? last : { state, why })

/** How long the server keeps a sign-in (docs/postgres-connectors.md). */
const SIGN_IN_MS = 10 * 60_000

/** `refused`, `over`: nothing more comes of it, and it has to start again. `why`: the server's words; null when its time passed. */
export type SignInWait = { readonly kind: 'waiting' } | { readonly kind: 'connected' } | { readonly kind: 'refused' } | { readonly kind: 'over'; readonly why: string | null }
/** `turnedDown`: those the server says it refused, wherever the person said no. `refused`: the one this app was refused, with the words. */
export function signInWait(
  w: WaitedSignIn,
  is: { readonly now: number; readonly signedIn: readonly string[]; readonly turnedDown: readonly string[]; readonly refused: RefusedSignIn | null },
): SignInWait {
  if (is.signedIn.includes(w.signIn)) return { kind: 'connected' }
  // The page carries the state its way back will have: another sign-in's end says nothing of this one.
  const uri = parseURI(w.page)
  const state = (uri === null ? null : queryOf(uri))?.get('state') ?? ''
  if (is.refused !== null && state !== '' && is.refused.state === state) return { kind: 'over', why: is.refused.why }
  if (is.turnedDown.includes(w.signIn)) return { kind: 'refused' }
  return is.now - w.since >= SIGN_IN_MS ? { kind: 'over', why: null } : { kind: 'waiting' }
}

/** The form that connects a service, from the first field to the wait for its page. A key is in it only until it goes up. */
export type ServiceForm = {
  readonly target: ServiceTarget | null
  readonly typed: Typed
  /** The company's own app is asked for. Kept by the server from the first time, so signing in again asks only if it is refused. */
  readonly asksApp: boolean
  readonly missingApp: boolean
  readonly waited: WaitedSignIn | null
}
export const ServiceForm = {
  open(target: ServiceTarget | null): ServiceForm {
    return { target, typed: {}, asksApp: target?.kind === 'service' && target.entry.app !== null, missingApp: false, waited: null }
  },
  typing(form: ServiceForm, id: string, value: string): ServiceForm {
    return { ...form, typed: { ...form.typed, [id]: value } }
  },
  answered(form: ServiceForm, out: ConnectOutcome, now: number): ServiceForm {
    if (out.kind === 'needsApp') return { ...form, asksApp: true, missingApp: form.asksApp }
    return { ...form, typed: {}, missingApp: false, waited: out.kind === 'page' ? { page: out.page, signIn: out.signIn, since: now } : null }
  },
}

// MARK: the way back from the service's page

/**
 * Back from a service's page in a browser where nobody is signed in to the server: the page there hands the way
 * back to the app (src/shared/sign-in-return.ts), which finishes with the phone's own key. Any page can have the
 * system open such a link, so it is read strictly; and the server takes the state once, from who started it.
 */
export type SignInReturn = { readonly origin: string; readonly code: string; readonly state: string; readonly iss?: string }

/** How it ended. `signedOut`: this phone's key works no more, so nothing was connected. `inDoubt`: no answer that says so, and the list is who knows. */
export type SignInEnd = { readonly kind: 'connected'; readonly name: string } | { readonly kind: 'refused'; readonly why: string } | { readonly kind: 'signedOut' } | { readonly kind: 'inDoubt' }

const LONGEST = { code: 4096, iss: 2048, state: 512 }

function queryOf(link: URI): Map<string, string> | null {
  const out = new Map<string, string>()
  try {
    for (const pair of (link.rawQuery ?? '').split('&')) {
      const [name, ...value] = pair.split('=')
      const [k, v] = [name!, value.join('=')].map((x) => decodeURIComponent(x.replace(/\+/g, ' ')))
      if (!out.has(k!)) out.set(k!, v!)
    }
  } catch {
    return null
  }
  return out
}

export const SignInReturn = {
  /** A link that says it is one, however it reads: Home answers for it, and never as a way to connect a phone. */
  claims(link: string): boolean {
    return /^popos:\/\/sign-in-return(?:[/?#]|$)/i.test(link.trim())
  },

  parse(link: string): SignInReturn | null {
    const u = parseURI(link.trim())
    if (u === null || u.scheme?.toLowerCase() !== 'popos' || u.host?.toLowerCase() !== 'sign-in-return') return null
    const q = queryOf(u)
    if (q === null) return null
    const [address, code, state, iss] = ['url', 'code', 'state', 'iss'].map((k) => q.get(k) ?? '') as [string, string, string, string]
    if (address === '' || Pairing.origin(address) !== address || code === '' || state === '') return null
    if (code.length > LONGEST.code || state.length > LONGEST.state || iss.length > LONGEST.iss) return null
    return { origin: address, code, state, ...(iss !== '' && { iss }) }
  },

  /** What is asked of the server, under its own address. */
  path(back: SignInReturn): string {
    const q = (['code', 'state', 'iss'] as const).flatMap((k) => (back[k] === undefined ? [] : [`${k}=${encodeURIComponent(back[k])}`]))
    return `connectors/callback?${q.join('&')}`
  },

  finished(status: number, text: string): SignInEnd {
    if (status === 401) return { kind: 'signedOut' }
    let body: JSON = null
    try {
      body = parseJSON(text)
    } catch { /* Some page in between, which says nothing of the sign-in. */ }
    const [name, why] = [str(at(obj(body), 'name')), str(at(obj(body), 'error'))]
    if (status === 200 && name !== undefined) return { kind: 'connected', name }
    if (status === 400 && why !== undefined) return { kind: 'refused', why }
    return { kind: 'inDoubt' }
  },
}

/** Until when a sign-in begun on this phone may come back, by server. Kept on the phone: the system may close the app behind the browser. */
export type SignInsUnderWay = Readonly<Record<string, number>>
export const SignInsUnderWay = {
  begun(kept: SignInsUnderWay, server: string, now: number): SignInsUnderWay {
    return { ...Object.fromEntries(Object.entries(kept).filter(([id, until]) => id !== server && until > now)), [server]: now + SIGN_IN_MS }
  },
  at(kept: SignInsUnderWay, server: string, now: number): boolean {
    const left = (new Map(Object.entries(kept)).get(server) ?? 0) - now
    return left > 0 && left <= SIGN_IN_MS // more than that, and the phone's clock was set back
  },
  read(kept: string | null): SignInsUnderWay {
    try {
      const all: unknown = JSON.parse(kept ?? '{}')
      if (typeof all !== 'object' || all === null || Array.isArray(all)) return {}
      return Object.fromEntries(Object.entries(all).filter((e): e is [string, number] => typeof e[1] === 'number'))
    } catch {
      return {}
    }
  },
}

/**
 * Which server finishes a way back. Any page can have the system open such a link, so it opens another server than
 * the one on the screen only when a sign-in is under way there. `open`: null when none is on the screen.
 */
export function whereToFinish(
  back: SignInReturn,
  servers: readonly { readonly id: string; readonly origin: string; readonly key: boolean }[],
  open: string | null,
  underWay: (id: string) => boolean,
): { readonly kind: 'server'; readonly id: string } | { readonly kind: 'notStarted' } | { readonly kind: 'notHere' } {
  const its = servers.filter((s) => s.key && Pairing.origin(s.origin) === back.origin).map((s) => s.id)
  if (its.length === 0) return { kind: 'notHere' }
  const waiting = its.filter(underWay)
  const id = open !== null && its.includes(open) && (waiting.length === 0 || waiting.includes(open)) ? open : waiting[0]
  return id === undefined ? { kind: 'notStarted' } : { kind: 'server', id }
}

// MARK: the catalog

/** One service that can be connected, as the page offers it. */
export type CatalogService = {
  readonly id: string
  readonly name: string
  readonly category: string
  readonly about: string
  readonly fields: readonly ServiceField[]
  /** Signs in with an app the company makes there: whose guide says how. */
  readonly app: string | null
  /** Said before connecting: its data goes through someone else's servers; or how its first use goes. */
  readonly warning: string | null
  readonly note: string | null
}

export type OwnAppGuide = {
  readonly title: string
  readonly lead: string
  readonly steps: readonly { readonly text: string; readonly link: string | null; readonly linkText: string }[]
  readonly idLabel: string
  readonly idPlaceholder: string
  readonly secretLabel: string
  readonly secretPlaceholder: string
  readonly notes: readonly string[]
}

/** Where the bundled guides have the server's return address (test/mobile-connector-catalog.test.ts). */
const RETURN_ADDRESS = 'RETURNADDRESS'

const folded = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

/** The services the page offers (src/shared/connector-catalog.ts), which the app carries: the server sends none. */
export class ServiceCatalog {
  private constructor(
    readonly services: readonly CatalogService[],
    readonly categories: readonly { readonly id: string; readonly name: string }[],
    private readonly guides: Readonly<Record<string, OwnAppGuide>>,
  ) {}

  static decode(json: JSON, language: 'pt' | 'en'): ServiceCatalog {
    const words = at(obj(json), language) ?? null
    const services = listOf((s: JSON): CatalogService => {
      const o = obj(s)
      const maybe = (name: string): string | null => str(at(o, name)) ?? null
      const fields = listOf((f: JSON): ServiceField => ({
        id: text(f, 'id'), label: text(f, 'label'), placeholder: text(f, 'placeholder'), hint: str(at(obj(f), 'hint')) ?? null, secret: at(obj(f), 'secret') === true,
      }))
      return { id: text(s, 'id'), name: text(s, 'name'), category: text(s, 'category'), about: text(s, 'about'), fields: fields(at(o, 'fields') ?? null), app: maybe('app'), warning: maybe('warning'), note: maybe('note') }
    })(at(obj(words), 'services') ?? null)
    const categories = listOf((c: JSON) => ({ id: text(c, 'id'), name: text(c, 'name') }))(at(obj(words), 'categories') ?? null)
    const guides = Object.fromEntries(
      Object.entries(obj(at(obj(words), 'guides')) ?? {}).map(([provider, g]): [string, OwnAppGuide] => {
        const steps = listOf((s: JSON) => ({ text: text(s, 'text'), link: str(at(obj(s), 'link')) ?? null, linkText: str(at(obj(s), 'linkText')) ?? '' }))
        return [provider, {
          title: text(g, 'title'), lead: text(g, 'lead'), steps: steps(at(obj(g), 'steps') ?? null), idLabel: text(g, 'idLabel'), idPlaceholder: text(g, 'idPlaceholder'),
          secretLabel: text(g, 'secretLabel'), secretPlaceholder: text(g, 'secretPlaceholder'), notes: texts(at(obj(g), 'notes')),
        }]
      }),
    )
    return new ServiceCatalog(services, categories, guides)
  }

  entry(id: string | null): CatalogService | null {
    return this.services.find((s) => s.id === id) ?? null
  }

  /** "lin" finds Linear by its name; "deploy" finds Vercel by what it does. */
  search(query: string): readonly CatalogService[] {
    const words = folded(query).split(/\s+/).filter((w) => w !== '')
    if (words.length === 0) return this.services
    return this.services.filter((s) => {
      const all = folded(`${s.name} ${s.about} ${this.categories.find((c) => c.id === s.category)?.name ?? ''}`)
      return words.every((w) => all.includes(w))
    })
  }

  /** How to make the company's own app at that provider, with the address its sign-in comes back to. */
  guide(provider: string | null, callback: string): OwnAppGuide | null {
    const g = provider === null ? undefined : new Map(Object.entries(this.guides)).get(provider)
    if (g === undefined) return null
    const steps = g.steps.map((s) => ({
      ...s,
      text: s.text.split(RETURN_ADDRESS).join(callback),
      link: s.link === null ? null : s.link.split(RETURN_ADDRESS).join(encodeURIComponent(callback)),
    }))
    return { ...g, steps }
  }
}

/**
 * When Home reads a link from outside. `after`: once what is on the screen closes, or the pairing under way ends.
 * During a pairing, one more code is let go, because it would be refused as used; a service's way back is kept.
 */
export function whenRead(link: string, home: { pairing: boolean; covered: boolean }): 'now' | 'after' | 'never' {
  if (home.pairing) return SignInReturn.claims(link) ? 'after' : 'never'
  return home.covered ? 'after' : 'now'
}
