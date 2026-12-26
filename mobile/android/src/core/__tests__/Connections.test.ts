import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  type AskedOfConnections, type Connection, Connections, ConnectionTool, ConnectionWork, ServiceCatalog, ServiceForm, type ServiceTarget, SignInReturn, SignInsUnderWay,
  askedToConnect, checks, connectionPlace, connectionStatus, connectOutcome, connectParams, howItWent, ownAppFields, reconnects, refusedSignIn, serviceFields, signInPage, signInWait, whereToFinish,
} from '../Connections'
import { Link } from '../Link'
import { DecodingError, type JSON as Json } from '../Models'
import { Event } from '../Wire'

const row = (more: Record<string, Json> = {}): Record<string, Json> => ({
  id: 'c1', name: 'Linear', origin: 'https://mcp.linear.app', catalog: 'linear', auth: 'oauth', state: 'ready', checkedAt: 5, reads: 3, writes: 2,
  leftOut: 1, access: [{ agentId: 'a', level: 'read' }], ...more,
})
const answer = (rows: Json[], more: Record<string, Json> = {}): Json => ({ connections: rows, destinations: { only: null }, callback: 'https://ana.example.com/connectors/callback', signedIn: ['s1'], ...more })
const one = (more: Record<string, Json> = {}): Connection => Connections.decode(answer([row(more)])).list[0]!

const catalog = ServiceCatalog.decode(JSON.parse(readFileSync(join(__dirname, '../../generated/connector-catalog.json'), 'utf8')) as Json, 'en')

describe('the list', () => {
  test('is read as the server sends it', () => {
    const c = Connections.decode(answer([row()]))
    expect(c.callback).toBe('https://ana.example.com/connectors/callback')
    expect(c.signedIn).toEqual(['s1'])
    // A server from before it says nothing of those refused.
    expect(c.refused).toEqual([])
    expect(Connections.decode(answer([row()], { refused: ['s2', 's3'] })).refused).toEqual(['s2', 's3'])
    expect(c.find('c1')).toEqual({
      id: 'c1', name: 'Linear', origin: 'https://mcp.linear.app', catalog: 'linear', auth: 'oauth', state: 'ready', checkedAt: 5, reads: 3, writes: 2, leftOut: 1,
      access: { a: 'read' }, blocked: null,
    })
    expect(c.find('other')).toBeNull()
  })

  test('is never empty for an answer that has none', () => {
    for (const bad of [null, {}, [], { connections: null }, answer([row({ state: null })]), answer([row({ id: null })])] as Json[]) {
      expect(() => Connections.decode(bad)).toThrow(DecodingError)
    }
    expect(Connections.decode(answer([])).list).toEqual([])
  })

  test('is said to have changed by an event with nothing else in it', () => {
    expect(Event.decode({ type: 'connections' })).toEqual({ kind: 'connections' })
  })

  test('has the tools of a service, and refuses an answer that has no list', () => {
    expect(ConnectionTool.list([{ name: 'find', description: 'Finds', reads: true }, { name: 'drop' }])).toEqual([
      { name: 'find', description: 'Finds', reads: true },
      { name: 'drop', description: '', reads: false },
    ])
    expect(() => ConnectionTool.list(null)).toThrow(DecodingError)
  })
})

/** The same cases in ConnectionsTests.swift. */
describe('what is under way', () => {
  test('in an older session holds nothing back and frees nothing', () => {
    const work = new ConnectionWork()
    const old = work.session
    expect([work.change('c1'), work.change('c1'), work.change('c1 a')]).toEqual([true, false, true])
    expect([work.read(), work.read()]).toEqual([true, false])
    work.forget()
    expect([work.isChanging('c1'), work.isChanging('c1 a')]).toEqual([false, false])
    expect([work.change('c1'), work.read()]).toEqual([true, true])
    // The old ones end now: neither counts, and what is under way here still is.
    expect([work.changed('c1', old), work.isChanging('c1'), work.change('c1')]).toEqual([false, true, false])
    expect([work.ended(old), work.read()]).toEqual([null, false])
    expect([work.changed('c1', work.session), work.isChanging('c1')]).toEqual([true, false])
    expect(work.ended(work.session)).toBe(true)
  })

  test('shows no read over one asked for after it', () => {
    const work = new ConnectionWork()
    const [first, second, third] = [work.turn(), work.turn(), work.turn()]
    expect([work.stands(second), work.stands(first), work.stands(third)]).toEqual([true, false, true])
  })

  test('is finished once for each way back, and again after it ended', () => {
    const work = new ConnectionWork()
    expect([work.finish('s1'), work.finish('s1'), work.finish('s2')]).toEqual([true, false, true])
    work.finished('s1')
    expect([work.finish('s1'), work.finish('s2')]).toEqual([true, false])
  })

  test('is no longer theirs to hear for who lost the right, or left', () => {
    const work = new ConnectionWork()
    // Someone who never managed them: each news of the people says so again.
    const never = work.hearer
    work.forget()
    expect(work.hearer).toBe(never)
    // Asked for before the app knew who this is, and the right came and went meanwhile.
    work.read()
    expect(work.hearer).toBe(never)
    work.forget()
    expect(work.hearer).not.toBe(never)
    const member = work.hearer
    work.forget()
    expect(work.hearer).toBe(member)
    work.forget({ left: true })
    expect(work.hearer).not.toBe(member)
  })
})

