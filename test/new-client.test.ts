// ops/new-client.ts without Docker: what it accepts, what a dry run leaves behind, when it refuses, and that a run
// cut short anywhere is finished by the next one with the same secrets. A made-up Docker stands in and remembers
// its volumes, its networks and what the proxy is on. The real thing is test/new-client-docker.test.ts.
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, test } from 'vitest'
import { caddyfile, checkDomain, checkRoot, checkSlug, checkTunnel, layoutOf, networkName, parseEnv, parsePort, proxyAt, proxyLine, readEnv, readIdentity, setEnv, siteText, takeTurn } from '../ops/installation'
import { type Docker, dockerEnv, failure, newClient, parseOptions, UsageError } from '../ops/new-client'
import { POSTGRES_IMAGE } from './helpers/postgres-proof'

const REPO = join(import.meta.dirname, '..')

describe('what new-client accepts', () => {
  it('takes a slug that can name a Compose project, a volume and a folder', () => {
    for (const slug of ['acme', 'a1', 'acme-labs-2']) expect(checkSlug(slug)).toBe(slug)
    for (const slug of ['', 'Acme', '1acme', 'acme_labs', 'acme--labs', '-acme', 'acme-', '../acme', 'a b', 'a'.repeat(33)]) expect(() => checkSlug(slug), slug).toThrow(/slug/)
  })

  it('takes a plain host name and nothing that could write into the proxy configuration', () => {
    expect(checkDomain('Chat.Acme.com')).toBe('chat.acme.com')
    expect(checkDomain('chat.xn--p1ai')).toBe('chat.xn--p1ai')
    for (const domain of ['', 'acme', 'https://acme.com', 'acme.com:443', 'acme.com/chat', '*.acme.com', '10.0.0.1', '-a.acme.com', 'a..com', 'ação.com', 'a.com {', 'a.com\nb.com', `${'a'.repeat(64)}.com`]) {
      expect(() => checkDomain(domain), domain).toThrow(/domain/)
    }
  })

  it('reads the command line, and says how to use it when it is wrong', () => {
    expect(parseOptions(['acme', '--domain', 'chat.acme.com', '--brand', '/b', '--dry-run'])).toMatchObject({ slug: 'acme', domain: 'chat.acme.com', brand: '/b', dryRun: true, build: false })
    for (const argv of [[], ['a', 'b'], ['acme', '--force'], ['acme', '--tls', 'off'], ['acme', '--image', 'x', '--build'], ['acme', '--image', '--privileged'], ['acme', '--owner', ' ']]) expect(() => parseOptions(argv), argv.join(' ')).toThrow(UsageError)
  })

  it('takes a port, or one on an address', () => {
    expect(parsePort('443', 'P')).toEqual({ host: '127.0.0.1', port: 443 })
    expect(parsePort('10.0.0.5:8443', 'P')).toEqual({ host: '10.0.0.5', port: 8443 })
    for (const port of ['', '0', '70000', 'https', '443:443:443']) expect(() => parsePort(port, 'P'), port).toThrow(/P must be a port/)
  })

  it('takes a tunnel only with ports nobody outside this host reaches', () => {
    const local = ['127.0.0.1:8080', '127.0.0.1:8443']
    expect(checkTunnel(undefined, ['80', '443'])).toBeFalsy()
    expect(checkTunnel('', ['80', '443'])).toBeFalsy()
    expect(checkTunnel('cloudflare', local)).toBeTruthy()
    for (const ports of [['80', '443'], ['127.0.0.1:8080', '8443'], ['80', '127.0.0.1:8443'], ['0.0.0.0:8080', '0.0.0.0:8443'], ['10.0.0.5:8080', '10.0.0.5:8443']]) {
      expect(() => checkTunnel('cloudflare', ports)).toThrow('must be on 127.0.0.1')
    }
    expect(() => checkTunnel('yes', local)).toThrow('POPOS_TUNNEL is cloudflare or nothing')
  })

  it("keeps the shell's own settings out of Compose", () => {
    expect(dockerEnv({ PATH: '/bin', DOCKER_HOST: 'unix:///d', POPOS_IMAGE: 'x', TUCANO_URL: 'x', COMPOSE_FILE: 'x' })).toEqual({ PATH: '/bin', DOCKER_HOST: 'unix:///d' })
  })
})

it("keeps the operator's lines in a settings file", () => {
  const text = setEnv("# mine\nPOPOS_SERVER_MEMORY='2g'\nPOPOS_DOMAIN='a.com'\n", { POPOS_DOMAIN: 'b.com', POPOS_IMAGE: 'x' })
  expect(text).toBe("# mine\nPOPOS_SERVER_MEMORY='2g'\nPOPOS_DOMAIN='b.com'\nPOPOS_IMAGE='x'\n")
  expect(parseEnv(text)).toEqual({ POPOS_SERVER_MEMORY: '2g', POPOS_DOMAIN: 'b.com', POPOS_IMAGE: 'x' })
})

