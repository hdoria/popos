// Encrypted copies of an installation made by ops/new-client.ts, made while it runs (docs/backup.md). This host holds
// public keys only, so it can make a copy and can't open one. ops/restore.ts opens them, elsewhere.
//   npm run backup -- key ~/popos-backup.key          on the operator's own machine
//   npm run backup -- setup acme --recipient age1... --dir /srv/popos-backups --send /usr/local/bin/send-copy
//   npm run backup -- run acme | registry acme | status acme
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { accessSync, constants, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'
import type { DatabaseState } from '../src/core/postgres/database-state'
import type { InstallationIdentity } from '../src/core/postgres/installation'
import { type CheckedRegistry, checkRegistry, markOf } from '../src/core/postgres/revocations'
import { readAccessList } from '../src/core/postgres/standing'
import { Age, output, start, type Sum, together } from './age'
import { copyName, discard, freshness, type GoodCopy, isGood, type Kind, listCopies, markSent, PEOPLE_FILE, prunable, publish } from './copies'
import { checkRoot, checkSlug, envPath, layoutOf, type Layout, readEnv, readIdentity, setEnv, volumeName, writeFile } from './installation'
import { checkPlatform, type Docker, dockerEnv, dockerUntil, lines, REPO, rootFlag, UsageError, volumesOf } from './new-client'
import { atOnePoint, PsqlSession } from './snapshot'

export const USAGE = `Usage: npm run backup -- <command>

  key <new file>       make the private key that opens the copies. On your own machine, never on the server
  setup <slug>         say where copies go and who can open them:
    --recipient <age1...>   the public key that "key" printed. Repeat it for a second key
    --dir <folder>          an existing folder for the copies, outside the installations' own
    --send <program>        called as <program> <folder of one copy> <its name>; ends with 0 once it is off this host
    --keep-days <n>         how long a backup stays here (30). The newest 7 always stay
  run <slug>           make a backup and a registry copy, check them, send them, and delete old ones
  registry <slug>      copy the revocation registry alone, when it changed or the last copy is over an hour old
  status <slug>        how old the newest copies are. Fails when one is missing or older than --max-hours (24)

  --root <folder>      where installations keep their files (~/.config/popos/installations)`

export const DATABASE_FILE = 'database.dump.age'
export const MANIFEST_FILE = 'installation.json.age'
export const REGISTRY_FILE = 'revocations.jsonl.age'
const KEEP = 7
const REGISTRY_DAYS = 7
const HOUR = 3_600_000
const SEND_LIMIT = HOUR

// What the encrypted manifest says. With the database it is everything an installation is, the registry aside.
export interface Manifest {
  format: 1
  slug: string
  takenAt: number
  state: DatabaseState
  registry: { id: string; count: number; sha256: string }
  serverVersion: string
  // installation.env, postgres-password, settings.env, server.env when there is one, and server.key.
  files: Record<string, string>
  // What the server reads from the brand folder, in base64, by its path there.
  brand: Record<string, string>
  database: Sum
}

interface Settings {
  recipients: string[]
  dir: string
  send: string | undefined
  keepDays: number
}

const settingsPath = (layout: Layout): string => join(layout.dir, 'backup.env')

function installed(root: string, slug: string): Layout {
  const layout = layoutOf(checkRoot(root), slug)
  if (readEnv(layout.settings)['POPOS_INSTALLED'] !== 'yes') throw new Error(`There is no finished installation ${slug} in ${layout.root}`)
  return layout
}

const inside = (path: string, dir: string): boolean => {
  const to = relative(dir, path)
  return to !== '..' && !to.startsWith(`..${sep}`) && !isAbsolute(to)
}

export function checkRecipient(text: string): string {
  if (/^AGE-SECRET-KEY-/i.test(text)) throw new Error('That is the private key. It must never be on this host: give the public one, which starts with age1, and make a new pair')
  if (!/^age1[a-z0-9]{50,}$/.test(text)) throw new Error('--recipient must be a public key that starts with age1, as npm run backup -- key prints it')
  return text
}

export function checkDir(path: string, root: string): string {
  if (!isAbsolute(path) || !existsSync(path) || !statSync(path).isDirectory()) throw new Error(`${path} must be the full path of a folder that exists`)
  const dir = checkRoot(path)
  if (inside(dir, root) || inside(root, dir)) throw new Error(`The copies cannot share a folder with the installations in ${root}`)
  return dir
}

function checkSend(path: string): string {
  try {
    if (!isAbsolute(path) || !statSync(path).isFile()) throw new Error('not a file')
    accessSync(path, constants.X_OK)
  } catch {
    throw new Error(`${path} must be the full path of a program this user can run`)
  }
  return envPath(path)
}

function readSettings(layout: Layout, slug: string): Settings {
  const env = readEnv(settingsPath(layout))
  const recipients = (env['POPOS_BACKUP_RECIPIENTS'] ?? '').split(' ').filter(Boolean)
  const dir = env['POPOS_BACKUP_DIR']
  if (!recipients.length || !dir) throw new Error(`Backups of ${slug} are not set up. Run: npm run backup -- setup ${slug} --recipient age1... --dir <folder>${rootFlag(layout.root)}`)
  const keepDays = Number(env['POPOS_BACKUP_KEEP_DAYS'] ?? 30)
  if (!Number.isInteger(keepDays) || keepDays < 1) throw new Error(`POPOS_BACKUP_KEEP_DAYS in ${settingsPath(layout)} must be a whole number of days`)
  return { recipients: recipients.map(checkRecipient), dir: checkDir(dir, layout.root), send: env['POPOS_BACKUP_SEND'] || undefined, keepDays }
}

export interface Context {
  signal: AbortSignal
  say: (line: string) => void
  docker: Docker
  env: NodeJS.ProcessEnv
  now: () => number
}

export async function key(file: string, root: string, say: Context['say']): Promise<void> {
  const path = resolve(file)
  if (existsSync(root) && readdirSync(root).length) throw new Error(`This machine has installations in ${root}. Make the key on your own machine: a server that has it could read its own backups`)
  if (existsSync(path)) throw new Error(`${path} already exists. A key is never replaced: copies made with it open with nothing else`)
  const recipient = await (await Age.ready()).keygen(path)
  say(`Private key in ${path}. Without it no copy can be opened: keep it in a password manager and in one other place, never on the server`)
  say(`Public key, for npm run backup -- setup <slug> --recipient:\n${recipient}`)
}

export async function setup(slug: string, root: string, o: { recipients?: string[]; dir?: string; send?: string; keepDays?: string }, { say, signal }: Context): Promise<void> {
  const layout = installed(root, slug)
  const before = readEnv(settingsPath(layout))
  const recipients = o.recipients?.map(checkRecipient) ?? before['POPOS_BACKUP_RECIPIENTS']?.split(' ')
  const dir = o.dir === undefined ? before['POPOS_BACKUP_DIR'] : checkDir(o.dir, layout.root)
  if (!recipients?.length || !dir) throw new UsageError('A first setup needs --recipient and --dir')
  const keepDays = o.keepDays ?? before['POPOS_BACKUP_KEEP_DAYS'] ?? '30'
  if (!/^[1-9]\d{0,3}$/.test(keepDays)) throw new UsageError('--keep-days must be a whole number of days')
  const send = o.send === undefined ? before['POPOS_BACKUP_SEND'] : checkSend(o.send)
  // age itself says whether each key is one, now and not on the first night.
  const age = await Age.ready()
  const trial = join(layout.dir, `.trial-${randomBytes(6).toString('hex')}`)
  try {
    await age.encrypt(Readable.from([Buffer.from('trial')]), trial, recipients, signal)
  } finally {
    rmSync(trial, { force: true })
  }
  const text = existsSync(settingsPath(layout)) ? readFileSync(settingsPath(layout), 'utf8') : '# Where copies of this installation go, written by ops/backup.ts setup. No secrets here (docs/backup.md).\n'
  writeFile(settingsPath(layout), setEnv(text, { POPOS_BACKUP_RECIPIENTS: recipients.join(' '), POPOS_BACKUP_DIR: dir, POPOS_BACKUP_KEEP_DAYS: keepDays, ...(send ? { POPOS_BACKUP_SEND: send } : {}) }))
  say(`Backups of ${slug} go to ${join(dir, slug)}, opened by ${recipients.length === 1 ? 'one key' : `${recipients.length} keys`} and kept ${keepDays} days`)
  if (!send) say(NOT_SENT)
  say(`Make the first one now: npm run backup -- run ${slug}`)
}

export const NOT_SENT = 'WARNING: no destination off this host is set (setup --send). If this host is lost, its copies are lost with it'

// The image the database already runs (deploy/compose.yaml), for reading volumes and checking dumps.
export const postgresImage = (): string => /image: (postgres:\S+@sha256:[0-9a-f]{64})/.exec(readFileSync(join(REPO, 'deploy', 'compose.yaml'), 'utf8'))![1]!

const databaseOf = (slug: string): string => `popos-${slug}-database-1`

async function checkVolumes(slug: string, id: string, run: Docker): Promise<void> {
  const volumes = await volumesOf(run, slug)
  for (const v of ['state', 'revocations'] as const) if (volumes.get(volumeName(slug, v)) !== id) throw new Error(`The volume ${volumeName(slug, v)} of installation ${id} is not on this Docker host`)
}

// One file of a volume, whether or not the server runs. The files are the server user's alone.
const fromVolume = (run: Docker, volume: string, file: string): Promise<string> =>
  run(['run', '--rm', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--cap-add', 'DAC_READ_SEARCH', '--user', '0', '--mount', `type=volume,src=${volume},dst=/from,readonly`, '--entrypoint', 'cat', postgresImage(), `/from/${file}`])

const BRAND_FILE = /^(?:brand\.json|art\/[A-Za-z0-9][\w.-]*\.png|legal\/[A-Za-z0-9][\w.-]*\.md)$/
export const isBrandFile = (path: string): boolean => BRAND_FILE.test(path)

// The files the server may read from a brand folder (src/server/brand.ts), and no other the folder happens to have.
export function brandFiles(dir: string): Record<string, string> {
  const names = ['', 'art', 'legal'].flatMap((sub) => (existsSync(join(dir, sub)) ? readdirSync(join(dir, sub)).map((name) => (sub ? `${sub}/${name}` : name)) : []))
  const files = names.filter(isBrandFile).filter((name) => {
    const stat = lstatSync(join(dir, name))
    return stat.isFile() && stat.size <= 256 * 1024
  })
  if (!files.includes('brand.json')) throw new Error(`The brand folder ${dir} has no brand.json`)
  return Object.fromEntries(files.sort().map((name) => [name, readFileSync(join(dir, name)).toString('base64')]))
}

function installationFiles(layout: Layout): { files: Record<string, string>; brand: Record<string, string> } {
  const files: Record<string, string> = {}
  for (const name of ['installation.env', 'postgres-password', 'settings.env', 'server.env']) {
    const path = join(layout.dir, name)
    if (existsSync(path)) files[name] = readFileSync(path, 'utf8')
    else if (name !== 'server.env') throw new Error(`${path} is missing, so a copy could not be opened`)
  }
  return { files, brand: brandFiles(readEnv(layout.settings)['POPOS_BRAND_DIR'] ?? '') }
}

async function readRegistry(slug: string, state: Pick<DatabaseState, 'installation'>, run: Docker): Promise<CheckedRegistry & { text: string }> {
  const own = state.installation!
  // docker's output comes trimmed.
  const text = `${await fromVolume(run, volumeName(slug, 'revocations'), `${own.id}.revocations.jsonl`)}\n`
  return { ...checkRegistry(text, own, `of ${slug}`), text }
}

async function backUp(slug: string, layout: Layout, settings: Settings, age: Age, c: Context): Promise<GoodCopy> {
  const identity = readIdentity(layout.identity)
  await checkVolumes(slug, identity.id, c.docker)
  const at = c.now()
  const container = databaseOf(slug)
  const session = `popos-backup-${randomBytes(6).toString('hex')}`
  return publish(join(settings.dir, slug), 'backups', at, async (dir) => {
    const before = installationFiles(layout)
    try {
      return await atOnePoint(container, c.signal, c.env, async (snapshot, point) => {
        const own = point.state.installation
        if (own?.id !== identity.id) throw new Error(`The database of ${slug} is installation ${String(own?.id)}, not ${identity.id}`)
        const serverKey = await fromVolume(c.docker, volumeName(slug, 'state'), 'server.key')
        if (createHash('sha256').update(Buffer.from(serverKey, 'base64')).digest('hex') !== own.keyFingerprint) throw new Error(`server.key of ${slug} is not the one its database names. A copy with it could not be opened`)
        // Read after the snapshot: a revocation is written here before its change commits, so this has every one the
        // snapshot shows.
        const registry = await readRegistry(slug, point.state, c.docker)
        if (registry.registry !== point.registry) throw new Error(`The revocation registry of ${slug} is not the one its database names`)

        // Session schemas hold linked phones' keys (docs/postgres-restore.md).
        const [, , list, database] = await together<unknown>(c.signal, (signal) => {
          const dump = start('docker', ['exec', '-e', `PGAPPNAME=${session}`, container, 'pg_dump', '-U', 'postgres', '-d', 'popos', '--format=custom', '--exclude-schema=wa_*', '--lock-wait-timeout=60s', `--snapshot=${snapshot}`], signal, c.env)
          dump.stdin.end()
          const check = (script: string): ReturnType<typeof start> => start('docker', ['run', '--rm', '-i', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--user', 'postgres', '--entrypoint', 'sh', postgresImage(), '-c', script], signal, c.env)
          const [toc, whole] = [check('pg_restore --list && cat > /dev/null'), check('pg_restore --file=/dev/null')]
          const listed: Buffer[] = []
          toc.stdout.on('data', (d: Buffer) => listed.push(d))
          whole.stdout.resume()
          return [dump.done, whole.done, toc.done.then(() => Buffer.concat(listed).toString()), age.encrypt(dump.stdout, join(dir, DATABASE_FILE), settings.recipients, signal, [toc.stdin, whole.stdin])]
        }) as [void, void, string, { plain: Sum; cipher: Sum }]
        const without = Object.keys(point.state.tables).filter((table) => !list.includes(` TABLE DATA ${table.replace('.', ' ')} `))
        if (without.length) throw new Error(`The dump lacks the rows of ${without.join(', ')}`)
        const after = installationFiles(layout)
        if (JSON.stringify(after) !== JSON.stringify(before)) throw new Error(`The settings or the brand of ${slug} changed during the copy. Run it again`)

        const mark = { id: registry.registry, ...markOf(registry.entries) }
        const manifest: Manifest = {
          format: 1, slug, takenAt: at, state: point.state, registry: mark, serverVersion: point.serverVersion,
          files: { ...before.files, 'server.key': serverKey }, brand: before.brand, database: database.plain
        }
        const { cipher } = await age.encrypt(Readable.from([Buffer.from(JSON.stringify(manifest))]), join(dir, MANIFEST_FILE), settings.recipients, c.signal)
        return { slug, installation: identity.id, registry: mark, files: { [DATABASE_FILE]: database.cipher, [MANIFEST_FILE]: cipher } }
      })
    } catch (error) {
      // Ending docker's client leaves what it started in the container.
      await output(start('docker', ['exec', '-i', container, 'psql', '-X', '-q', '-U', 'postgres', '-d', 'postgres'], AbortSignal.timeout(10_000), c.env), `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = '${session}';`).catch(() => undefined)
      throw error
    }
  })
}

const REGISTRY_IDENTITY = 'SELECT id, name, key_fingerprint AS "keyFingerprint" FROM meta.installation'

// The registry and, while the database answers, what each person may do now. With the database down the registry is
// still copied, checked against the last backup's or copy's own record of who it belongs to.
async function copyRegistry(slug: string, layout: Layout, settings: Settings, age: Age, c: Context, force: boolean): Promise<GoodCopy | undefined> {
  const { id } = readIdentity(layout.identity)
  await checkVolumes(slug, id, c.docker)
  const home = join(settings.dir, slug)
  const at = c.now()
  let people: string | undefined
  let named: InstallationIdentity | undefined
  const psql = new PsqlSession(databaseOf(slug), c.signal, c.env)
  try {
    named = (await psql.query<InstallationIdentity>(REGISTRY_IDENTITY)).rows[0]
    people = JSON.stringify(await readAccessList(psql))
    await psql.end()
  } catch (error) {
    psql.stop()
    c.signal.throwIfAborted()
    c.say(`WARNING: could not read from the database who may do what now, so this registry copy leaves it out: ${(error as Error).message}`)
  }
  const text = `${await fromVolume(c.docker, volumeName(slug, 'revocations'), `${id}.revocations.jsonl`)}\n`
  // Without the database, the file's own first line says who it belongs to; restore checks that against the backup.
  const own = named ?? (JSON.parse(text.split('\n')[0]!) as { installation: InstallationIdentity }).installation
  if (own.id !== id) throw new Error(`The database of ${slug} is installation ${own.id}, not ${id}`)
  const registry = checkRegistry(text, own, `of ${slug}`)
  const mark = { id: registry.registry, ...markOf(registry.entries) }
  const last = listCopies(home, 'registry').find(isGood)
  if (last && (last.index.registry.id !== mark.id || last.index.registry.count > mark.count || last.index.registry.sha256 !== markOf(registry.entries, last.index.registry.count).sha256)) {
    throw new Error(`The revocation registry of ${slug} is not a later one of its last copy, ${last.dir}. It lost entries or was replaced: find out why before anything else`)
  }
  const content = createHash('sha256').update(JSON.stringify([text, people ?? null])).digest('hex')
  if (!force && last?.index.content === content && at - last.index.takenAt < HOUR) return undefined
  return publish(home, 'registry', at, async (dir) => {
    const write = async (name: string, body: string): Promise<[string, Sum]> => [name, (await age.encrypt(Readable.from([Buffer.from(body)]), join(dir, name), settings.recipients, c.signal)).cipher]
    const files = [await write(REGISTRY_FILE, text), ...(people === undefined ? [] : [await write(PEOPLE_FILE, people)])]
    return { slug, installation: id, registry: mark, files: Object.fromEntries(files), content }
  })
}

// Sends what is not yet off the host, newest first. True when nothing is left.
async function send(slug: string, settings: Settings, kinds: Kind[], c: Context): Promise<boolean> {
  if (!settings.send) {
    c.say(NOT_SENT)
    return true
  }
  let all = true
  for (const kind of kinds) {
    for (const copy of listCopies(join(settings.dir, slug), kind).filter(isGood).filter((x) => x.sentAt === undefined)) {
      const name = `${slug}/${kind}/${copy.name}`
      try {
        await promisify(execFile)(checkSend(settings.send), [copy.dir, name], { signal: c.signal, timeout: SEND_LIMIT, maxBuffer: 1 << 24 })
        markSent(copy, c.now())
        c.say(`Sent off this host: ${name}`)
      } catch (error) {
        c.signal.throwIfAborted()
        // Another run sent it and then deleted it for its age.
        if (!existsSync(copy.dir)) continue
        c.say(`NOT sent off this host: ${name}. ${((error as { stderr?: string }).stderr?.trim() || (error as Error).message).slice(-2_000)}`)
        all = false
        break
      }
    }
  }
  return all
}

export function prune(slug: string, settings: Pick<Settings, 'dir' | 'send' | 'keepDays'>, kind: Kind, c: Context): void {
  const copies = listCopies(join(settings.dir, slug), kind)
  const days = kind === 'backups' ? settings.keepDays : REGISTRY_DAYS
  const lastPeople = copies.filter(isGood).find((x) => PEOPLE_FILE in x.index.files)
  const old = prunable(copies, { now: c.now(), days, atLeast: KEEP, sends: !!settings.send }).filter((x) => x !== lastPeople)
  for (const copy of old) discard(copy)
  if (old.length && kind === 'backups') c.say(`Deleted ${old.length} backup${old.length > 1 ? 's' : ''} older than ${days} days`)
  for (const copy of copies) if (copy.problem) c.say(`WARNING: ${copy.dir} is damaged: ${copy.problem}. It is kept for you to look at`)
}

// Another installation once had this slug: a restore would find both and refuse, so it's said now.
function onlyThisOnes(home: string, id: string): void {
  const other = (['backups', 'registry'] as const).flatMap((kind) => listCopies(home, kind)).find((copy) => copy.index && copy.index.installation !== id)
  if (other) throw new Error(`${home} has copies of another installation, ${other.index!.installation}. Move them somewhere else and run this again`)
}

const size = (bytes: number): string => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} kB` : `${(bytes / 1e6).toFixed(1)} MB`)

// True when the copies were made and, with a destination set, all of them are off this host.
export async function runBackup(slug: string, root: string, c: Context): Promise<boolean> {
  const layout = installed(root, slug)
  if (existsSync(layout.update)) {
    throw new Error(`An update of ${slug} is under way or did not finish, and its version may not stay. No backup was made`)
  }
  const settings = readSettings(layout, slug)
  onlyThisOnes(join(settings.dir, slug), readIdentity(layout.identity).id)
  const age = await Age.ready()
  const made = await backUp(slug, layout, settings, age, c)
  c.say(`Backup of ${slug} made and checked: ${made.dir} (${size(Object.values(made.index.files).reduce((n, f) => n + f.bytes, 0))})`)
  // The backup is good whatever happens to the registry's copy, so it still leaves the host.
  const registry = await copyRegistry(slug, layout, settings, age, c, true).catch((error: Error) => {
    c.signal.throwIfAborted()
    c.say(`The revocation registry was NOT copied: ${error.message}`)
  })
  if (registry) c.say(`Revocation registry copied: ${registry.dir}`)
  const sent = await send(slug, settings, ['backups', 'registry'], c)
  prune(slug, settings, 'backups', c)
  prune(slug, settings, 'registry', c)
  return sent && !!registry
}

export async function runRegistry(slug: string, root: string, c: Context): Promise<boolean> {
  const layout = installed(root, slug)
  const settings = readSettings(layout, slug)
  onlyThisOnes(join(settings.dir, slug), readIdentity(layout.identity).id)
  const made = await copyRegistry(slug, layout, settings, await Age.ready(), c, false)
  c.say(made ? `Revocation registry copied: ${made.dir}` : 'The revocation registry has not changed since the last copy')
  const sent = await send(slug, settings, ['registry'], c)
  prune(slug, settings, 'registry', c)
  return sent
}

// How old the copies of an installation are, and whether they go anywhere off this host.
export function copiesOf(slug: string, root: string, o: { maxHours: number; now: number }): { rows: ReturnType<typeof freshness>; sends: boolean } {
  const settings = readSettings(installed(root, slug), slug)
  return { rows: freshness(join(settings.dir, slug), o), sends: settings.send !== undefined }
}

// True when every copy is recent and whole, here and off the host. Without a destination it never is: what an earlier
// one took only grows old.
export function runStatus(slug: string, root: string, maxHours: number, c: Pick<Context, 'say' | 'now'>): boolean {
  const now = c.now()
  const { rows, sends } = copiesOf(slug, root, { maxHours, now })
  for (const row of rows) c.say(`${row.ok ? 'ok   ' : 'STALE'} ${row.what.padEnd(23)} ${row.at === undefined ? 'never' : `${((now - row.at) / HOUR).toFixed(1)} h ago (${copyName(row.at)})`}`)
  for (const { damaged } of rows) if (damaged) c.say(`WARNING: ${damaged.dir}, the newest copy, is damaged: ${damaged.problem}`)
  if (!sends) c.say(NOT_SENT)
  return sends && rows.every((row) => row.ok)
}

// Runs one command until it ends or is told to stop. Stopping removes what was half made before leaving.
export async function command(usage: string, fn: (signal: AbortSignal) => Promise<boolean | void>): Promise<void> {
  process.umask(0o077)
  const stop = new AbortController()
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, () => stop.abort(new Error('Interrupted')))
  try {
    if (process.argv.slice(2).some((a) => a === '--help' || a === '-h')) return console.log(usage)
    checkPlatform()
    if ((await fn(stop.signal)) === false) process.exitCode = 1
  } catch (error) {
    console.error(error instanceof Error ? error.message : error)
    if (error instanceof UsageError) console.error(`\n${usage}`)
    process.exitCode = error instanceof UsageError ? 2 : 1
  }
}

async function main(signal: AbortSignal): Promise<boolean | void> {
  let parsed
  try {
    parsed = parseArgs({
      args: process.argv.slice(2), allowPositionals: true,
      options: { root: { type: 'string' }, recipient: { type: 'string', multiple: true }, dir: { type: 'string' }, send: { type: 'string' }, 'keep-days': { type: 'string' }, 'max-hours': { type: 'string' } }
    })
  } catch (error) {
    throw new UsageError((error as Error).message)
  }
  const { values: v, positionals: [verb, what, ...rest] } = parsed
  if (!verb || !what || rest.length) throw new UsageError('Give a command and one slug, or a file for key')
  const root = v.root ?? join(homedir(), '.config', 'popos', 'installations')
  const c: Context = { signal, say: console.log, docker: dockerUntil(signal), env: dockerEnv(process.env), now: Date.now }
  if (verb === 'key') return key(what, root, c.say)
  const slug = checkSlug(what)
  if (verb === 'setup') {
    return setup(slug, root, {
      ...(v.recipient ? { recipients: v.recipient } : {}), ...(v.dir === undefined ? {} : { dir: v.dir }), ...(v.send === undefined ? {} : { send: v.send }), ...(v['keep-days'] === undefined ? {} : { keepDays: v['keep-days'] })
    }, c)
  }
  if (verb === 'run') return runBackup(slug, root, c)
  if (verb === 'registry') return runRegistry(slug, root, c)
  if (verb === 'status') {
    const hours = Number(v['max-hours'] ?? 24)
    if (!(hours > 0)) throw new UsageError('--max-hours must be a number of hours')
    return runStatus(slug, root, hours, c)
  }
  throw new UsageError(`There is no command ${verb}`)
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) await command(USAGE, main)