describe('an answer that never came', () => {
  const now = (...rows: Record<string, Json>[]): Connections => Connections.decode(answer(rows.map((more) => row(more))))
  const cases: { was: string; asked: AskedOfConnections; has: Connections | null; went: ReturnType<typeof howItWent> }[] = [
    { was: 'a name it has', asked: { kind: 'rename', id: 'c1', name: ' My\u200B  service ' }, has: now({ name: 'My service' }), went: 'done' },
    // What was there before says nothing: the read may come before the server writes the change.
    { was: 'a name it does not have yet', asked: { kind: 'rename', id: 'c1', name: 'Mine' }, has: now({}), went: 'unknown' },
    { was: 'a name for one removed', asked: { kind: 'rename', id: 'c1', name: 'Mine' }, has: now(), went: 'undone' },
    { was: 'one removed', asked: { kind: 'remove', id: 'c1' }, has: now({ id: 'c2' }), went: 'done' },
    { was: 'one still there', asked: { kind: 'remove', id: 'c1' }, has: now({}), went: 'unknown' },
    { was: 'an access it has', asked: { kind: 'access', id: 'c1', agentId: 'a', level: 'read' }, has: now({}), went: 'done' },
    { was: 'an access taken away', asked: { kind: 'access', id: 'c1', agentId: 'b', level: 'none' }, has: now({}), went: 'done' },
    { was: 'an access it does not have yet', asked: { kind: 'access', id: 'c1', agentId: 'a', level: 'write' }, has: now({}), went: 'unknown' },
    { was: 'an access to one removed', asked: { kind: 'access', id: 'c1', agentId: 'a', level: 'none' }, has: now(), went: 'undone' },
    { was: 'one checked since', asked: { kind: 'check', id: 'c1', since: 4 }, has: now({}), went: 'done' },
    // The server asks the service meanwhile, and may still be at it.
    { was: 'one not checked yet', asked: { kind: 'check', id: 'c1', since: 5 }, has: now({}), went: 'unknown' },
    { was: 'a check of one removed', asked: { kind: 'check', id: 'c1', since: 5 }, has: now(), went: 'undone' },
    { was: 'one to connect again, removed', asked: { kind: 'again', id: 'c1', since: 5 }, has: now(), went: 'undone' },
    { was: 'one connected again since', asked: { kind: 'again', id: 'c1', since: 4 }, has: now({}), went: 'done' },
    { was: 'one not connected again yet', asked: { kind: 'again', id: 'c1', since: 5 }, has: now({}), went: 'unknown' },
    { was: 'a new one of the catalog', asked: { kind: 'connect', catalog: 'linear', origin: null, had: ['c0'] }, has: now({}), went: 'done' },
    { was: 'one of the catalog that was there', asked: { kind: 'connect', catalog: 'linear', origin: null, had: ['c1'] }, has: now({}), went: 'unknown' },
    { was: 'a new one of another service', asked: { kind: 'connect', catalog: 'notion', origin: null, had: [] }, has: now({}), went: 'unknown' },
    { was: 'a new one at that address', asked: { kind: 'connect', catalog: null, origin: 'https://mcp.linear.app', had: [] }, has: now({ catalog: null }), went: 'done' },
    { was: 'a new one at another address', asked: { kind: 'connect', catalog: null, origin: 'https://x.example', had: [] }, has: now({ catalog: null }), went: 'unknown' },
    { was: 'a new one, and the list was never read before', asked: { kind: 'connect', catalog: 'linear', origin: null, had: null }, has: now({}), went: 'unknown' },
    { was: 'anything, with nothing read since', asked: { kind: 'remove', id: 'c1' }, has: null, went: 'unknown' },
  ]
  test.each(cases)('about $was: $went', ({ asked, has, went }) => {
    expect(howItWent(asked, has)).toBe(went)
  })
})

