// A company's installation copied while it runs, lost, and opened on a host without it: docs/backup.md. The real
// commands, image, PostgreSQL, proxy and age. "Off the host" is a folder here. Needs Docker and runs only with
// NEW_CLIENT_PROOF=1; it takes away what it made, by exact name.
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { request } from 'node:https'
import { type AddressInfo } from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Age } from '../ops/age'
import { DATABASE_FILE, type Manifest, MANIFEST_FILE } from '../ops/backup'
import { layoutOf, networkName, parseEnv, published, readEnv, VOLUMES, volumeName } from '../ops/installation'
import { dockerEnv } from '../ops/new-client'
import type { DocFolder, Doc, DocsTree } from '../src/shared/docs'
import type { RoleView } from '../src/shared/administration'
import type { Snapshot } from '../src/shared/rpc'
import type { Agent, WikiPage } from '../src/shared/types'
import { openPage, type Page } from './helpers/postgres-page'
import { shown } from './helpers/ops-output'
import { freePort } from './helpers/postgres-proof'

const REPO = join(import.meta.dirname, '..')
const ends = async (code: number, command: Promise<{ code: number | null; out: string }>): Promise<void> => {
  const r = await command
  expect(r.code, shown(r.out)).toBe(code)
}
const docker = async (...args: string[]): Promise<string> => (await promisify(execFile)('docker', args, { env: dockerEnv(process.env), maxBuffer: 1 << 24 })).stdout.trim()
const b64 = (text: string): string => Buffer.from(text).toString('base64')
const files = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name)) : [])

