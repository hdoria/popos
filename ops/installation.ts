// What an installation made by ops/new-client.ts is: its names, the files in its directory and when to refuse.
// Nothing here talks to Docker. docs/new-client.md says what each file is for.
import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { uptime } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { INSTALLATION_ID } from '../src/core/postgres/revocations'
import { loadServerBrand } from '../src/server/brand'

export const VOLUMES = ['database', 'state', 'revocations'] as const
export const VOLUME_LABEL = 'popos.installation'
export const DATABASE = 'popos'
export const MIGRATION_ROLE = 'popos_migrator'
export const APP_ROLE = 'popos_app'
export type Tls = 'public' | 'internal'
export type Env = Record<string, string>

// Lowercase, as Compose wants its project names. It names the containers, the volumes and the directory for good.
export const isSlug = (name: string): boolean => /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(name) && name.length <= 32

export function checkSlug(slug: string): string {
  if (!isSlug(slug)) throw new Error(`The slug "${slug}" must have up to 32 lowercase letters, digits and single hyphens, starting with a letter, such as acme or acme-labs`)
  return slug
}

// A plain public host name. It is written into the proxy's configuration, so nothing else may pass.
export function checkDomain(value: string): string {
  const domain = value.toLowerCase()
  const labels = domain.split('.')
  const label = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/
  if (domain.length > 253 || labels.length < 2 || !labels.every((l) => label.test(l)) || !/^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/.test(labels.at(-1)!)) {
    throw new Error(`The domain "${value}" must be a host name such as chat.acme.com, with no https://, port or path. Write one with accents in its xn-- form`)
  }
  return domain
}

export interface CheckedBrand {
  dir: string
  name: string
  digest: string
}

// The folder and everything in it, never through a link (the server takes none).
function filesOf(dir: string): string[] {
  return [dir, ...readdirSync(dir, { withFileTypes: true }).filter((e) => !e.isSymbolicLink()).flatMap((e) => (e.isDirectory() ? filesOf(join(dir, e.name)) : [join(dir, e.name)]))]
}

// The brand as the server will read it, checked by the server's own loader. The server runs as a user of its
// own in the container, so each file must be readable by anyone too. All of it is public (docs/branding.md).
export function checkBrand(path: string, repo: string): CheckedBrand {
  const brand = loadServerBrand({ brandDir: resolve(path), pageDir: join(repo, 'src', 'renderer', 'public') })
  const dir = realpathSync(path)
  const closed = filesOf(dir).filter((file) => {
    const stat = lstatSync(file)
    const needed = stat.isDirectory() ? 0o005 : 0o004
    return (stat.mode & needed) !== needed
  })
  if (closed.length) throw new Error(`The server's user cannot read ${closed.join(', ')}. Everything in a brand is public: run chmod -R a+rX on the brand folder`)
  const digest = createHash('sha256').update(JSON.stringify([brand.public, [...brand.legal].map(([doc, body]) => [doc, body.toString('base64')])])).digest('hex').slice(0, 16)
  return { dir, name: brand.public.name, digest }
}

export interface Layout {
  root: string
  dir: string
  restoring: string // what ops/restore.ts makes, until it is whole and takes the name `dir`
  identity: string // installation.env: the id and both database URLs. Written once
  password: string // postgres-password: the PostgreSQL superuser's. Written once
  settings: string // settings.env: what Compose fills deploy/compose.yaml with
  report: string // restore-report.txt: what ops/restore.ts took away again, until the operator deletes it
  // update.json: how far ops/update.ts got, only while it moves the installation to another version.
  update: string
  // update-failed.log: what the last version that didn't work said.
  updateLog: string
  proxy: string
  proxySettings: string
  proxyConf: string
  site: string
}

export function layoutOf(root: string, slug: string): Layout {
  const dir = join(root, slug)
  // A slug has no underscore, so no installation can take this directory.
  const proxy = join(root, '_proxy')
  const proxyConf = join(proxy, 'conf')
  return {
    root, dir, restoring: join(root, `_restoring-${slug}`), identity: join(dir, 'installation.env'), password: join(dir, 'postgres-password'), settings: join(dir, 'settings.env'), report: join(dir, 'restore-report.txt'),
    update: join(dir, 'update.json'), updateLog: join(dir, 'update-failed.log'),
    proxy, proxySettings: join(proxy, 'settings.env'), proxyConf, site: join(proxyConf, 'sites', `${slug}.caddy`)
  }
}

