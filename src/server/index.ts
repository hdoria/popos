// Tucano as a server: the installation's data in a PostgreSQL database of its own (postgres-mode.ts), and the
// app's own screens in a browser. A person's key is the only way in, the owner's included: the server asks the
// database who a key opens (answerServer) on every request. The app's page talks to the chat through
// postgres-chat.ts, with /events, /rpc and /viewing. There is no SQLite here, no server token, and no core:
// what still needs the desktop's core answers 503.
//
//   node out/main/server.js                  (TUCANO_DATABASE_URL, TUCANO_INSTALLATION_ID, TUCANO_DATA, TUCANO_HOST, TUCANO_PORT, TUCANO_URL, TUCANO_TRUST_PROXY, TUCANO_PROXY_ELSEWHERE, TUCANO_REVOCATIONS)
//   node out/main/server.js owner <name>     the first owner of an empty installation, their key in owner.key
//   node out/main/server.js pair [minutes] [person]   a one-time link for the owner, or for another person by name or id
//   node out/main/server.js reconcile        takes back what a restored copy must not give (reconcile.ts)
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import { homedir } from 'node:os'
import { extname, join, normalize, sep } from 'node:path'
import { BASE_HEADERS, decodedPath, Doors, doorOf, PAGE_HEADERS, PERSON_KEY, sameOrigin, signIn, visitorAddress } from './guard'
import { openSite } from './open-site'
import { askedMinutes, MAX_CODE_MINUTES, PairCodes } from './pair-codes'
import { cookieFor, htmlPage, pairLinkPage, pairPost, type PairDoor } from './pair-http'
import { changeFolderKey, folderSecret } from './folder-key'
import type { FolderKeys } from './folder-key'
import { heldKey } from './key-cookie'
import { renewKey } from '../core/postgres/device-keys'
import { endCalls } from '../core/postgres/call-store'
import { deviceIdOf, PostgresDevices } from '../core/postgres/devices'
import { activateOwner, claimRevocations, personHere, revocationsDir, serverDatabase, startPostgres } from './postgres-mode'
import { holdInstanceLock } from './instance-lock'
import { reconcileRestored, type ReconcileInput } from './reconcile'
import { PostgresChatPages } from './postgres-chat'
import { PostgresWhatsApp } from './postgres-whatsapp'
import { whatsappConfig } from './whatsapp-config'
import { mailConfig } from './mail-config'
import { answerVoice, isBridgePath } from './voice-bridge'
import { voiceConfig } from './voice-config'
import { startCalls } from './calls'
import type { Calls } from './calls'
import { startEmails } from './emails'
import type { Emails } from './emails'
import { COMPANY_CALLBACK, companySignIn, isCompanyPath } from './company-sign-in-http'
import type { CompanyVisit, Here } from './company-sign-in-http'
import { serveCompanySignIn } from './postgres-company-sign-in'
import { serveMyEmail } from './postgres-my-email'
import { forgettingPage } from './forget-texts'
import { signInDoorPage, signInHello, signInPost } from './sign-in-http'
import type { SignInDoor, Visit } from './sign-in-http'
import { serveChannels } from './postgres-channels'
import { servePeople } from './postgres-people'
import { servePush, startPush } from './postgres-push'
import { servePushWorker } from './push-worker'
import { SIGN_OUT } from '../shared/sign-out'
import { keyEndedBefore, SignOut } from './sign-out'
import { serveWiki } from './postgres-wiki'
import { serveWikiMessages } from './postgres-wiki-messages'
import { serveWikiSources } from './postgres-wiki-sources'
import { serveWikiReview } from './postgres-wiki-review'
import { serveWikiChanges } from './postgres-wiki-changes'
import { serveTeamHistory } from './postgres-team-history'
import { serveKnowledge } from './postgres-knowledge'
import { serveMessageReactions } from './postgres-message-reactions'
import { serveMessageEdits } from './postgres-message-edits'
import { serveTasks } from './postgres-tasks'
import { serveTeamBoards } from './postgres-team-board'
import { serveTyping } from './postgres-typing'
import { loadMigrations } from '../core/postgres/migrations'
import { PostgresPeople } from '../core/postgres/people'
import { PostgresCompanySignIn } from '../core/postgres/company-sign-in'
import { OidcProviders, PROVIDER_MAX_BYTES } from '../core/oidc/provider'
import { answerServer } from '../core/postgres/server-messages'
import { openAccounts } from '../core/postgres/ai-accounts'
import { PostgresAiConnections } from '../core/postgres/ai-connections'
import { PlanAccounts, processLimits } from '../core/engines/plan-accounts'
import { claudeProgram } from '../core/engines/claude-program'
import { codexProgram } from '../core/engines/codex-program'
import { grokProgram } from '../core/engines/grok-program'
import { published } from '../core/engines/releases'
import { ownAgain } from './own-again'
import { landlock } from '../core/engines/confined'
import { aiKeys } from '../core/postgres/ai-keys'
import { serveAi } from './postgres-ai'
import { PostgresConnectors } from '../core/postgres/connectors'
import { sealer } from '../core/postgres/sealing'
import { PostgresWebSearch } from '../core/postgres/web-search'
import { INTERNAL_ENV, internalOrigins, remoteFetch } from '../core/remote-mcp/reach'
import { nobodyHere, serveConnectors, signedInAtService } from './postgres-connectors'
import { serveWebSearch } from './postgres-web-search'
import { CONNECTOR_CALLBACK, signInReturnLink } from '../shared/sign-in-return'
import { PostgresComputers } from '../core/postgres/computers'
import { Runners } from '../core/runners/runners.ts'
import { serveComputers } from './postgres-computers'
import { EarlyAnswers } from './early-answer'
import { LastRequests } from './last-requests'
import { formText } from './too-large'
import { answerRunner, isRunnerPath } from './runner-door.ts'
import { basePath } from '../shared/base-path'
import { inviteLink, type PairingLink, pairingLinks } from '../shared/servers'
import { ACCESS_SHIM, INSECURE_CONTEXT_SHIM, RELOAD_SHIM } from './web-shim'
import { appFile, versionOf } from './app-files'
import { BOOT_SLOW_MS, bootScreen } from '../shared/boot-screen'
import { invitePage, joinFields, joinRequest, noAccessPage, roleLine, signinOf, unauthorizedText } from './people'
import { brandAt, brandIndex, loadServerBrand, productAt, serveBrand } from './brand'
import type { InviteInfo, Person } from '../shared/types'
import { inLang, isLang, L, lang, langOf, setLang, setProductName, type Lang } from '../shared/lang'

