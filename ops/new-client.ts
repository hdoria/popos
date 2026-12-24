// One command for one company's installation on this Docker host: PostgreSQL, the server and HTTPS, from a slug,
// a domain and a brand folder (docs/new-client.md). Run again, it carries on from wherever the last run stopped
// and keeps the id, the keys and the data. It never deletes data and never prints a secret.
//   npm run new-client -- acme --domain chat.acme.com --brand /srv/brands/acme --dry-run
//   npm run new-client -- acme --domain chat.acme.com --brand /srv/brands/acme --owner "Ana Souza"
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync } from 'node:fs'
import { request } from 'node:https'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import {
  caddyfile, checkBrand, checkDomain, checkRoot, checkSlug, DATABASE, domainTaken, envPath, type Found, identityText, type Layout, layoutOf, networkName, otherNetwork, newIdentity,
  privateDir, proxyAt, proxyLine, published, readEnv, readIdentity, refusal, rolesSql, setEnv, siteText, slugsIn, takeTurn, type Tls, usualSettings, VOLUME_LABEL, VOLUMES, volumeName, writeFile, writeOnce
} from './installation'
import { mailSaid } from './mail-settings'

export const REPO = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
export const WAIT_SECONDS = '180'
export const UP = ['up', '--detach', '--wait', '--wait-timeout', WAIT_SECONDS]

export const USAGE = `Usage: npm run new-client -- <slug> --domain <host name> --brand <folder> [options]

  --owner <name>    activate the first owner, when the installation has nobody yet
  --dry-run         check everything and say what would be made; write and start nothing
  --root <folder>   where installations keep their files (~/.config/popos/installations)
  --image <ref>     run this image instead of building one from this checkout
  --build           build the image from this checkout and move the installation to it
  --tls <mode>      public (Let's Encrypt, the default) or internal (the proxy's own authority)

Running it again keeps the id, the keys and the data. --domain and --brand can be left out then.

It exits with 0 once this installation answers, even when another one's site is down. That one is only named at
the end, with what to do.`

export class UsageError extends Error {}

export const defaultRoot = (): string => join(homedir(), '.config', 'popos', 'installations')
// What a suggested command needs to find the installations of another root, safe to paste into a shell. A checked root
// has no quotes (envPath).
export const rootFlag = (root: string): string => (root === defaultRoot() ? '' : ` --root ${/^[\w./:@%+=,-]+$/u.test(root) ? root : `'${root}'`}`)

export interface Options {
  slug: string
  domain?: string
  brand?: string
  owner?: string
  root: string
  image?: string
  build: boolean
  tls?: Tls
  dryRun: boolean
}

export function parseOptions(argv: string[]): Options {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        domain: { type: 'string' }, brand: { type: 'string' }, owner: { type: 'string' }, root: { type: 'string' }, image: { type: 'string' },
        tls: { type: 'string' }, build: { type: 'boolean', default: false }, 'dry-run': { type: 'boolean', default: false }
      }
    })
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
  const { values: v, positionals } = parsed
  if (positionals.length !== 1) throw new UsageError('Give one slug')
  if (v.tls !== undefined && v.tls !== 'public' && v.tls !== 'internal') throw new UsageError('--tls is public or internal')
  if (v.image !== undefined && v.build) throw new UsageError('Use --image or --build, not both')
  if (v.image !== undefined && !/^[a-zA-Z0-9][\w./:@-]*$/.test(v.image)) throw new UsageError('--image must be an image reference')
  if (v.owner !== undefined && !v.owner.trim()) throw new UsageError('--owner needs a name')
  return {
    slug: checkSlug(positionals[0]!),
    root: v.root ?? defaultRoot(),
    build: v.build,
    dryRun: v['dry-run'],
    ...(v.domain === undefined ? {} : { domain: checkDomain(v.domain) }),
    ...(v.brand === undefined ? {} : { brand: v.brand }),
    ...(v.owner === undefined ? {} : { owner: v.owner.trim() }),
    ...(v.image === undefined ? {} : { image: v.image }),
    ...(v.tls === undefined ? {} : { tls: v.tls })
  }
}

// Runs docker and gives its output. `input` goes through standard input, never the command line.
export type Docker = (args: string[], options?: { input?: string; show?: boolean }) => Promise<string>