function realPath(path: string): string {
  if (existsSync(path)) return realpathSync(path)
  const parent = dirname(path)
  return parent === path ? path : join(realPath(parent), basename(path))
}

// Where every installation of this host keeps its files. Never in a Git checkout: they are keys and passwords.
export function checkRoot(path: string): string {
  const root = realPath(resolve(path))
  for (let dir = root; ; dir = dirname(dir)) {
    if (existsSync(join(dir, '.git'))) throw new Error(`${root} is inside the Git checkout ${dir}. Installations hold keys and passwords: use a --root outside Git`)
    if (dir === dirname(dir)) break
  }
  return envPath(root)
}

// The settings files quote their values with '.
export function envPath(path: string): string {
  if (/['\r\n]/.test(path)) throw new Error(`The path ${JSON.stringify(path)} cannot have quotes or line breaks`)
  return path
}

// Compose reads these files too, and more ways of writing a line than this does: `export NAME=…`, `NAME: …`, a name
// alone, `$` in a value, a comment after it, a value over several lines, a name twice. What Compose would obey and this
// would not see is refused, so both always read the same.
const VALUE = /^(?:'([^'\\]*)'|"([^"\\$]*)"|([^\s'"\\$#`]*))[ \t]*$/
export function parseEnv(text: string, from = 'The settings'): Env {
  const env = new Map<string, string>()
  for (const [i, line] of text.split(/\r?\n/).entries()) {
    if (/^[ \t]*(?:#.*)?$/.test(line)) continue
    const [, name, rest] = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line) ?? []
    const value = rest === undefined ? null : VALUE.exec(rest)
    // Never what the line says: it could be a secret.
    if (!name || !value) throw new Error(`${from}: line ${i + 1} is not NAME=value, with nothing before the name or after the value. Put a value with spaces between single quotes`)
    if (env.has(name)) throw new Error(`${from}: ${name} is there twice, on line ${i + 1} again. Keep one`)
    env.set(name, value[1] ?? value[2] ?? value[3] ?? '')
  }
  return Object.fromEntries(env)
}

// `values` set in an env file's text. The operator's own lines and comments stay as they are.
export function setEnv(text: string, values: Env): string {
  parseEnv(text)
  for (const [name, value] of Object.entries(values)) if (/['\\\r\n]/.test(value)) throw new Error(`${name} cannot have quotes, backslashes or line breaks`)
  const left = new Map(Object.entries(values))
  const lines = text.split(/\r?\n/).map((line) => {
    const name = /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1]
    const value = name === undefined ? undefined : left.get(name)
    if (value === undefined) return line
    left.delete(name!)
    return `${name}='${value}'`
  })
  while (lines.at(-1) === '') lines.pop()
  return [...lines, ...[...left].map(([name, value]) => `${name}='${value}'`), ''].join('\n')
}

export function readEnv(path: string): Env {
  return existsSync(path) ? parseEnv(readFileSync(path, 'utf8'), path) : {}
}

// What the operator may change by hand in settings.env, as it starts, and what each may be.
const EDITABLE: Record<string, { usual: string; is: RegExp }> = {
  POPOS_SERVER_CPUS: { usual: '1', is: /^\d{1,3}(?:\.\d{1,3})?$/ },
  POPOS_SERVER_MEMORY: { usual: '1g', is: /^\d{1,12}(?:[kmgt]i?)?b?$/i },
  POPOS_DATABASE_CPUS: { usual: '1', is: /^\d{1,3}(?:\.\d{1,3})?$/ },
  POPOS_DATABASE_MEMORY: { usual: '1g', is: /^\d{1,12}(?:[kmgt]i?)?b?$/i },
  POPOS_LOCALE: { usual: 'pt', is: /^[a-z]{2}(?:[-_][A-Z]{2})?$/ },
  POPOS_TZ: { usual: 'UTC', is: /^[A-Za-z][\w+-]*(?:\/[A-Za-z][\w+-]*){0,2}$/ }
}
export const usualSettings = (): Env => Object.fromEntries(Object.entries(EDITABLE).map(([name, { usual }]) => [name, usual]))

// The operator's settings out of a copy, which anyone who can write to the storage may have made: only these, only as
// they may be, and never the copy's own text.
export function settingsFromCopy(settings: Env): { values: Env; wrong: string[] } {
  const values = usualSettings()
  const wrong: string[] = []
  for (const [name, { is }] of Object.entries(EDITABLE)) {
    const value = settings[name]
    if (value === undefined) continue
    if (is.test(value)) values[name] = value
    else wrong.push(name)
  }
  return { values, wrong }
}

// The server's own settings an operator puts in server.env (docs/new-client.md). Any other name there could load code
// into the server or send what it holds elsewhere, so a copy's is named for the operator to add again.
const SERVER_ENV: Record<string, RegExp> = { TUCANO_OPENAI_API_KEY: /^[\w.-]{1,500}$/, TUCANO_OPENAI_MODEL: /^[\w.:/-]{1,100}$/ }
export function serverEnvFromCopy(text: string): { text: string; left: string[] } {
  const kept = new Map<string, string>()
  const left = new Set<string>()
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*(?:#.*)?$/.test(line)) continue
    const name = /^\s*(?:export\s+)?([A-Za-z_]\w{0,80})\s*(?:[=:]|$)/.exec(line)?.[1]
    let value: string | undefined
    try {
      value = name && parseEnv(line)[name]
    } catch {}
    if (name && value !== undefined && Object.hasOwn(SERVER_ENV, name) && SERVER_ENV[name]!.test(value)) kept.set(name, value)
    else left.add(name ?? 'a line that names no setting')
  }
  return { text: [...kept].map(([name, value]) => `${name}='${value}'\n`).join(''), left: [...left] }
}

export interface Identity {
  id: string
  appPassword: string
  migrationPassword: string
}

const databaseUrl = (role: string, password: string): string => `postgres://${role}:${password}@database:5432/${DATABASE}`

export function newIdentity(slug: string): Identity {
  const secret = (): string => randomBytes(32).toString('hex')
  return { id: `${slug}-${randomBytes(6).toString('hex')}`, appPassword: secret(), migrationPassword: secret() }
}

export function identityText(identity: Identity): string {
  return [
    '# Who this installation is, and its database credentials. Made once by ops/new-client.ts and never replaced.',
    '# Keep a copy with the backups. Without this file the installation cannot be run again.',
    `TUCANO_INSTALLATION_ID=${identity.id}`,
    `TUCANO_DATABASE_URL=${databaseUrl(APP_ROLE, identity.appPassword)}`,
    `TUCANO_DATABASE_MIGRATION_URL=${databaseUrl(MIGRATION_ROLE, identity.migrationPassword)}`,
    ''
  ].join('\n')
}

// Never says what the file holds, only that it isn't what was written.
export const readIdentity = (path: string): Identity => identityIn(readEnv(path), path)

export function identityIn(env: Env, path: string): Identity {
  const id = env['TUCANO_INSTALLATION_ID'] ?? ''
  const password = (name: string, role: string): string | undefined => {
    const found = URL.parse(env[name] ?? '')?.password ?? ''
    return /^[0-9a-f]{64}$/.test(found) && env[name] === databaseUrl(role, found) ? found : undefined
  }
  const appPassword = password('TUCANO_DATABASE_URL', APP_ROLE)
  const migrationPassword = password('TUCANO_DATABASE_MIGRATION_URL', MIGRATION_ROLE)
  if (!INSTALLATION_ID.test(id) || !appPassword || !migrationPassword) throw new Error(`${path} is damaged or was edited. Put back the copy kept with the backups`)
  return { id, appPassword, migrationPassword }
}

export interface Found {
  // The files written once: which of them are there.
  identity: Identity | undefined
  password: boolean
  // This slug's volumes on the Docker host, by name, with the installation each was made for.
  volumes: ReadonlyMap<string, string>
  // The installation that the network between this slug's server and the proxy was made for, when there is one.
  network: string | undefined
  // A run got to the end once.
  installed: boolean
}

// Why going on would put new secrets or a blank volume where data was, or undefined when it wouldn't.
export function refusal(slug: string, layout: Layout, found: Found): string | undefined {
  const missing = [...(found.identity ? [] : [layout.identity]), ...(found.password ? [] : [layout.password])]
  const has = VOLUMES.map((v) => volumeName(slug, v)).filter((v) => found.volumes.has(v))
  if (missing.length && (has.length || found.installed)) {
    return `Installation ${slug} already has data${has.length ? ` (volumes ${has.join(', ')})` : ''}, but ${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing. New secrets would not open it, so none were made. Put the file back from the backup, or use the --root the installation was made with`
  }
  const other = has.find((v) => found.volumes.get(v) !== found.identity?.id)
  if (other) return `The volume ${other} was not made for installation ${found.identity?.id}. Nothing was changed`
  const network = otherNetwork(slug, found.network, found.identity?.id)
  if (network) return `${network}. Nothing was changed`
  const gone = VOLUMES.map((v) => volumeName(slug, v)).filter((v) => !found.volumes.has(v))
  if (found.installed && gone.length) return `Installation ${slug} was running before, and now ${gone.join(', ')} ${gone.length > 1 ? 'are' : 'is'} missing. Restore from the backup: a blank volume would hide the loss`
  return undefined
}

// A name that no installation and no Compose project of one can have: a slug has no underscore.
export const networkName = (slug: string): string => `popos-${slug}_proxy`

export function otherNetwork(slug: string, madeFor: string | undefined, id: string | undefined): string | undefined {
  if (madeFor === undefined || madeFor === id) return undefined
  return `The network ${networkName(slug)} was not made for ${id ? `installation ${id}` : `this installation, which is new`}. If it is left from one you removed, finish that first (docs/new-client.md, "Remove one")`
}

// The slugs with an installation in this root. The proxy of the root serves all of them.
export const slugsIn = (root: string): string[] => (existsSync(root) ? readdirSync(root) : []).filter((name) => /^[a-z]/.test(name) && existsSync(layoutOf(root, name).settings))

export const volumeName = (slug: string, volume: (typeof VOLUMES)[number]): string => `popos-${slug}-${volume}`

export function privateDir(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isDirectory()) throw new Error(`${path} is a link or not a directory`)
  if (!stat) mkdirSync(path, { recursive: true, mode: 0o700 })
  chmodSync(path, 0o700)
}

// Whole or not at all: a run cut short never leaves half a file under its name. Beside it, only one that was killed does.
function writeBeside(path: string, text: string, mode: number): string {
  const temp = join(dirname(path), `.${basename(path)}.${randomBytes(6).toString('hex')}`)
  const fd = openSync(temp, 'wx', mode)
  try {
    try {
      writeFileSync(fd, text)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    chmodSync(temp, mode)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  return temp
}

// What a killed run left of `path`, for who has the turn (takeTurn): nobody else is writing it.
export function dropHalf(path: string): void {
  const prefix = `.${basename(path)}.`
  for (const name of readdirSync(dirname(path))) {
    if (name.startsWith(prefix) && /^[0-9a-f]{12}$/u.test(name.slice(prefix.length))) {
      rmSync(join(dirname(path), name), { force: true })
    }
  }
}

export function writeFile(path: string, text: string, mode = 0o600): void {
  if (existsSync(path) && readFileSync(path, 'utf8') === text && (statSync(path).mode & 0o777) === mode) return
  const temp = writeBeside(path, text, mode)
  try {
    renameSync(temp, path)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
}

// A file already there stays, even one another run wrote a moment ago: a link never replaces.
export function writeOnce(path: string, text: () => string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new Error(`${path} is a link or not a file`)
  if (!stat) {
    const temp = writeBeside(path, text(), 0o600)
    try {
      linkSync(temp, path)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    } finally {
      rmSync(temp)
    }
  }
  chmodSync(path, 0o600)
}

// The installation of this root that `domain` belongs to, if another one's. A run cut short while changing a domain
// leaves the new one in the settings and the old one in the proxy's site, so both count.
export function domainTaken(root: string, slug: string, domain: string): string | undefined {
  if (!existsSync(root)) return undefined
  const served = (name: string): boolean => {
    const { site } = layoutOf(root, name)
    return existsSync(site) && readFileSync(site, 'utf8').startsWith(`${domain} {`)
  }
  return readdirSync(root).find((name) => name !== slug && name !== `_restoring-${slug}` && (readEnv(join(root, name, 'settings.env'))['POPOS_DOMAIN'] === domain || served(name)))
}

export const running = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

// One run at a time per root, since they share the proxy and its domains. Each run leaves a file with its process id
// before it looks for others, so of two that start together at least one sees the other. A killed run's file is
// dropped by the next, and so is one from before this machine last started, whatever has its process id now. Returns what ends the turn.
export function takeTurn(root: string): () => void {
  const prefix = '.running-'
  const mine = `${prefix}${process.pid}-${randomBytes(4).toString('hex')}`
  const done = (): void => rmSync(join(root, mine), { force: true })
  closeSync(openSync(join(root, mine), 'wx', 0o600))
  try {
    for (const name of readdirSync(root)) {
      if (!name.startsWith(prefix) || name === mine) continue
      const pid = parseInt(name.slice(prefix.length), 10)
      const at = statSync(join(root, name), { throwIfNoEntry: false })?.mtimeMs
      if (at === undefined) continue
      if (running(pid) && at > Date.now() - uptime() * 1000) throw new Error(`Another command is working on ${root} (process ${pid}). Wait for it and run this again. If that process is something else, delete ${join(root, name)}`)
      rmSync(join(root, name), { force: true })
    }
  } catch (error) {
    done()
    throw error
  }
  return done
}

// Two roles and their database, on any state a run cut short left. The server migrates as the first, which owns
// the database, and works as the second, which reads and writes rows and can't change the schema or meta. What
// the migrations create later is granted by default privileges, so the server can start on an empty database.
// PostgreSQL logs a statement that fails, password included, unless told not to.
export function rolesSql(identity: Identity): string {
  const role = (name: string, password: string): string => `
SELECT 'CREATE ROLE ${name}' WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${name}') \\gexec
ALTER ROLE ${name} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD '${password}';`
  return `\\set ON_ERROR_STOP on
\\set VERBOSITY terse
SET log_min_error_statement = panic;
SET client_min_messages = warning;
${role(MIGRATION_ROLE, identity.migrationPassword)}
${role(APP_ROLE, identity.appPassword)}
SELECT 'CREATE DATABASE ${DATABASE} OWNER ${MIGRATION_ROLE} TEMPLATE template0 ENCODING ''UTF8''' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = '${DATABASE}') \\gexec
REVOKE ALL ON DATABASE ${DATABASE} FROM PUBLIC;
GRANT CONNECT ON DATABASE ${DATABASE} TO ${APP_ROLE};
\\connect ${DATABASE}
SET client_min_messages = warning;
CREATE SCHEMA IF NOT EXISTS meta AUTHORIZATION ${MIGRATION_ROLE};
GRANT USAGE ON SCHEMA public, meta TO ${APP_ROLE};
ALTER DEFAULT PRIVILEGES FOR ROLE ${MIGRATION_ROLE} IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO ${APP_ROLE};
ALTER DEFAULT PRIVILEGES FOR ROLE ${MIGRATION_ROLE} IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO ${APP_ROLE};
ALTER DEFAULT PRIVILEGES FOR ROLE ${MIGRATION_ROLE} IN SCHEMA meta GRANT SELECT ON TABLES TO ${APP_ROLE};
`
}

// No access log. The error log names the address asked for and the page it was asked from, and pairing and invite links
// carry their codes there.
//
// Who the visitor is gets decided here, for every site at once: the next run after a change of the tunnel settles it for
// the installations that nobody ran again too. Behind the tunnel every request comes from this host, and Cloudflare says
// who asked in a header of its own.
export const caddyfile = (tunnel: boolean): string => `# Written by ops/new-client.ts. Each installation has its own file in sites/.
{
	skip_install_trust
${tunnel ? '\tservers {\n\t\ttrusted_proxies static private_ranges\n\t\tclient_ip_headers Cf-Connecting-Ip\n\t}\n' : ''}	log default {
		output stderr
		format filter {
			request>uri regexp \\?.* ?hidden
			request>headers>Referer delete
		}
	}
}
import sites/*.caddy
`

// Behind the tunnel a visitor on plain HTTP also arrives here over HTTPS, and Cloudflare says so.
export function siteText(slug: string, domain: string, tls: Tls, tunnel = false): string {
  const toHttps = tunnel ? `\t@plain header X-Forwarded-Proto http\n\tredir @plain https://${domain}{uri} 308\n` : ''
  return `${domain} {
${tls === 'internal' ? '\ttls internal\n' : ''}${toHttps}	respond /readyz 404
	reverse_proxy popos-${slug}:7337 {
		flush_interval -1
		header_up X-Forwarded-For {client_ip}
	}
}
`
}

const CLOSED = {
  en: ['Updating', 'Back in a few minutes. This page tries again by itself.'],
  pt: ['Em atualização', 'Volta em alguns minutos. Esta página tenta de novo sozinha.'],
  tr: ['Güncelleniyor', 'Birkaç dakika içinde geri dönecek. Bu sayfa kendiliğinden yeniden dener.']
} as const

// What everyone gets while another version is tried (ops/update.ts). Nothing passes on to the server.
export function closedText(domain: string, tls: Tls, locale: string): string {
  const language = (['pt', 'tr'] as const).find((name) => locale.startsWith(name)) ?? 'en'
  const [title, text] = CLOSED[language]
  return `${domain} {
${tls === 'internal' ? '\ttls internal\n' : ''}	header {
		Cache-Control no-store
		Content-Type "text/html; charset=utf-8"
		Retry-After 30
	}
	respond \`<!doctype html><html lang="${language}"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta http-equiv="refresh" content="15"><title>${title}</title><body style="font-family:system-ui;margin:20vh auto;max-width:28rem;padding:1rem;text-align:center"><h1>${title}</h1><p>${text}</p>\` 503
}
`
}

// Whether Cloudflare's tunnel, running on this host, is the only way in. The ports have to stay on this host: anyone
// who reached them could write Cloudflare's header and pass for another visitor.
export function checkTunnel(value: string | undefined, ports: string[]): boolean {
  if (value === undefined || value === '') {
    return false
  }
  if (value !== 'cloudflare') {
    throw new Error(`POPOS_TUNNEL is cloudflare or nothing, not "${value}"`)
  }
  if (!ports.every((port) => port.startsWith('127.0.0.1:'))) {
    throw new Error('With POPOS_TUNNEL, POPOS_HTTP_PORT and POPOS_HTTPS_PORT must be on 127.0.0.1, such as 127.0.0.1:8443')
  }
  return true
}

// "443", or "127.0.0.1:8443" to publish on one address only.
export function parsePort(value: string, name: string): { host: string; port: number } {
  const match = /^(?:(\d{1,3}(?:\.\d{1,3}){3}):)?(\d{1,5})$/.exec(value)
  const port = Number(match?.[2])
  if (!match || port < 1 || port > 65535) throw new Error(`${name} must be a port such as 443 or 127.0.0.1:8443, not "${value}"`)
  const host = match[1]
  return { host: !host || host === '0.0.0.0' ? '127.0.0.1' : host, port }
}

// The host's proxy: its name, where it listens and whether it is behind a tunnel, from its settings.env. Checked before anything is made.
export function proxyAt(settings: Env): { name: string; httpPort: string; https: { host: string; port: number }; httpsPort: string; tunnel: boolean } {
  const httpPort = settings.POPOS_HTTP_PORT ?? '80'
  const httpsPort = settings.POPOS_HTTPS_PORT ?? '443'
  parsePort(httpPort, 'POPOS_HTTP_PORT')
  const https = parsePort(httpsPort, 'POPOS_HTTPS_PORT')
  return { name: settings.POPOS_PROXY ?? 'popos-proxy', httpPort, https, httpsPort, tunnel: checkTunnel(settings.POPOS_TUNNEL, [httpPort, httpsPort]) }
}

// How the proxy will serve an installation, as a command says it before it does anything.
export function proxyLine({ name, httpPort, httpsPort, tunnel }: ReturnType<typeof proxyAt>, tls: Tls): string {
  const certificates = tunnel || tls === 'internal' ? 'certificates of its own authority' : "certificates from Let's Encrypt"
  return `  proxy       ${name} on ports ${httpPort} and ${httpsPort}, ${tunnel ? "behind Cloudflare's tunnel, " : ''}${certificates}`
}

// What the operator sets in Cloudflare, by the names its panel uses.
export const published = (domain: string, httpsPort: string): string =>
  `In the tunnel, publish ${domain} with service https://${httpsPort}, Origin Server Name ${domain}, and TLS certificate verification disabled`