function refuseToStart(error: unknown): never {
  console.error(`Tucano server cannot start: ${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}

// Everything the server is told by its settings is checked before it writes anything or listens: a setting
// missing or wrong stops it here, with no data directory, key or registry made.
const database = (() => {
  try {
    return serverDatabase(process.env)
  } catch (error) {
    return refuseToStart(error)
  }
})()
// The server names the first channel itself, both on activation and on upgrade.
setLang(langOf(process.env['TUCANO_LOCALE']))
// `link` signed a browser in with the SQLite server's token, which this server has none of.
if (process.argv[2] === 'link') refuseToStart(new Error('`link` signed a browser in with a server token, and this server has none: the owner is a person with a key of their own. Activate them with `server.js owner <name>` once, then sign a browser in with `server.js pair`'))
if (process.argv[2] === 'email' || process.env['TUCANO_ACCOUNT'] === 'on') {
  refuseToStart(new Error('Hosted Tucano account sign-in is unavailable on PostgreSQL. Use `server.js pair` to sign in.'))
}
const dataDir = process.env['TUCANO_DATA'] || join(homedir(), '.tucano-server')
const host = process.env['TUCANO_HOST'] || '127.0.0.1'
const port = Number(process.env['TUCANO_PORT'] || 7337)
if (!Number.isInteger(port) || port < 0 || port > 65535) refuseToStart(new Error(`TUCANO_PORT must be a port number from 0 to 65535, not ${process.env['TUCANO_PORT']}`))
const page = join(import.meta.dirname, '..', 'renderer')
// The brand this server shows (src/server/brand.ts, docs/branding.md): the product's, or BRAND_DIR's over it.
// A brand with problems stops the server, which says what they are.
const brand = (() => {
  try {
    return brandAt(loadServerBrand({ brandDir: process.env['BRAND_DIR'], product: productAt(join(import.meta.dirname, '..', '..')), pageDir: page }), basePath(process.env.TUCANO_URL))
  } catch (error) {
    return refuseToStart(error)
  }
})()
const product = brand.public.name
// The messages this process says name the brand (L()'s `product`).
setProductName(product)
// This build's version: what a browser's Settings shows (the package.json next to the build).
const version = (() => {
  try {
    return String((JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8')) as { version?: string }).version ?? '')
  } catch {
    return ''
  }
})()
// The schema this build brings (db/migrations beside the build): one missing or damaged stops the server.
const migrations = (() => {
  try {
    return loadMigrations(join(import.meta.dirname, '..', '..', 'db', 'migrations'))
  } catch (error) {
    return refuseToStart(error)
  }
})()
// Where the revocation registry lives: apart from the data directory (postgres-mode.ts). Checked before the data
// directory is made, so a wrong TUCANO_REVOCATIONS leaves nothing behind.
const revocations = (() => {
  try {
    return revocationsDir(process.env, dataDir)
  } catch (error) {
    return refuseToStart(error)
  }
})()
// The services inside the company's network the operator lets agents reach (docs/postgres-connectors.md).
const internal = (() => {
  try {
    return internalOrigins(process.env[INTERNAL_ENV])
  } catch (error) {
    return refuseToStart(error)
  }
})()
// The SMTP server that sends the sign-in codes and the invites (docs/server.md). None: nobody signs in by email here.
const mail = (() => {
  try {
    return mailConfig(process.env)
  } catch (error) {
    return refuseToStart(error)
  }
})()
// Where the media of calls goes (docs/server.md). None: nobody starts a call here.
const voice = (() => {
  try {
    return voiceConfig(process.env)
  } catch (error) {
    return refuseToStart(error)
  }
})()
mkdirSync(dataDir, { recursive: true, mode: 0o700 })
// Before the server reads anything in them. The commands below run beside a server that may be answering, whose
// files are its own to open.
if (!['pair', 'owner', 'reconcile'].includes(process.argv[2] ?? '')) {
  ownAgain(realpathSync(dataDir))
  ownAgain(revocations)
}

// A file only this user reads, made once: the server's key.
function kept(name: string, make: () => string): string {
  const file = join(dataDir, name)
  if (!existsSync(file)) writeFileSync(file, make(), { mode: 0o600 })
  chmodSync(file, 0o600)
  return readFileSync(file, 'utf8').trim()
}
// The address people open: TUCANO_URL behind a proxy (https://ana.example.com), else where it listens.
const site = process.env.TUCANO_URL?.replace(/\/+$/u, '') ?? ''
const publicUrl = site === '' ? `http://${host === '0.0.0.0' || host === '::' ? 'localhost' : host}:${port}` : site

// One-time codes that sign a device in as a person (pair-codes.ts).
const pairCodes = new PairCodes(join(dataDir, 'pair-codes.json'))

// `server.js pair [minutes] [person]`: a one-time code for the owner, as the desktop app's link, the
// browser's and the phone app's (a phone's Camera hands it only the scheme it registers, tucano://). The first one
// used spends it. Good for 10 minutes unless asked otherwise (up to a week). With a name
// or id, for that person: how the others come back after a restore, when no key opens anything (docs/backup.md).
if (process.argv[2] === 'pair') {
  const minutes = askedMinutes(process.argv[3])
  if (minutes === undefined) refuseToStart(new Error(`${JSON.stringify(process.argv[3])} is not a whole number of minutes from 1 to ${MAX_CODE_MINUTES}. The minutes come first, also for another person: \`server.js pair 1440 "Their Name"\`. No link was made`))
  const asked = process.argv.slice(4).join(' ').trim()
  // An empty name, as from a variable that isn't set, is not the owner's.
  if (!asked && process.argv.length > 4) refuseToStart(new Error('The person\'s name is empty. For the owner\'s link, give only the minutes. No link was made'))
  const person = await personHere(database, asked).catch(refuseToStart)
  const { code } = pairCodes.make(person.owner ? null : person.id, minutes)
  console.log(`A one-time link for ${person.name}${person.owner ? ', the owner' : ''}, good for ${minutes} minute${minutes === 1 ? '' : 's'}. Whoever opens it is signed in as them:`)
  const { browser, link, phone } = pairingLinks(publicUrl, code)
  // In a folder of an address, only the browser gets there.
  const lines = [link, browser, phone === undefined ? undefined : `On a phone, in the Tucano app: ${phone}`]
  console.log(lines.filter((line) => line !== undefined).join('\n'))
  process.exit(0)
}
// The installation's key: the database accepts only the one it was set up with (its fingerprint).
const key = Buffer.from(kept('server.key', () => randomBytes(32).toString('base64')), 'base64')

// `server.js owner <name>`: the first owner of an installation with no one in it yet, with a key written to
// owner.key in the data directory (never printed).
if (process.argv[2] === 'owner') {
  try {
    const { person, file } = await activateOwner(database, { dataDir, key, migrations, name: process.argv.slice(3).join(' '), revocations })
    console.log(`${person.name} is the owner of installation ${database.installation.id}. Keep their key in ${file} private.`)
    console.log('To sign a browser in as the owner, open the link `server.js pair` prints. Keep the key somewhere safe, then delete the file.')
    process.exit(0)
  } catch (error) {
    refuseToStart(error)
  }
}

if (process.argv[2] === 'reconcile') {
  try {
    const input = JSON.parse(readFileSync(0, 'utf8')) as ReconcileInput
    console.log(JSON.stringify(await reconcileRestored(database, { key, migrations, revocations, input })))
    process.exit(0)
  } catch (error) {
    refuseToStart(error)
  }
}

// The installation's people, and the chat its pages talk to (postgres-chat.ts), on the pool opened at start.
let checkDatabase: () => Promise<unknown>
let postgresPeople: PostgresPeople | undefined
let postgresChat: PostgresChatPages | undefined
let connectors: PostgresConnectors | undefined
// The runners agents' code goes to, and what each was asked (docs/agent-computers.md).
const runners = new Runners()
let computers: PostgresComputers | undefined
let emails: Emails | undefined
// Calls, on a server with somewhere for their media to go.
let calls: Calls | undefined
let signOut: SignOut | undefined
// Only in a folder of an address: a key from before this server moved there is changed as its browser opens the page.
let folderKeys: FolderKeys | undefined
let company: PostgresCompanySignIn | undefined
// The server's questions about people go to the database (answerServer). One it doesn't answer gets none, and a
// failure of the database rejects, so the request says so (503) rather than guessing.
function ask<T>(msg: Record<string, unknown>): Promise<T | undefined> {
  if (!postgresPeople) return Promise.reject(new Error('PostgreSQL is not open yet'))
  return answerServer(postgresPeople, { ...msg, id: randomUUID() }).then((reply) => (!reply ? undefined : reply.type === 'auth-result' ? signinOf(reply) : reply.data) as T | undefined)
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/plain; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8'
}

const cookieKey = (req: IncomingMessage): string | undefined => heldKey(req, brand.base)

// Everyone's name by id, and the owner's: whose Tucano a page names, and whom a pairing link signs in as. Read
// from the database when a page shows them (seePeople).
const names = new Map<string, string>()
let ownerId: string | undefined
let ownerName = ''
async function seePeople(): Promise<void> {
  if (!postgresPeople) return
  const everyone = await postgresPeople.people()
  names.clear()
  ownerId = undefined
  ownerName = ''
  for (const p of everyone) names.set(p.id, p.name)
  const owner = everyone.find((p) => p.role === 'owner')
  if (owner) [ownerId, ownerName] = [owner.id, owner.name]
}

// The desktop page, told it's in a browser: the bridge script first.
function index(): string {
  return brandIndex(readFileSync(join(page, 'index.html'), 'utf8'), brand)
    .replace('frame-src tucano:', "frame-src 'self' tucano:")
    .replace('<title>', `<meta name="viewport" content="width=device-width, initial-scale=1" />\n    <script src="./tucano-web.js?v=${WEB_VERSION}"></script>\n    <title>`)
    // What opens the page again when the network loses the rest of it, by its content, for the browser to keep: coming
    // back, it doesn't depend on the network that lost the rest.
    .replace('"./lost-app.js"', `"./lost-app.js?v=${versionOf(join(page, 'lost-app.js')) ?? ''}"`)
    // Shown while the app's script and the workspace come down (seconds, more on a slow connection):
    // the app draws the same screen over it as soon as it starts (src/shared/boot-screen.ts).
    .replace('<div id="root"></div>', `<div id="root">${bootScreen({ title: L('server.index.loadingYourTucano', { product }), slow: L('server.index.takingLongerThanUsual') })}</div>`)
}

const addressOf = visitorAddress(process.env)
const doors = new Doors()
// A one-time code's door (pair-http.ts): a spent code's person gets a key of this device's own, from the database.
const pairDoor: PairDoor = {
  codes: pairCodes,
  doors,
  mint: async (person, label, madeAt, by) => (await ask<{ key?: string }>({ type: 'device-key', person, label, madeAt, by }))?.key,
  owner: () => ownerName,
  nameOf: (person) => names.get(person ?? ownerId ?? ''),
  brand: brand.page,
  base: brand.base
}

// What needs the desktop's core (uploads, files, documents, a server's folders, agents' pages, MCP, a connector's
// authorization, a routine's or WhatsApp's address): not served here.
const notOnPostgresYet = (_req: IncomingMessage, res: ServerResponse): void =>
  void res.writeHead(503, { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8' }).end('Not available on PostgreSQL yet: only the chat runs there so far.')
// A URL can contain a pairing code and an error message can contain query parameters.
function reportFailure(req: IncomingMessage, error: unknown): void {
  const code = (error as { code?: unknown } | null)?.code
  console.error('[server]', req.method, 'request failed', typeof code === 'string' && /^[A-Z0-9_]{1,24}$/.test(code) ? code : '')
}

// The database failed while answering: said, never taken for a wrong key or a dead invite.
const unavailable = (req: IncomingMessage, res: ServerResponse) => (e: unknown): void => {
  reportFailure(req, e)
  if (!res.headersSent) res.writeHead(503, { ...BASE_HEADERS, 'retry-after': '5' }).end()
}
// What answers before sign-in: an invite's page and form, a pairing code, and signing in.
const OPEN_PATHS = new Set(['/', '/index.html', '/join', '/pair', '/sign-in'])
// One of the app's own files (its script, styles, pictures), as the page asks for them once signed in.
function appFileAt(pathname: string): string | undefined {
  const name = decodedPath(pathname)
  const path = name === undefined ? '' : normalize(join(page, name))
  if (!path.startsWith(page + sep) || !statSync(path, { throwIfNoEntry: false })?.isFile()) return undefined
  return path
}

// The language of a page no one is signed in on: the one picked on it, else the browser's first, else the Tucano's.
function pageLang(req: IncomingMessage, picked: unknown): Lang {
  if (isLang(picked)) return picked
  const first = String(req.headers['accept-language'] ?? '').split(',')[0]?.split(';')[0]?.trim()
  return first ? langOf(first) : lang()
}

// The other ways in don't need the database to be shown: without it, this one just isn't offered.
async function companyOffered(): Promise<boolean> {
  try {
    return (await company?.offered()) === true
  } catch {
    // oxlint-disable-next-line no-console -- the server's log is its output
    console.error('[server] could not read whether the company sign-in is on')
    return false
  }
}

// Whoever is signed in on the browser that asks. No key, or a wrong one, is nobody, and no guess: the company's
// account signs in without any.
async function signedInHere(req: IncomingMessage): Promise<Here | undefined> {
  const held = cookieKey(req)
  if (held === undefined || !PERSON_KEY.test(held)) {
    return undefined
  }
  const found = await ask<Person | { removed: true }>({ type: 'auth', key: held })
  const device = deviceIdOf(held)
  return found && !('removed' in found) && device !== undefined ? { device, name: found.name, personId: found.id } : undefined
}

const signInDoor = async (): Promise<SignInDoor> => ({ base: brand.base, brand: brand.page, company: await companyOffered(), emails: emails?.signIn, langOf: pageLang, me: signedInHere })
const isIndex = (path: string): boolean => path === '/' || path === '/index.html'
const opensPage = (req: IncomingMessage, url: URL): boolean =>
  req.method === 'GET' && isIndex(url.pathname) && (req.headers.accept ?? '').includes('text/html')

async function signInAt(visit: Omit<Visit, 'door'>): Promise<void> {
  const door = await signInDoor()
  if (visit.req.method === 'POST') {
    await signInPost({ ...visit, door })
  } else {
    signInHello({ ...visit, door })
  }
}

const companyLinked = (personId: string): void => postgresChat?.tell({ type: 'company_sign_in' }, personId)

// The two doors that answer before anyone is signed in: the code by email and the company's account.
function atSignIn(visit: Omit<CompanyVisit, 'door'>): boolean {
  const { req, res, url } = visit
  if (url.pathname === '/sign-in') {
    signInAt(visit).catch(unavailable(req, res))
    return true
  }
  if (!company || !isCompanyPath(url.pathname)) {
    return false
  }
  const door = { base: brand.base, brand: brand.page, company, doors, langOf: pageLang, linked: companyLinked, me: signedInHere }
  companySignIn({ ...visit, door }).catch(unavailable(req, res))
  return true
}

// A request it can't read (a scanner's, a broken client's) gets an answer, never the whole server.
const server = createServer((req, res) => {
  try {
    handle(req, res)
  } catch (e) {
    reportFailure(req, e)
    if (!res.headersSent) res.writeHead(400, BASE_HEADERS).end()
  }
})
const lastRequests = new LastRequests(server)
const earlyAnswers = new EarlyAnswers(server)

// The brand anyone may see (its name, colors, icon, documents and web manifest), before signing in.
// Signing in by email or with the company's account answers there too, and so does the worker a browser wakes for a
// notice (push-worker.ts).
function forAnyone(req: IncomingMessage, res: ServerResponse, url: URL, ip: string): boolean {
  return serveBrand(brand, req, res, url) || servePushWorker(req, res, url.pathname) || (calls?.answer(req, res) ?? false) || atSignIn({ ip, req, res, url })
}

// A runner's link (docs/agent-computers.md): its key is its own, never a person's.
function atRunnerDoor(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const here = computers
  if (!here || !isRunnerPath(url.pathname)) {
    return false
  }
  const runnerOf = async (offered: string): Promise<string | undefined> => {
    const runner = await here.runnerOf(offered)
    if (runner !== undefined) {
      earlyAnswers.known(req)
    }
    return runner
  }
  const door = { runnerOf, runners, server: publicUrl }
  answerRunner(door, req, res, url).catch(unavailable(req, res))
  return true
}

// The voice service, asking for what an agent needs in a call (voice-bridge.ts): its token is its own too.
function atVoiceBridge(req: IncomingMessage, res: ServerResponse, url: URL): boolean {
  const bridge = calls?.bridge
  if (!bridge || !isBridgePath(url.pathname)) {
    return false
  }
  answerVoice(bridge, req, res, url).catch(unavailable(req, res))
  return true
}

const forPrograms = (req: IncomingMessage, res: ServerResponse, url: URL): boolean => atRunnerDoor(req, res, url) || atVoiceBridge(req, res, url)

function handle(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://x')
  const ip = addressOf(req)
  // The container checks the same pool as the app, from loopback. Ignore forwarded addresses.
  if (url.pathname === '/readyz' && req.method === 'HEAD') {
    const peer = req.socket.remoteAddress
    if (peer !== '127.0.0.1' && peer !== '::1' && peer !== '::ffff:127.0.0.1') return void res.writeHead(404, BASE_HEADERS).end()
    return void checkDatabase().then(() => res.writeHead(204, BASE_HEADERS).end(), unavailable(req, res))
  }
  if (forAnyone(req, res, url, ip) || forPrograms(req, res, url)) return
  if (!OPEN_PATHS.has(url.pathname) && !signedInPath(url.pathname)) return notOnPostgresYet(req, res)
  // A one-time code (pair-codes.ts), traded for a key of the device's own: the phone posts it here,
  // and so does the page a browser's /?code= opens (opening it spends nothing: see pair-http.ts).
  // No sign-in: the code is what counts, and a wrong one counts as a guess.
  if (url.pathname === '/pair' && req.method === 'POST') return void pairPost(pairDoor, req, res, ip).catch(unavailable(req, res))
  const offeredCode = url.searchParams.get('code')
  if (offeredCode !== null && req.method === 'GET' && isIndex(url.pathname)) {
    return void seePeople().then(() => pairLinkPage(pairDoor, req, res, ip, offeredCode), unavailable(req, res))
  }
  // An invite's page and its form come before signing in: they're how someone new gets a key. A
  // guesser of codes waits at that door; the other door stays open (see Doors).
  if (doorOf(url.pathname, req.method, url.searchParams.has('invite')) === 'join') {
    if (doors.blocked('join', ip)) return void res.writeHead(429, { ...BASE_HEADERS, 'retry-after': '600' }).end()
    if (req.method === 'GET') return void invitePageFor(req, res, url, ip).catch(unavailable(req, res))
    return void joinPage(req, res, ip).catch(unavailable(req, res))
  }
  // A key is asked about on every request, not remembered: a removal reaches no server memory to forget, so a
  // removed person's key must stop opening at once. A ?token= link signs no one in: it counts as a guess.
  const lookup = (key: string) => ask<Person | { removed: true }>({ type: 'auth', key }).then((found) => (found && 'removed' in found ? { removed: true } : found ? { person: found } : undefined))
  void signIn({ cookie: cookieKey(req), offered: url.searchParams.get('token') ?? undefined, ip, doors, lookup })
    .then(async (r) => {
      if (r.status === 'person') {
        earlyAnswers.known(req)
      }
      if (r.status === 'person' && folderKeys !== undefined) {
        await changeFolderKey(folderKeys, req, res, url.pathname)
      }
      if (r.status === 'person') return answerPerson(req, res, url, r.person)
      // A browser opening the page gets the way in instead of a bare refusal, also from an address whose wrong keys wait.
      if (opensPage(req, url)) {
        await signInDoorPage({ door: await signInDoor(), ip, req, res }, url.searchParams.get('lang'), r.status === 'removed')
        return
      }
      if (r.status === 'blocked') return void res.writeHead(429, { ...BASE_HEADERS, 'retry-after': '600' }).end()
      if (url.pathname === SIGN_OUT && cookieKey(req) !== undefined) {
        keyEndedBefore(res)
        return
      }
      // Someone removed: their page says so (the bridge reads the 401), and nothing more.
      if (r.status === 'removed') return forgettingPage(res, noAccessPage(brand.page), 401)
      if (url.pathname === CONNECTOR_CALLBACK) {
        nobodyHere(res, { appLink: signInReturnLink(publicUrl, url.searchParams), back: url.searchParams, brand: brand.page, connectors, lang: pageLang(req, undefined) })
        return
      }
      res.writeHead(401, { ...BASE_HEADERS, 'content-type': 'text/plain; charset=utf-8' }).end(unauthorizedText(product))
    })
    .catch((e: unknown) => {
      reportFailure(req, e)
      if (!res.headersSent) res.writeHead(503, BASE_HEADERS).end()
    })
}

// The invite's page, in the language asked (?lang=, the page's own switch) or the browser's, and nothing about
// the team for a code that lets no one in now (counted as a guess: opening the page never spends a code).
// An app asks for JSON (accept: application/json): whose Tucano it is, whom the invite is for, and what the page shows,
// with what they come in as in the language it asked for.
async function invitePageFor(req: IncomingMessage, res: ServerResponse, url: URL, ip: string): Promise<void> {
  const code = (url.searchParams.get('invite') ?? '').slice(0, 200)
  await seePeople()
  const info = await inviteInfo(code)
  if (!info.role) doors.fail('join', ip)
  const picked = url.searchParams.get('lang')
  if (wantsJson(req)) {
    // Only for an app that says its language: an older one would show another's words.
    const joinsAs = info.role && isLang(picked) ? inLang(picked, () => roleLine(info, brand.page.name)) : undefined
    return json(res, 200, { owner: ownerName, ...info, ...(joinsAs === undefined ? {} : { joinsAs }) })
  }
  const pick = pageLang(req, picked)
  const byCompany = await companyOffered()
  htmlPage(res, inLang(pick, () => invitePage({ code, lang: pick, info, owner: ownerName, brand: brand.page, appLink: inviteLink(publicUrl, code), company: byCompany })), info.role ? 200 : 410)
}

const inviteInfo = async (code: string): Promise<InviteInfo> => (code ? ((await ask<InviteInfo>({ type: 'invite-info', code })) ?? {}) : {})

const wantsJson = (req: IncomingMessage): boolean => /application\/json/.test(String(req.headers['accept'] ?? ''))
const json = (res: ServerResponse, status: number, value: unknown): void =>
  void res.writeHead(status, { ...BASE_HEADERS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(value))

// The invite's form: a code, a name and what they do become a person with a key, kept in this browser's cookie.
// A code that's wrong, used or expired counts as a guess. What goes wrong is said in the page's language.
async function joinPage(req: IncomingMessage, res: ServerResponse, ip: string): Promise<void> {
  if (!sameOrigin(req)) return void res.writeHead(403, BASE_HEADERS).end()
  // An app (the phone) sends JSON and reads JSON: the key itself, never a cookie.
  const app = /application\/json/.test(String(req.headers['content-type'] ?? ''))
  const text = await formText(req, res, 16 * 1024)
  if (text === undefined) {
    return
  }
  const fields = joinFields(text, req.headers['content-type'])
  const pick = pageLang(req, fields.lang)
  const again = async (error: string): Promise<void> => {
    await seePeople()
    const info = await inviteInfo(fields.code)
    const byCompany = await companyOffered()
    htmlPage(res, inLang(pick, () => invitePage({ code: fields.code, lang: pick, info, owner: ownerName, brand: brand.page, appLink: inviteLink(publicUrl, fields.code), company: byCompany, error, name: fields.name, ...(fields.about !== undefined ? { about: fields.about } : {}) })), 400)
  }
  if (!fields.name.trim()) {
    const error = inLang(pick, () => L('core.people.tellUsYourName'))
    return app ? json(res, 400, { error }) : again(error)
  }
  const out = await ask<{ key?: string; error?: string }>(joinRequest(fields, pick))
  if (!out?.key) {
    doors.fail('join', ip)
    const error = out?.error ?? inLang(pick, () => L('server.index.tucanoDidntAnswerTryAgain', { product }))
    return app ? json(res, 400, { error }) : again(error)
  }
  if (app) return json(res, 200, { key: out.key })
  res.writeHead(302, { ...BASE_HEADERS, 'set-cookie': cookieFor(req, out.key, brand.base), location: './', 'cache-control': 'no-store' }).end()
}

// A one-time code that signs a device in as this person, as the link the phone opens and as the browser's. `by`: whoever
// asked for it, when it is for someone else.
function pairing(personId: string, minutes?: number, by?: string): PairingLink {
  const { code, expiresAt } = pairCodes.make(personId, minutes, by)
  return { code, expiresAt, ...pairingLinks(publicUrl, code) }
}

// What a signed-in person reaches: who they are (/session), a pairing code for one more of their devices
// (/pair/new), signing out the device they are on (/sign-out), the app's page and its files, and the chat
// (postgres-chat.ts: /events, /rpc and /viewing, each only for this person's own line). The rest needs the desktop's
// core and answers 503.
const signedInPath = (path: string): boolean => path === '/session' || path === SIGN_OUT || path === CONNECTOR_CALLBACK || path === '/pair/new' || path === '/tucano-web.js' || !!postgresChat?.handles(path) || appFileAt(path) !== undefined
function signedIn(req: IncomingMessage, res: ServerResponse, url: URL, person: Person): void {
  // Back from a service's sign-in: another site's page sends them here, by its nature.
  if (url.pathname === CONNECTOR_CALLBACK && req.method === 'GET' && connectors && postgresChat) {
    signedInAtService({ brand: brand.page, connectors, inApp: wantsJson(req), lang: pageLang(req, undefined), pages: postgresChat }, res, url, person.id).catch(unavailable(req, res))
    return
  }
  // Signed in, but asked from another site's page: a sibling subdomain shares the cookie's site.
  if ((url.pathname === '/session' || url.pathname === '/pair/new') && !sameOrigin(req)) return void res.writeHead(403, BASE_HEADERS).end()
  // Connecting a phone: a one-time code for whoever asks (their own person), as the link the phone opens and as
  // the browser's.
  if (url.pathname === '/pair/new' && req.method === 'POST') {
    return json(res, 200, pairing(person.id))
  }
  if (url.pathname === '/session' && req.method === 'GET') return json(res, 200, { person: { id: person.id, name: person.name, role: person.role } })
  if (postgresChat?.handles(url.pathname)) return postgresChat.handle(req, res, url, person, deviceIdOf(cookieKey(req)))
  if ((req.method === 'GET' || req.method === 'HEAD') && (url.pathname === '/' || url.pathname === '/index.html' || url.pathname === '/tucano-web.js' || appFileAt(url.pathname))) return appPage(req, res, url)
  notOnPostgresYet(req, res)
}
function answerPerson(req: IncomingMessage, res: ServerResponse, url: URL, person: Person): void {
  if (url.pathname !== SIGN_OUT || !signOut) {
    signedIn(req, res, url, person)
    return
  }
  signOut.handle({ device: deviceIdOf(cookieKey(req)), personId: person.id, req, res }).catch(unavailable(req, res))
}

// The app's page, the bridge it runs on (WEB) and the app's own files.
function appPage(req: IncomingMessage, res: ServerResponse, url: URL): void {
  // The page and its bridge go together, so no copy is kept: with none said, a proxy in front (Cloudflare) had browsers
  // keep it for a day, and a new page ran on an old bridge.
  // Nor may anything on the way keep one that carries a key (changeFolderKey).
  const withKey = res.hasHeader('set-cookie') ? 'no-store' : undefined
  if (url.pathname === '/tucano-web.js') return void res.writeHead(200, { ...BASE_HEADERS, 'content-type': TYPES['.js']!, 'cache-control': withKey ?? 'private, no-cache' }).end(WEB)
  if (url.pathname === '/' || url.pathname === '/index.html') return void res.writeHead(200, { ...PAGE_HEADERS, 'content-type': TYPES['.html']!, 'cache-control': withKey ?? 'no-cache' }).end(index())
  const name = decodedPath(url.pathname)
  const path = name === undefined ? '' : normalize(join(page, name))
  if (!path.startsWith(page + sep)) return void res.writeHead(404, BASE_HEADERS).end()
  // The app's own files: kept by the browser (for good, those whose address says what is in them) and sent compressed (src/server/app-files.ts).
  const out = appFile(path, page, TYPES[extname(path).toLowerCase()] ?? 'application/octet-stream', { acceptEncoding: req.headers['accept-encoding'], ifNoneMatch: req.headers['if-none-match'], version: url.searchParams.get('v') ?? undefined })
  if (out.status === 404) return void res.writeHead(404, BASE_HEADERS).end('not found')
  res.writeHead(out.status, { ...BASE_HEADERS, ...out.headers }).end(req.method === 'HEAD' ? undefined : out.body)
}

// window.tucano for a browser: the core's port comes from the event stream and
// the requests go up by POST; what only the desktop does is left out quietly.
const WEB = `${INSECURE_CONTEXT_SHIM}(() => {
  window.__TUCANO_WEB__ = true
  window.__TUCANO_ACCOUNT__ = false
  // The opening screen, still the server's own before the app's script runs: past a while, it says so.
  setTimeout(() => {
    const wait = document.querySelector('.boot-wait')
    if (wait) wait.classList.add('is-slow')
  }, ${BOOT_SLOW_MS})
  ${ACCESS_SHIM}
  ${RELOAD_SHIM}
  let client = null
  // The conversation open on this page, told to the server once the line is up (and on each change),
  // so what arrives there is read already, as on the desktop. Out of sight (another tab, a locked phone)
  // it isn't being read: what arrives stays unread, and the person's devices are told.
  let looking = null
  let word = 0
  const tellViewing = () => {
    if (!client) return
    word += 1
    fetch('./viewing?c=' + encodeURIComponent(client), { method: 'POST', keepalive: true, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ conversationId: looking, hidden: document.visibilityState === 'hidden', word }) }).catch(() => {})
  }
  document.addEventListener('visibilitychange', () => looking && tellViewing())
  // Starting fresh is how this page reconnects, once the server answers (reloader). What's typed in
  // the message field is kept first (App.tsx listens), so a reload on its own never costs a draft.
  // Once: the old line is closed first, so a slow reload doesn't keep two streams pulling at once.
  let stream = null
  let restarting = false
  const restart = () => {
    if (access.gone || restarting) return
    restarting = true
    if (stream) stream.close()
    window.dispatchEvent(new Event('tucano:reloading'))
    reloader.start()
  }
  // A line that went quiet without closing (the computer slept, the Wi-Fi changed) never says so:
  // the server beats every 25 s, and a minute without anything means it's gone. Until the first state
  // has arrived, its beats wait behind it on the same line, and a slow network can take minutes to
  // bring it: reloading then would only start it over, so the page waits five.
  let heard = Date.now()
  let firstAsk = null
  let loaded = false
  // The first state's request was taken, and the beats heard since. The beats leave after it on the same
  // line, so the third one (50 s later on the server's clock) arriving first means it was lost: start over.
  let firstTaken = false
  // Starting over because the first state didn't come: a little later each time in a row (1 s, 2 s, 4 s…
  // up to 30 s), counted across the reloads, so a proxy that keeps refusing the request (a 429, a 502
  // only there) doesn't reload the page in a tight loop. Forgotten once a state arrives.
  // Once per page, and not at all if the state arrives during the wait: the page is fine then.
  const TRIES = 'tucano:first-state-tries'
  let startingOver = false
  const startOver = () => {
    if (startingOver) return
    startingOver = true
    let n = 0
    try {
      n = Number(sessionStorage.getItem(TRIES)) || 0
      sessionStorage.setItem(TRIES, String(n + 1))
    } catch {}
    setTimeout(() => !loaded && restart(), Math.min(1000 * 2 ** n, 30000))
  }
  let beatsSince = 0
  const stale = () => client && Date.now() - heard > (loaded ? 60_000 : 300_000)
  setInterval(() => stale() && restart(), 10_000)
  window.addEventListener('online', () => (reloader.nudge(), retryNow(), stale() && restart()))
  document.addEventListener('visibilitychange', () => document.visibilityState === 'visible' && (reloader.nudge(), retryNow(), stale() && restart()))
  // The line refused before its first word: by the server while its database is away, or by a proxy that may block
  // /events for good even though the page loads. No port has been handed over yet, so only the line is asked for
  // again, for as long as it takes, and never the page: a refusal that doesn't end would reload it in a loop.
  // A little later each time (1 s, 2 s, 4 s… up to 30 s), at a random moment of the wait's second half, so the pages
  // refused together don't all come back together. One try at a time: the one that waits is brought forward when the
  // network comes back or the page is on screen again, and the waits start short again.
  let refusals = 0
  let waitingRetry = null
  const retry = () => {
    clearTimeout(waitingRetry)
    waitingRetry = null
    if (!access.gone && !restarting) connect()
  }
  const retryNow = () => {
    refusals = 0
    if (waitingRetry !== null) retry()
  }
  // One for the page, however many lines it asks for: its port is handed over once, at the first hello.
  const ch = new MessageChannel()
  const connect = () => {
    const es = new EventSource('./events')
    stream = es
    let opened = false
    es.addEventListener('reopen', restart)
    es.addEventListener('ping', () => {
      heard = Date.now()
      if (firstTaken && !loaded && ++beatsSince >= 3) startOver()
    })
    // The first state waits its turn to be read (many pages opening together): the line is alive and nothing was
    // lost, so the count of beats starts again once its turn comes.
    es.addEventListener('wait', () => {
      heard = Date.now()
      beatsSince = 0
    })
    es.addEventListener('hello', (e) => {
      heard = Date.now()
      if (opened) return restart() // a new connection after a drop: start fresh
      opened = true
      client = e.data
      window.postMessage('core:port', '*', [ch.port1])
      if (looking) tellViewing()
    })
    // A proxy can permanently close EventSource during a restart. Check
    // access first, then use the existing backoff until the server answers.
    es.onerror = () => {
      if (es.readyState !== 2 || restarting) return
      void access.check().then((gone) => {
        if (gone) es.close()
        else if (loaded) restart()
        else if (opened) startOver()
        else waitingRetry = setTimeout(retry, (Math.min(1000 * 2 ** refusals++, 30000) * (1 + Math.random())) / 2)
      })
    }
    es.onmessage = (e) => {
      heard = Date.now()
      const m = JSON.parse(e.data)
      if (m && m.notify) return notify(m.notify)
      if (!loaded && m && firstAsk !== null && m.id === firstAsk) {
        // The server failed to read the first state, and may read it next time (its database was restarting). No state
        // came, so the page starts over, and the app isn't told, as when its request fails for a moment (below). A
        // refusal comes without the mark: the app is told, and the page stays, for reloading can't change it.
        if (m.passing === true) return startOver()
        loaded = true
        try {
          sessionStorage.removeItem(TRIES)
        } catch {}
      }
      ch.port2.postMessage(m)
    }
    ch.port2.onmessage = (m) => {
      if (firstAsk === null && m.data && m.data.method === 'snapshot') firstAsk = m.data.id
      const { id } = m.data
      // The first state: the app has nothing to show until it comes. Its request is small and taken at
      // once, so one that hangs (a dead connection after a sleep) or fails for a moment (the server
      // restarting: 5xx, 408, 429) starts the page over, rather than leaving it blank until someone
      // reloads it by hand. A refusal that reloading can't change (400, 403: a proxy that blocks the
      // request) doesn't: starting over would only loop.
      // The server may have taken the request that failed for the page (only its answer was lost, or a proxy
      // answered in its place), and the state still comes on the line. So the app isn't told: it would give up on
      // it, and the state that comes during the wait to start over would open nothing.
      const first = !loaded && id === firstAsk
      const passing = (status) => status === 0 || status === 408 || status === 429 || status >= 500
      const fail = (status) => (first && !loaded && passing(status) ? startOver() : ch.port2.postMessage({ id, transport: status }))
      const body = JSON.stringify(m.data)
      if (body.length > 64 * 1024 * 1024 || new Blob([body]).size > 64 * 1024 * 1024) return fail(413)
      fetch('./rpc?c=' + encodeURIComponent(client), { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(first ? 20000 : 120000) }).then((r) => {
        if (!r.ok) fail(r.status)
        if (access.answer(r.status)) return es.close()
        if (r.status === 410) restart()
        else if (first && r.ok) (firstTaken = true), (beatsSince = 0)
      }, () => fail(0))
    }
  }
  // A notification of the system, as the desktop app shows, unless the person is reading that
  // conversation here. Inside the Tucano app (Settings › Servers) the app shows it as its own
  // (src/preload/server.ts), and a click brings that server and conversation back on screen.
  // A browser asks for permission only once the person chose to be told (renderer/src/push.ts) or tries
  // one, and shows none over plain HTTP outside this machine (Tailscale, a home network): it only does on HTTPS.
  let toConversation = () => {}
  let toPage = () => {}
  const desktop = window.tucanoDesktop
  // A notice that came with the app closed, touched with this page open (push-worker.ts).
  if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener('message', (e) => {
    const to = e.data && e.data.openPush
    if (to && to.conversationId) toConversation(to.conversationId, to.threadId || undefined)
  })
  if (desktop) desktop.onOpen((n) => (n.conversationId ? toConversation(n.conversationId, n.threadId) : (n.page === 'skills' || n.page === 'connectors') && toPage(n.page)))
  const notifyState = () =>
    desktop ? 'on' : !('Notification' in window) ? 'unsupported' : !window.isSecureContext ? 'insecure' : Notification.permission === 'granted' ? 'on' : Notification.permission === 'denied' ? 'blocked' : 'ask'
  const notify = (n) => {
    if (document.hasFocus() && n.conversationId && n.conversationId === looking) return
    if (desktop) return desktop.notify(n)
    if (notifyState() !== 'on') return
    const shown = new Notification(n.title, { body: n.body, tag: n.conversationId || undefined })
    shown.onclick = () => {
      window.focus()
      if (n.conversationId) toConversation(n.conversationId, n.threadId)
      else if (n.page === 'skills') toPage('skills')
      shown.close()
    }
  }
  // Settings › General › Notifications: one sent now, or why none can come here.
  const testNotify = async () => {
    if (!desktop && notifyState() === 'ask') await Notification.requestPermission().catch(() => {})
    const state = notifyState()
    if (state !== 'on') return state
    // The brand's name, as the page has it (src/server/brand.ts brandIndex), else the tab's.
    let title = document.title
    try {
      title = JSON.parse(document.getElementById('brand-data').textContent).name || title
    } catch {}
    const body = document.documentElement.lang.startsWith('pt') ? 'As notificações estão chegando.' : 'Notifications are coming through.'
    if (desktop) desktop.notify({ title, body })
    else new Notification(title, { body })
    return 'shown'
  }
  // The server's folders, in the app's own dialog look: a browser can't show the server's disk.
  const pickFolder = (o) =>
    new Promise((done) => {
      const pt = document.documentElement.lang.startsWith('pt')
      const t = (a, b) => (pt ? a : b)
      const el = (tag, cls, text) => {
        const e = document.createElement(tag)
        if (cls) e.className = cls
        if (text !== undefined) e.textContent = text
        return e
      }
      const shade = el('div', 'modal')
      const card = el('div', 'modal__card')
      card.setAttribute('role', 'dialog')
      card.setAttribute('aria-modal', 'true')
      const head = el('header', 'modal__head')
      head.append(el('strong', '', t('Escolher pasta no servidor', 'Choose a folder on the server')))
      const where = el('p', 'small muted mono modal__lead')
      // The person's own folders aren't here: they're lent from the app on their computer.
      const mine = el('p', 'small muted', t('Estas são as pastas do servidor. Pra uma pasta do seu computador, ligue no app do Tucano nele Configurações › Servidores › Deixar este servidor usar este computador e empreste a pasta por lá.', "These are the server's folders. For a folder on your computer, turn on Settings › Servers › Let this server use this computer in the Tucano app there, and lend the folder from it."))
      const list = el('div', 'folder-pick')
      list.style.cssText = 'max-height:320px;overflow:auto;display:grid;gap:2px;margin:8px 0'
      const foot = el('footer', 'modal__foot')
      const cancel = el('button', 'btn btn--ghost btn--sm', t('Cancelar', 'Cancel'))
      const choose = el('button', 'btn btn--primary btn--sm', t('Escolher esta pasta', 'Choose this folder'))
      foot.append(el('span', 'grow'), cancel, choose)
      // In the desktop app, one click there: this computer's Tucano, on Settings › Servers.
      if (desktop && desktop.openLending) {
        const lend = el('button', 'btn btn--ghost btn--sm', t('Abrir no Tucano deste computador', "Open in this computer's Tucano"))
        lend.onclick = () => (close(null), desktop.openLending())
        foot.prepend(lend)
      }
      card.append(head, where, list, mine, foot)
      shade.append(card)
      document.body.append(shade)
      let current = ''
      const close = (v) => {
        shade.remove()
        document.removeEventListener('keydown', onKey, true)
        done(v)
      }
      const onKey = (e) => {
        if (e.key === 'Escape') (e.stopImmediatePropagation(), close(null))
      }
      document.addEventListener('keydown', onKey, true)
      shade.addEventListener('mousedown', (e) => e.target === shade && close(null))
      cancel.onclick = () => close(null)
      choose.onclick = () => close(current || null)
      const row = (label, path) => {
        const b = el('button', 'btn btn--ghost btn--sm', label)
        b.style.cssText = 'justify-content:flex-start;text-align:left'
        b.onclick = () => go(path)
        list.append(b)
      }
      const go = (path) =>
        fetch('./folders' + (path ? '?path=' + encodeURIComponent(path) : ''))
          .then((r) => (r.ok ? r.json() : Promise.reject()))
          .then((r) => {
            current = r.path
            where.textContent = r.path
            list.replaceChildren()
            if (r.parent) row('↑ ' + t('Pasta acima', 'Up a folder'), r.parent)
            for (const f of r.folders) row(f + '/', r.path.replace(/\\/+$/, '') + '/' + f)
            if (!r.folders.length) list.append(el('p', 'small muted', t('Nenhuma pasta aqui dentro.', 'No folders in here.')))
          })
          .catch(() => (where.textContent = t('Não consegui abrir essa pasta.', "Couldn't open that folder.")))
      // o.start (from the home folder, like ".hermes"), or the home folder when it is not there
      if (o && typeof o.start === 'string') fetch('./folders?path=' + encodeURIComponent(o.start)).then((r) => go(r.ok ? o.start : ''), () => go(''))
      else go('')
      choose.focus()
    })
  window.tucano = {
    connect,
    isSignedOut: () => access.gone,
    // Asked for again while it waits: the server is asked at once.
    reload: () => (restarting ? reloader.nudge() : restart()),
    pickFolder: (o) => pickFolder(o),
    // A file from this computer up to the server; where it landed there.
    upload: (file, purpose) =>
      fetch('./upload?name=' + encodeURIComponent(file.name) + (purpose === 'message' ? '&for=message' : ''), { method: 'POST', body: file }).then((r) =>
        r.ok ? r.json().then((j) => j.path) : Promise.reject(new Error(r.status === 413 ? 'O arquivo passa de 1 GB. / The file is over 1 GB.' : 'Não consegui enviar o arquivo. / Could not send the file.'))
      ),
    onNavigate: (cb) => (toConversation = cb),
    onNavigatePage: (cb) => (toPage = cb),
    viewing: (id) => {
      looking = typeof id === 'string' ? id : null
      tellViewing()
    },
    notifyState,
    testNotify,
    // In the desktop app, the app's own updates (its page is what's on screen, so it is the one to
    // say a version is ready); in a browser, the server's version, which updates on the server.
    updateState: async () => (desktop && desktop.updateState && (await desktop.updateState())) || { version: ${JSON.stringify(version)}, status: 'off' },
    onUpdate: (cb) => { if (desktop && desktop.onUpdate) desktop.onUpdate(cb) },
    checkUpdates: () => { if (desktop && desktop.checkUpdates) desktop.checkUpdates() },
    installUpdate: () => { if (desktop && desktop.installUpdate) desktop.installUpdate() },
    // In the desktop app: this computer's Tucano, on Settings › Servers, to lend it here.
    openLending: desktop && desktop.openLending ? () => desktop.openLending() : undefined,
    // In the desktop app: its workspaces and servers, in this page's own workspace menu (the app's bar
    // over the page goes away while the menu draws them). An older app has none of it: the bar stays.
    places: desktop && desktop.places
      ? { list: () => desktop.places(), onChanged: (cb) => desktop.onPlaces(cb), go: (p) => desktop.go(p), own: (on) => desktop.own(on), os: desktop.os, face: desktop.face ? (face) => desktop.face(face) : undefined }
      : undefined
  }
})()
`
// In its address, so a copy kept from before is never the one a newer page asks for.
const WEB_VERSION = createHash('sha256').update(WEB).digest('hex').slice(0, 16)

try {
  // One server per installation's database (instance-lock.ts): taken before anything migrates, recovers or
  // starts, and held for as long as the server runs. Lost, the server stops at once (code 1), since another
  // server may take it: never two at once. `owner` and `pair` don't take it, so they run beside a server.
  const links = whatsappConfig(database.installation.id)
  const lock = await holdInstanceLock(database.connection, {
    onLost: (error) => {
      console.error(`Tucano server stopped: ${error.message}`)
      process.exit(1)
    }
  })
  const pool = await startPostgres(database, { dataDir, key, migrations })
  checkDatabase = () => pool.query('SELECT 1')
  // Before anyone can be taken out of a channel: no registry, no chat.
  const registry = await claimRevocations(database, key, revocations)
  // Someone who joins is news to every open page: its people list says their name.
  postgresPeople = new PostgresPeople(pool, { notify: () => postgresChat?.peopleChanged() })
  await postgresPeople.ensureFirstChannel()
  // The registry keeps its original identity. Only the sidebar follows a renamed brand.
  const workspaceName = process.env['TUCANO_INSTALLATION_NAME']?.trim() || product
  // Agents answer through the AI providers connected in Settings, or the server's own (TUCANO_OPENAI_API_KEY); without
  // any, people talk and agents don't answer. What a stopped server left is taken back before anyone connects.
  const cli = join(dataDir, 'cli')
  const subscriptions = new PlanAccounts({
    ...processLimits(process.env),
    dir: join(dataDir, 'ai-accounts'),
    programs: { anthropic: claudeProgram(published('anthropic', cli)), openai: codexProgram(published('openai', cli)), xai: grokProgram(published('xai', cli)) },
    confine: landlock(join(dataDir, 'server.key'))
  })
  await openAccounts(pool, subscriptions)
  const service = new PostgresAiConnections(pool, {
    keys: aiKeys(key, database.installation.id),
    env: process.env,
    programs: subscriptions,
    changed: () => postgresChat?.aiChanged(),
    usageFailed: (e) => postgresChat?.aiUsageFailed(e)
  })
  await service.load()
  connectors = new PostgresConnectors(pool, {
    sealer: sealer(key, database.installation.id, 'connectors v1'),
    fetch: remoteFetch({ internal }),
    internal,
    callback: `${publicUrl}${CONNECTOR_CALLBACK}`,
    name: product,
    changed: () => postgresChat?.connectionsChanged()
  })
  // The key agents search the web with never goes to an origin of the company's own network: `internal` is for connectors.
  const search = new PostgresWebSearch(pool, { fetch: remoteFetch(), sealer: sealer(key, database.installation.id, 'web search v1') })
  const push = startPush(pool, { brand: workspaceName, installationId: database.installation.id, key, site: publicUrl })
  computers = new PostgresComputers(pool, { runners, server: publicUrl })
  postgresChat = new PostgresChatPages(pool, registry, { installation: { name: workspaceName }, arrived: push.arrived, agents: { service, connectors, computers, search } })
  serveAi(postgresChat, service)
  serveConnectors(postgresChat, connectors)
  serveWebSearch(postgresChat, search)
  runners.changed = () => postgresChat?.computersChanged()
  serveComputers(postgresChat, computers)
  await postgresChat.start()
  serveChannels(postgresChat, pool)
  serveMessageReactions(postgresChat, pool)
  serveMessageEdits(postgresChat, pool)
  serveTyping(postgresChat, pool)
  servePush(postgresChat, push)
  const pages = postgresChat
  const devices = new PostgresDevices(pool)
  signOut = new SignOut(devices, pages)
  if (brand.base !== '/') {
    folderKeys = {
      base: brand.base,
      closeDevice: (personId, device) => {
        pages.closeDevice(personId, device)
      },
      devices,
      failed: (error) => {
        // oxlint-disable-next-line no-console -- the server's log is its output
        console.error('[server] could not change a key from before this folder:', error instanceof Error ? error.name : '')
      },
      renew: async (old, next) => await renewKey(pool, old, next),
      secret: folderSecret(key, database.installation.id),
      whose: async (old) => {
        const found = await ask<Person | { removed: true }>({ type: 'auth', key: old })
        return found && 'removed' in found ? 'ended' : found
      }
    }
  }
  if (mail) {
    emails = startEmails(pool, {
      brand: product,
      installationId: database.installation.id,
      invited: () => postgresChat?.tell({ type: 'invites' }),
      key,
      mail,
      people: postgresPeople,
      site: openSite(site),
      told: (personId) => postgresChat?.tell({ type: 'my_email' }, personId)
    })
    serveMyEmail(postgresChat, emails.mine, product)
  }
  servePeople(postgresChat, pool, pairing, service.accounts, emails?.invites)
  company = new PostgresCompanySignIn(pool, {
    callback: `${publicUrl}${COMPANY_CALLBACK}`,
    people: postgresPeople,
    providers: new OidcProviders({ fetch: remoteFetch({ internal, maxBytes: PROVIDER_MAX_BYTES }), internal }),
    sealer: sealer(key, database.installation.id, 'company sign-in v1')
  })
  serveCompanySignIn(postgresChat, company)
  serveTeamHistory(postgresChat, pool)
  serveTasks(postgresChat, pool)
  serveTeamBoards(postgresChat, pool)
  serveKnowledge(postgresChat, pool, service)
  serveWiki(postgresChat, pool)
  serveWikiMessages(postgresChat, pool)
  serveWikiSources(postgresChat, pool, { extract: postgresChat.extractDocument, service })
  serveWikiChanges(postgresChat, pool)
  serveWikiReview(postgresChat, pool)
  if (voice) {
    calls = startCalls(postgresChat, pool, { config: voice, installation: { id: database.installation.id, name: workspaceName }, services: service, who: signedInHere })
  } else {
    await endCalls(pool)
  }
  const whatsapp = new PostgresWhatsApp(postgresChat, pool, links)
  await whatsapp.start()

  // Stop accepting work first. Keep the lock until all writers have stopped,
  // including RPCs whose HTTP response already went out over the event stream.
  let stopping = false
  const shutdown = (): void => {
    if (stopping) return
    stopping = true
    const timeout = setTimeout(() => process.exit(1), 20_000)
    timeout.unref()
    // Their links hold a request open.
    runners.stop()
    lastRequests.stop()
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    // A request that never ends, such as a body that stops half way, must not keep the rest from being put away.
    setTimeout(() => {
      const cut = lastRequests.cut()
      if (cut > 0) {
        // oxlint-disable-next-line no-console -- the server's log is its output
        console.error(`[server] stopping: closed ${cut} connection(s) that did not end by themselves`)
      }
    }, 10_000).unref()
    void Promise.all([closed, postgresChat!.stop(), subscriptions.close(), emails?.stop(), calls?.stop()]).finally(async () => { await Promise.all([whatsapp.stop(), push.stop()]) })
      .then(() => pool.end())
      .then(() => lock.release())
      .then(() => process.exit(0), () => process.exit(1))
  }
  // Each time: with nobody listening, a second one would end the process at once.
  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)
} catch (error) {
  refuseToStart(error)
}

// WebSockets: only a call's signalling (call-door.ts).
server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => {
  if (calls) {
    calls.upgrade(req, socket, head)
  } else {
    socket.destroy()
  }
})

server.listen(port, host, () => {
  console.log(`Tucano server: ${publicUrl}`)
  console.log(`Data: ${dataDir}`)
  console.log(`Database: PostgreSQL, installation ${database.installation.id}. People sign in with their keys and join by invite; the chat runs on PostgreSQL (channels, messages and agents; the rest of the app answers 503 for now). Agents ${postgresChat?.replies.service() === 'available' ? 'answer through the AI providers set up here' : "don't answer: no AI provider is connected (Settings, or TUCANO_OPENAI_API_KEY)"}. Revocation registry: ${revocations}. No owner yet? \`server.js owner <name>\`, then \`server.js pair\`.`)
  if (host === '127.0.0.1') console.log('Listening on this machine only: reach it through an SSH tunnel, Tailscale or a reverse proxy with HTTPS (docs/server.md).')
})
