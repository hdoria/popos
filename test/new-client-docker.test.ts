// Two companies' installations side by side, made by the real command (ops/new-client.ts) with the real image,
// PostgreSQL and proxy: docs/new-client.md. Certificates come from the proxy's own authority, so nothing outside
// this machine is asked for one. Needs Docker and runs only with NEW_CLIENT_PROOF=1. It takes away what it made,
// by exact name. The files go under the home folder on macOS, where Colima shares only that with its machine.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { request } from 'node:https'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { APP_ROLE, caddyfile, layoutOf, networkName, parseEnv, siteText, VOLUMES, VOLUME_LABEL, volumeName } from '../ops/installation'
import { dockerEnv } from '../ops/new-client'
import { loadMigrations } from '../src/core/postgres/migrations'
import { shown } from './helpers/ops-output'
import { freePort } from './helpers/postgres-proof'

const REPO = join(import.meta.dirname, '..')
const ends = async (code: number, command: Promise<{ code: number | null; out: string }>): Promise<void> => {
  const r = await command
  expect(r.code, shown(r.out)).toBe(code)
}
const run = promisify(execFile)
const docker = async (...args: string[]): Promise<string> => (await run('docker', args, { env: dockerEnv(process.env), maxBuffer: 1 << 24 })).stdout.trim()

// What the command that looks at them all prints for a program. It has to end with 1: neither has a backup here.
const lookAt = async (root: string): Promise<string> => {
  const { stdout } = await run('sh', ['-c', 'npx -y tsx@4.23.16 ops/installations.ts --json --min-free 0 --root "$1"; test $? -eq 1', 'sh', root], { cwd: REPO })
  return stdout
}

