import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { LinkError, resolveLinkBinary, WhatsAppLink, type LinkEvent, type LinkHooks, type LinkOptions, type PostgresLinkSession } from '../src/core/whatsapp/link'

const SESSION: PostgresLinkSession = {
  numberId: '206ad0c2-7ab1-4fe3-9259-37e1315114e7',
  installationId: 'WA-test-42',
  databaseUrl: 'postgresql://wa_test:fake%40password@db.example.com/messages'
}

// A stand-in for native/whatsapp: a small Node script that speaks the same protocol. No Go, no network.
const FAKE = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const args = process.argv.slice(2)
const dir = __dirname
const has = (file) => fs.existsSync(path.join(dir, file))
fs.appendFileSync(path.join(dir, 'starts'), args.join(' ') + '\n')
const url = process.env.TUCANO_WHATSAPP_DATABASE_URL
fs.writeFileSync(path.join(dir, 'environment'), JSON.stringify({
  hostNetwork: process.env.HTTPS_PROXY === 'http://gateway.example.com' && process.env.SSL_CERT_DIR === 'fixtures',
  correct: url === ${JSON.stringify(SESSION.databaseUrl)},
  keys: Object.keys(process.env).filter((k) => /^(TUCANO_|PG|NODE_OPTIONS|GODEBUG|UNRELATED)/.test(k))
}))
const stubborn = has('stubborn')
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n')
const ok = (id, result) => out({ id, ok: true, result: result || {} })
const fail = (id, code, message, extra) => out({ id, ok: false, error: { code, message, ...(extra || {}) } })
process.stderr.write('fake started\n')
const ready = () => {
  if (has('hold')) return setTimeout(ready, 10)
  const phone = has('linked') ? fs.readFileSync(path.join(dir, 'linked'), 'utf8') : ''
  out({ event: 'ready', version: 'fake', whatsmeow: 'none', linked: has('linked'), phone: phone || undefined })
}
ready()
let sent = 0
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const r = JSON.parse(line)
  fs.appendFileSync(path.join(dir, 'requests'), line + '\n')
  switch (r.cmd) {
    case 'ping': return ok(r.id, { pong: true, version: 'fake' })
    case 'connect':
      if (has('refuse')) return fail(r.id, 'failed', url)
      ok(r.id, { linked: !!r.onlyLinked, started: true, state: 'connecting' })
      out({ event: 'connecting' })
      if (r.onlyLinked) return out({ event: 'connected', phone: '5511900000000' })
      out({ event: 'qr', code: 'CODE-1', timeoutMs: 60000 })
      return out({ event: 'message', id: 'M1', chat: '5511911112222@s.whatsapp.net', phone: '5511911112222', fromMe: false, ours: false, at: 1, live: true, content: { type: 'text', text: 'oi' } })
    case 'send_text':
      if (r.text === 'crash') return process.exit(3)
      if (r.text === 'slow-confirm') return fail(r.id, 'unconfirmed', 'not confirmed', { messageId: 'LATE1' })
      if (!r.chat) return fail(r.id, 'bad_request', 'chat is required')
      return ok(r.id, { messageId: 'S' + ++sent, at: 1000 })
    case 'presence': return // never answers
    case 'check_phone':
      if (r.phone === 'diagnostic') {
        process.stderr.write(url + '\n' + decodeURIComponent(new URL(url).password) + '\n')
        out({ event: 'disconnected', reason: 'connect_failed', loggedOut: false, reconnecting: false, detail: url })
        return fail(r.id, 'failed', url)
      }
      if (r.phone === 'crash') { process.stderr.write('about to crash\n'); process.exit(3) }
      return ok(r.id, { exists: true, chat: r.phone + '@s.whatsapp.net', phone: r.phone })
    case 'shutdown':
      if (stubborn) return
      ok(r.id)
      return process.exit(0)
    default: return fail(r.id, 'unknown_command', 'unknown command ' + r.cmd)
  }
}).on('close', () => { if (!stubborn) process.exit(0) })
if (stubborn) { process.on('SIGTERM', () => {}); setInterval(() => {}, 1000) }
`

let dirs: string[] = []
let links: WhatsAppLink[] = []

function setup(opts: Partial<LinkOptions> = {}): { link: WhatsAppLink; dir: string; events: LinkEvent[]; exits: Parameters<NonNullable<LinkHooks['exit']>>[0][]; logs: string[] } {
  const dir = mkdtempSync(join(tmpdir(), 'wa-link-'))
  dirs.push(dir)
  const script = join(dir, 'fake.cjs')
  writeFileSync(script, FAKE)
  const events: LinkEvent[] = []
  const exits: Parameters<NonNullable<LinkHooks['exit']>>[0][] = []
  const logs: string[] = []
  const link = new WhatsAppLink({ session: SESSION, bin: process.execPath, binArgs: [script], restartFirstMs: 50, restartMaxMs: 200, ...opts }, { event: (e) => events.push(e), exit: (i) => exits.push(i), log: (l) => logs.push(l) })
  links.push(link)
  return { link, dir, events, exits, logs }
}

async function until(check: () => boolean, ms = 4000): Promise<void> {
  const end = Date.now() + ms
  while (!check()) {
    if (Date.now() > end) throw new Error('timed out waiting')
    await new Promise((r) => setTimeout(r, 10))
  }
}

const starts = (dir: string): string[] => readFileSync(join(dir, 'starts'), 'utf8').trim().split('\n')
const requests = (dir: string): Record<string, unknown>[] =>
  readFileSync(join(dir, 'requests'), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as Record<string, unknown>)

afterEach(async () => {
  await Promise.all(links.map((l) => l.stop()))
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true })
  links = []
  dirs = []
  vi.unstubAllEnvs()
})

describe('WhatsAppLink', () => {
  it('passes only the number and installation as identifiers and isolates the database URL in the child environment', async () => {
    for (const name of ['TUCANO_DATABASE_URL', 'TUCANO_WHATSAPP_DATABASE_URL', 'TUCANO_TOKEN', 'PGPASSWORD', 'PGSERVICE', 'GODEBUG', 'UNRELATED']) vi.stubEnv(name, 'parent')
    vi.stubEnv('NODE_OPTIONS', '--no-warnings')
    vi.stubEnv('HTTPS_PROXY', 'http://gateway.example.com')
    vi.stubEnv('SSL_CERT_DIR', 'fixtures')
    const { link, dir, logs } = setup({ logLevel: 'error', deviceName: 'Test' })
    const [ready, concurrent] = await Promise.all([link.start(), link.start()])
    expect(ready).toMatchObject({ event: 'ready', linked: false })
    expect(concurrent).toEqual(ready)
    expect(await link.start()).toEqual(ready)
    expect(starts(dir)).toEqual([`-number ${SESSION.numberId} -installation ${SESSION.installationId} -log-level error -device-name Test`])
    expect(JSON.parse(readFileSync(join(dir, 'environment'), 'utf8'))).toEqual({ correct: true, hostNetwork: true, keys: ['TUCANO_WHATSAPP_DATABASE_URL'] })
    expect(process.env['TUCANO_WHATSAPP_DATABASE_URL']).toBe('parent')
    await until(() => logs.includes('fake started'))
  })

  it.each([
    ['legacy dbPath', undefined],
    ['empty URL', { ...SESSION, databaseUrl: '  ' }],
    ['invalid URL', { ...SESSION, databaseUrl: 'file:///tmp/number.db' }],
    ['wrong UUID version', { ...SESSION, numberId: SESSION.numberId.replace('-4fe3', '-1fe3') }],
    ['invalid number', { ...SESSION, numberId: 'not-a-uuid' }],
    ['uppercase number', { ...SESSION, numberId: SESSION.numberId.toUpperCase() }],
    ['invalid installation', { ...SESSION, installationId: 'a/b' }],
    ['empty installation', { ...SESSION, installationId: '' }],
    ['long installation', { ...SESSION, installationId: 'a'.repeat(65) }]
  ] as const)('refuses %s before launching any process', async (_, session) => {
    const { link, dir, exits } = setup({ dbPath: 'legacy.db', session })
    await expect(link.start()).rejects.toMatchObject({ code: 'spawn_failed' })
    expect(link.running).toBe(false)
    expect(exits).toEqual([{ code: null, signal: null }])
    expect(existsSync(join(dir, 'starts'))).toBe(false)
  })

  it('keeps credentials out of stderr logs, errors and disconnect details', async () => {
    const { link, events, logs } = setup()
    await link.start()
    await expect(link.checkPhone('diagnostic')).rejects.toMatchObject({ code: 'failed', message: '[redacted]' })
    await until(() => logs.length === 3)
    expect(logs).toEqual(['fake started', '[redacted]', '[redacted]'])
    expect(events.at(-1)).toMatchObject({ event: 'disconnected', detail: '[redacted]' })
  })

  it('matches each answer to its request, typed', async () => {
    const { link } = setup()
    await link.start()
    const [a, b, pong] = await Promise.all([link.sendText({ chat: 'x', text: 'one' }), link.sendText({ chat: 'x', text: 'two' }), link.request('ping', {})])
    expect([a.messageId, b.messageId].sort()).toEqual(['S1', 'S2'])
    expect(pong).toEqual({ pong: true, version: 'fake' })
    expect(await link.checkPhone('5511911112222')).toEqual({ exists: true, chat: '5511911112222@s.whatsapp.net', phone: '5511911112222' })
  })

  it('turns error answers into LinkErrors with their code (and the id of an unconfirmed send)', async () => {
    const { link } = setup()
    await link.start()
    const bad = await link.sendText({ chat: '', text: 'x' }).catch((e: unknown) => e)
    expect(bad).toBeInstanceOf(LinkError)
    expect((bad as LinkError).code).toBe('bad_request')
    const unconfirmed = (await link.sendText({ chat: 'x', text: 'slow-confirm' }).catch((e: unknown) => e)) as LinkError
    expect(unconfirmed.code).toBe('unconfirmed')
    expect(unconfirmed.messageId).toBe('LATE1')
    expect(((await link.request('contacts', {}).catch((e: unknown) => e)) as LinkError).code).toBe('unknown_command')
  })

  it('hands over events as they come', async () => {
    const { link, events } = setup()
    await link.start()
    expect(await link.connect()).toMatchObject({ started: true })
    await until(() => events.some((e) => e.event === 'message'))
    expect(events.map((e) => e.event)).toEqual(['ready', 'connecting', 'qr', 'message'])
    const msg = events.find((e) => e.event === 'message')
    expect(msg).toMatchObject({ id: 'M1', chat: '5511911112222@s.whatsapp.net', content: { type: 'text', text: 'oi' } })
  })

  it('gives up on a request that gets no answer, and ignores what comes after', async () => {
    const { link } = setup({ timeoutMs: { presence: 150 } })
    await link.start()
    const t0 = Date.now()
    const err = (await link.presence({ chat: 'x', state: 'composing' }).catch((e: unknown) => e)) as LinkError
    expect(err.code).toBe('no_answer')
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140)
    // The program is still there for the next request.
    expect(await link.request('ping', {})).toMatchObject({ pong: true })
  })

  it('starts the program again when it dies, slower each time, and opens the stored link again', async () => {
    const { link, dir, events, exits, logs } = setup()
    writeFileSync(join(dir, 'linked'), '5511900000000')
    await link.start()
    await link.connect()
    const open = link.presence({ chat: 'x', state: 'composing' }) // never answered: still open when the program dies
    const crashed = (await link.checkPhone('crash').catch((e: unknown) => e)) as LinkError
    expect(crashed.code).toBe('exited')
    await expect(open).rejects.toMatchObject({ code: 'exited' })
    expect(logs).toContain('about to crash')
    await until(() => exits.length === 1)
    expect(exits[0]).toMatchObject({ code: 3, restartInMs: 50 })
    // Back, with the connect resumed for the stored link only.
    await until(() => events.filter((e) => e.event === 'ready').length === 2 && events.some((e) => e.event === 'connected'))
    expect(starts(dir)).toHaveLength(2)
    expect(requests(dir).filter((r) => r['cmd'] === 'connect').map((r) => r['onlyLinked'])).toEqual([undefined, true])
    expect(await link.request('ping', {})).toMatchObject({ pong: true })
    // A second death soon after waits longer.
    await link.checkPhone('crash').catch(() => {})
    await until(() => exits.length === 2)
    expect(exits[1]?.restartInMs).toBe(100)
    await until(() => starts(dir).length === 3)
  })

  it('gives the replacement its startup timeout after a longer restart delay', async () => {
    const { link, dir } = setup({ readyTimeoutMs: 1000, restartFirstMs: 1200, restartMaxMs: 1200 })
    await link.start()
    await expect(link.checkPhone('crash')).rejects.toMatchObject({ code: 'exited' })
    await expect(Promise.all([link.start(), link.start()])).resolves.toHaveLength(2)
    expect(starts(dir)).toHaveLength(2)
  })

  it('waits for the next ready before resuming, without replaying a send lost at exit', async () => {
    const { link, dir, events } = setup()
    await link.start()
    await link.connect()
    writeFileSync(join(dir, 'hold'), '')
    writeFileSync(join(dir, 'linked'), '5511900000000')
    await expect(link.sendText({ chat: 'x', text: 'crash' })).rejects.toMatchObject({ code: 'exited' })
    const ready = link.start()
    await expect(link.disconnect()).rejects.toMatchObject({ code: 'not_running' })
    await until(() => starts(dir).length === 2)
    await expect(link.logout()).rejects.toMatchObject({ code: 'not_running' })
    await expect(link.sendText({ chat: 'x', text: 'another' })).rejects.toMatchObject({ code: 'not_running' })
    expect(requests(dir).map((r) => r.cmd)).toEqual(['connect', 'send_text'])
    rmSync(join(dir, 'hold'))
    await expect(ready).resolves.toMatchObject({ linked: true })
    await until(() => events.some((e) => e.event === 'connected'))
    expect(requests(dir).map((r) => r.cmd)).toEqual(['connect', 'send_text', 'connect'])
    expect(requests(dir).at(-1)).toMatchObject({ onlyLinked: true })
  })

  it.each(['unlinked', 'changed phone', 'missing phone', 'refused connect', 'no ready'])('ends a failed restart with no new pairing or send (%s)', async (reason) => {
    const { link, dir, events, exits } = setup({ readyTimeoutMs: 1000 })
    const linked = join(dir, 'linked')
    writeFileSync(linked, '5511900000000')
    await link.start()
    await link.connect({ onlyLinked: true })
    if (reason === 'unlinked') rmSync(linked)
    if (reason === 'changed phone') writeFileSync(linked, '5511900000001')
    if (reason === 'missing phone') writeFileSync(linked, '')
    if (reason === 'refused connect') writeFileSync(join(dir, 'refuse'), '')
    if (reason === 'no ready') writeFileSync(join(dir, 'hold'), '')
    await expect(link.checkPhone('crash')).rejects.toMatchObject({ code: 'exited' })
    await until(() => exits.length === 2)
    expect(exits.at(-1)?.restartInMs).toBeUndefined()
    expect(link.running).toBe(false)
    expect(events.at(-1)).toMatchObject({ event: 'disconnected', reason: 'connect_failed', reconnecting: false })
    expect(requests(dir).map((r) => r.cmd)).toEqual(['connect', 'check_phone', ...(reason === 'refused connect' ? ['connect'] : []), 'shutdown'])
  })

  it('refuses requests while the program is down', async () => {
    const { link, exits } = setup({ restartFirstMs: 5_000, restartMaxMs: 5_000 })
    await link.start()
    await link.checkPhone('crash').catch(() => {})
    await until(() => exits.length === 1)
    expect(link.running).toBe(false)
    await expect(link.request('ping', {})).rejects.toMatchObject({ code: 'not_running' })
  })

  it('stops cleanly: shutdown, no restart, open requests rejected, nothing after', async () => {
    const { link, dir, exits } = setup()
    await link.start()
    const open = link.presence({ chat: 'x', state: 'paused' })
    await link.stop()
    await expect(open).rejects.toMatchObject({ code: 'stopped' })
    expect(exits).toEqual([{ code: 0, signal: null }])
    expect(link.running).toBe(false)
    expect(requests(dir).some((r) => r['cmd'] === 'shutdown')).toBe(true)
    await expect(link.request('ping', {})).rejects.toMatchObject({ code: 'stopped' })
    await new Promise((r) => setTimeout(r, 150))
    expect(starts(dir)).toHaveLength(1)
    // It can be started again.
    await link.start()
    expect(await link.request('ping', {})).toMatchObject({ pong: true })
  })

  it('kills a program that does not stop when asked', async () => {
    const { link, dir, exits } = setup({ stopTimeoutMs: 300 })
    writeFileSync(join(dir, 'stubborn'), '')
    await link.start()
    const t0 = Date.now()
    await link.stop()
    expect(Date.now() - t0).toBeGreaterThanOrEqual(250)
    expect(exits).toHaveLength(1)
    expect(exits[0]?.signal).toBe('SIGKILL')
    expect(exits[0]?.restartInMs).toBeUndefined()
  })

  it('says so when the program is not there, and does not retry', async () => {
    const { link, exits } = setup({ bin: join(tmpdir(), 'no-such-tucano-whatsapp'), binArgs: [] })
    await expect(link.start()).rejects.toMatchObject({ code: 'spawn_failed' })
    expect(exits).toHaveLength(1)
    expect(exits[0]?.restartInMs).toBeUndefined()
  })
})

describe('resolveLinkBinary', () => {
  it('takes the env override, then the packed copy, then a dev build', () => {
    const dir = mkdtempSync(join(tmpdir(), 'wa-bin-'))
    dirs.push(dir)
    const own = join(dir, 'own-bin')
    writeFileSync(own, '')
    expect(resolveLinkBinary({ env: { TUCANO_WHATSAPP_BIN: own } })).toBe(own)
    expect(resolveLinkBinary({ env: { TUCANO_WHATSAPP_BIN: join(dir, 'missing') } })).toBeUndefined()

    const resources = join(dir, 'Resources')
    mkdirSync(join(resources, 'whatsapp'), { recursive: true })
    writeFileSync(join(resources, 'whatsapp', 'tucano-whatsapp.exe'), '')
    expect(resolveLinkBinary({ env: {}, resourcesPath: resources, roots: [], platform: 'win32' })).toBe(join(resources, 'whatsapp', 'tucano-whatsapp.exe'))

    const repo = join(dir, 'repo')
    mkdirSync(join(repo, 'build', 'whatsapp', 'linux-arm64'), { recursive: true })
    writeFileSync(join(repo, 'build', 'whatsapp', 'linux-arm64', 'tucano-whatsapp'), '')
    expect(resolveLinkBinary({ env: {}, resourcesPath: join(dir, 'nowhere'), roots: [join(dir, 'x'), repo], platform: 'linux', arch: 'arm64' })).toBe(join(repo, 'build', 'whatsapp', 'linux-arm64', 'tucano-whatsapp'))
    expect(resolveLinkBinary({ env: {}, resourcesPath: join(dir, 'nowhere'), roots: [repo], platform: 'darwin', arch: 'arm64' })).toBeUndefined()
    // A Mac's build sits under scripts/whisper.mjs's name for it, mac-<arch>.
    mkdirSync(join(repo, 'build', 'whatsapp', 'mac-arm64'), { recursive: true })
    writeFileSync(join(repo, 'build', 'whatsapp', 'mac-arm64', 'tucano-whatsapp'), '')
    expect(resolveLinkBinary({ env: {}, resourcesPath: join(dir, 'nowhere'), roots: [repo], platform: 'darwin', arch: 'arm64' })).toBe(join(repo, 'build', 'whatsapp', 'mac-arm64', 'tucano-whatsapp'))
  })
})
