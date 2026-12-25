import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, test } from 'vitest'
import {
  type Connection, Connections, ConnectionTool, ServiceCatalog, type ServiceTarget, SignInReturn, connectionPlace, connectionStatus, connectOutcome,
  connectParams, serviceFields, signInHost,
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
    expect(c.find('c1')).toEqual({
      id: 'c1', name: 'Linear', origin: 'https://mcp.linear.app', catalog: 'linear', auth: 'oauth', state: 'ready', checkedAt: 5, reads: 3, writes: 2, leftOut: 1,
      access: { a: 'read' }, blocked: null,
    })
    expect(c.find('other')).toBeNull()
  })

  test('is never empty for an answer that has none', () => {
    for (const bad of [null, {}, [], { connections: null }, answer([row({ state: 'other' })]), answer([row({ id: null })])] as Json[]) {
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

describe('a service', () => {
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
    expect(signInHost('https://linear.app/oauth?x=1')).toBe('linear.app')
    expect(signInHost('https://auth.example.com:8443')).toBe('auth.example.com:8443')
    for (const bad of [
      'http://linear.app/oauth', 'https://linear.app@evil.example/', 'https://a:b@evil.example/', 'https://evil.example\\@linear.app/', 'javascript:alert(1)',
      'intent://x#Intent;end', 'https://', 'https:///x', 'https://linear.app /x', 'https://linear.app/\nx', '',
    ]) expect(signInHost(bad)).toBeNull()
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
    http.request = async () => { throw new Error('no network') }
    expect(await line('https://ana.example.com').finishSignIn(back, 'pt-BR')).toEqual({ kind: 'inDoubt' })
  })

  test('says how it ended only from an answer that says so', () => {
    expect(SignInReturn.finished(200, { name: 'Linear' })).toEqual({ kind: 'connected', name: 'Linear' })
    expect(SignInReturn.finished(400, { error: 'Not yours.' })).toEqual({ kind: 'refused', why: 'Not yours.' })
    for (const [status, body] of [[200, {}], [200, null], [401, null], [502, {}]] as [number, Json][]) expect(SignInReturn.finished(status, body)).toEqual({ kind: 'inDoubt' })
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