// Compose lets the shell's variables win over the settings files, so none that it reads reach it.
export function dockerEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(?:POPOS_|TUCANO_|COMPOSE_)/.test(name)))
}

export const dockerUntil = (signal?: AbortSignal): Docker => (args, { input, show = false } = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn('docker', args, { env: dockerEnv(process.env), ...(signal ? { signal } : {}), stdio: ['pipe', show ? 'inherit' : 'pipe', show ? 'inherit' : 'pipe'] })
    let out = ''
    let err = ''
    child.stdout?.on('data', (d: Buffer) => (out += d.toString()))
    child.stderr?.on('data', (d: Buffer) => (err += d.toString()))
    child.on('error', (error) => reject(new Error(signal?.aborted ? 'Interrupted' : `Cannot run docker: ${error.message}`)))
    child.stdin!.on('error', () => undefined)
    child.stdin!.end(input ?? '')
    child.on('close', (code) => {
      if (code === 0) resolve(out.trim())
      else reject(new Error(failure(args, err)))
    })
  })

export function failure(args: string[], err: string): string {
  const what = args.find((a, i) => i > 0 && /^(?:up|down|exec|build|create|ls|version|inspect|connect|rm)$/.test(a))
  const said = `docker ${args[0]}${what ? ` ${what}` : ''} failed${err.trim() ? `: ${err.trim().split('\n').slice(-8).join('\n')}` : ''}`
  if (!/address pools have been fully subnetted/.test(err)) return said
  return `${said}\nDocker has no addresses left for another network. Each installation takes two. Remove networks nobody uses, or give Docker more with default-address-pools (docs/new-client.md, "How many fit on one host")`
}

export const docker = dockerUntil()

const atLeast = (version: string, major: number, minor: number): boolean => {
  const [a = 0, b = 0] = (/(\d+)\.(\d+)/.exec(version) ?? []).slice(1).map(Number)
  return a > major || (a === major && b >= minor)
}

export function checkPlatform(): void {
  if (process.platform === 'win32') throw new Error('Run this on Linux or macOS. Windows is not supported')
}

export async function checkHost(run: Docker): Promise<void> {
  checkPlatform()
  if (Number(process.versions.node.split('.')[0]) < 24) throw new Error(`Node.js 24 or newer is needed, not ${process.versions.node}`)
  // 28 is the first to keep the host itself out of an internal network. Compose before 2.31 leaves a running server on
  // the network it had when its file names another, and before 2.29 can't start the database without the server's network.
  // The client has a version of its own, and 28 is the first with `network connect --gw-priority`.
  const [client = '', engine = ''] = (await run(['version', '--format', '{{.Client.Version}} {{.Server.Version}}'])).split(' ')
  if (!atLeast(engine, 28, 0)) throw new Error(`Docker Engine 28 or newer is needed, not ${engine}`)
  if (!atLeast(client, 28, 0)) throw new Error(`Docker CLI 28 or newer is needed, not ${client}`)
  const compose = await run(['compose', 'version', '--short'])
  if (!atLeast(compose, 2, 31)) throw new Error(`Docker Compose 2.31 or newer is needed, not ${compose}`)
}

// This checkout's image: its version and commit, so another commit is another image.
export async function checkoutImage(): Promise<{ ref: string; exact: boolean }> {
  const { version } = JSON.parse(readFileSync(join(REPO, 'package.json'), 'utf8')) as { version: string }
  const git = async (...args: string[]): Promise<string> => (await promisify(execFile)('git', ['-C', REPO, ...args])).stdout.trim()
  try {
    const [commit, changes] = [await git('rev-parse', '--short=12', 'HEAD'), await git('status', '--porcelain')]
    return { ref: `popos-server:${version}-${commit}${changes ? '-dirty' : ''}`, exact: !changes }
  } catch {
    return { ref: `popos-server:${version}`, exact: false }
  }
}

// The image to run, and whether to build it from this checkout first. `kept` is the one the installation runs now.
export async function chooseImage(run: Docker, given: string | undefined, kept: string | undefined): Promise<{ image: string; build: boolean }> {
  const checkout = await checkoutImage()
  const image = given ?? kept ?? checkout.ref
  const there = lines(await run(['image', 'ls', '--format', '{{.Repository}}:{{.Tag}}'])).includes(image)
  return { image, build: !given && image === checkout.ref && (!there || (!checkout.exact && !kept)) }
}

