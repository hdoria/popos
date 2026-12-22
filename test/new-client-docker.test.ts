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
import { APP_ROLE, layoutOf, networkName, parseEnv, VOLUMES, volumeName } from '../ops/installation'
import { dockerEnv } from '../ops/new-client'
import { freePort } from './helpers/postgres-proof'

const REPO = join(import.meta.dirname, '..')
const run = promisify(execFile)
const docker = async (...args: string[]): Promise<string> => (await run('docker', args, { env: dockerEnv(process.env), maxBuffer: 1 << 24 })).stdout.trim()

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
  function newClient(args: string[], until?: string): Promise<{ code: number | null; out: string }> {
    return new Promise((resolve, reject) => {
      const child = spawn('npx', ['-y', 'tsx@4.23.16', 'ops/new-client.ts', ...args, '--root', root], { cwd: REPO, env: process.env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] })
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

  async function ask(host: string, path: string, o: { key?: string; json?: unknown } = {}): Promise<{ status: number; text: string }> {
    const ca = await docker('exec', `${proxy}-caddy-1`, 'cat', '/data/caddy/pki/authorities/local/root.crt')
    return new Promise((resolve, reject) => {
      const req = request({
        host: '127.0.0.1', port: httpsPort, servername: host, path, ca, agent: false, method: o.json ? 'POST' : 'GET', timeout: 20_000,
        headers: { host: `${host}:${httpsPort}`, ...(o.key ? { cookie: `tucano=${o.key}` } : {}), ...(o.json ? { 'content-type': 'application/json' } : {}) }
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
    if (await docker('ps', '--all', '--quiet', '--filter', `name=^${proxy}-caddy-1$`)) await quiet('rm', '--force', `${proxy}-caddy-1`)
    const networks = (await docker('network', 'ls', '--format', '{{.Name}}')).split('\n').filter((name) => name.includes(tag))
    if (networks.length) await quiet('network', 'rm', ...networks)
    const volumes = await ours()
    if (volumes.length) await quiet('volume', 'rm', ...volumes)
    if (builtHere) await quiet('image', 'rm', image)
    if (base) rmSync(base, { recursive: true, force: true })
  }, 180_000)

  it('checks everything and makes nothing on a dry run', async () => {
    const r = await newClient(install(alpha, '--dry-run'))
    expect(r.out).toContain('Nothing was written or started')
    expect(r.code).toBe(0)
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
    expect(r.code).toBe(0)
    expect((await identity(alpha))['files']).toBe(before)
    for (const [path, mode] of [[layout.dir, 0o700], [layout.identity, 0o600], [layout.password, 0o600], [layout.settings, 0o600]] as const) expect(statSync(path).mode & 0o777, path).toBe(mode)
  }, 900_000)

  it('installs a second company beside it and activates its owner later', async () => {
    const first = await newClient(install(beta, '--image', image))
    expect(first.out).toContain('Nobody is in it yet')
    expect(first.code).toBe(0)
    // As an activation killed between writing the key and its commit leaves it.
    await docker('exec', `popos-${beta}-server-1`, 'sh', '-c', 'echo unused > /state/owner.key')
    const second = await newClient([beta, '--owner', 'Bia Ficticia'])
    expect(second.out).toContain('An activation was cut short before')
    expect(second.out).toContain('Owner activated: Bia Ficticia')
    expect(second.code).toBe(0)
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
      expect(await reach(['exec', `popos-${slug}-server-1`], 'registry-1.docker.io', 443)).toBe('open')
    }
    expect(await networksOf(`${proxy}-caddy-1`)).toEqual([proxy, networkName(alpha), networkName(beta)].sort())
  }, 120_000)

  it('serves both after the proxy restarts, is removed, or is made again with other settings', async () => {
    const running = await Promise.all([alpha, beta].map(containers))
    let id = await proxyId()
    await docker('restart', `${proxy}-caddy-1`)
    for (const slug of [alpha, beta]) await answers(slug)
    expect(await proxyId()).toBe(id)
    // The run is for one of them, and brings the other's site back too.
    await docker('rm', '--force', `${proxy}-caddy-1`)
    expect((await newClient([alpha])).code).toBe(0)
    await answers(beta)
    expect(await proxyId()).not.toBe(id)
    id = await proxyId()
    const { proxySettings } = layoutOf(root, alpha)
    writeFileSync(proxySettings, `${readFileSync(proxySettings, 'utf8')}POPOS_PROXY_MEMORY=200m\n`)
    expect((await newClient([beta])).code).toBe(0)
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
      expect(moved.code).toBe(0)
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
    expect(last.code).toBe(0)
    for (const slug of [alpha, beta]) {
      await answers(slug)
      await apart(slug)
    }
    expect(await docker('ps', '--all', '--filter', `network=${proxy}`, '--format', '{{.Names}}')).toBe(`${proxy}-caddy-1`)
    expect(await proxyId()).toBe(id)
    expect([await identity(alpha), await identity(beta)]).toEqual(before)
  }, 420_000)

  it("starts the proxy again when a stopped installation's network is gone, and makes the network again", async () => {
    await docker('stop', `${proxy}-caddy-1`, `popos-${alpha}-server-1`)
    await docker('network', 'rm', networkName(alpha))
    await expect(docker('start', `${proxy}-caddy-1`)).rejects.toThrow(/not found/)
    expect((await newClient([beta])).code).toBe(0)
    await answers(beta)
    expect((await newClient([alpha])).code).toBe(0)
    for (const slug of [alpha, beta]) await answers(slug)
    await apart(alpha)
  }, 180_000)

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

  it('changes nothing on a second run', async () => {
    const [before, running] = [await identity(alpha), await containers(alpha)]
    const r = await newClient(install(alpha, '--owner', 'Someone Else'))
    expect(r.out).toContain('Owner already active')
    expect(r.code).toBe(0)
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
    expect(r.code).toBe(0)
    expect(await identity(alpha)).toEqual(before)
    expect(await containers(beta)).toBe(other)
    expect(JSON.parse((await ask('novo.example.test', '/brand.json')).text)).toMatchObject({ name: 'Alpha Renamed' })
    expect((await ask('novo.example.test', '/session', { key: keys[alpha]! })).status).toBe(200)
    await expect(ask(domain[alpha]!, '/brand.json')).rejects.toThrow()
    expect(await docker('inspect', '--format', '{{.HostConfig.Memory}}', `popos-${alpha}-server-1`)).toBe(String(768 * 1024 * 1024))
    expect(await docker('logs', `popos-${alpha}-server-1`)).toContain('answer through the AI service')
    // The same folder with other content reaches the server too.
    brand('Alpha Renamed', '#0f7b4f')
    expect((await newClient([alpha])).code).toBe(0)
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
      expect(r.code).toBe(1)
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
    await docker('start', `popos-${beta}-server-1`)
    const { stdout, stderr } = await run('docker', ['logs', `${proxy}-caddy-1`], { env: dockerEnv(process.env), maxBuffer: 1 << 24 })
    expect(stdout + stderr).toContain('/?hidden')
    expect(stdout + stderr).not.toContain('secretcode')
  }, 90_000)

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