// Compose obeys `export NAME=…` and `NAME: …`, so passing over a line it reads would run what nobody checked.
it('refuses a settings file with a line that Compose would read and this would not, without repeating it', () => {
  const lines = ['export POPOS_BRAND_DIR=/', 'POPOS_BRAND_DIR: /', 'POPOS_BRAND_DIR =/', ' POPOS_BRAND_DIR=/', 'POPOS_BRAND_DIR', "A='x' # note", 'A=x # note', 'A=$HOME', 'A="${HOME}"', "A='one", "A=it's", 'A=a b', 'a=1', 'POPOS_DOMAIN=twice', '\ufeffA=1', 'A=1\u2028export B=2']
  for (const line of lines) {
    const text = `POPOS_DOMAIN='a.com'\n${line}\n`
    for (const read of [() => parseEnv(text, 'settings.env'), () => setEnv(text, { POPOS_IMAGE: 'x' })]) {
      const error = (() => { try { read(); return '' } catch (e) { return (e as Error).message } })()
      expect(error, line).toContain('line 2')
      expect(error, line).not.toContain(line)
    }
  }
  for (const value of ["x'\nexport A='1", 'a\nb', 'a\\']) expect(() => setEnv('', { A: value })).toThrow(/A cannot have/)
  expect(parseEnv('# note\r\n\nA=\nB="two words"\r\nC=/a/b:1,2@x=y  \n')).toEqual({ A: '', B: 'two words', C: '/a/b:1,2@x=y' })
})

it('asks for its own certificate only when told to, and never serves the health check', () => {
  expect(siteText('acme', 'chat.acme.com', 'public')).not.toContain('tls')
  expect(siteText('acme', 'chat.acme.com', 'internal')).toContain('tls internal')
  expect(siteText('acme', 'chat.acme.com', 'public')).toContain('respond /readyz 404')
})

test('says how the proxy of the host will serve, whatever was asked for certificates', () => {
  const own = 'certificates of its own authority'
  expect(proxyLine(proxyAt({}), 'public')).toBe("  proxy       popos-proxy on ports 80 and 443, certificates from Let's Encrypt")
  expect(proxyLine(proxyAt({ POPOS_PROXY: 'edge' }), 'internal')).toBe(`  proxy       edge on ports 80 and 443, ${own}`)
  // Behind the tunnel Cloudflare has the public certificate.
  const tunnel = proxyAt({ POPOS_HTTP_PORT: '127.0.0.1:8080', POPOS_HTTPS_PORT: '127.0.0.1:8443', POPOS_TUNNEL: 'cloudflare' })
  expect(proxyLine(tunnel, 'public')).toBe(`  proxy       popos-proxy on ports 127.0.0.1:8080 and 127.0.0.1:8443, behind Cloudflare's tunnel, ${own}`)
})

test("reads Cloudflare's word on who is visiting only behind its tunnel, for every site at once", () => {
  expect(caddyfile(false)).not.toContain('client_ip_headers')
  expect(caddyfile(true)).toContain('client_ip_headers Cf-Connecting-Ip')
  // A site never says it: one that nobody ran again would go on believing it once the tunnel is gone.
  expect(siteText('acme', 'chat.acme.com', 'internal')).toContain('header_up X-Forwarded-For {client_ip}')
  expect(siteText('acme', 'chat.acme.com', 'internal', true)).not.toContain('Cf-Connecting-Ip')
})

it('runs the PostgreSQL the proof ran', () => {
  expect(readFileSync(join(REPO, 'deploy', 'compose.yaml'), 'utf8')).toContain(`image: ${POSTGRES_IMAGE}`)
})

it('puts the server on the network it makes for it, and never on the one that installations shared', () => {
  const [client, proxy] = ['compose.yaml', 'proxy.yaml'].map((file) => readFileSync(join(REPO, 'deploy', file), 'utf8')) as [string, string]
  expect(client).toContain(`name: ${networkName('${POPOS_SLUG}')}\n    external: true`)
  expect(client).not.toContain('POPOS_PROXY')
  // That proxy is another container. Two settings, since an installation keeps its image: one from before the second
  // still believes the proxy.
  expect(client).toContain("      TUCANO_TRUST_PROXY: '1'\n")
  expect(client).toContain("      TUCANO_PROXY_ELSEWHERE: '1'\n")
  // The proxy's own keeps its name and its key, or moving an old installation would make the proxy again.
  expect(proxy).toMatch(/networks: \[sites\][^]*\n  sites:\n    name: \$\{POPOS_PROXY\}\n/)
})

it('says what to do when Docker has no addresses left for a network', () => {
  const said = failure(['network', 'create', 'popos-acme_proxy'], 'Error response from daemon: all predefined address pools have been fully subnetted\n')
  expect(said).toMatch(/^docker network create failed: .*fully subnetted\n.*default-address-pools/)
  expect(failure(['network', 'create', 'x'], 'denied')).toBe('docker network create failed: denied')
})