export const buildImage = (run: Docker, image: string): Promise<string> => run(['build', '--tag', image, REPO], { show: true })

export const composeIn = (run: Docker, file: string, env: string) => (args: string[], input?: string): Promise<string> =>
  run(['compose', '--progress', 'quiet', '--env-file', env, '--file', join(REPO, 'deploy', file), ...args], input === undefined ? {} : { input })

// This slug's volumes on the Docker host, by name, with the installation each was made for.
export async function volumesOf(run: Docker, slug: string): Promise<Map<string, string>> {
  const ours = new Set<string>(VOLUMES.map((v) => volumeName(slug, v)))
  const listed = lines(await run(['volume', 'ls', '--format', `{{.Name}}\t{{.Label "${VOLUME_LABEL}"}}`])).map((l) => l.split('\t') as [string, string?])
  return new Map(listed.filter(([name]) => ours.has(name)).map(([name, id]) => [name, id ?? '']))
}

interface Network {
  name: string
  id: string
  installation: string
}
export const networksOn = async (run: Docker): Promise<Network[]> =>
  lines(await run(['network', 'ls', '--no-trunc', '--format', `{{.Name}}\t{{.ID}}\t{{.Label "${VOLUME_LABEL}"}}`])).map((l) => {
    const [name = '', id = '', installation = ''] = l.split('\t')
    return { name, id, installation }
  })

interface Container {
  id: string
  running: boolean
  // The networks it is on by name, with the id each had when it started. One that never started has names and no ids.
  on: Map<string, string>
}
// The containers of a Compose service: more than one when a run was killed while Compose replaced it. One that
// `compose run` left has the same service, but Compose doesn't start or remove it with the others, and neither does this.
export async function containersOf(run: Docker, project: string, service: string): Promise<Container[]> {
  const labels = [`project=${project}`, `service=${service}`, 'oneoff=False'].flatMap((label) => ['--filter', `label=com.docker.compose.${label}`])
  const listed = lines(await run(['ps', '--all', '--no-trunc', ...labels, '--format', '{{.ID}} {{.State}}']))
  return await Promise.all(listed.map(async (l) => {
    const [id = '', state] = l.split(' ')
    const networks = lines(await run(['inspect', '--format', '{{range $name, $n := .NetworkSettings.Networks}}{{printf "%s\\t%s\\n" $name $n.NetworkID}}{{end}}', id]))
    return { id, running: state === 'running', on: new Map(networks.map((n) => n.split('\t')).map(([name = '', network = '']) => [name, network])) }
  }))
}

// A stopped container keeps the id of each network it was on, and Docker never starts it again once one is gone, even
// with another of the same name in its place. One that is running has its networks.
const isStranded = ({ running, on }: Container, networks: Network[]): boolean =>
  !running && ![...on].every(([name, id]) => networks.some((n) => (id === '' ? n.name === name : n.id === id)))

// Some versions of Compose make a stranded one again and others only try to start it, so it is removed here and the next
// `up` makes it. It keeps nothing of its own, and its volumes stay. Another beside it that is running is left alone.
async function dropStranded(run: Docker, project: string, service: string): Promise<void> {
  const containers = await containersOf(run, project, service)
  const networks = await networksOn(run)
  const stranded = containers.filter((c) => isStranded(c, networks))
  if (stranded.length > 0) {
    await run(['rm', '--force', ...stranded.map((c) => c.id)])
  }
}

// What puts the proxy on the network of every installation of this root, and the installations it has to stay off, with why.
function proxyPlan(root: string, listed: Network[], containers: Container[]): { apart: { slug: string; why: string }[]; steps: string[][] } {
  const networks = new Map(listed.map((n) => [n.name, n]))
  const apart: { slug: string; why: string }[] = []
  const steps: string[][] = []
  for (const slug of slugsIn(root)) {
    const name = networkName(slug)
    const network = networks.get(name)
    if (!network) {
      apart.push({ slug, why: `there is no network ${name}. Run` })
      continue
    }
    const id = idOf(layoutOf(root, slug))
    // Whoever is on a network made for something else could answer as this installation.
    const other = id ? otherNetwork(slug, network.installation, id) : `${layoutOf(root, slug).identity} is missing or damaged, so nothing says that the network ${name} is its own`
    // With nothing to compare, what the proxy has stays.
    if (other && (id || containers.length === 0 || containers.some(({ on }) => !on.has(name)))) {
      apart.push({ slug, why: `${other}. Then run` })
    }
    for (const { id: container, on } of containers) {
      // Below the proxy's own network, or Docker would move the published ports to this one and cut open connections.
      if (!other && !on.has(name)) {
        steps.push(['network', 'connect', '--gw-priority=-1', name, container])
      }
      if (other && id && on.has(name)) {
        steps.push(['network', 'disconnect', name, container])
      }
    }
  }
  return { apart, steps }
}

