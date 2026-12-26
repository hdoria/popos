import { type JSON, DecodingError, arr, at, listOf, num, obj, parseJSON, str } from './Models'
import { Pairing } from './Pairing'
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

/** The answer to `connections`: the services, where a sign-in comes back to, and the sign-ins that ended. */
export class Connections {
  constructor(
    readonly list: readonly Connection[],
    readonly callback: string,
    readonly signedIn: readonly string[],
  ) {}

  /** An answer without the list is refused: read as an empty one, it would say that nothing is connected. */
  static decode(json: JSON): Connections {
    return new Connections(listOf(decodeConnection)(at(obj(json), 'connections') ?? null), str(at(obj(json), 'callback')) ?? '', texts(at(obj(json), 'signedIn')))
  }

  find(id: string): Connection | null {
    return this.list.find((c) => c.id === id) ?? null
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

/** How long the server keeps a sign-in (docs/postgres-connectors.md). */
const SIGN_IN_MS = 10 * 60_000

/** `over`: nothing more comes of it, and it has to start again. `why`: the server's words; null when its time passed. */
export type SignInWait = { readonly kind: 'waiting' } | { readonly kind: 'connected' } | { readonly kind: 'over'; readonly why: string | null }
export function signInWait(w: WaitedSignIn, is: { readonly now: number; readonly signedIn: readonly string[]; readonly refused: RefusedSignIn | null }): SignInWait {
  if (is.signedIn.includes(w.signIn)) return { kind: 'connected' }
  // The page carries the state its way back will have: another sign-in's end says nothing of this one.
  const uri = parseURI(w.page)
  const state = (uri === null ? null : queryOf(uri))?.get('state') ?? ''
  if (is.refused !== null && state !== '' && is.refused.state === state) return { kind: 'over', why: is.refused.why }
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