// The command is for Linux and macOS.
describe.skipIf(process.platform === 'win32')('new-client on a Docker host', () => {
  let base = ''
  let root = ''
  let brand = ''
  let said: string[] = []
  let calls: { args: string[]; input: string }[] = []
  let volumes: Map<string, string>
  let networks: Map<string, { id: string; installation: string }>
  let made = 0
  // The proxy's container: the networks it is on by name, with the id each had when it started. As in Docker, one that
  // never started has names and no ids. None until the first run.
  let proxy: { on: Map<string, string>; running: boolean } | undefined
  // acme's two containers: the networks each was made on, by name, with the id it had.
  let containers: Map<string, Map<string, string>>
  let running: Set<string>
  // Stopped ones with a service's labels: left by `compose run`, or by a replacement that was cut short.
  let beside: { id: string; service: string; oneOff: boolean; on: Map<string, string> }[] = []
  // Servers still on the network that installations shared.
  let sharing: string[] = []
  let proxyNamed = 'popos-proxy-caddy-1'
  // What the proxy was on each time it was started, and never what it lost while running.
  let served: string[][] = []
  let people = 0
  let owners = 0
  let keyLeft = false
  // The call that fails, as if the run had been stopped there.
  let stopAt = Infinity

  const start = (on: Map<string, string>): void => {
    for (const [name, id] of on) {
      if (!networks.has(name) || (id && networks.get(name)!.id !== id)) throw new Error(`network ${id || name} not found`)
      on.set(name, networks.get(name)!.id)
    }
  }
  // As Docker lists the containers of a service, by the labels asked for.
  const listed = (args: string[]): string => {
    const asked = (label: string): string | undefined => args.find((a) => a.startsWith(`label=com.docker.compose.${label}=`))?.split('=').at(-1)
    const service = asked('service') ?? ''
    const isProxy = service === 'caddy'
    if (asked('project') !== (isProxy ? 'popos-proxy' : 'popos-acme')) {
      return ''
    }
    const others = beside.filter((b) => b.service === service && (!b.oneOff || asked('oneoff') !== 'False'))
    const isUp = isProxy ? proxy?.running === true : running.has(service)
    const isThere = isProxy ? proxy !== undefined : containers.has(service)
    return [...(isThere ? [`${isProxy ? 'the-proxy' : service} ${isUp ? 'running' : 'exited'}`] : []), ...others.map(({ id }) => `${id} exited`)].join('\n')
  }
  const docker: Docker = async (args, { input = '' } = {}) => {
    calls.push({ args, input })
    if (calls.length > stopAt) throw new Error('stopped')
    const line = args.join(' ')
    if (args[0] === 'version') return '29.5.2 29.5.2'
    if (line.startsWith('compose version')) return '5.8.1'
    if (line.startsWith('volume ls')) return [...volumes].map(([name, id]) => `${name}\t${id}`).join('\n')
    if (line.startsWith('volume create')) volumes.set(args.at(-1)!, args[3]!.split('=')[1]!)
    if (line.startsWith('network ls')) return [...networks].map(([name, n]) => `${name}\t${n.id}\t${n.installation}`).join('\n')
    if (line.startsWith('network create')) networks.set(args.at(-1)!, { id: `n${++made}`, installation: args[3]!.split('=')[1]! })
    if (line.startsWith('network connect')) {
      expect(args).toContain('--gw-priority=-1')
      proxy!.on.set(args.at(-2)!, proxy!.running ? networks.get(args.at(-2)!)!.id : '')
    }
    if (line.startsWith('network disconnect')) proxy!.on.delete(args.at(-2)!)
    if (line.startsWith('ps') && line.includes('{{.Networks}}')) return [`${proxyNamed}\tpopos-proxy,popos-acme_proxy\tpopos-proxy`, 'else-1\tpopos-proxy-old\telse', ...sharing.map((name) => `${name}\tpopos-proxy\t${name.replace(/^\w+_|-server-1$/g, '')}`)].join('\n')
    if (args[0] === 'inspect') return [...(containers.get(args.at(-1)!) ?? beside.find((b) => b.id === args.at(-1))?.on ?? proxy!.on)].map((n) => n.join('\t')).join('\n')
    if (/proxy\.yaml (?:create|up)/.test(line)) {
      if (!networks.has('popos-proxy')) networks.set('popos-proxy', { id: `n${++made}`, installation: '' })
      proxy ??= { on: new Map([['popos-proxy', '']]), running: false }
    }
    if (line.startsWith('ps') && line.includes('compose.service=')) {
      return listed(args)
    }
    if (args[0] === 'rm') {
      const gone = new Set(args)
      proxy = gone.has('the-proxy') ? undefined : proxy
      containers = new Map([...containers].filter(([service]) => !gone.has(service)))
      beside = beside.filter((b) => !gone.has(b.id))
    }
    if (line.includes('proxy.yaml up')) {
      if (!proxy!.running) {
        start(proxy!.on)
        served.push([...proxy!.on.keys()].sort())
      }
      proxy!.running = true
    }
    // As Compose 5.1 does it: a container that is there is only started, whatever became of its networks.
    if (line.includes('acme/settings.env') && line.includes('compose.yaml')) {
      const service = args.at(-1)!
      if (args.includes('up')) {
        if (!networks.has('popos-acme_database')) networks.set('popos-acme_database', { id: `n${++made}`, installation: '' })
        const names = ['popos-acme_database', ...(service === 'server' ? ['popos-acme_proxy'] : [])]
        if (!containers.has(service)) containers.set(service, new Map(names.map((name) => [name, networks.get(name)!.id])))
        if (!running.has(service)) {
          start(containers.get(service)!)
        }
        running.add(service)
      }
    }
    if (line.includes(' owner ')) {
      if (keyLeft) throw new Error('owner.key already exists')
      people = owners = 1
    }
    if (line.includes('mv /state/owner.key') && keyLeft) {
      keyLeft = false
      return 'moved'
    }
    if (line.includes('SELECT count(*)')) return `${people}|${owners}`
    return ''
  }
  // Docker removes a network only once nothing that runs is on it.
  const lose = (name: string): void => {
    running = new Set([...running].filter((service) => containers.get(service)?.has(name) !== true))
    if (proxy?.running === true) {
      proxy.on.delete(name)
    }
    networks.delete(name)
  }
  const run = (...argv: string[]): Promise<boolean> => newClient(parseOptions([...argv, '--root', root]), { docker, say: (l) => said.push(l), httpsWaitMs: 0 })
  const install = (...more: string[]): Promise<boolean> => run('acme', '--domain', 'chat.acme.com', '--brand', brand, ...more)
  const tree = (): string[] => readdirSync(root, { recursive: true, encoding: 'utf8' }).sort()
  const secrets = (): string => readFileSync(layoutOf(checkRoot(root), 'acme').identity, 'utf8') + readFileSync(layoutOf(checkRoot(root), 'acme').password, 'utf8')
  const changes = (): string[] => calls.map((c) => c.args.join(' ')).filter((l) => / (?:up|exec|create|build|connect|rm)\b|^build/.test(` ${l}`))

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'new-client-'))
    root = join(base, 'installations')
    brand = join(base, 'brand')
    mkdirSync(brand)
    writeFileSync(join(brand, 'brand.json'), JSON.stringify({ name: 'Acme Works' }))
    chmodSync(brand, 0o755)
    chmodSync(join(brand, 'brand.json'), 0o644)
    said = []
    calls = []
    volumes = new Map()
    networks = new Map()
    proxy = undefined
    containers = new Map()
    running = new Set()
    beside = []
    sharing = []
    proxyNamed = 'popos-proxy-caddy-1'
    served = []
    people = owners = 0
    keyLeft = false
    stopAt = Infinity
    // Nothing listens on port 1, so HTTPS is never there and no other server of this machine is asked.
    mkdirSync(join(root, '_proxy'), { recursive: true })
    writeFileSync(join(root, '_proxy', 'settings.env'), 'POPOS_HTTPS_PORT=127.0.0.1:1\n')
  })

  it('writes and starts nothing on a dry run', async () => {
    const before = tree()
    expect(await install('--dry-run')).toBe(true)
    expect(tree()).toEqual(before)
    expect(changes()).toEqual([])
    expect(said.join('\n')).toContain('Acme Works')
    expect(said.join('\n')).toContain('sign in with links only')
  })

  it('checks everything on a host where nothing was ever installed, without making the folder', async () => {
    root = join(base, 'nothing', 'yet')
    await expect(install('--dry-run')).resolves.toBeTruthy()
    expect(existsSync(join(base, 'nothing'))).toBeFalsy()
    expect(said.at(-1)).toContain('Nothing was written or started')
  })

  it('refuses a bad brand, a brand the server could not read, and a folder inside Git, before writing', async () => {
    const before = tree()
    chmodSync(join(brand, 'brand.json'), 0o600)
    await expect(install()).rejects.toThrow(/cannot read .*brand\.json/)
    chmodSync(join(brand, 'brand.json'), 0o644)
    writeFileSync(join(brand, 'brand.json'), JSON.stringify({ name: 'Acme', color: 'red' }))
    await expect(install()).rejects.toThrow(/brand in BRAND_DIR was refused/)
    expect(() => checkRoot(join(REPO, 'installations'))).toThrow(/inside the Git checkout/)
    symlinkSync(REPO, join(base, 'link'))
    expect(() => checkRoot(join(base, 'link', 'installations'))).toThrow(/inside the Git checkout/)
    expect(tree()).toEqual(before)
    expect(changes()).toEqual([])
  })

  it.each([
    ['version', '29.5.2 27.5.1', /Engine 28/],
    ['version', '27.5.1 29.5.2', /CLI 28/],
    ['compose', '2.30.3', /Compose 2\.31/]
  ])('refuses a Docker whose %s is too old', async (command, version, why) => {
    const old: Docker = async (args, o) => (args[0] === command ? version : docker(args, o))
    await expect(newClient(parseOptions(['acme', '--domain', 'a.com', '--brand', brand, '--root', root]), { docker: old, say: () => undefined })).rejects.toThrow(why)
    expect(changes()).toEqual([])
  })

  it('keeps its files to the operator, and its secrets out of what it says and of every command line', async () => {
    // Up, but HTTPS does not answer in this test.
    expect(await install('--owner', 'Ana Ficticia')).toBe(false)
    const layout = layoutOf(checkRoot(root), 'acme')
    expect(statSync(layout.dir).mode & 0o777).toBe(0o700)
    for (const file of readdirSync(layout.dir)) expect(statSync(join(layout.dir, file)).mode & 0o777, file).toBe(0o600)
    const identity = readIdentity(layout.identity)
    const password = readFileSync(layout.password, 'utf8')
    expect(new Set([identity.appPassword, identity.migrationPassword, password]).size).toBe(3)
    const visible = [...said, ...calls.flatMap((c) => c.args), readFileSync(layout.settings, 'utf8')].join('\n')
    for (const secret of [identity.appPassword, identity.migrationPassword, password]) expect(visible.includes(secret)).toBe(false)
    // The roles get theirs through standard input.
    expect(calls.filter((c) => c.input.includes(identity.appPassword))).toHaveLength(1)
  })

  it('finishes a run cut short at any step, with the same secrets and volumes', async () => {
    await install('--owner', 'Ana Ficticia')
    const steps = calls.length
    expect(steps).toBeGreaterThan(12)
    for (let step = 0; step < steps; step++) {
      rmSync(join(root, 'acme'), { recursive: true, force: true })
      volumes = new Map()
      networks = new Map()
      containers = new Map()
      running = new Set()
      proxy = undefined
      people = owners = 0
      calls = []
      stopAt = step
      await install('--owner', 'Ana Ficticia').catch(() => undefined)
      const kept = existsSync(join(root, 'acme')) ? secrets() : undefined
      const made = new Map(volumes)
      calls = []
      stopAt = Infinity
      await install('--owner', 'Ana Ficticia')
      if (kept) expect(secrets(), `stopped at ${step}`).toBe(kept)
      for (const [name, id] of made) expect(volumes.get(name)).toBe(id)
      expect([volumes.size, people]).toEqual([3, 1])
      expect([[...networks.keys()], [...proxy!.on.keys()], proxy!.running], `stopped at ${step}`).toEqual([['popos-acme_proxy', 'popos-proxy', 'popos-acme_database'], ['popos-proxy', 'popos-acme_proxy'], true])
    }
  }, 60_000)

  it('connects a running proxy to a new installation and leaves the others alone', async () => {
    await install()
    const [acme, before] = [networks.get('popos-acme_proxy'), proxy]
    calls = []
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    expect(calls.filter((c) => /^network (?:create|connect)/.test(c.args.join(' '))).map((c) => c.args.slice(1).join(' '))).toEqual([expect.stringMatching(/^create --label popos\.installation=globex-\w+ popos-globex_proxy$/), 'connect --gw-priority=-1 popos-globex_proxy the-proxy'])
    expect(proxy).toBe(before)
    expect(networks.get('popos-acme_proxy')).toEqual(acme)
    // Nothing to do the second time.
    calls = []
    await run('acme')
    expect(calls.some((c) => /^network (?:create|connect)/.test(c.args.join(' ')))).toBe(false)
  })

  it('starts a proxy that was made again only once it is on every network, wherever a run is cut short', async () => {
    await install()
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    calls = []
    await run('acme')
    const steps = calls.length
    served = []
    for (let step = 0; step <= steps; step++) {
      proxy = undefined
      calls = []
      stopAt = step
      await run('acme').catch(() => undefined)
      stopAt = Infinity
      await run('acme')
    }
    expect(served.length).toBeGreaterThan(steps)
    for (const on of served) expect(on).toEqual(['popos-acme_proxy', 'popos-globex_proxy', 'popos-proxy'])
  }, 60_000)

  it("starts the proxy when another installation's network is gone, and makes its own again", async () => {
    await install()
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    proxy!.running = false
    lose('popos-acme_proxy')
    await run('globex')
    expect([...proxy!.on.keys()].sort()).toEqual(['popos-globex_proxy', 'popos-proxy'])
    // Under the same name, and another network to Docker.
    networks.delete('popos-globex_proxy')
    proxy!.running = false
    await run('globex')
    await run('acme')
    for (const name of ['popos-acme_proxy', 'popos-globex_proxy']) expect(proxy!.on.get(name), name).toBe(networks.get(name)!.id)
  })

  it("starts a proxy that never started, after another installation's network is gone, and says whose site is down", async () => {
    await install()
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    // As a run killed right before the start leaves it.
    proxy = { on: new Map(['popos-proxy', 'popos-acme_proxy', 'popos-globex_proxy'].map((name) => [name, ''])), running: false }
    lose('popos-acme_proxy')
    said = []
    await run('globex')
    expect([...proxy.on.keys()].sort()).toEqual(['popos-globex_proxy', 'popos-proxy'])
    expect(proxy.running).toBe(true)
    expect(said.at(-1)).toBe(`The site of acme is down, because the proxy is not on its network: there is no network popos-acme_proxy. Run: npm run new-client -- acme --root ${checkRoot(root)}`)
    await run('acme')
    said = []
    await run('globex')
    expect(said.join('\n')).not.toContain('is down')
  })

  it('says on a dry run whose site the run would leave down, and nothing of the network that the run makes', async () => {
    await install()
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    lose('popos-acme_proxy')
    said = []
    await run('globex', '--dry-run')
    expect(said.at(-1)).toBe(`The run would leave the site of acme down, because the proxy can't be on its network: there is no network popos-acme_proxy. Run: npm run new-client -- acme --root ${checkRoot(root)}`)
    said = []
    await run('acme', '--dry-run')
    expect(said.at(-1)).toContain('Nothing was written or started')
  })

  it.each(['proxy.yaml up', 'up --detach --wait --wait-timeout 180 database', 'up --detach --wait --wait-timeout 180 server'])('says whose site is down when the run fails at %s too', async (step) => {
    await install()
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    lose('popos-acme_proxy')
    said = []
    const failing: Docker = async (args, o) => {
      if (args.join(' ').includes(step)) {
        throw new Error('unhealthy')
      }
      return await docker(args, o)
    }
    await expect(newClient(parseOptions(['globex', '--root', root]), { docker: failing, say: (l) => { said.push(l) } })).rejects.toThrow('unhealthy')
    expect(said.at(-1)).toContain('The site of acme is down, because the proxy is not on its network')
  })

  it("says nothing of a network that an installation doesn't need yet", async () => {
    await install()
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    networks.delete('popos-acme_proxy')
    proxy = undefined
    // It still answers on the shared one, and one that was never finished has no site.
    sharing = ['popos-acme-server-1']
    said = []
    await run('globex', '--dry-run')
    await run('globex')
    sharing = []
    rmSync(layoutOf(checkRoot(root), 'acme').site)
    await run('globex', '--dry-run')
    await run('globex')
    expect(said.join('\n')).not.toContain('the site of acme')
    expect(said.join('\n')).not.toContain('is down')
  })

  it("keeps the proxy off a network that was not made for the installation it is named after", async () => {
    await install()
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    networks.set('popos-acme_proxy', { id: 'n0', installation: 'acme-older' })
    // Whether the proxy is already on it or not.
    for (const on of ['n0', undefined]) {
      if (on) proxy!.on.set('popos-acme_proxy', on)
      said = []
      await run('globex')
      expect([...proxy!.on.keys()].sort()).toEqual(['popos-globex_proxy', 'popos-proxy'])
      expect(said.at(-1)).toMatch(/^The site of acme is down.*popos-acme_proxy was not made for installation acme-.*Remove one.*Then run: npm run new-client -- acme/)
    }
  })

  it('says on a dry run that the proxy would leave a network that was not made for the installation, and leaves it there', async () => {
    await install()
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    networks.set('popos-acme_proxy', { id: 'n0', installation: 'acme-older' })
    proxy!.on.set('popos-acme_proxy', 'n0')
    said = []
    await run('globex', '--dry-run')
    expect(said.at(-1)).toContain("The run would leave the site of acme down, because the proxy can't be on its network: The network popos-acme_proxy was not made for installation acme-")
    expect([...proxy!.on.keys()]).toContain('popos-acme_proxy')
  })

  it('does not take a site down for an identity it cannot read', async () => {
    await install()
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    rmSync(layoutOf(checkRoot(root), 'acme').identity)
    said = []
    await run('globex', '--dry-run')
    await run('globex')
    expect([...proxy!.on.keys()]).toContain('popos-acme_proxy')
    expect(said.join('\n')).not.toContain('the site of acme')
    expect(said.join('\n')).not.toContain('is down')
    // A proxy made again has nothing to say that the network is acme's, be it gone or one that can't start again.
    proxy = { on: new Map([...proxy!.on, ['popos-gone', 'n0']]), running: false }
    said = []
    await run('globex', '--dry-run')
    expect(said.at(-1)).toContain('The run would leave the site of acme down')
    proxy = undefined
    await run('globex', '--dry-run')
    expect(said.at(-1)).toContain("The run would leave the site of acme down, because the proxy can't be on its network: ")
    await run('globex')
    expect([...proxy!.on.keys()]).not.toContain('popos-acme_proxy')
    expect(said.at(-1)).toMatch(/^The site of acme is down.*installation\.env is missing or damaged/)
  })

  it('makes a stopped database or server again when a network it was on is gone, and leaves the volumes', async () => {
    await install()
    const kept = new Map(volumes)
    for (const gone of ['popos-acme_proxy', 'popos-acme_database', 'popos-proxy']) {
      // On the network that installations shared, as a server that has not moved is.
      if (gone === 'popos-proxy') containers.set('server', new Map([[gone, networks.get(gone)!.id]]))
      proxy!.running = false
      running.clear()
      networks.delete(gone)
      calls = []
      await run('acme')
      const again = calls.filter((c) => c.args.includes('rm')).map((c) => c.args.slice(c.args.indexOf('rm')).join(' '))
      expect(again, gone).toEqual({
        'popos-acme_proxy': ['rm --force the-proxy', 'rm --force server'],
        'popos-acme_database': ['rm --force database', 'rm --force server'],
        'popos-proxy': ['rm --force the-proxy', 'rm --force server']
      }[gone])
      expect([...containers.get('server')!]).toEqual(['popos-acme_database', 'popos-acme_proxy'].map((name) => [name, networks.get(name)!.id]))
    }
    expect(volumes).toEqual(kept)
    // Nothing is made again when nothing is missing.
    calls = []
    await run('acme')
    expect(calls.some((c) => c.args.includes('rm'))).toBe(false)
  })

  it('leaves what is running alone when `compose run` left a container on a network that is gone', async () => {
    await install()
    const [before, on] = [proxy, new Map(containers)]
    beside = ['caddy', 'database', 'server'].map((service) => ({ id: `${service}-run`, service, oneOff: true, on: new Map([['popos-gone', 'n0']]) }))
    calls = []
    await run('acme')
    expect(calls.filter((c) => c.args.includes('rm') || c.args.includes('connect'))).toStrictEqual([])
    expect(proxy).toBe(before)
    expect(containers).toStrictEqual(on)
  })

  it('removes only the stopped half of a replacement that was cut short, never the one that is running', async () => {
    await install()
    beside = ['caddy', 'server'].map((service) => ({ id: `0c95aa_${service}`, service, oneOff: false, on: new Map([['popos-gone', 'n0']]) }))
    calls = []
    await run('acme')
    expect(calls.map((c) => c.args.join(' ')).filter((l) => l.startsWith('rm '))).toStrictEqual(['rm --force 0c95aa_caddy', 'rm --force 0c95aa_server'])
    expect([proxy?.running, running.has('server')]).toStrictEqual([true, true])
    // Not even when Docker no longer lists a network they are on.
    networks.delete('popos-acme_database')
    networks.delete('popos-acme_proxy')
    calls = []
    await run('globex', '--domain', 'chat.globex.com', '--brand', brand)
    await run('acme')
    expect(calls.filter((c) => c.args.includes('rm'))).toStrictEqual([])
  })

  it('refuses a network made for another installation, before anything else, and on a dry run too', async () => {
    networks.set('popos-acme_proxy', { id: 'n0', installation: 'acme-older' })
    for (const more of [['--dry-run'], []]) await expect(install(...more)).rejects.toThrow(/popos-acme_proxy was not made for this installation.*Remove one/)
    expect(existsSync(join(root, 'acme'))).toBe(false)
    expect(changes()).toEqual([])
    networks.clear()
    await install()
    networks.set('popos-acme_proxy', { id: 'n0', installation: '' })
    calls = []
    await expect(install()).rejects.toThrow(/popos-acme_proxy was not made for installation acme-/)
    expect(changes()).toEqual([])
  })

  it('says which installations still share a network, before and after moving one', async () => {
    await install()
    sharing = ['popos-acme-server-1', 'popos-globex-server-1']
    said = []
    await run('acme', '--dry-run')
    expect(said.join('\n')).toMatch(/network +popos-acme_proxy \(kept\).*It leaves popos-proxy/)
    await run('acme')
    expect(said).toContain('Still sharing the network popos-proxy, where they reach each other: popos-globex-server-1. Run new-client for each')
    // Named as Compose leaves them when it is stopped while it replaces them.
    sharing = ['0c95aa_popos-acme-server-1']
    proxyNamed = '0c95aa_popos-proxy-caddy-1'
    said = []
    await run('acme')
    expect(said.join('\n')).toContain('It leaves popos-proxy')
    expect(said.join('\n')).not.toContain('Still sharing')
    sharing = []
    said = []
    await run('acme')
    expect(said.join('\n')).not.toMatch(/Still sharing|It leaves/)
  })

  it('keeps everything on a second run, and takes no second owner', async () => {
    await install('--owner', 'Ana Ficticia')
    const [before, settings] = [secrets(), readFileSync(join(root, 'acme', 'settings.env'), 'utf8')]
    calls = []
    said = []
    await run('acme', '--owner', 'Someone Else')
    expect(secrets()).toBe(before)
    expect(readFileSync(join(root, 'acme', 'settings.env'), 'utf8')).toBe(settings)
    expect(calls.some((c) => c.args.includes('owner') || c.args[1] === 'create')).toBe(false)
    expect(said).toContain('Owner already active')
  })

  it('shows what a restore took away again, on every run until the operator deletes it', async () => {
    await install()
    const { report } = layoutOf(checkRoot(root), 'acme')
    writeFileSync(report, 'Taken away again:\n  removed: Ana Ficticia\n')
    said = []
    calls = []
    stopAt = 9
    await expect(run('acme')).rejects.toThrow('stopped')
    expect(said.join('\n')).toContain('removed: Ana Ficticia')
    stopAt = Infinity
    said = []
    await run('acme')
    expect(said.join('\n')).toMatch(/removed: Ana Ficticia\n.*restore-report\.txt\. Delete it/)
    rmSync(report)
    said = []
    await run('acme')
    expect(said.join('\n')).not.toContain('removed: Ana Ficticia')
  })

  it('refuses a settings file it cannot read whole, and starts nothing', async () => {
    await install()
    const file = join(root, 'acme', 'settings.env')
    writeFileSync(file, `${readFileSync(file, 'utf8')}export POPOS_BRAND_DIR=/\n`)
    calls = []
    await expect(run('acme')).rejects.toThrow(/settings\.env: line \d+/)
    expect(changes()).toEqual([])
  })

  it('changes the brand, the domain and the image without changing who the installation is', async () => {
    await install()
    const before = secrets()
    writeFileSync(join(brand, 'brand.json'), JSON.stringify({ name: 'Acme Renamed' }))
    await run('acme', '--domain', 'novo.acme.com', '--image', 'registry.example/popos:2')
    expect(secrets()).toBe(before)
    const settings = parseEnv(readFileSync(join(root, 'acme', 'settings.env'), 'utf8'))
    expect(settings).toMatchObject({ POPOS_DOMAIN: 'novo.acme.com', POPOS_IMAGE: 'registry.example/popos:2' })
    // Later runs stay on that image, whatever this checkout is at.
    await run('acme')
    expect(parseEnv(readFileSync(join(root, 'acme', 'settings.env'), 'utf8'))['POPOS_IMAGE']).toBe('registry.example/popos:2')
  })

  it('moves behind a tunnel: no port in the address, its own certificate, and the visitor from Cloudflare', async () => {
    await install('--tls', 'public')
    const settings = join(root, '_proxy', 'settings.env')
    writeFileSync(settings, 'POPOS_HTTP_PORT=80\nPOPOS_HTTPS_PORT=127.0.0.1:1\nPOPOS_TUNNEL=cloudflare\n')
    calls = []
    await expect(run('acme')).rejects.toThrow('must be on 127.0.0.1')
    expect(changes()).toStrictEqual([])

    // Nobody is believed while the proxy may still have its open ports, even if the run is cut short there.
    const layout = layoutOf(checkRoot(root), 'acme')
    const conf = join(layout.proxyConf, 'Caddyfile')
    const believed: boolean[] = []
    const cut: Docker = async (args, o) => {
      if (/proxy\.yaml (?:create|up)/u.test(args.join(' '))) {
        believed.push([conf, layout.site].some((file) => readFileSync(file).toString().includes('Cf-Connecting-Ip')))
        throw new Error('stopped')
      }
      return await docker(args, o)
    }
    const again = async (slug: string, ...more: string[]): Promise<boolean> => await newClient(parseOptions([slug, ...more, '--root', root]), { docker: cut, say: () => {} })
    writeFileSync(settings, 'POPOS_HTTP_PORT=127.0.0.1:2\nPOPOS_HTTPS_PORT=127.0.0.1:1\nPOPOS_TUNNEL=cloudflare\n')
    await expect(again('acme')).rejects.toThrow('stopped')
    said = []
    await expect(run('acme')).resolves.toBeFalsy()
    expect(said.join('\n')).toContain("behind Cloudflare's tunnel")
    // Let's Encrypt has no part in it.
    expect(said.join('\n')).not.toContain('Encrypt')
    expect(readEnv(layout.settings)).toMatchObject({ POPOS_TLS: 'public', POPOS_URL: 'https://chat.acme.com' })
    expect(readFileSync(layout.site).toString()).toContain('tls internal')
    expect(readFileSync(layout.site).toString()).toContain('redir @plain https://chat.acme.com{uri} 308')
    expect(readFileSync(conf).toString()).toContain('Cf-Connecting-Ip')
    // Kept for the runs that follow.
    expect(readEnv(settings).POPOS_TUNNEL).toBe('cloudflare')

    // Without the tunnel, a run for another installation is enough for this one's site too, even one cut short as the
    // proxy opens its ports.
    writeFileSync(settings, 'POPOS_HTTP_PORT=80\nPOPOS_HTTPS_PORT=127.0.0.1:1\n')
    await expect(again('globex', '--domain', 'chat.globex.com', '--brand', brand)).rejects.toThrow('stopped')
    expect(believed).toStrictEqual([false, false])

    // And its certificate is Let's Encrypt's again, as first asked.
    await run('acme')
    expect(readFileSync(layout.site).toString()).not.toContain('tls internal')
  })

  it.each(['installation.env', 'postgres-password'])('refuses to make another %s over existing data', async (file) => {
    await install()
    rmSync(join(root, 'acme', file))
    calls = []
    await expect(install()).rejects.toThrow(new RegExp(`already has data.*${file} is missing`))
    expect(existsSync(join(root, 'acme', file))).toBe(false)
    expect(changes()).toEqual([])
  })

  it('refuses the volumes of an installation made with another root, one of another, and one that is gone', async () => {
    await install()
    const mine = root
    root = join(base, 'elsewhere')
    await expect(install()).rejects.toThrow(/already has data/)
    expect(existsSync(join(root, 'acme'))).toBe(false)
    root = mine
    const id = volumes.get('popos-acme-state')!
    volumes.set('popos-acme-state', 'other-1')
    await expect(install()).rejects.toThrow(/popos-acme-state was not made for/)
    volumes.set('popos-acme-state', id)
    volumes.delete('popos-acme-database')
    await expect(install()).rejects.toThrow(/popos-acme-database is missing/)
    expect(volumes.has('popos-acme-database')).toBe(false)
  })

  it('refuses a damaged identity without saying what is in it', async () => {
    await install()
    const file = join(root, 'acme', 'installation.env')
    writeFileSync(file, readFileSync(file, 'utf8').replace('@database:', '@elsewhere:'))
    const error = await install().then(() => '', (e: Error) => e.message)
    expect(error).toContain('damaged')
    expect(error).not.toContain('postgres://')
  })

  it("refuses another installation's domain", async () => {
    await install()
    await expect(run('globex', '--domain', 'chat.acme.com', '--brand', brand)).rejects.toThrow(/already belongs to installation acme/)
    expect(existsSync(join(root, 'globex'))).toBe(false)
  })

  it('keeps a domain the proxy still serves after a change of domain was cut short', async () => {
    await install()
    const { site } = layoutOf(checkRoot(root), 'acme')
    calls = []
    stopAt = 9
    await expect(run('acme', '--domain', 'novo.acme.com')).rejects.toThrow('stopped')
    stopAt = Infinity
    expect(parseEnv(readFileSync(join(root, 'acme', 'settings.env'), 'utf8'))['POPOS_DOMAIN']).toBe('novo.acme.com')
    expect(readFileSync(site, 'utf8')).toContain('chat.acme.com {')
    for (const domain of ['chat.acme.com', 'novo.acme.com']) await expect(run('globex', '--domain', domain, '--brand', brand), domain).rejects.toThrow(/already belongs to installation acme/)
    // Finishing the change frees the old one.
    await run('acme')
    await run('globex', '--domain', 'chat.acme.com', '--brand', brand)
    expect(readFileSync(layoutOf(checkRoot(root), 'globex').site, 'utf8')).toContain('chat.acme.com {')
  })

  it('runs one at a time on a root, and is not held by a run that was killed', async () => {
    const both = await Promise.allSettled([install(), run('globex', '--domain', 'chat.acme.com', '--brand', brand)])
    expect(both.filter((r) => r.status === 'rejected').map((r) => String(r.reason))).toEqual([expect.stringMatching(/Another command is working on/)])
    const gone = spawnSync(process.execPath, ['-e', '']).pid
    writeFileSync(join(root, `.running-${gone}-aa`), '')
    // From before this machine started, with a process id that something else has now.
    const old = join(root, `.running-${process.pid}-bb`)
    writeFileSync(old, '')
    await expect(install()).rejects.toThrow(/Another command is working on/)
    utimesSync(old, 1, 1)
    await install()
    expect(readdirSync(root).filter((name) => name.startsWith('.running-'))).toEqual([])
    const done = takeTurn(checkRoot(root))
    expect(await install('--dry-run')).toBe(true)
    done()
  })

  it('activates the owner after an activation cut short left its key', async () => {
    await install()
    keyLeft = true
    await run('acme', '--owner', 'Ana Ficticia')
    expect(said.join('\n')).toMatch(/cut short before.*owner\.key\.unused-\d+[^]*Owner activated: Ana Ficticia/)
  })

  it('does not call an owner active when the installation has people and none', async () => {
    await install()
    people = 2
    said = []
    calls = []
    await run('acme', '--owner', 'Ana Ficticia')
    expect(said.join('\n')).toContain('no active owner')
    expect(said.join('\n')).not.toMatch(/already active|activated|one-time link/)
    expect(calls.some((c) => c.args.includes('owner'))).toBe(false)
  })

  it('refuses the proxy of another root', async () => {
    const other: Docker = async (args, o) => (args[0] === 'ps' ? '/srv/other/_proxy/conf' : docker(args, o))
    await expect(newClient(parseOptions(['acme', '--domain', 'a.com', '--brand', brand, '--root', root]), { docker: other, say: () => undefined })).rejects.toThrow(/serves the installations of \/srv\/other/)
    expect(changes()).toEqual([])
  })
})