function idOf(layout: Layout): string | undefined {
  try {
    return readIdentity(layout.identity).id
  } catch {
    return undefined
  }
}

export const lines = (text: string): string[] => text.split('\n').filter(Boolean)

// Whether HTTPS answers with this installation's brand and a certificate that checks out, or why not yet.
// Asked on this host, so it needs no DNS here (Let's Encrypt does).
export function askHttps(o: { host: string; port: number; domain: string; name: string; ca: string | undefined }): Promise<string | undefined> {
  return new Promise((resolve) => {
    const req = request({ host: o.host, port: o.port, servername: o.domain, path: '/brand.json', headers: { host: o.domain }, timeout: 5_000, agent: false, ...(o.ca ? { ca: o.ca } : {}) }, (res) => {
      let text = ''
      res.on('data', (d: Buffer) => (text += d.toString()))
      res.on('error', (error) => resolve(error.message))
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(`it answered ${res.statusCode}`)
        try {
          resolve((JSON.parse(text) as { name?: unknown }).name === o.name ? undefined : 'another brand answered')
        } catch {
          resolve('something else answered')
        }
      })
    })
    req.on('timeout', () => req.destroy(new Error('no answer in 5 seconds')))
    req.on('error', (error) => resolve(error.message))
    req.end()
  })
}

export interface Deps {
  docker: Docker
  say: (line: string) => void
  // For what is wrong with another installation. `say` unless given.
  warn?: (line: string) => void
  // How long HTTPS may take to get its certificate.
  httpsWaitMs?: number
}

// True when everything answers. False when only HTTPS doesn't yet: the installation is up and a later run
// checks again. Anything else that goes wrong throws.
export async function newClient(options: Options, deps: Deps): Promise<boolean> {
  await checkHost(deps.docker)
  const root = checkRoot(options.root)
  if (options.dryRun) return install(options, root, deps)
  if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 })
  const done = takeTurn(root)
  try {
    return await install(options, root, deps)
  } finally {
    done()
  }
}