describe('a service', () => {
  test('of a newer server, with a word this app has not met, keeps the rest of the list on screen', () => {
    const { list } = Connections.decode(answer([row({ state: 'paused' }), row({ id: 'c2', auth: 'passkey' }), row({ id: 'c3' })]))
    expect(list.map((c) => [c.id, c.state, c.auth])).toEqual([['c1', 'unknown', 'oauth'], ['c2', 'ready', 'unknown'], ['c3', 'ready', 'oauth']])
    expect(list.map(connectionStatus)).toEqual(['unknown', 'ready', 'ready'])
    // How to sign in to it isn't known here, so that is not offered, nor said to be what it needs.
    expect(list.map(reconnects)).toEqual([true, false, true])
    expect(list.map(checks)).toEqual([true, true, true])
    for (const state of ['signin', 'unreadable']) expect(connectionStatus(one({ auth: 'passkey', state }))).toBe('unknown')
  })

  test('says how it is', () => {
    expect(connectionStatus(one())).toBe('ready')
    expect(connectionStatus(one({ state: 'review' }))).toBe('review')
    expect(connectionStatus(one({ state: 'signin' }))).toBe('signin')
    expect(connectionStatus(one({ state: 'unreadable' }))).toBe('unreadable')
    // Connected with no sign-in, there is none to do again.
    expect(connectionStatus(one({ state: 'signin', auth: 'none' }))).toBe('nowSignsIn')
  })

  test("says when the team's list of destinations stops it, or only its renewal", () => {
    expect(connectionPlace(one({ origin: 'https://mcp.example.com:8443' }))).toBe('mcp.example.com:8443')
    expect(connectionStatus(one({ blocked: ['mcp.linear.app', 'auth.linear.app'] }))).toBe('blocked')
    expect(connectionStatus(one({ blocked: ['auth.linear.app'] }))).toBe('renewalBlocked')
    // What it needs first is said first.
    expect(connectionStatus(one({ state: 'signin', blocked: ['mcp.linear.app'] }))).toBe('signin')
  })
})