describe.skipIf(process.env['NEW_CLIENT_PROOF'] !== '1')('two installations made by new-client', () => {
  const tag = randomBytes(4).toString('hex')
  const proxy = `popos-proof-proxy-${tag}`
  const alpha = `proof-${tag}-alpha`
  const beta = `proof-${tag}-beta`
  const domain = { [alpha]: 'alpha.example.test', [beta]: 'beta.example.test' }
  let base = ''
  let root = ''
  let brands = ''
  let httpsPort = 0
  let image = ''
  let builtHere = false
  const madeHere: string[] = []
  let said = ''
  const keys: Record<string, string> = {}

  const brand = (name: string, accent: string): string => {
    const dir = join(brands, name.toLowerCase().replaceAll(' ', '-'))
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'brand.json'), JSON.stringify({ name, theme: { light: { accent, accentText: '#ffffff' } } }))
    chmodSync(dir, 0o755)
    chmodSync(join(dir, 'brand.json'), 0o644)
    return dir
  }

  // The command as an operator runs it. With `until`, it is killed as soon as it says that.
  function newClient(args: string[], until?: string, file = 'new-client'): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn('npx', ['-y', 'tsx@4.23.16', `ops/${file}.ts`, ...args, '--root', root], { cwd: REPO, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let killed = false
      const hear = (d: Buffer): void => {
        out += d.toString()
        if (killed || !until || !out.includes(until)) return
        killed = true
        process.kill(-child.pid!, 'SIGKILL')
      }
      child.stdout.on('data', hear)
      child.stderr.on('data', hear)
      child.on('error', reject)
      child.on('close', (code) => {
        said += out
        resolve({ code, out })
      })
    })
  }

  const install = (slug: string, ...more: string[]): string[] => [slug, '--domain', domain[slug]!, '--brand', brand(slug === alpha ? 'Alpha Works' : 'Beta Lab', slug === alpha ? '#1f5fbf' : '#0f7b4f'), '--tls', 'internal', ...more]

  async function ask(host: string, path: string, o: { key?: string; json?: unknown; headers?: Record<string, string> } = {}): Promise<{ status: number; text: string }> {
    const ca = await docker('exec', `${proxy}-caddy-1`, 'cat', '/data/caddy/pki/authorities/local/root.crt')
    return new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: httpsPort, servername: host, path, ca, agent: false, method: o.json ? 'POST' : 'GET', timeout: 20_000,
        headers: { host: `${host}:${httpsPort}`, ...(o.key ? { cookie: `tucano=${o.key}` } : {}), ...(o.json ? { 'content-type': 'application/json' } : {}), ...o.headers }
      }, (res) => {
        let text = ''
        res.on('data', (d: Buffer) => (text += d.toString()))
        res.on('end', () => resolve({ status: res.statusCode!, text }))
      })
      req.on('error', reject)
      req.on('timeout', () => req.destroy(new Error('no answer')))
      req.end(o.json ? JSON.stringify(o.json) : undefined)
    })
  }

  const sql = (slug: string, query: string): Promise<string> => docker('exec', `popos-${slug}-database-1`, 'psql', '-XAtq', '-U', 'postgres', '-d', 'popos', '-c', query)
  const hash = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex')
  // Who the installation is and what it holds, without a secret in it.
  async function identity(slug: string): Promise<Record<string, string>> {
    const layout = layoutOf(root, slug)
    return {
      files: hash(readFileSync(layout.identity) + '\n' + readFileSync(layout.password)),
      id: await sql(slug, 'SELECT id, key_fingerprint FROM meta.installation'),
      registry: await sql(slug, 'SELECT registry FROM meta.revocation_registry'),
      serverKey: await docker('exec', `popos-${slug}-server-1`, 'sha256sum', '/state/server.key'),
      registryFile: await docker('exec', `popos-${slug}-server-1`, 'sh', '-c', 'cat /revocations/*.jsonl | sha256sum'),
      people: await sql(slug, 'SELECT id, name, role FROM people ORDER BY id'),
      conversations: await sql(slug, 'SELECT id, name FROM conversations ORDER BY id')
    }
  }
  const containers = (slug: string): Promise<string> => docker('inspect', '--format', '{{.Id}} {{.State.StartedAt}}', `popos-${slug}-server-1`, `popos-${slug}-database-1`)
  // Whether a container gets a connection. A name that nothing answers to is closed too.
  const reach = (from: string[], host: string, port: number): Promise<string> => {
    const script = `const s=require('net').connect(${port},'${host}');s.setTimeout(3000);s.on('connect',()=>{console.log('open');process.exit()});s.on('timeout',()=>{console.log('closed');process.exit()});s.on('error',()=>{console.log('closed');process.exit()})`
    return docker(...from, 'node', '-e', script)
  }
  const other = (slug: string): string => (slug === alpha ? beta : alpha)
  const addressOn = (container: string, network: string): Promise<string> => docker('inspect', '--format', `{{with index .NetworkSettings.Networks "${network}"}}{{.IPAddress}}{{end}}`, container)
  const networksOf = async (container: string): Promise<string[]> => (await docker('inspect', '--format', '{{range $name, $_ := .NetworkSettings.Networks}}{{println $name}}{{end}}', container)).split('\n').sort()
  const proxyId = (): Promise<string> => docker('inspect', '--format', '{{.Id}}', `${proxy}-caddy-1`)
  const answers = async (slug: string): Promise<void> => {
    await expect.poll(async () => (await ask(domain[slug]!, '/session', { key: keys[slug]! }).catch(() => undefined))?.status, { timeout: 30_000, interval: 250 }).toBe(200)
  }
  // The other server is out of reach by either of its names and by its address, which its own server does reach.
  async function apart(slug: string): Promise<void> {
    const server = `popos-${slug}-server-1`
    const address = await addressOn(server, networkName(slug))
    expect(address).toMatch(/^[\d.]+$/)
    for (const host of [`popos-${slug}`, server, address]) {
      expect(await reach(['exec', server], host, 7337), host).toBe('open')
      expect(await reach(['exec', `popos-${other(slug)}-server-1`], host, 7337), host).toBe('closed')
    }
  }
  // An open live stream, and whether it was cut.
  async function listen(slug: string): Promise<{ cut: () => boolean; stop: () => void }> {
    const ca = await docker('exec', `${proxy}-caddy-1`, 'cat', '/data/caddy/pki/authorities/local/root.crt')
    let cut = false
    const req = request({ host: '127.0.0.1', port: httpsPort, servername: domain[slug]!, path: '/events', ca, agent: false, headers: { host: `${domain[slug]}:${httpsPort}`, cookie: `tucano=${keys[slug]}` } })
    req.on('close', () => (cut = true))
    req.on('error', () => undefined)
    await new Promise<void>((resolve, reject) => {
      req.on('response', (res) => {
        res.on('error', () => undefined)
        res.resume()
        if (res.statusCode === 200) resolve()
        else reject(new Error(`/events answered ${res.statusCode}`))
      })
      req.on('error', reject)
      req.end()
    })
    return { cut: () => cut, stop: () => void req.destroy() }
  }
  // Another version: the one before it, with one more migration.
  async function newer(before: string, name: string, number: number, change: string[] = []): Promise<string> {
    const file = join(base, `${String(number).padStart(4, '0')}_${name}.sql`)
    writeFileSync(file, `CREATE TABLE ${name} (n integer);\n`)
    chmodSync(file, 0o644)
    const from = await docker('create', '--label', `popos.proof=${tag}`, before)
    await docker('cp', file, `${from}:/opt/tucano/db/migrations/`)
    const made = `popos-proof-${tag}:${name}`
    await docker('commit', ...change.flatMap((c) => ['--change', c]), from, made)
    await docker('rm', from)
    madeHere.push(made)
    return made
  }
  const update = async (slug: string, to: string, until?: string): Promise<{ code: number | null; out: string }> => await newClient([slug, '--image', to, '--wait', '5'], until, 'update')
  const ours = async (): Promise<string[]> => (await docker('volume', 'ls', '--format', '{{.Name}}')).split('\n').filter((v) => v.includes(tag))

  beforeAll(async () => {
    base = process.platform === 'darwin' ? join(homedir(), '.cache') : tmpdir()
    mkdirSync(base, { recursive: true })
    base = mkdtempSync(join(base, 'popos-new-client-'))
    root = join(base, 'installations')
    brands = join(base, 'brands')
    // An operator who already uses 80 and 443 sets other ports here before the first run.
    mkdirSync(join(root, '_proxy'), { recursive: true, mode: 0o700 })
    httpsPort = await freePort()
    writeFileSync(join(root, '_proxy', 'settings.env'), `POPOS_PROXY=${proxy}\nPOPOS_HTTP_PORT=127.0.0.1:${await freePort()}\nPOPOS_HTTPS_PORT=127.0.0.1:${httpsPort}\n`)
  }, 60_000)

  afterAll(async () => {
    const quiet = (...args: string[]): Promise<unknown> => docker(...args).catch((error: Error) => console.error(error.message))
    for (const slug of [alpha, beta]) {
      const names = (await docker('ps', '--all', '--filter', `label=com.docker.compose.project=popos-${slug}`, '--format', '{{.Names}}')).split('\n').filter(Boolean)
      if (names.length) await quiet('rm', '--force', ...names)
    }
    // Under whatever name a test cut short left it.
    for (const label of [`com.docker.compose.project=${proxy}`, `popos.proof=${tag}`]) {
      const names = (await docker('ps', '--all', '--filter', `label=${label}`, '--format', '{{.Names}}')).split('\n').filter(Boolean)
      if (names.length) await quiet('rm', '--force', ...names)
    }
    const networks = (await docker('network', 'ls', '--format', '{{.Name}}')).split('\n').filter((name) => name.includes(tag))
    if (networks.length) await quiet('network', 'rm', ...networks)
    const volumes = await ours()
    if (volumes.length) await quiet('volume', 'rm', ...volumes)
    if (madeHere.length > 0) {
      await quiet('image', 'rm', ...madeHere)
    }
    if (builtHere) await quiet('image', 'rm', image)
    if (base) rmSync(base, { recursive: true, force: true })
  }, 180_000)

  it('checks everything and makes nothing on a dry run', async () => {
    const r = await newClient(install(alpha, '--dry-run'))
    expect(r.out).toContain('Nothing was written or started')
    expect(r.code, shown(r.out)).toBe(0)
    expect(existsSync(join(root, alpha))).toBe(false)
    expect(await ours()).toEqual([])
    expect(await docker('network', 'ls', '--format', '{{.Name}}')).not.toContain(tag)
    image = /image\s+(\S+)/.exec(r.out)![1]!
    builtHere = r.out.includes('(built from this checkout)')
  }, 120_000)

  it('finishes what runs killed at each step started, with the same secrets', async () => {
    const layout = layoutOf(root, alpha)
    const files = (): string => hash(readFileSync(layout.identity) + '\n' + readFileSync(layout.password))
    let before: string | undefined
    for (const step of ['Files, volumes and network ready', 'Proxy ready', 'Database ready', 'Server ready']) {
      expect((await newClient(install(alpha), step)).out).not.toContain('one-time link')
      before ??= files()
      expect(files(), step).toBe(before)
    }
    const r = await newClient(install(alpha, '--owner', 'Ana Ficticia'))
    expect(r.out).toContain('interrupted')
    expect(r.out).toContain('Owner activated: Ana Ficticia')
    expect(r.out).toContain('answers over HTTPS with the brand Alpha Works')
    expect(r.code, shown(r.out)).toBe(0)
    expect((await identity(alpha))['files']).toBe(before)
    for (const [path, mode] of [[layout.dir, 0o700], [layout.identity, 0o600], [layout.password, 0o600], [layout.settings, 0o600]] as const) expect(statSync(path).mode & 0o777, path).toBe(mode)
  }, 900_000)

  it('installs a second company beside it and activates its owner later', async () => {
    const first = await newClient(install(beta, '--image', image))
    expect(first.out).toContain('Nobody is in it yet')
    expect(first.code, shown(first.out)).toBe(0)
    // As an activation killed between writing the key and its commit leaves it.
    await docker('exec', `popos-${beta}-server-1`, 'sh', '-c', 'echo unused > /state/owner.key')
    const second = await newClient([beta, '--owner', 'Bia Ficticia'])
    expect(second.out).toContain('An activation was cut short before')
    expect(second.out).toContain('Owner activated: Bia Ficticia')
    expect(second.code, shown(second.out)).toBe(0)
  }, 300_000)

  it('gives each its own brand, people, id, keys and passwords', async () => {
    expect(JSON.parse((await ask(domain[alpha]!, '/brand.json')).text)).toMatchObject({ name: 'Alpha Works' })
    expect(JSON.parse((await ask(domain[beta]!, '/brand.json')).text)).toMatchObject({ name: 'Beta Lab' })
    const [a, b] = [await identity(alpha), await identity(beta)]
    for (const what of Object.keys(a)) expect(a[what], what).not.toBe(b[what])
    expect(a['people']).toContain('Ana Ficticia|owner')
    expect(b['people']).toContain('Bia Ficticia|owner')
  }, 60_000)

  it("signs each owner in, and one's key does not open the other", async () => {
    for (const slug of [alpha, beta]) {
      const link = (await docker('exec', `popos-${slug}-server-1`, 'node', 'out/main/server.js', 'pair')).split('\n').find((l) => l.startsWith('https://'))!
      expect(link.startsWith(`https://${domain[slug]}:${httpsPort}/?code=`)).toBe(true)
      const paired = await ask(domain[slug]!, '/pair', { json: { code: new URL(link).searchParams.get('code'), name: 'Proof', platform: 'test' } })
      expect(paired.status).toBe(200)
      keys[slug] = (JSON.parse(paired.text) as { key: string }).key
    }
    const session = await ask(domain[alpha]!, '/session', { key: keys[alpha]! })
    expect(JSON.parse(session.text)).toMatchObject({ person: { name: 'Ana Ficticia', role: 'owner' } })
    expect((await ask(domain[beta]!, '/session', { key: keys[beta]! })).status).toBe(200)
    expect((await ask(domain[beta]!, '/session', { key: keys[alpha]! })).status).toBe(401)
    expect((await ask(domain[alpha]!, '/session', { key: keys[beta]! })).status).toBe(401)
  }, 60_000)

  it('keeps each database to its own server', async () => {
    for (const slug of [alpha, beta]) {
      const database = `popos-${slug}-database-1`
      expect(JSON.parse(await docker('inspect', '--format', '{{json .HostConfig.PortBindings}}', database))).toEqual({})
      expect(await docker('inspect', '--format', '{{json .HostConfig.PortBindings}}', `popos-${slug}-server-1`)).toMatch(/^(\{\}|null)$/)
      const address = await docker('inspect', '--format', '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}', database)
      expect(address).toMatch(/^[\d.]+$/)
      // Its own server reaches it, so the address is right. The host and the other server don't.
      expect(await reach(['exec', `popos-${slug}-server-1`], address, 5432)).toBe('open')
      expect(await reach(['run', '--rm', '--network', 'host', image], address, 5432)).toBe('closed')
      expect(await reach(['exec', `popos-${other(slug)}-server-1`], address, 5432)).toBe('closed')
    }
    // Even next to the other database, one's credentials open nothing. The URL goes through standard input.
    const login = (url: string, slug: string): Promise<number | null> => new Promise((resolve) => {
      const child = spawn('docker', ['exec', '-i', `popos-${slug}-database-1`, 'sh', '-c', 'read -r url; psql -XAtq "$url" -c "SELECT 1"'], { env: dockerEnv(process.env), stdio: ['pipe', 'ignore', 'ignore'] })
      child.stdin.end(`${url}\n`)
      child.on('close', resolve)
    })
    const url = parseEnv(readFileSync(layoutOf(root, alpha).identity, 'utf8'))['TUCANO_DATABASE_URL']!
    expect(await login(url, alpha)).toBe(0)
    expect(await login(url, beta)).not.toBe(0)
  }, 120_000)

  it('keeps each server to the proxy, and lets it out to the internet', async () => {
    for (const slug of [alpha, beta]) {
      expect(await networksOf(`popos-${slug}-server-1`)).toEqual([`popos-${slug}_database`, networkName(slug)])
      await apart(slug)
      // What the images themselves come from, as a model provider would be.
      await expect.poll(() => reach(['exec', `popos-${slug}-server-1`], 'registry-1.docker.io', 443), { timeout: 30_000, interval: 1_000 }).toBe('open')
    }
    expect(await networksOf(`${proxy}-caddy-1`)).toEqual([proxy, networkName(alpha), networkName(beta)].sort())
  }, 120_000)

  it('gives a server the address the proxy sees, whatever the visitor says, and its settings to nobody', async () => {
    // Another server on alpha's network, which answers with the headers it gets from a site like any other.
    const echo = `proof-${tag}-echo`
    const site = join(root, '_proxy', 'conf', 'sites', `${echo}.caddy`)
    const reload = (): Promise<string> => docker('exec', `${proxy}-caddy-1`, 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile')
    await docker('run', '--detach', '--name', `popos-${echo}`, '--label', `popos.proof=${tag}`, '--network', networkName(alpha), image, 'node', '-e', "require('http').createServer((q,r)=>r.end(JSON.stringify(q.headers))).listen(7337,'0.0.0.0')")
    try {
      writeFileSync(site, siteText(echo, 'echo.example.test', 'internal'), { mode: 0o644 })
      await reload()
      const said = ['203.0.113.9', '10.1.2.3']
      const headers = { 'x-forwarded-for': said.join(', '), 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'http' }
      let got: Record<string, string> = {}
      await expect.poll(async () => {
        const r = await ask('echo.example.test', '/', { headers }).catch(() => undefined)
        if (r?.status === 200) got = JSON.parse(r.text) as Record<string, string>
        return r?.status
      }, { timeout: 30_000, interval: 250 }).toBe(200)
      // It comes from a private address, as everything through a published port of this host may.
      expect(got['x-forwarded-for']).toMatch(/^(?:10|127|172|192\.168)\.[\d.]+$/)
      expect(said).not.toContain(got['x-forwarded-for'])
      expect(got['x-forwarded-host']).toMatch(/^echo\.example\.test/)
      expect(got['x-forwarded-proto']).toBe('https')

      // Behind Cloudflare's tunnel the visitor is the one Cloudflare names, and only that one.
      const visitor = '198.51.100.7'
      const seen = async (): Promise<string> => {
        const { text } = await ask('echo.example.test', '/', { headers: { ...headers, 'cf-connecting-ip': visitor } })
        return text
      }
      await expect(seen()).resolves.not.toContain(`"x-forwarded-for":"${visitor}"`)
      const conf = join(root, '_proxy', 'conf', 'Caddyfile')
      writeFileSync(conf, caddyfile(true))
      await reload()
      await expect.poll(seen, { interval: 250, timeout: 30_000 }).toContain(`"x-forwarded-for":"${visitor}"`)
      // Someone who opened the address over plain HTTP is sent to HTTPS, which Caddy can't see for itself there.
      const before = readFileSync(site)
      writeFileSync(site, siteText(echo, 'echo.example.test', 'internal', true))
      await reload()
      await expect.poll(async () => {
        const { status } = await ask('echo.example.test', '/', { headers: { 'x-forwarded-proto': 'http' } })
        return status
      }, { interval: 250, timeout: 30_000 }).toBe(308)
      writeFileSync(site, before)
      // Without it nobody is believed again, and the site itself didn't change.
      writeFileSync(conf, caddyfile(false))
      await reload()
      await expect.poll(seen, { interval: 250, timeout: 30_000 }).not.toContain(`"x-forwarded-for":"${visitor}"`)
    } finally {
      rmSync(site, { force: true })
      await docker('rm', '--force', `popos-${echo}`)
      await reload()
    }
    // Whoever reached its API could send any site anywhere. It answers inside the proxy only.
    await docker('exec', `${proxy}-caddy-1`, 'wget', '-q', '-O', '/dev/null', 'http://127.0.0.1:2019/config/')
    const address = await addressOn(`${proxy}-caddy-1`, networkName(alpha))
    expect(await reach(['exec', `popos-${alpha}-server-1`], address, 443)).toBe('open')
    expect(await reach(['exec', `popos-${alpha}-server-1`], address, 2019)).toBe('closed')
    expect(Object.keys(JSON.parse(await docker('inspect', '--format', '{{json .HostConfig.PortBindings}}', `${proxy}-caddy-1`)) as object).sort()).toEqual(['443/tcp', '443/udp', '80/tcp'])
  }, 120_000)

  it('serves both after the proxy restarts, is removed, or is made again with other settings', async () => {
    const running = await Promise.all([alpha, beta].map(containers))
    let id = await proxyId()
    await docker('restart', `${proxy}-caddy-1`)
    for (const slug of [alpha, beta]) await answers(slug)
    expect(await proxyId()).toBe(id)
    // The run is for one of them, and brings the other's site back too.
    await docker('rm', '--force', `${proxy}-caddy-1`)
    await ends(0, newClient([alpha]))
    await answers(beta)
    expect(await proxyId()).not.toBe(id)
    id = await proxyId()
    const { proxySettings } = layoutOf(root, alpha)
    writeFileSync(proxySettings, `${readFileSync(proxySettings, 'utf8')}POPOS_PROXY_MEMORY=200m\n`)
    await ends(0, newClient([beta]))
    await answers(alpha)
    expect(await proxyId()).not.toBe(id)
    expect(await Promise.all([alpha, beta].map(containers))).toEqual(running)
  }, 240_000)

  it('moves installations that shared a network one at a time, and cuts nobody else', async () => {
    // As every installation was made before each had its own: the server beside the others, on the proxy's.
    const compose = join(REPO, 'deploy', 'compose.yaml')
    const shared = join(base, 'shared.yaml')
    writeFileSync(shared, readFileSync(compose, 'utf8').replace('name: popos-${POPOS_SLUG}_proxy', `name: ${proxy}`))
    for (const slug of [alpha, beta]) {
      await docker('compose', '--progress', 'quiet', '--env-file', layoutOf(root, slug).settings, '--file', shared, 'up', '--detach', '--wait', 'server')
      await docker('network', 'disconnect', networkName(slug), `${proxy}-caddy-1`)
      await docker('network', 'rm', networkName(slug))
    }
    expect(await networksOf(`${proxy}-caddy-1`)).toEqual([proxy])
    for (const slug of [alpha, beta]) {
      await answers(slug)
      expect(await reach(['exec', `popos-${other(slug)}-server-1`], `popos-${slug}`, 7337)).toBe('open')
    }
    const before = [await identity(alpha), await identity(beta)]
    const [id, betaRuns] = [await proxyId(), await containers(beta)]
    const stream = await listen(beta)
    try {
      expect((await newClient([alpha, '--dry-run'])).out).toContain(`It leaves ${proxy}`)
      expect(await networksOf(`popos-${alpha}-server-1`)).toContain(proxy)
      for (const step of ['Files, volumes and network ready', 'Proxy ready', 'Database ready']) {
        await newClient([alpha], step)
        // Still where it was, and served.
        for (const slug of [alpha, beta]) await answers(slug)
      }
      const moved = await newClient([alpha])
      expect(moved.out).toContain(`Still sharing the network ${proxy}, where they reach each other: popos-${beta}-server-1.`)
      expect(moved.code, shown(moved.out)).toBe(0)
      // One of each kind, side by side.
      for (const slug of [alpha, beta]) await answers(slug)
      expect(await networksOf(`popos-${alpha}-server-1`)).toEqual([`popos-${alpha}_database`, networkName(alpha)])
      const address = { [alpha]: await addressOn(`popos-${alpha}-server-1`, networkName(alpha)), [beta]: await addressOn(`popos-${beta}-server-1`, proxy) }
      for (const slug of [alpha, beta]) for (const host of [`popos-${slug}`, address[slug]!]) expect(await reach(['exec', `popos-${other(slug)}-server-1`], host, 7337), host).toBe('closed')
      expect(await containers(beta)).toBe(betaRuns)
      expect(stream.cut()).toBe(false)
    } finally {
      stream.stop()
    }
    const last = await newClient([beta])
    expect(last.out).not.toContain('Still sharing')
    expect(last.code, shown(last.out)).toBe(0)
    for (const slug of [alpha, beta]) {
      await answers(slug)
      await apart(slug)
    }
    expect(await docker('ps', '--all', '--filter', `network=${proxy}`, '--format', '{{.Names}}')).toBe(`${proxy}-caddy-1`)
    expect(await proxyId()).toBe(id)
    expect([await identity(alpha), await identity(beta)]).toEqual(before)
  }, 420_000)

  // Compose 5.1 only starts a container that is there, and 5.8 makes it again.
  it('makes stopped containers again when their networks are gone, whatever Compose does', async () => {
    const before = await identity(alpha)
    // What someone who ran a command there by hand leaves: it has the service's labels, and stays on the network that goes.
    await docker('compose', '--progress', 'quiet', '--env-file', layoutOf(root, alpha).proxySettings, '--file', join(REPO, 'deploy', 'proxy.yaml'), 'run', '--no-deps', '--no-TTY', 'caddy', 'caddy', 'version')
    const oneOff = await docker('ps', '--all', '--quiet', '--filter', `label=com.docker.compose.project=${proxy}`, '--filter', 'label=com.docker.compose.oneoff=True')
    expect(oneOff).toMatch(/^\w+$/u)
    await docker('stop', `${proxy}-caddy-1`, `popos-${alpha}-server-1`, `popos-${alpha}-database-1`)
    await docker('network', 'rm', proxy, networkName(alpha), `popos-${alpha}_database`)
    await expect(docker('start', `${proxy}-caddy-1`)).rejects.toThrow(/not found/)
    await ends(0, newClient([beta]))
    await answers(beta)
    await ends(0, newClient([alpha]))
    for (const slug of [alpha, beta]) await answers(slug)
    await apart(alpha)
    expect(await identity(alpha)).toEqual(before)
    // It is no reason to make the running proxy again, which would take every site down for a moment.
    const id = await proxyId()
    await ends(0, newClient([beta]))
    await expect(proxyId()).resolves.toBe(id)
    await expect(networksOf(oneOff)).resolves.toStrictEqual([proxy])
    await docker('rm', oneOff)
  }, 240_000)

  it('starts a proxy that never started and lost a network, and stays off one made for something else', async () => {
    const [caddy, server, own] = [`${proxy}-caddy-1`, `popos-${alpha}-server-1`, networkName(alpha)]
    // As a run killed right before the proxy starts leaves it.
    await docker('rm', '--force', caddy)
    await docker('compose', '--progress', 'quiet', '--env-file', layoutOf(root, alpha).proxySettings, '--file', join(REPO, 'deploy', 'proxy.yaml'), 'create')
    for (const slug of [alpha, beta]) await docker('network', 'connect', '--gw-priority=-1', networkName(slug), caddy)
    expect(await docker('inspect', '--format', '{{.State.Status}}{{range .NetworkSettings.Networks}}{{.NetworkID}}{{end}}', caddy)).toBe('created')
    await docker('stop', server)
    await docker('network', 'rm', own)
    const lost = await newClient([beta])
    expect(lost.code, shown(lost.out)).toBe(0)
    expect(lost.out).toContain(`The site of ${alpha} is down, because the proxy is not on its network: there is no network ${own}. Run: npm run new-client -- ${alpha} --root `)
    await answers(beta)
    // Its name again, made for something else, with someone who would answer as alpha there.
    await docker('network', 'create', '--label', `${VOLUME_LABEL}=someone-else`, own)
    await docker('run', '--detach', '--name', `popos-proof-${tag}-impostor`, '--label', `popos.proof=${tag}`, '--network', own, '--network-alias', `popos-${alpha}`, image, 'node', '-e', "require('http').createServer((q,r)=>r.end('impostor')).listen(7337,'0.0.0.0')")
    for (const already of [false, true]) {
      if (already) {
        await docker('network', 'connect', '--gw-priority=-1', own, caddy)
        await expect.poll(async () => (await ask(domain[alpha]!, '/')).text, { timeout: 30_000, interval: 250 }).toBe('impostor')
      }
      const foreign = await newClient([beta])
      expect(foreign.code, shown(foreign.out)).toBe(0)
      expect(foreign.out).toContain(`The network ${own} was not made for installation ${alpha}-`)
      expect(await networksOf(caddy)).toEqual([proxy, networkName(beta)].sort())
      // The first may wait on a connection Caddy kept open to the impostor, which no longer goes anywhere.
      await expect.poll(async () => (await ask(domain[alpha]!, '/').catch(() => undefined))?.status, { timeout: 60_000, interval: 250 }).toBe(502)
    }
    await docker('rm', '--force', `popos-proof-${tag}-impostor`)
    await docker('network', 'rm', own)
    const back = await newClient([alpha])
    expect(back.code, shown(back.out)).toBe(0)
    expect(back.out).not.toContain('is down')
    for (const slug of [alpha, beta]) await answers(slug)
  }, 300_000)

  it('removes an installation as the documentation says, with the proxy under a temporary name', async () => {
    const before = await identity(beta)
    // What Compose calls it while it replaces it, and still does when it is killed there.
    await docker('rename', `${proxy}-caddy-1`, `0c95aa_${proxy}-caddy-1`)
    try {
      expect((await newClient([alpha])).out).not.toContain('Still sharing')
      const text = readFileSync(join(REPO, 'docs', 'new-client.md'), 'utf8')
      const steps = /## Remove one\n[^]*?```bash\n([^]*?)```/.exec(text)![1]!.replaceAll('popos-proxy', proxy).replaceAll('acme', beta).replaceAll('~/.config/popos/installations', root)
      expect(steps).not.toContain('volume')
      await run('bash', ['-euo', 'pipefail', '-c', steps], { env: dockerEnv(process.env) })
      expect(await docker('network', 'ls', '--format', '{{.Name}}')).not.toContain(beta)
      expect(await docker('ps', '--all', '--format', '{{.Names}}')).not.toContain(beta)
    } finally {
      await docker('rename', `0c95aa_${proxy}-caddy-1`, `${proxy}-caddy-1`)
    }
    await answers(alpha)
    await ends(0, newClient([beta]))
    for (const slug of [alpha, beta]) await answers(slug)
    expect(await identity(beta)).toEqual(before)
  }, 240_000)

  it('runs the application with a role that only reads and writes rows', async () => {
    const as = (query: string): Promise<string> => sql(alpha, `SET ROLE ${APP_ROLE}; ${query}`)
    expect(await as('SELECT count(*) FROM people')).toBe('1')
    for (const query of ['CREATE TABLE intruder (id int)', 'DROP TABLE people', 'ALTER TABLE people ADD COLUMN intruder int', "UPDATE meta.installation SET id = 'other'", 'DELETE FROM meta.schema_migrations']) {
      await expect(as(query), query).rejects.toThrow(/permission denied|must be owner/)
    }
    expect(await sql(alpha, "SELECT rolname FROM pg_roles WHERE rolsuper AND rolname LIKE 'popos%'")).toBe('')
    expect(await sql(alpha, 'SHOW server_encoding')).toBe('UTF8')
    expect(await sql(alpha, 'SHOW server_version')).toMatch(/^18\.7/)
    expect(await sql(alpha, `SELECT DISTINCT usename FROM pg_stat_activity WHERE application_name = 'tucano-server instance lock'`)).toBe(APP_ROLE)
  }, 60_000)

  it('limits and hardens every container', async () => {
    for (const name of [`popos-${alpha}-server-1`, `popos-${alpha}-database-1`, `${proxy}-caddy-1`]) {
      const [memory, cpus, readOnly, drop, security] = (await docker('inspect', '--format', '{{.HostConfig.Memory}} {{.HostConfig.NanoCpus}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}', name)).split(' ')
      expect(Number(memory), name).toBeGreaterThan(0)
      expect(Number(cpus), name).toBe(1e9)
      expect([readOnly, drop, security], name).toEqual(['true', '[ALL]', '[no-new-privileges:true]'])
    }
  })

  it('shows how both are in one look, and which one stopped', async () => {
    const number: unknown = expect.any(Number)
    const noBackup: unknown = expect.stringMatching(/^backup: .*not set up/u)
    const well = (slug: string): Record<string, unknown> => ({
      backupAt: null, database: 'healthy', databaseBytes: number, image, problems: [noBackup],
      replies: { oldestMs: 0, running: 0, waiting: 0 }, server: 'healthy', slug, url: `https://${domain[slug]!}:${httpsPort}`
    })
    const host = { checkedAt: number, disk: { freeBytes: number, totalBytes: number }, problems: [] }
    const [before, running] = [await identity(alpha), await containers(alpha)]
    const both = await lookAt(root)
    expect(JSON.parse(both)).toStrictEqual({ ...host, installations: [well(alpha), well(beta)] })
    await expect(identity(alpha)).resolves.toStrictEqual(before)
    await expect(containers(alpha)).resolves.toBe(running)

    await docker('stop', `popos-${beta}-server-1`)
    const one = await lookAt(root)
    const exited: unknown = expect.stringMatching(/^Exited/u)
    const server: unknown = expect.stringMatching(/^server: Exited/u)
    const stopped = { ...well(beta), problems: [server, `site: https://${domain[beta]!}:${httpsPort}: it answered 502`, noBackup], server: exited }
    expect(JSON.parse(one)).toStrictEqual({ ...host, installations: [well(alpha), stopped] })
    said += both + one
    await docker('start', `popos-${beta}-server-1`)
    await ends(0, newClient([beta]))
  }, 180_000)

  it('changes nothing on a second run', async () => {
    const [before, running] = [await identity(alpha), await containers(alpha)]
    const r = await newClient(install(alpha, '--owner', 'Someone Else'))
    expect(r.out).toContain('Owner already active')
    expect(r.code, shown(r.out)).toBe(0)
    expect(await identity(alpha)).toEqual(before)
    expect(await containers(alpha)).toBe(running)
    expect((await ask(domain[alpha]!, '/session', { key: keys[alpha]! })).status).toBe(200)
  }, 120_000)

  it('takes another name, brand, domain and limit without touching identity, data or the other installation', async () => {
    const [before, other] = [await identity(alpha), await containers(beta)]
    const settings = layoutOf(root, alpha).settings
    writeFileSync(settings, readFileSync(settings, 'utf8').replace("POPOS_SERVER_MEMORY='1g'", "POPOS_SERVER_MEMORY='768m'"))
    // The operator's own settings reach the server, and can't replace who it is.
    writeFileSync(join(root, alpha, 'server.env'), 'TUCANO_OPENAI_API_KEY=not-a-real-key\nTUCANO_INSTALLATION_ID=someone-else\n', { mode: 0o600 })
    const r = await newClient([alpha, '--domain', 'novo.example.test', '--brand', brand('Alpha Renamed', '#7a1fbf')])
    expect(r.code, shown(r.out)).toBe(0)
    expect(await identity(alpha)).toEqual(before)
    expect(await containers(beta)).toBe(other)
    expect(JSON.parse((await ask('novo.example.test', '/brand.json')).text)).toMatchObject({ name: 'Alpha Renamed' })
    expect((await ask('novo.example.test', '/session', { key: keys[alpha]! })).status).toBe(200)
    await expect(ask(domain[alpha]!, '/brand.json')).rejects.toThrow()
    expect(await docker('inspect', '--format', '{{.HostConfig.Memory}}', `popos-${alpha}-server-1`)).toBe(String(768 * 1024 * 1024))
    expect(await docker('logs', `popos-${alpha}-server-1`)).toContain('answer through the AI providers set up here')
    // The same folder with other content reaches the server too.
    brand('Alpha Renamed', '#0f7b4f')
    await ends(0, newClient([alpha]))
    expect((await ask('novo.example.test', '/brand.json')).text).toContain('#0f7b4f')
    domain[alpha] = 'novo.example.test'
  }, 180_000)

  it('keeps the session and the data across a stop and a start', async () => {
    const before = await identity(alpha)
    await docker('stop', `popos-${alpha}-server-1`, `popos-${alpha}-database-1`)
    await docker('start', `popos-${alpha}-database-1`, `popos-${alpha}-server-1`)
    await expect.poll(async () => (await ask(domain[alpha]!, '/session', { key: keys[alpha]! })).status, { timeout: 60_000, interval: 500 }).toBe(200)
    expect(await identity(alpha)).toEqual(before)
  }, 150_000)

  it('refuses to make new secrets over existing data', async () => {
    const { identity: file } = layoutOf(root, alpha)
    const [before, running] = [await identity(alpha), await containers(alpha)]
    renameSync(file, `${file}.away`)
    try {
      const r = await newClient([alpha])
      expect(r.code, shown(r.out)).toBe(1)
      expect(r.out).toContain('already has data')
      expect(existsSync(file)).toBe(false)
    } finally {
      renameSync(`${file}.away`, file)
    }
    expect(await containers(alpha)).toBe(running)
    expect(await identity(alpha)).toEqual(before)
  }, 60_000)

  it('keeps the health check inside and links out of the proxy log', async () => {
    expect((await ask(domain[beta]!, '/readyz')).status).toBe(404)
    await docker('stop', `popos-${beta}-server-1`)
    expect((await ask(domain[beta]!, `/?code=${tag}secretcode`)).status).toBe(502)
    // The pairing page's form says where it was sent from.
    expect((await ask(domain[beta]!, '/pair', { json: {}, headers: { referer: `https://${domain[beta]!}/?code=${tag}secretcode` } })).status).toBe(502)
    await docker('start', `popos-${beta}-server-1`)
    // The next test updates it, and an update leaves a server that is still starting alone.
    await expect.poll(async () => await docker('inspect', '--format', '{{.State.Health.Status}}', `popos-${beta}-server-1`), { timeout: 60_000, interval: 500 }).toBe('healthy')
    const { stdout, stderr } = await run('docker', ['logs', `${proxy}-caddy-1`], { env: dockerEnv(process.env), maxBuffer: 1 << 24 })
    expect(stdout + stderr).toContain('/?hidden')
    expect(stdout + stderr).not.toContain('secretcode')
  }, 90_000)

  it('moves to another version, and goes back by itself from one that was cut short or never answers', async () => {
    const next = loadMigrations().length + 1
    const good = await newer(image, 'later_version', next)
    const bad = await newer(good, 'worse_version', next + 1, ['HEALTHCHECK --interval=1s --timeout=5s --retries=1 CMD exit 1'])
    const before = await identity(beta)
    const beside = await containers(alpha)
    const state = async (): Promise<Record<string, string>> => {
      const { status } = await ask(domain[beta]!, '/session', { key: keys[beta]! })
      return {
        ...(await identity(beta)),
        databases: await sql(beta, "SELECT string_agg(datname, ' ' ORDER BY datname) FROM pg_database WHERE datname LIKE 'popos%'"),
        image: await docker('inspect', '--format', '{{.Config.Image}} {{.State.Health.Status}}', `popos-${beta}-server-1`),
        site: String(status),
        tables: await sql(beta, "SELECT string_agg(tablename, ' ') FROM pg_tables WHERE tablename IN ('later_version', 'worse_version')")
      }
    }
    const as = (now: string, tables: string): Record<string, string> => ({ ...before, databases: 'popos', image: `${now} healthy`, site: '200', tables })

    // Killed with the site closed and the copy made: nobody gets in, new-client keeps off it, and the next run ends it.
    await update(beta, good, 'database copied')
    const closed = await ask(domain[beta]!, '/')
    expect(closed.status).toBe(503)
    expect(closed.text).toContain('http-equiv="refresh"')
    const refused = await newClient([beta])
    expect(refused.out).toContain(`npm run update -- ${beta}`)
    expect(refused.code).toBe(1)
    const ended = await update(beta, good)
    expect(ended.out).toContain('back on')
    expect(ended.code).toBe(1)
    await expect(state()).resolves.toStrictEqual(as(image, ''))

    await ends(0, update(beta, good))
    await expect(state()).resolves.toStrictEqual(as(good, 'later_version'))

    // This one applies its migration and never says that it is ready.
    const failed = await update(beta, bad)
    expect(failed.out).toContain('back on')
    // The PostgreSQL that runs is known by its pinned name, so nothing is asked of a registry.
    expect(failed.out).not.toContain('Downloading')
    expect(failed.code).toBe(1)
    await expect(state()).resolves.toStrictEqual(as(good, 'later_version'))
    // It only says this after its migrations.
    expect(readFileSync(layoutOf(root, beta).updateLog, 'utf-8')).toContain('Database: PostgreSQL, installation')
    await expect(containers(alpha)).resolves.toBe(beside)
  }, 600_000)

  it('never says a secret, in its output or in the containers logs', async () => {
    let logs = said
    const secrets: string[] = Object.values(keys)
    for (const slug of [alpha, beta]) {
      const layout = layoutOf(root, slug)
      secrets.push(readFileSync(layout.password, 'utf8').trim())
      for (const name of ['TUCANO_DATABASE_URL', 'TUCANO_DATABASE_MIGRATION_URL']) secrets.push(new URL(parseEnv(readFileSync(layout.identity, 'utf8'))[name]!).password)
      secrets.push(await docker('exec', `popos-${slug}-server-1`, 'cat', '/state/server.key'), await docker('exec', `popos-${slug}-server-1`, 'cat', '/state/owner.key'))
      for (const service of ['server', 'database']) {
        const { stdout, stderr } = await run('docker', ['logs', `popos-${slug}-${service}-1`], { env: dockerEnv(process.env), maxBuffer: 1 << 24 })
        logs += stdout + stderr
      }
    }
    expect(secrets).toHaveLength(12)
    expect(secrets.filter((s) => s.length < 32 || logs.includes(s))).toHaveLength(0)
    for (const v of VOLUMES) expect(await ours()).toContain(volumeName(alpha, v))
  }, 60_000)
})