// `down` gets what to say of each other installation that is left without the proxy.
async function bringUp(options: Options, root: string, { docker: run, say, httpsWaitMs = 90_000 }: Deps, down: string[]): Promise<boolean> {
  const { slug } = options
  const layout = layoutOf(root, slug)
  const project = `popos-${slug}`
  if (existsSync(layout.restoring)) throw new Error(`A restore of ${slug} did not finish: ${layout.restoring}. Run npm run restore again, which first removes what that one made`)
  if (existsSync(layout.update)) {
    throw new Error(`An update of ${slug} did not finish. End it first, which goes back to the version from before if it has to: npm run update -- ${slug}${rootFlag(root)}`)
  }

  // Everything is read and checked before anything of the installation is written.
  const settings = readEnv(layout.settings)
  const proxySettings = readEnv(layout.proxySettings)
  const hostProxy = proxyAt(proxySettings)
  const { name: proxyName, httpPort, https, httpsPort, tunnel } = hostProxy
  if (proxyName === project) throw new Error(`The slug ${slug} is taken by the proxy. Choose another`)

  const givenDomain = options.domain ?? settings['POPOS_DOMAIN']
  const givenBrand = options.brand ?? settings['POPOS_BRAND_DIR']
  if (!givenDomain || !givenBrand) throw new UsageError('A new installation needs --domain and --brand')
  const domain = checkDomain(givenDomain)
  const brand = checkBrand(givenBrand, REPO)
  envPath(brand.dir)
  const mail = mailSaid(join(layout.dir, 'server.env'))
  const taken = domainTaken(layout.root, slug, domain)
  if (taken) throw new Error(`${domain} already belongs to installation ${taken}`)
  const asked: Tls = options.tls ?? (settings['POPOS_TLS'] === 'internal' ? 'internal' : 'public')
  // Behind a tunnel Cloudflare has the public certificate and the public port. What was asked is kept for the day it goes.
  const tls: Tls = tunnel ? 'internal' : asked
  const url = `https://${domain}${tunnel || https.port === 443 ? '' : `:${https.port}`}`

  const network = networkName(slug)
  const ours = new Set(VOLUMES.map((v) => volumeName(slug, v)))
  const found: Found = {
    identity: existsSync(layout.identity) ? readIdentity(layout.identity) : undefined,
    password: existsSync(layout.password),
    volumes: await volumesOf(run, slug),
    network: (await networksOn(run)).find((n) => n.name === network)?.installation,
    installed: settings['POPOS_INSTALLED'] === 'yes'
  }
  const refused = refusal(slug, layout, found)
  if (refused) throw new Error(refused)
  const proxyConf = lines(await run(['ps', '--all', '--filter', `label=com.docker.compose.project=${proxyName}`, '--format', '{{.Label "popos.conf"}}']))
  const otherConf = proxyConf.find((conf) => conf !== layout.proxyConf)
  if (otherConf !== undefined) throw new Error(`The proxy ${proxyName} on this host serves the installations of ${otherConf ? dirname(dirname(otherConf)) : 'something else'}, not of ${layout.root}. Use that --root`)

  // Servers from before each had a network of its own share the proxy's.
  // By label, since a container keeps a temporary name when Compose is stopped while it replaces it. Docker's own filter
  // by network also takes part of a name.
  const sharing = lines(await run(['ps', '--all', '--format', '{{.Names}}\t{{.Networks}}\t{{.Label "com.docker.compose.project"}}']))
    .map((l) => l.split('\t'))
    .filter(([, networks = '', owner]) => networks.split(',').includes(proxyName) && owner !== proxyName)
    .map(([name = '', , owner = '']) => ({ name, project: owner }))
  const server = `${project}-server-1`

  // An installation that ran keeps its image until told otherwise: another one may bring migrations.
  const { image, build } = await chooseImage(run, options.image, found.installed && !options.build ? settings['POPOS_IMAGE'] : undefined)

  say(`Installation ${slug} (${found.identity ? `${found.installed ? 'installed' : 'interrupted'}, id ${found.identity.id}` : 'new'})`)
  say(`  address     ${url}${settings['POPOS_URL'] && settings['POPOS_URL'] !== url ? `, was ${settings['POPOS_URL']}` : ''}`)
  say(`  brand       ${brand.name}, from ${brand.dir}`)
  say(`  email       ${mail}`)
  say(`  files       ${layout.dir}`)
  say(`  volumes     ${[...ours].map((v) => `${v}${found.volumes.has(v) ? ' (kept)' : ''}`).join(', ')}`)
  say(`  network     ${network}${found.network === undefined ? '' : ' (kept)'}, for its server and the proxy only${sharing.some((s) => s.project === project) ? `. It leaves ${proxyName}, which it shared` : ''}`)
  say(`  image       ${image}${build ? ' (built from this checkout)' : ''}${found.installed && settings['POPOS_IMAGE'] !== image ? `, was ${settings['POPOS_IMAGE']}` : ''}`)
  say(proxyLine(hostProxy, tls))
  if (existsSync(layout.report)) {
    say(readFileSync(layout.report, 'utf8').trim())
    say(`That is ${layout.report}. Delete it once everyone is back in`)
  }
  // One with no network and no site was never finished, and one that shares needs none yet.
  const without = (apart: { slug: string; why: string }[]): { name: string; todo: string }[] => apart
    .filter(({ slug: name }) => !sharing.some((s) => s.project === `popos-${name}`) && existsSync(layoutOf(root, name).site))
    .map(({ slug: name, why }) => ({ name, todo: `${why}: npm run new-client -- ${name}${rootFlag(root)}` }))
  if (options.dryRun) {
    // This one's network is made by the run, and so is a proxy that can't start again.
    const networks = await networksOn(run)
    const containers = await containersOf(run, proxyName, 'caddy')
    const { apart } = proxyPlan(root, networks, containers.filter((c) => !isStranded(c, networks)))
    down.push(...without(apart.filter((a) => a.slug !== slug)).map(({ name, todo }) => `The run would leave the site of ${name} down, because the proxy can't be on its network: ${todo}`))
    say('Everything checks out. Nothing was written or started (--dry-run).')
    return true
  }

  // The secrets first, whole, and only then the volumes they open.
  privateDir(layout.dir)
  writeOnce(layout.password, () => randomBytes(32).toString('hex'))
  writeOnce(layout.identity, () => identityText(newIdentity(slug)))
  const identity = readIdentity(layout.identity)
  const saveSettings = (values: Record<string, string>): void => writeFile(layout.settings, setEnv(existsSync(layout.settings) ? readFileSync(layout.settings, 'utf8') : SETTINGS_HEAD, values))
  saveSettings({
    // Filled in once and then the operator's.
    ...Object.fromEntries(Object.entries(usualSettings()).filter(([name]) => settings[name] === undefined)),
    POPOS_SLUG: slug, POPOS_DIR: layout.dir, POPOS_DOMAIN: domain, POPOS_URL: url, POPOS_TLS: asked,
    POPOS_BRAND_DIR: brand.dir, POPOS_BRAND_DIGEST: brand.digest, POPOS_IMAGE: image
  })
  for (const volume of ours) if (!found.volumes.has(volume)) await run(['volume', 'create', '--label', `${VOLUME_LABEL}=${identity.id}`, volume])
  if (found.network === undefined) await run(['network', 'create', '--label', `${VOLUME_LABEL}=${identity.id}`, network])
  say('Files, volumes and network ready')

  if (build) {
    say(`Building ${image}`)
    await buildImage(run, image)
  }

  // The proxy reads these as a user with no special rights over the operator's files. They hold no secret.
  if (!existsSync(layout.proxy)) mkdirSync(layout.proxy, { mode: 0o700 })
  for (const dir of [layout.proxyConf, dirname(layout.site)]) {
    if (!existsSync(dir)) mkdirSync(dir)
    chmodSync(dir, 0o755)
  }
  // Cloudflare's header is believed only once the ports are where the settings say, and never while they may still be open.
  const caddy = join(layout.proxyConf, 'Caddyfile')
  writeFile(caddy, caddyfile(false), 0o644)
  const proxyText = existsSync(layout.proxySettings) ? readFileSync(layout.proxySettings, 'utf8') : PROXY_HEAD
  writeFile(layout.proxySettings, setEnv(proxyText, { POPOS_PROXY: proxyName, POPOS_HTTP_PORT: httpPort, POPOS_HTTPS_PORT: httpsPort, POPOS_PROXY_CONF: layout.proxyConf }))
  const proxy = composeIn(run, 'proxy.yaml', layout.proxySettings)
  const client = composeIn(run, 'compose.yaml', layout.settings)
  // The proxy, running and on the network of every installation of this root. Compose knows only the proxy's own network,
  // and a container keeps the others until it is made again. So one that must be made again is connected before it
  // starts, and never serves without a site it had. One that is running is only connected to what it misses.
  await dropStranded(run, proxyName, 'caddy')
  await proxy(['create'])
  const { apart, steps } = proxyPlan(root, await networksOn(run), await containersOf(run, proxyName, 'caddy'))
  // Before the steps, so a step that fails still says which sites are down.
  down.push(...without(apart).map(({ name, todo }) => `The site of ${name} is down, because the proxy is not on its network: ${todo}`))
  for (const step of steps) {
    await run(step)
  }
  await proxy([...UP])
  writeFile(caddy, caddyfile(tunnel), 0o644)
  say('Proxy ready')

  const psql = (args: string[], input?: string): Promise<string> => client(['exec', '-T', 'database', 'psql', '-X', '-A', '-t', '-q', '-U', 'postgres', ...args], input)
  for (const service of ['database', 'server']) await dropStranded(run, project, service)
  await client([...UP, 'database'])
  await psql(['-d', 'postgres'], rolesSql(identity))
  say('Database ready')

  try {
    await client([...UP, 'server'])
  } catch (error) {
    throw new Error(`${(error as Error).message}\nThe server did not become healthy. See why with: docker logs --tail 50 ${server}`, { cause: error })
  }
  say('Server ready')
  const left = sharing.filter((s) => s.project !== project)
  if (left.length) say(`Still sharing the network ${proxyName}, where they reach each other: ${left.map((s) => s.name).join(', ')}. Run new-client for each`)

  writeFile(layout.site, siteText(slug, domain, tls, tunnel), 0o644)
  await proxy(['exec', '-T', 'caddy', 'caddy', 'reload', '--config', '/etc/caddy/Caddyfile'])
  saveSettings({ POPOS_INSTALLED: 'yes' })

  // How many people it has, removed ones too, and how many of them are its active owner.
  const [everyone, owners] = (await psql(['-d', DATABASE, '-c', "SELECT count(*), count(*) FILTER (WHERE role = 'owner' AND removed_at IS NULL) FROM people"])).split('|')
  const command = `docker exec ${project}-server-1 node out/main/server.js`
  if (owners === '1') say('Owner already active')
  else if (everyone !== '0') {
    say('It has people but no active owner, and the first owner is only for an installation with nobody. Nothing was changed')
  } else if (options.owner) {
    // An activation cut short leaves a key that opens nothing, and the server won't write over it.
    const aside = `/state/owner.key.unused-${Date.now()}`
    if (await client(['exec', '-T', 'server', 'sh', '-c', `if [ -e /state/owner.key ]; then mv /state/owner.key ${aside} && echo moved; fi`])) say(`An activation was cut short before. Its key opens nothing and is now ${aside}`)
    await client(['exec', '-T', 'server', 'node', 'out/main/server.js', 'owner', options.owner])
    say(`Owner activated: ${options.owner}. Save their key in a password manager, then delete the file:`)
    say(`  docker exec ${project}-server-1 cat /state/owner.key`)
    say(`  docker exec ${project}-server-1 rm /state/owner.key`)
  } else {
    say('Nobody is in it yet. Activate the owner once:')
    say(`  ${command} owner "Their Name"`)
  }
  if (owners === '1' || everyone === '0') {
    say('A one-time link that signs a browser in as the owner, for the owner only:')
    say(`  ${command} pair`)
  }

  const deadline = Date.now() + httpsWaitMs
  for (;;) {
    const ca = tls === 'internal' ? await proxy(['exec', '-T', 'caddy', 'cat', '/data/caddy/pki/authorities/local/root.crt']).catch(() => undefined) : undefined
    const problem = await askHttps({ ...https, domain, name: brand.name, ca })
    if (!problem) {
      if (tunnel) {
        say(`The proxy answers for ${domain} on this host with the brand ${brand.name}. ${url} was not tried`)
        say(published(domain, httpsPort))
      } else {
        say(`${url} answers over HTTPS with the brand ${brand.name}`)
      }
      return true
    }
    if (Date.now() >= deadline) {
      say(`The installation is up, but ${tunnel ? `the proxy on ${httpsPort}` : url} does not answer over HTTPS yet: ${problem}`)
      if (tls === 'public') say(`Let's Encrypt needs ${domain} to point at this host and ports 80 and 443 open to the internet. Then run this command again`)
      return false
    }
    await new Promise((done) => setTimeout(done, 1_000))
  }
}

// The same for a command that already holds the root's turn.
export async function install(options: Options, root: string, deps: Deps): Promise<boolean> {
  const down: string[] = []
  try {
    return await bringUp(options, root, deps, down)
  } finally {
    // Last, where it is seen, also when the run fails.
    for (const line of down) {
      ;(deps.warn ?? deps.say)(line)
    }
  }
}

export const SETTINGS_HEAD = `# The settings of this installation, read by deploy/compose.yaml. No secrets here.
# Change the limits, the language or the time zone and run ops/new-client.ts again. It rewrites the rest.
`
const PROXY_HEAD = `# The HTTPS proxy shared by the installations of this host, read by deploy/proxy.yaml.
# Change the ports before the first run, or change them here and run ops/new-client.ts for each installation.
`

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) console.log(USAGE)
    else if (!(await newClient(parseOptions(process.argv.slice(2)), { docker, say: console.log }))) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    if (error instanceof UsageError) console.error(`\n${USAGE}`)
    process.exitCode = error instanceof UsageError ? 2 : 1
  }
}