describe('what is sent', () => {
  const service = (id: string): ServiceTarget => ({ kind: 'service', entry: catalog.entry(id)! })
  const again = (more: Record<string, Json>): ServiceTarget => {
    const connection = one(more)
    return { kind: 'again', connection, entry: catalog.entry(connection.catalog) }
  }

  test('to connect one of the catalog is its id and only the fields it asks for', () => {
    const supabase = catalog.services.find((s) => s.fields.some((f) => f.id !== 'token'))!
    const values = Object.fromEntries(supabase.fields.map((f) => [f.id, `v-${f.id}`]))
    expect(connectParams({ kind: 'service', entry: supabase }, { ...values, other: 'x' })).toEqual({ catalog: supabase.id, values })
    expect(connectParams(service('linear'), {})).toEqual({ catalog: 'linear', values: {} })
  })

  test("carries the company's own app only once it has a client ID", () => {
    expect(connectParams(service('slack'), { 'app.id': ' 12 ', 'app.secret': ' s ' })).toEqual({ catalog: 'slack', values: {}, app: { clientId: '12', clientSecret: 's' } })
    expect(connectParams(service('slack'), { 'app.id': '12', 'app.secret': ' ' })).toEqual({ catalog: 'slack', values: {}, app: { clientId: '12' } })
    expect(connectParams(service('slack'), { 'app.secret': 's' })).toEqual({ catalog: 'slack', values: {} })
  })

  test('to connect by an address has the token only when that is how it signs in', () => {
    const typed = { url: 'https://mcp.example.com', name: 'Mine', token: 't' }
    expect(connectParams({ kind: 'address' }, typed)).toEqual({ url: 'https://mcp.example.com', name: 'Mine', auth: 'oauth' })
    expect(connectParams({ kind: 'address' }, { ...typed, auth: 'none' })).toEqual({ url: 'https://mcp.example.com', name: 'Mine', auth: 'none' })
    expect(connectParams({ kind: 'address' }, { ...typed, auth: 'token' })).toEqual({ url: 'https://mcp.example.com', name: 'Mine', auth: 'token', token: 't' })
  })

  test('to connect again has the token only for one that signs in with it', () => {
    expect(connectParams(again({}), { token: 't' })).toEqual({ id: 'c1' })
    expect(connectParams(again({ auth: 'token' }), { token: 't' })).toEqual({ id: 'c1', token: 't' })
  })

  test('is asked for in the fields of each way', () => {
    const withToken = catalog.services.find((s) => s.fields.some((f) => f.id === 'token') && s.fields.length > 1)
    if (withToken) expect(serviceFields(again({ auth: 'token', catalog: withToken.id })).map((f) => f.id)).toEqual(['token'])
    // Connected by its address, its field has no words of its own.
    expect(serviceFields(again({ auth: 'token', catalog: null }))).toEqual([{ id: 'token', label: null, placeholder: '', hint: null, secret: true }])
    expect(serviceFields(again({}))).toEqual([])
    expect(serviceFields({ kind: 'address' })).toEqual([])
    expect(serviceFields({ kind: 'address' }, { auth: 'none' })).toEqual([])
    expect(serviceFields({ kind: 'address' }, { auth: 'token' }).map((f) => f.id)).toEqual(['token'])
  })

  test('hides every key as it is typed, and nothing else', () => {
    const all = [
      ...catalog.services.flatMap((entry) => serviceFields({ kind: 'service', entry })),
      ...catalog.services.flatMap((entry) => serviceFields({ kind: 'again', connection: one({ auth: 'token' }), entry })),
      ...serviceFields({ kind: 'address' }, { auth: 'token' }), ...ownAppFields(null), ...ownAppFields(catalog.guide('slack', '')),
    ]
    expect(new Set(all.map((f) => f.id))).toContain('app.secret')
    for (const f of all) expect([f.id, f.secret]).toEqual([f.id, f.id === 'token' || f.id === 'app.secret'])
  })
})

describe('what connecting asks, for when its answer never comes', () => {
  test('names the service, and what was there before', () => {
    const list = Connections.decode(answer([row()]))
    const entry = catalog.entry('slack')!
    expect(askedToConnect({ kind: 'service', entry }, {}, list)).toEqual({ kind: 'connect', catalog: 'slack', origin: null, had: ['c1'] })
    expect(askedToConnect({ kind: 'address' }, { url: ' https://MCP.example.com:443/mcp?k=1 ' }, null)).toEqual({ kind: 'connect', catalog: null, origin: 'https://mcp.example.com', had: null })
    expect(askedToConnect({ kind: 'again', connection: one(), entry: null }, {}, list)).toEqual({ kind: 'again', id: 'c1', since: 5 })
  })
})