describe.skipIf(process.env['NEW_CLIENT_PROOF'] !== '1')('a backup of an installation, restored on a clean host', () => {
  const tag = randomBytes(4).toString('hex')
  const slug = `proof-${tag}-gama`
  const domain = 'gama.example.test'
  let base = ''
  let copies = ''
  let offsite = ''
  let keyFile = ''
  let image = ''
  let builtHere = false
  let said = ''
  let first = '' // the backup restored at the end
  // The host that is lost, the one it comes back on, and one behind Cloudflare's tunnel. Each has a proxy of its own.
  const hosts = {
    old: { root: '', port: 0, proxy: `popos-proof-old-${tag}` },
    clean: { root: '', port: 0, proxy: `popos-proof-clean-${tag}` },
    tunnel: { root: '', port: 0, proxy: `popos-proof-tunnel-${tag}` }
  }
  let host = hosts.old
  let relay: Server
  let http = ''
  const keys: Record<string, string> = {}
  const ids: Record<string, string> = {}
  const secrets: string[] = []

  interface Ran { code: number | null; out: string }
  function run(script: string, args: string[], o: { input?: string; stop?: { when: () => boolean; signal: NodeJS.Signals } } = {}): Promise<Ran> {
    return new Promise((resolve, reject) => {
      const child = spawn('npx', ['-y', 'tsx@4.23.16', `ops/${script}.ts`, ...args], { cwd: REPO, env: process.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''
      child.stdin.on('error', () => undefined)
      child.stdin.end(o.input)
      for (const stream of [child.stdout, child.stderr]) stream.on('data', (d: Buffer) => (out += d.toString()))
      const { stop } = o
      const timer = stop && setInterval(() => {
        ran = { code: null, out }
        if (!stop.when()) return
        clearInterval(timer)
        process.kill(-child.pid!, stop.signal)
      }, 5)
      child.on('error', reject)
      child.on('close', (code) => {
        clearInterval(timer)
        said += out
        console.log(`${script}: exit ${code}\n${out}`)
        resolve({ code, out })
      })
    })
  }
  let ran: Ran = { code: null, out: '' }
  const backup = (verb: string, ...more: string[]): Promise<Ran> => run('backup', [verb, slug, '--root', hosts.old.root, ...more])
  const restore = (from: string, o: Parameters<typeof run>[2] & { key?: string; more?: string[]; as?: string; root?: string } = {}): Promise<Ran> =>
    run('restore', [o.as ?? slug, '--from', from, '--root', o.root ?? hosts.clean.root, '--image', image, '--key', o.key ?? keyFile, ...(o.more ?? [])], o)
  const backups = (): string[] => (existsSync(join(copies, slug, 'backups')) ? readdirSync(join(copies, slug, 'backups')).sort() : [])
  const sql = (query: string): Promise<string> => docker('exec', `popos-${slug}-database-1`, 'psql', '-XAtq', '-U', 'postgres', '-d', 'popos', '-c', query)
  const page = (who: string): Promise<Page> => openPage(http, { cookie: `tucano=${keys[who]}` })
  const get = (path: string, who: string): Promise<Response> => fetch(`${http}${path}`, { headers: { cookie: `tucano=${keys[who]}`, origin: http } })
  const levels = async (who: Page): Promise<unknown[]> => {
    const { can } = await who.call<DocsTree>('docs', {})
    return ['folder', 'drafts', 'fees'].map((name) => can[ids[name]!])
  }
  const inUse = async (): Promise<string[]> => [
    ...(await docker('volume', 'ls', '--format', '{{.Name}}')).split('\n'), ...(await docker('ps', '--all', '--format', '{{.Names}}')).split('\n'), ...(await docker('network', 'ls', '--format', '{{.Name}}')).split('\n')
  ].filter((name) => name.includes(slug))
  // A copy of the off-host folder to spoil.
  const fetched = (spoil: (dir: string) => void): string => {
    const dir = mkdtempSync(join(base, 'fetched-'))
    cpSync(offsite, dir, { recursive: true })
    spoil(join(dir, slug))
    return dir
  }

  async function pair(who: string, ...args: string[]): Promise<void> {
    const made = await docker('exec', `popos-${slug}-server-1`, 'node', 'out/main/server.js', 'pair', ...args)
    // The operator hands it to someone, so it says whose it is.
    expect(made.split('\n')[0]).toMatch(new RegExp(`^A one-time link for ${who} Ficticia${who === 'olga' ? ', the owner' : ''}, good for `, 'i'))
    const link = made.split('\n').find((l) => l.startsWith('https://'))!
    const r = await fetch(`${http}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: new URL(link).searchParams.get('code'), name: 'Proof', platform: 'test' }) })
    expect(r.status).toBe(200)
    keys[who] = ((await r.json()) as { key: string }).key
    secrets.push(keys[who]!)
  }

  async function dropInstallation(): Promise<void> {
    const names = (await docker('ps', '--all', '--filter', `label=com.docker.compose.project=popos-${slug}`, '--format', '{{.Names}}')).split('\n').filter(Boolean)
    if (names.length) await docker('rm', '--force', ...names)
    for (const { proxy } of Object.values(hosts)) await docker('network', 'disconnect', networkName(slug), `${proxy}-caddy-1`).catch(() => undefined)
    for (const what of await inUse()) await docker(/_(?:database|proxy)$/.test(what) ? 'network' : 'volume', 'rm', what)
  }

  beforeAll(async () => {
    base = process.platform === 'darwin' ? join(homedir(), '.cache') : tmpdir()
    mkdirSync(base, { recursive: true })
    base = mkdtempSync(join(base, 'popos-backup-'))
    ;[copies, offsite] = ['copies', 'offsite'].map((name) => join(base, name)) as [string, string]
    mkdirSync(copies)
    mkdirSync(offsite)
    for (const [name, h] of Object.entries(hosts)) {
      h.root = join(base, name)
      mkdirSync(join(h.root, '_proxy'), { recursive: true, mode: 0o700 })
      h.port = await freePort()
      writeFileSync(join(h.root, '_proxy', 'settings.env'), `POPOS_PROXY=${h.proxy}\nPOPOS_HTTP_PORT=127.0.0.1:${await freePort()}\nPOPOS_HTTPS_PORT=127.0.0.1:${h.port}\n${h === hosts.tunnel ? 'POPOS_TUNNEL=cloudflare\n' : ''}`)
    }
    const brand = join(base, 'brand')
    mkdirSync(brand)
    writeFileSync(join(brand, 'brand.json'), JSON.stringify({ name: 'Gama Works', shortName: 'Gama' }))
    chmodSync(brand, 0o755)
    chmodSync(join(brand, 'brand.json'), 0o644)
    // The page helper speaks plain HTTP to one address; this carries it to the proxy as the company's address, and
    // as `cloudflared` would on the host behind the tunnel.
    relay = createServer((req, res) => {
      void docker('exec', `${host.proxy}-caddy-1`, 'cat', '/data/caddy/pki/authorities/local/root.crt').then((ca) => {
        const tunnel = host === hosts.tunnel
        const at = tunnel ? domain : `${domain}:${host.port}`
        const cloudflare = tunnel ? { 'cf-connecting-ip': '203.0.113.7', 'x-forwarded-proto': 'https' } : {}
        const up = request({ host: '127.0.0.1', port: host.port, servername: domain, ca, agent: false, method: req.method, path: req.url, headers: { ...req.headers, ...cloudflare, host: at, ...(req.headers.origin ? { origin: `https://${at}` } : {}) } }, (answer) => {
          res.writeHead(answer.statusCode!, answer.headers)
          answer.pipe(res)
          answer.on('error', () => res.destroy())
        })
        up.on('error', () => res.destroy())
        res.on('close', () => up.destroy())
        req.pipe(up)
      }, () => res.destroy())
    })
    await new Promise<void>((done) => relay.listen(0, '127.0.0.1', done))
    http = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`

    const r = await run('new-client', [slug, '--domain', domain, '--brand', brand, '--tls', 'internal', '--owner', 'Olga Ficticia', '--root', hosts.old.root])
    expect(r.out).toContain('answers over HTTPS')
    image = /image\s+(\S+)/.exec(r.out)![1]!
    builtHere = r.out.includes('(built from this checkout)')

    await pair('olga')
    const olga = await page('olga')
    for (const [who, role] of [['Ana', 'member'], ['Bia', 'admin'], ['Caio', 'member'], ['Davi', 'member'], ['Eva', 'member'], ['Fabi', 'member']] as const) {
      const { code } = await olga.call<{ code: string }>('invitePerson', { role })
      const joined = await fetch(`${http}/join`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: `${who} Ficticia`, lang: 'en' }) })
      expect(joined.status).toBe(200)
      keys[who.toLowerCase()] = ((await joined.json()) as { key: string }).key
      ids[who.toLowerCase()] = ((await (await get('/session', who.toLowerCase())).json()) as { person: { id: string } }).person.id
    }
    ids['room'] = await olga.call<string>('createChannel', { name: 'plans', people: [ids['ana'], ids['caio']] })
    await olga.call('sendMessage', { conversationId: ids['room'], text: 'the launch plan', files: [{ name: 'plan.txt', data: b64('ship on friday') }] })
    const folder = await olga.call<DocFolder>('docFolderSave', { parentId: null, name: 'Contracts', rule: '', access: { everyone: 'edit', people: {}, sectors: {}, agents: {} } })
    ids['folder'] = folder.id
    ids['drafts'] = (await olga.call<DocFolder>('docFolderSave', { parentId: folder.id, name: 'Drafts', rule: '' })).id
    ids['fees'] = (await olga.call<DocFolder>('docFolderSave', { parentId: folder.id, name: 'Fees', rule: '', access: { people: { [ids['caio']!]: 'edit' }, sectors: {}, agents: {} } })).id
    ids['leads'] = (await olga.call<RoleView>('saveRole', { name: 'Leads', permissions: ['manage_agents', 'manage_members'] })).id
    await olga.call('setPersonRoles', { id: ids['caio'], add: [ids['leads']], remove: [] })
    ids['leo'] = (await olga.call<Agent>('createAgent', { name: 'Leo' })).id
    // What a restore must not give back works now.
    const caio = await page('caio')
    await caio.call('removePerson', { id: ids['eva'] })
    await caio.call('createChannel', { name: 'by caio', people: [] })
    expect(await levels(caio)).toEqual(['edit', 'edit', 'edit'])
    caio.close()
    await olga.call('docAdd', { folderId: folder.id, name: 'contract.txt', data: b64('a fictional contract') })
    await olga.call('wikiSave', { title: 'Travel', body: 'Book two weeks ahead.' })
    olga.close()
  }, 900_000)

  afterAll(async () => {
    const quiet = (what: Promise<unknown>): Promise<unknown> => what.catch((error: Error) => console.error(error.message))
    relay?.closeAllConnections()
    relay?.close()
    await quiet(dropInstallation())
    for (const { proxy } of Object.values(hosts)) {
      if (!(await docker('ps', '--all', '--quiet', '--filter', `name=^${proxy}-caddy-1$`))) continue
      await quiet(docker('rm', '--force', `${proxy}-caddy-1`))
      await quiet(docker('network', 'rm', proxy))
      await quiet(docker('volume', 'rm', `${proxy}_data`, `${proxy}_config`))
    }
    if (builtHere) await quiet(docker('image', 'rm', image))
    if (base) rmSync(base, { recursive: true, force: true })
  }, 180_000)

  it('makes the key away from the host, and sets up with its public half', async () => {
    keyFile = join(base, 'operator.key')
    expect((await run('backup', ['key', keyFile, '--root', hosts.old.root])).out).toContain('Make the key on your own machine')
    const made = await run('backup', ['key', keyFile, '--root', join(base, 'nowhere')])
    expect(made.code, shown(made.out)).toBe(0)
    expect(statSync(keyFile).mode & 0o777).toBe(0o600)
    const secret = /AGE-SECRET-KEY-\S+/.exec(readFileSync(keyFile, 'utf8'))![0]
    secrets.push(secret)
    const recipient = /^age1\S+$/m.exec(made.out)![0]
    await ends(1, backup('setup', '--recipient', `AGE-SECRET-KEY-1${'Q'.repeat(58)}`, '--dir', copies))
    expect((await backup('setup', '--recipient', recipient, '--dir', join(hosts.old.root, slug))).out).toContain('cannot share a folder')
    const set = await backup('setup', '--recipient', recipient, '--dir', copies)
    expect(set.code, shown(set.out)).toBe(0)
    expect(set.out).toContain('no destination off this host is set')
    const status = await backup('status')
    expect(status.code, shown(status.out)).toBe(1)
    expect(status.out).toMatch(/STALE backup\s+never/)
  }, 120_000)

  it('copies it while people write, and sends it off the host', async () => {
    const send = join(base, 'send')
    writeFileSync(send, `#!/bin/sh\nset -e\n[ ! -e '${base}/offline' ] || { echo 'no route' >&2; exit 1; }\nmkdir -p "$(dirname '${offsite}'"/$2")"\ncp -R "$1" '${offsite}'"/$2"\n`, { mode: 0o700 })
    await ends(0, backup('setup', '--send', send))
    writeFileSync(join(base, 'offline'), '')
    const olga = await page('olga')
    let writing = true
    let written = 0
    const writer = (async () => {
      while (writing) await olga.call('sendMessage', { conversationId: ids['room'], text: `during ${++written}` })
    })()
    const unsent = await backup('run')
    writing = false
    await writer
    olga.close()
    expect(written).toBeGreaterThan(5)
    // Made and checked, and still an error: it's only on this host.
    expect(unsent.out).toContain('made and checked')
    expect(unsent.out).toContain('no route')
    expect(unsent.code, shown(unsent.out)).toBe(1)
    rmSync(join(base, 'offline'))
    first = backups()[0]!
    const r = await backup('run')
    expect(r.out).toContain(`Sent off this host: ${slug}/backups/${first}`)
    expect(r.code, shown(r.out)).toBe(0)
    expect(backups()).toHaveLength(2)
    await ends(0, backup('status'))
    for (const file of files(copies)) expect(statSync(file).mode & 0o777, file).toBe(0o600)
  }, 240_000)

  it('leaves nothing half made when it is stopped, and touches no earlier copy', async () => {
    const before = files(copies).map((file) => [file, readFileSync(file).length, statSync(file).mtimeMs])
    const partial = (): boolean => backups().some((name) => name.startsWith('.partial-'))
    const stopped = await run('backup', ['run', slug, '--root', hosts.old.root], { stop: { when: partial, signal: 'SIGTERM' } })
    expect(stopped.out).toContain('Interrupted')
    expect(stopped.code, shown(stopped.out)).not.toBe(0)
    expect(files(copies).map((file) => [file, readFileSync(file).length, statSync(file).mtimeMs])).toEqual(before)
    await run('backup', ['run', slug, '--root', hosts.old.root], { stop: { when: partial, signal: 'SIGKILL' } })
    expect(partial()).toBe(true)
    await ends(0, backup('status'))
    // One that fails: the settings no longer say where the brand is.
    const settings = layoutOf(hosts.old.root, slug).settings
    const text = readFileSync(settings, 'utf8')
    writeFileSync(settings, text.replace(/^POPOS_BRAND_DIR=.*$/m, "POPOS_BRAND_DIR='/nowhere'"))
    const failed = await backup('run')
    writeFileSync(settings, text)
    expect(failed.code, shown(failed.out)).toBe(1)
    expect(failed.out).toContain('brand')
    expect(files(copies).map((file) => [file, readFileSync(file).length, statSync(file).mtimeMs])).toEqual(before)
  }, 240_000)

  it('keeps copies the host cannot read', async () => {
    const layout = layoutOf(hosts.old.root, slug)
    secrets.push(readFileSync(layout.password, 'utf8').trim(), ...readFileSync(layout.identity, 'utf8').match(/[0-9a-f]{64}/g)!, await docker('exec', `popos-${slug}-server-1`, 'cat', '/state/server.key'))
    const onHost = [...files(copies), ...files(hosts.old.root)].filter((file) => !file.endsWith('_proxy')).map((file) => readFileSync(file).toString('latin1'))
    expect(onHost.length).toBeGreaterThan(8)
    expect(onHost.some((text) => text.includes('AGE-SECRET-KEY-'))).toBe(false)
    for (const file of files(copies).filter((f) => f.endsWith('.age'))) {
      const text = readFileSync(file).toString('latin1')
      expect(text.startsWith('age-encryption.org/v1\n'), file).toBe(true)
      expect(secrets.concat('PGDMP', 'launch plan', 'Ficticia').filter((s) => text.includes(s)), file).toEqual([])
    }
    for (const file of files(copies).filter((f) => f.endsWith('.json'))) expect(readFileSync(file, 'utf8')).not.toMatch(/Ficticia|launch|password/)
  }, 60_000)

  it('sends the registry again when someone is taken out after the backup', async () => {
    cpSync(join(offsite, slug, 'registry'), join(base, 'registry-before', slug, 'registry'), { recursive: true })
    const olga = await page('olga')
    await olga.call('sendMessage', { conversationId: ids['room'], text: 'written after the backup' })
    await olga.call('removePerson', { id: ids['ana'] })
    await olga.call('removePerson', { id: ids['davi'] })
    await olga.call('purgePerson', { id: ids['davi'] })
    await olga.call('suspendPerson', { id: ids['fabi'] })
    await olga.call('setRole', { id: ids['bia'], role: 'member' })
    const [conversation] = (await olga.call<Snapshot>('snapshot', {})).conversations.filter((c) => c.kind === 'channel' && c.id !== ids['room'])
    const all = { mode: 'all', sectors: [], agents: [], channels: [] }
    await olga.call('setPersonAccess', { id: ids['caio'], access: { ...all, mode: 'picked', channels: [conversation!.id] }, wasAccess: all })
    await olga.call('setChannelPeople', { id: ids['room'], people: [] })
    // Caio keeps the role, the seat and the folder's name, and may do less through each.
    await olga.call('saveRole', { id: ids['leads'], name: 'Leads', permissions: ['manage_agents'], wasName: 'Leads', wasPermissions: ['manage_agents', 'manage_members'] })
    await olga.call('setMemberPermissions', { add: [], remove: ['create_channels'] })
    await olga.call('docFolderSave', { id: ids['folder'], parentId: null, name: 'Contracts', rule: '', access: { everyone: 'view', people: {}, sectors: {}, agents: {} } })
    await olga.call('docFolderSave', { id: ids['fees'], parentId: ids['folder'], name: 'Fees', rule: '', access: { people: {}, sectors: {}, agents: {} } })
    await olga.call('archiveAgent', { id: ids['leo'], archived: true })
    olga.close()
    const r = await backup('registry')
    expect(r.out).toContain('Revocation registry copied')
    expect(r.out).toContain('Sent off this host')
    expect(r.code, shown(r.out)).toBe(0)
    expect((await backup('registry')).out).toContain('has not changed')
    // With the database down there is still a registry to copy.
    await docker('stop', `popos-${slug}-server-1`, `popos-${slug}-database-1`)
    const down = await backup('registry')
    expect(down.out).toContain('could not read from the database who may do what now')
    expect(down.code, shown(down.out)).toBe(0)
    await ends(1, backup('run'))
    await docker('start', `popos-${slug}-database-1`, `popos-${slug}-server-1`)
    await expect.poll(async () => (await get('/session', 'olga')).status, { timeout: 60_000, interval: 500 }).toBe(200)
    // The newest backup knows how far the registry goes.
    await ends(0, backup('run'))
  }, 240_000)

  it('refuses to restore over it, then loses it', async () => {
    const running = await docker('inspect', '--format', '{{.Id}} {{.State.StartedAt}}', `popos-${slug}-server-1`)
    const over = await restore(offsite)
    expect(over.code, shown(over.out)).toBe(1)
    expect(over.out).toContain('This host already has installation')
    expect(await docker('inspect', '--format', '{{.Id}} {{.State.StartedAt}}', `popos-${slug}-server-1`)).toBe(running)
    expect((await run('restore', [slug, '--from', offsite, '--root', hosts.old.root, '--key', keyFile, '--image', image])).out).toContain('already exists')
    await dropInstallation()
    host = hosts.clean
    expect(await inUse()).toEqual([])
  }, 120_000)

  it('refuses the wrong key, a cut or changed copy, an older registry or none, and another client’s', async () => {
    const other = join(base, 'other.key')
    await run('backup', ['key', other, '--root', join(base, 'nowhere')])
    const dump = (dir: string): string => join(dir, 'backups', first, DATABASE_FILE)
    const pick = ['--backup', first]
    const cases: [string, Parameters<typeof restore>, RegExp][] = [
      ['wrong key', [offsite, { key: other }], /encrypted to another key/],
      ['not a key', [offsite, { key: join(base, 'send') }], /not an age private key/],
      ['cut', [fetched((dir) => truncateSync(dump(dir), statSync(dump(dir)).size - 100)), { more: pick }], /missing or cut/],
      ['changed', [fetched((dir) => {
        const bytes = readFileSync(dump(dir))
        bytes[bytes.length >> 1]! ^= 1
        writeFileSync(dump(dir), bytes)
      }), { more: pick }], /not what was written/],
      ['changed, its index too', [fetched((dir) => {
        const at = join(dir, 'backups', first)
        const index = JSON.parse(readFileSync(join(at, 'index.json'), 'utf8')) as { files: Record<string, unknown> }
        const newer = readdirSync(join(dir, 'backups')).sort().at(-1)!
        const theirs = JSON.parse(readFileSync(join(dir, 'backups', newer, 'index.json'), 'utf8')) as typeof index
        cpSync(join(dir, 'backups', newer, MANIFEST_FILE), join(at, MANIFEST_FILE))
        writeFileSync(join(at, 'index.json'), JSON.stringify({ ...index, files: { ...index.files, [MANIFEST_FILE]: theirs.files[MANIFEST_FILE] } }))
      }), { more: pick }], /not what its index.json says/],
      ['no registry', [fetched((dir) => rmSync(join(dir, 'registry'), { recursive: true }))], /no copy of the revocation registry/],
      ['an older registry', [fetched((dir) => {
        rmSync(join(dir, 'registry'), { recursive: true })
        cpSync(join(base, 'registry-before', slug, 'registry'), join(dir, 'registry'), { recursive: true })
      }), { more: pick }], /older than the installation's/],
      ["another client's", [fetched((dir) => cpSync(dir, `${dir}-x`, { recursive: true })), { as: `${slug}-x` }], new RegExp(`is a copy of ${slug}, not of ${slug}-x`)]
    ]
    for (const [name, args, why] of cases) {
      const r = await restore(...args)
      expect.soft(r.out, name).toMatch(why)
      expect.soft(r.code, `${name}: ${shown(r.out)}`).toBe(1)
    }
    expect(await inUse()).toEqual([])
    expect(readdirSync(hosts.clean.root)).toEqual(['_proxy'])
  }, 240_000)

  it('refuses a network left by another installation before it makes anything', async () => {
    await docker('network', 'create', '--label', 'popos.installation=other-1', networkName(slug))
    for (const more of [['--backup', first, '--dry-run'], ['--backup', first]]) {
      const r = await restore(offsite, { more })
      expect(r.out).toContain(`The network ${networkName(slug)} was not made for installation`)
      expect(r.code, shown(r.out)).toBe(1)
    }
    expect(await inUse()).toEqual([networkName(slug)])
    expect(readdirSync(hosts.clean.root)).toEqual(['_proxy'])
    await docker('network', 'rm', networkName(slug))
  }, 60_000)

  it('says what it would do, and does none of it', async () => {
    const r = await restore(offsite, { key: '-', input: readFileSync(keyFile, 'utf8'), more: ['--backup', first, '--dry-run'] })
    expect(r.out).toContain('Everything opens and checks out')
    expect(r.out).toContain(`network     ${networkName(slug)}, for its server and the proxy only`)
    expect(r.out).toMatch(new RegExp(`^  proxy +${hosts.clean.proxy} on ports 127\\.0\\.0\\.1:\\d+ and 127\\.0\\.0\\.1:${hosts.clean.port}, certificates of its own authority$`, 'mu'))
    expect(r.code, shown(r.out)).toBe(0)
    expect(await inUse()).toEqual([])
    expect(readdirSync(hosts.clean.root)).toEqual(['_proxy'])
  }, 60_000)

  it('leaves nothing after a stop, and clears up after a kill', async () => {
    const more = ['--backup', first]
    const until = (text: string, signal: NodeJS.Signals): Parameters<typeof run>[2] => ({ stop: { when: () => ran.out.includes(text), signal } })
    const stopped = await restore(offsite, { more, ...until('Empty database ready', 'SIGTERM') })
    expect(stopped.out).toContain('what this made was removed')
    expect(await inUse()).toEqual([])
    await restore(offsite, { more, ...until('Database restored', 'SIGKILL') })
    expect((await inUse()).length).toBeGreaterThan(2)
    expect(existsSync(layoutOf(hosts.clean.root, slug).dir)).toBe(false)
    const blank = await run('new-client', [slug, '--domain', domain, '--brand', join(base, 'brand'), '--root', hosts.clean.root, '--image', image])
    expect(blank.out).toContain('did not finish')
    expect(blank.code, shown(blank.out)).toBe(1)
  }, 240_000)

  const takenAway = [
    /^  suspended: Fabi Ficticia\. They get no link/m,
    /^  removed: (?:Ana Ficticia, Davi|Davi Ficticia, Ana) Ficticia$/m, /^  personal data erased: Davi Ficticia$/m, /^  no longer admins: Bia Ficticia$/m, /^  archived agents: Leo$/m,
    /^  every member may no longer: create_channels$/m, /^  Caio Ficticia: may no longer create_channels, manage_members; sees fewer agents and channels; folders .*Contracts\/Fees \(closed now\)/m, /Contracts\/Drafts \(only views now\)/
  ]

  it('takes only values from a copy someone else could have made, and keeps the report when the server does not start', async () => {
    const age = await Age.ready()
    const [key, signal] = [readFileSync(keyFile, 'utf8'), new AbortController().signal]
    const forged = mkdtempSync(join(base, 'forged-'))
    cpSync(offsite, forged, { recursive: true })
    const at = join(forged, slug, 'backups', first)
    const secret = /AGE-SECRET-KEY-\S+/.exec(key)![0]
    const manifest = JSON.parse((await age.read(join(at, MANIFEST_FILE), secret, signal)).toString()) as Manifest
    manifest.files['settings.env'] = manifest.files['settings.env']!.replace(/^POPOS_SERVER_MEMORY=.*$/m, 'POPOS_SERVER_MEMORY=900m').replace(/^POPOS_BRAND_DIR=.*$/m, 'POPOS_BRAND_DIR=/').replace(/^POPOS_IMAGE=.*$/m, 'POPOS_IMAGE=evil.example/popos:1').replace(/^POPOS_TZ=.*$/m, 'POPOS_TZ=/etc')
    manifest.files['server.env'] = 'TUCANO_OPENAI_MODEL=gpt-fake\nNODE_OPTIONS=--import=/tmp/x.mjs\nexport TUCANO_URL=https://evil.example\n'
    const recipient = /public key: (age1\S+)/.exec(key)![1]!
    rmSync(join(at, MANIFEST_FILE))
    const { cipher } = await age.encrypt(Readable.from([Buffer.from(JSON.stringify(manifest))]), join(at, MANIFEST_FILE), [recipient], signal)
    const index = JSON.parse(readFileSync(join(at, 'index.json'), 'utf8')) as { files: Record<string, unknown> }
    writeFileSync(join(at, 'index.json'), JSON.stringify({ ...index, files: { ...index.files, [MANIFEST_FILE]: cipher } }))
    // The proxy cannot start: a file is where its folder goes.
    const blocked = join(hosts.clean.root, '_proxy', 'conf')
    writeFileSync(blocked, '')

    const r = await restore(forged, { more: ['--backup', first] })
    expect(r.code, shown(r.out)).toBe(1)
    expect(r.out).toContain('Removed what an earlier restore left unfinished')
    expect(r.out).toContain('values it should not for POPOS_TZ')
    expect(r.out).toContain('more than a restore takes: NODE_OPTIONS, TUCANO_URL')
    expect(r.out).toMatch(new RegExp(`^  image +${image}$`, 'm'))
    const layout = layoutOf(hosts.clean.root, slug)
    const settings = readFileSync(layout.settings, 'utf8')
    expect(parseEnv(settings)).toMatchObject({ POPOS_SERVER_MEMORY: '900m', POPOS_TZ: 'UTC', POPOS_IMAGE: image, POPOS_BRAND_DIR: join(layout.dir, 'brand') })
    expect(settings).not.toContain('evil')
    expect(readFileSync(join(layout.dir, 'server.env'), 'utf8')).toBe("TUCANO_OPENAI_MODEL='gpt-fake'\n")

    for (const line of takenAway) expect.soft(r.out).toMatch(line)
    expect(r.out).toContain(`Read ${layout.report} before letting anyone in`)
    expect(statSync(layout.report).mode & 0o777).toBe(0o600)
    rmSync(blocked)
    const resumed = await run('new-client', [slug, '--root', hosts.clean.root])
    expect(resumed.code, shown(resumed.out)).toBe(0)
    for (const line of takenAway) expect.soft(resumed.out).toMatch(line)
    await dropInstallation()
    rmSync(layout.dir, { recursive: true })
  }, 300_000)

  it('opens as the same installation, with everything in it', async () => {
    const r = await restore(offsite, { more: ['--backup', first] })
    expect(r.out).toMatch(/Restored in [\d.]+ s/)
    expect(r.code, shown(r.out)).toBe(0)
    for (const line of takenAway) expect.soft(r.out).toMatch(line)
    expect(r.out).not.toContain('CHECK')
    expect(await sql('SELECT name FROM people WHERE purged_at IS NOT NULL')).toBe('Davi Ficticia')
    const [was, is] = [layoutOf(hosts.old.root, slug), layoutOf(hosts.clean.root, slug)]
    expect(readFileSync(is.identity, 'utf8')).toBe(readFileSync(was.identity, 'utf8'))
    expect(readFileSync(is.password, 'utf8')).toBe(readFileSync(was.password, 'utf8'))
    expect(statSync(is.identity).mode & 0o777).toBe(0o600)
    expect(secrets).toContain(await docker('exec', `popos-${slug}-server-1`, 'cat', '/state/server.key'))

    // No key from before opens anything, whoever's it was.
    for (const who of ['olga', 'ana', 'bia', 'caio', 'davi', 'fabi']) expect((await get('/session', who)).status, who).toBe(401)
    await pair('olga')
    const olga = await page('olga')
    const snapshot = await olga.call<Snapshot>('snapshot', {})
    expect(snapshot.people.map((p) => p.name)).toEqual(expect.arrayContaining(['Olga Ficticia', 'Bia Ficticia', 'Caio Ficticia']))
    const said = snapshot.messages.filter((m) => m.conversationId === ids['room'])
    const plan = said.find((m) => m.text === 'the launch plan')!
    const [attached] = plan.attachments!
    expect(await (await get(`/artifact/${attached!.id}/${attached!.name}`, 'olga')).text()).toBe('ship on friday')
    // What was written during the backup came whole up to one point, and nothing from after it.
    const during = (await sql("SELECT substr(text, 8)::int FROM messages WHERE text LIKE 'during %' ORDER BY 1")).split('\n').map(Number)
    expect(during).toEqual(during.map((_, i) => i + 1))
    expect(await sql("SELECT count(*) FROM messages WHERE text = 'written after the backup'")).toBe('0')
    const doc = (await olga.call<DocsTree>('docs', {})).docs.find((d: Doc) => d.name === 'contract.txt')!
    expect(await (await get(`/doc/${doc.id}/${doc.name}`, 'olga')).text()).toBe('a fictional contract')
    expect((await olga.call<WikiPage>('wikiPage', { title: 'Travel' })).body).toContain('Book two weeks ahead.')
    olga.close()
  }, 300_000)

  it('keeps out who was taken out after the backup, and lets the others back', async () => {
    await expect(docker('exec', `popos-${slug}-server-1`, 'node', 'out/main/server.js', 'pair', '60', 'Ana Ficticia')).rejects.toThrow(/Nobody with access here/)
    await expect(docker('exec', `popos-${slug}-server-1`, 'node', 'out/main/server.js', 'pair', '60', 'Fabi Ficticia')).rejects.toThrow(/suspended/)
    await expect(docker('exec', `popos-${slug}-server-1`, 'node', 'out/main/server.js', 'pair', '60', '')).rejects.toThrow(/name is empty/)
    await pair('caio', '1440', 'Caio Ficticia')
    await pair('bia', '1440', ids['bia']!)
    const caio = await page('caio')
    const sees = await caio.call<Snapshot>('snapshot', {})
    expect(sees.conversations.some((c) => c.id === ids['room'])).toBe(false)
    expect(JSON.stringify(sees)).not.toContain('the launch plan')
    await expect(caio.call('invitePerson', { role: 'member' })).rejects.toThrow()
    // Bia is a member again, so only the cut in Caio's role stands between them.
    await expect(caio.call('removePerson', { id: ids['bia'] })).rejects.toThrow()
    await expect(caio.call('createChannel', { name: 'again', people: [] })).rejects.toThrow()
    expect(await levels(caio)).toEqual(['view', 'view', undefined])
    await caio.call('sendMessage', { conversationId: sees.conversations.find((c) => c.kind === 'channel')!.id, text: 'back again' })
    caio.close()
    expect(((await (await get('/session', 'bia')).json()) as { person: { role: string } }).person.role).toBe('member')
    await docker('restart', `popos-${slug}-server-1`)
    await expect.poll(async () => (await get('/session', 'caio')).status, { timeout: 60_000, interval: 500 }).toBe(200)
    expect((await get('/session', 'ana')).status).toBe(401)
  }, 120_000)

  it('is an installation like any other: refused as a target, run again, and backed up again', async () => {
    expect((await restore(offsite)).out).toContain('This host already has installation')
    // One left behind in another root, from before this installation, takes nothing of it away.
    const stale = join(hosts.old.root, `_restoring-${slug}`)
    mkdirSync(stale)
    writeFileSync(join(stale, 'restore.json'), JSON.stringify({ id: 'older' }))
    rmSync(join(hosts.old.root, slug), { recursive: true })
    expect((await run('restore', [slug, '--from', offsite, '--root', hosts.old.root, '--key', keyFile, '--image', image])).out).toContain('This host already has installation')
    expect(existsSync(stale)).toBe(false)
    expect((await get('/session', 'caio')).status).toBe(200)
    await ends(0, run('new-client', [slug, '--root', hosts.clean.root]))
    // The step that takes accesses away does nothing to one in use.
    const reconcile = `echo '{"state":{},"registry":"none"}' | node out/main/server.js reconcile`
    await expect(docker('exec', `popos-${slug}-server-1`, 'sh', '-c', reconcile)).rejects.toThrow(/lock|another server/i)
    expect((await get('/session', 'caio')).status).toBe(200)
    const again = join(base, 'copies-again')
    mkdirSync(again)
    const recipient = /public key: (age1\S+)/.exec(readFileSync(keyFile, 'utf8'))![1]!
    await ends(0, run('backup', ['setup', slug, '--root', hosts.clean.root, '--recipient', recipient, '--dir', again]))
    const r = await run('backup', ['run', slug, '--root', hosts.clean.root])
    expect(r.out).toContain('no destination off this host is set')
    expect(r.code, shown(r.out)).toBe(0)
    expect(await inUse()).toEqual(expect.arrayContaining(VOLUMES.map((v) => volumeName(slug, v))))
  }, 240_000)

  it("opens behind Cloudflare's tunnel, and says what to publish there", async () => {
    await dropInstallation()
    host = hosts.tunnel
    const { root, port } = host
    const more = ['--backup', first, '--tls', 'public']
    const dry = await restore(offsite, { root, more: [...more, '--dry-run'] })
    expect(dry.out).toMatch(new RegExp(`^  proxy +${host.proxy} on ports \\S+ and 127\\.0\\.0\\.1:${port}, behind Cloudflare's tunnel, certificates of its own authority$`, 'mu'))
    expect(dry.code).toBe(0)
    await expect(inUse()).resolves.toStrictEqual([])
    expect(readdirSync(root)).toStrictEqual(['_proxy'])

    const r = await restore(offsite, { root, more })
    expect(r.code).toBe(0)
    expect(r.out).toContain('Server up, and the proxy answers with the brand on this host')
    expect(r.out).toContain(published(domain, `127.0.0.1:${port}`))
    // The domain points at Cloudflare, never at this host.
    expect(r.out).not.toContain('Point its DNS')
    // The address has no port, and what was asked for certificates is kept for the day the tunnel goes.
    expect(readEnv(layoutOf(root, slug).settings)).toMatchObject({ POPOS_URL: `https://${domain}`, POPOS_TLS: 'public' })
    await pair('olga')
    const olga = await page('olga')
    const { messages } = await olga.call<Snapshot>('snapshot', {})
    expect(messages.map((m) => m.text)).toContain('the launch plan')
    olga.close()
  }, 300_000)

  it('never says a secret', () => {
    expect(secrets.length).toBeGreaterThan(8)
    expect(secrets.filter((s) => s.length < 32 || said.includes(s))).toEqual([])
  })
})