describe('the form', () => {
  const at = 1_000
  const address = { kind: 'address' } as const
  const page = { kind: 'page', page: 'https://linear.app/oauth?client_id=x&state=st-1&scope=a', signIn: 's9' } as const
  const filled = (): ServiceForm => ServiceForm.typing(ServiceForm.typing(ServiceForm.open(address), 'token', 'key'), 'app.secret', 'other key')

  test('lets go of every key once it went up', () => {
    expect(filled().typed).toEqual({ token: 'key', 'app.secret': 'other key' })
    for (const out of [{ kind: 'connected' }, page] as const) expect(JSON.stringify(ServiceForm.answered(filled(), out, at))).not.toContain('key')
    expect(ServiceForm.open(address).typed).toEqual({})
  })

  test("asks for the company's own app when the server does, with what was typed still there, and says when it is missing", () => {
    const asked = ServiceForm.answered(filled(), { kind: 'needsApp' }, at)
    expect([asked.asksApp, asked.missingApp, asked.typed]).toEqual([true, false, filled().typed])
    expect(ServiceForm.answered(asked, { kind: 'needsApp' }, at).missingApp).toBe(true)
    expect(ServiceForm.open({ kind: 'service', entry: catalog.entry('slack')! }).asksApp).toBe(true)
    // Connecting again asks for it only when it is refused.
    expect(ServiceForm.open({ kind: 'again', connection: one(), entry: catalog.entry('slack')! }).asksApp).toBe(false)
  })

  test('waits only for its own sign-in, and for as long as the server keeps it', () => {
    const { waited } = ServiceForm.answered(filled(), page, at)
    const none = { signedIn: [], turnedDown: [], refused: null }
    const later = at + 10 * 60_000
    expect(signInWait(waited!, { now: later - 1, ...none })).toEqual({ kind: 'waiting' })
    expect(signInWait(waited!, { now: at, ...none, signedIn: ['s1', 'other'] })).toEqual({ kind: 'waiting' })
    expect(signInWait(waited!, { now: at, ...none, signedIn: ['s1', 's9'] })).toEqual({ kind: 'connected' })
    expect(signInWait(waited!, { now: at, ...none, refused: { state: 'st-2', why: 'No.' } })).toEqual({ kind: 'waiting' })
    expect(signInWait(waited!, { now: at, ...none, refused: { state: 'st-1', why: 'No.' } })).toEqual({ kind: 'over', why: 'No.' })
    expect(signInWait(waited!, { now: later, ...none })).toEqual({ kind: 'over', why: null })
    // Refused at the service's page: the server says which, and only this one ends. What it said here says more.
    expect(signInWait(waited!, { now: at, ...none, turnedDown: ['s1', 'other'] })).toEqual({ kind: 'waiting' })
    expect(signInWait(waited!, { now: at, ...none, turnedDown: ['s1', 's9'] })).toEqual({ kind: 'refused' })
    expect(signInWait(waited!, { now: later, ...none, turnedDown: ['s9'] })).toEqual({ kind: 'refused' })
    expect(signInWait(waited!, { now: at, ...none, turnedDown: ['s9'], refused: { state: 'st-1', why: 'No.' } })).toEqual({ kind: 'over', why: 'No.' })
    // The server's word that it connected is worth more than either.
    expect(signInWait(waited!, { now: later, signedIn: ['s9'], turnedDown: ['s9'], refused: { state: 'st-1', why: 'No.' } })).toEqual({ kind: 'connected' })
    // A page that names no state is nobody's refusal.
    expect(signInWait({ ...waited!, page: 'https://linear.app/oauth' }, { now: at, ...none, refused: { state: '', why: 'No.' } })).toEqual({ kind: 'waiting' })
  })
})

describe('what comes back from connecting', () => {
  test('is one of three answers', () => {
    expect(connectOutcome({ id: 'c1' })).toEqual({ kind: 'connected' })
    expect(connectOutcome({ needsApp: true })).toEqual({ kind: 'needsApp' })
    expect(connectOutcome({ page: 'https://linear.app/oauth?x=1', signIn: 's9' })).toEqual({ kind: 'page', page: 'https://linear.app/oauth?x=1', signIn: 's9' })
  })

  test('is refused when it is none of them', () => {
    for (const bad of [null, {}, { page: 'https://x.y' }, { needsApp: false }] as Json[]) expect(() => connectOutcome(bad)).toThrow(DecodingError)
  })

  test('opens only a page on https, with nobody named in it', () => {
    // What is opened is the very address read here, and the place shown is where a browser goes with it.
    for (const [page, host] of [['https://linear.app/oauth?x=1', 'linear.app'], ['https://auth.example.com:8443', 'auth.example.com:8443'], ['HTTPS://Linear.App/#@evil.example', 'linear.app']] as const) {
      expect(signInPage(page)).toEqual({ url: page, host })
      expect(new URL(page).host).toBe(host)
    }
    for (const bad of [
      'http://linear.app/oauth', 'https://linear.app@evil.example/', 'https://a:b@evil.example/', 'https://evil.example\\@linear.app/', 'javascript:alert(1)',
      'intent://x#Intent;end', 'https://', 'https:///x', 'https://linear.app /x', 'https://linear.app/\nx', '',
    ]) expect(signInPage(bad)).toBeNull()
  })
})

describe('the way back from the browser', () => {
  const link = (q: string): string => `popos://sign-in-return?${q}`
  const good = 'url=https%3A%2F%2Fana.example.com&code=c%2B1+2&state=s1&iss=https%3A%2F%2Flinear.app'

  test('is read as the page writes it', () => {
    expect(SignInReturn.parse(link(good))).toEqual({ origin: 'https://ana.example.com', code: 'c+1 2', state: 's1', iss: 'https://linear.app' })
    expect(SignInReturn.parse(link('url=https%3A%2F%2Fana.example.com&code=c&state=s'))).toEqual({ origin: 'https://ana.example.com', code: 'c', state: 's' })
  })

  test('goes to the server as it came', () => {
    expect(SignInReturn.path(SignInReturn.parse(link(good))!)).toBe('connectors/callback?code=c%2B1%202&state=s1&iss=https%3A%2F%2Flinear.app')
  })

  test('is nothing when any part is off', () => {
    for (const bad of [
      'https://ana.example.com/connectors/callback?code=c&state=s', 'tucano://sign-in-return?url=https%3A%2F%2Fana.example.com&code=c&state=s',
      'popos://connect?url=https%3A%2F%2Fana.example.com&code=c&state=s', link('code=c&state=s'), link('url=https%3A%2F%2Fana.example.com&state=s'),
      link('url=https%3A%2F%2Fana.example.com&code=c'), link('url=https%3A%2F%2Fana.example.com%2Fteam&code=c&state=s'),
      link('url=https%3A%2F%2Fana.example.com%2F&code=c&state=s'), link('url=http%3A%2F%2Fana.example.com&code=c&state=s'),
      link('url=https%3A%2F%2Fx%40ana.example.com&code=c&state=s'), link(`url=https%3A%2F%2Fana.example.com&code=${'c'.repeat(4097)}&state=s`),
      link(`url=https%3A%2F%2Fana.example.com&code=c&state=${'s'.repeat(513)}`), link('url=https%3A%2F%2Fana.example.com&code=%ZZ&state=s'),
    ]) expect(SignInReturn.parse(bad)).toBeNull()
  })

  test('is finished with the key of this phone, on that server alone', async () => {
    const sent: unknown[] = []
    const http = { request: async (r: unknown) => { sent.push(r); return { status: 200, text: '{"name":"Linear"}', bytes: new Uint8Array() } }, stream: async () => { throw new Error() } }
    const back = SignInReturn.parse(link(good))!
    const line = (origin: string): Link => new Link(origin, 'p_key', null, undefined, http)
    expect(await line('https://ana.example.com').finishSignIn(back, 'pt-BR')).toEqual({ kind: 'connected', name: 'Linear' })
    expect(sent).toEqual([{
      method: 'GET', url: `https://ana.example.com/${SignInReturn.path(back)}`, timeout: 60_000,
      headers: { Cookie: 'tucano=p_key', Accept: 'application/json', 'Accept-Language': 'pt-BR' },
    }])
    expect(await line('https://other.example.com').finishSignIn(back, 'pt-BR')).toEqual({ kind: 'inDoubt' })
    expect(sent).toHaveLength(1)
    // The key works no more: nothing was connected, whatever the page that says so.
    http.request = async () => ({ status: 401, text: '<h2>No access</h2>', bytes: new Uint8Array() })
    expect(await line('https://ana.example.com').finishSignIn(back, 'pt-BR')).toEqual({ kind: 'signedOut' })
    http.request = async () => { throw new Error('no network') }
    expect(await line('https://ana.example.com').finishSignIn(back, 'pt-BR')).toEqual({ kind: 'inDoubt' })
  })

  test('says how it ended only from an answer that says so', () => {
    expect(SignInReturn.finished(200, '{"name":"Linear"}')).toEqual({ kind: 'connected', name: 'Linear' })
    expect(SignInReturn.finished(400, '{"error":"Not yours."}')).toEqual({ kind: 'refused', why: 'Not yours.' })
    for (const body of ['', '<h2>', '{"name":"Linear"}']) expect(SignInReturn.finished(401, body)).toEqual({ kind: 'signedOut' })
    for (const [status, body] of [[200, '{}'], [200, 'null'], [200, '<h2>'], [502, '{}']] as [number, string][]) expect(SignInReturn.finished(status, body)).toEqual({ kind: 'inDoubt' })
  })

  test('refused twice is said once: the first no is the one that says why', () => {
    const first = refusedSignIn(null, 's1', 'It said no.')
    expect(first).toEqual({ state: 's1', why: 'It said no.' })
    expect(refusedSignIn(first, 's1', 'Unknown or used.')).toEqual(first)
    expect(refusedSignIn(first, 's2', 'Too late.')).toEqual({ state: 's2', why: 'Too late.' })
  })

  test('opens another server only when a sign-in is under way there', () => {
    const back = SignInReturn.parse(link(good))!
    const ana = { id: 'ana', origin: 'https://ana.example.com', key: true }
    const twin = { ...ana, id: 'twin' }
    const bia = { id: 'bia', origin: 'https://bia.example.com', key: true }
    const go = (servers: (typeof ana)[], open: string | null, ...underWay: string[]): unknown => whereToFinish(back, servers, open, (id) => underWay.includes(id))
    expect(go([bia, ana], 'bia', 'ana')).toEqual({ kind: 'server', id: 'ana' })
    expect(go([bia, ana], 'bia')).toEqual({ kind: 'notStarted' })
    expect(go([bia, ana], 'bia', 'bia')).toEqual({ kind: 'notStarted' })
    expect(go([bia, ana], null)).toEqual({ kind: 'notStarted' })
    // Nothing changes on the screen for the one already open, and the server says how it ends.
    expect(go([bia, ana], 'ana')).toEqual({ kind: 'server', id: 'ana' })
    // Two accounts of one server: the one that started it.
    expect(go([ana, twin], 'ana', 'twin')).toEqual({ kind: 'server', id: 'twin' })
    expect(go([ana, twin], 'twin')).toEqual({ kind: 'server', id: 'twin' })
    expect(go([bia], 'bia', 'bia')).toEqual({ kind: 'notHere' })
    expect(go([{ ...ana, key: false }], 'ana', 'ana')).toEqual({ kind: 'notHere' })
  })

  test('is waited for as long as the server keeps a sign-in, also after the app was closed', () => {
    const at = 1_000
    const kept = SignInsUnderWay.begun(SignInsUnderWay.begun({}, 'ana', at), 'bia', at + 60_000)
    for (const read of [kept, SignInsUnderWay.read(JSON.stringify(kept))]) {
      expect(SignInsUnderWay.at(read, 'ana', at + 10 * 60_000 - 1)).toBe(true)
      expect(SignInsUnderWay.at(read, 'ana', at + 10 * 60_000)).toBe(false)
      expect(SignInsUnderWay.at(read, 'bia', at + 10 * 60_000)).toBe(true)
      expect(SignInsUnderWay.at(read, 'other', at)).toBe(false)
    }
    // The ones that passed are let go, and a clock set back holds none for longer.
    expect(Object.keys(SignInsUnderWay.begun(kept, 'other', at + 10 * 60_000))).toEqual(['bia', 'other'])
    expect(SignInsUnderWay.at(kept, 'ana', at - 60_000)).toBe(false)
    for (const bad of [null, '', '{', 'null', '[1]', '{"ana":"1"}', '1']) expect(SignInsUnderWay.at(SignInsUnderWay.read(bad), 'ana', at)).toBe(false)
  })

  test('has its link opened by this app, as the system is told at build time', () => {
    const { expo } = JSON.parse(readFileSync(join(__dirname, '../../../app.json'), 'utf8')) as { expo: { android: { intentFilters: unknown[] } } }
    const { protocol, hostname } = new URL(link(good))
    expect(expo.android.intentFilters).toContainEqual({ action: 'VIEW', category: ['DEFAULT', 'BROWSABLE'], data: { scheme: protocol.slice(0, -1), host: hostname } })
  })
})

describe('the services that can be connected', () => {
  test('are found by name, by what they do and by kind, with or without accents', () => {
    expect(catalog.services.length).toBeGreaterThan(20)
    expect(catalog.search('line').map((s) => s.id)).toContain('linear')
    expect(catalog.search('  ')).toEqual(catalog.services)
    expect(catalog.search('zzzz')).toEqual([])
    const pt = ServiceCatalog.decode(JSON.parse(readFileSync(join(__dirname, '../../generated/connector-catalog.json'), 'utf8')) as Json, 'pt')
    expect(pt.search('programação').length).toBeGreaterThan(0)
    expect(pt.search('PROGRAMACAO')).toEqual(pt.search('programação'))
  })

  test("have a guide with the server's own return address in it", () => {
    const back = 'https://ana.example.com/connectors/callback'
    const slack = catalog.guide('slack', back)!
    expect(slack.steps[0]!.link).toContain(encodeURIComponent(back))
    expect(JSON.stringify(slack)).not.toContain('RETURNADDRESS')
    const google = catalog.guide('google', back)!
    expect(google.steps.some((s) => s.text.includes(back))).toBe(true)
    expect(JSON.stringify(google)).not.toContain('RETURNADDRESS')
    expect(catalog.guide('other', back)).toBeNull()
  })
})
