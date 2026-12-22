// The revocation registry of an installation whose data lives in PostgreSQL (docs/postgres-restore.md): every
// change that took people out of a conversation, closed a channel, handed a closed one on or deleted an agent,
// written outside the installation's directory and apart from its copies, before the change commits. A copy holds the database at one point; the registry
// holds what was taken away since, so restoring the copy can take it away again even when the original is gone.
//
// The file is <dir>/<installation id>.revocations.jsonl, one JSON object per line: first the installation it
// belongs to (id, name and key fingerprint) and the registry's own random id, which the installation's database
// keeps too (meta.revocation_registry); then each revocation, numbered from 1; last, a closing line with the
// number of revocations and the SHA-256 of everything before it. Recording one writes the whole file anew next
// to it, forces it to disk and renames it over the old one, so the file is always one or the other, whole.
//
// A file that is missing, can't be read, lacks its closing line, whose numbers, count or checksum don't match,
// or that names another installation is refused as a whole: nothing is recorded to it and no copy is restored
// with it. The checksum catches accidental damage, a cut and lost lines; it is not a signature, so whoever can
// replace the file can replace it with another whole one. Keep it where only the installation's server writes.
// One process records to it at a time.
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, fsyncSync, linkSync, lstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import type { Pool } from 'pg'
import type { InstallationIdentity } from './installation'
import { transaction } from './transaction'

const MEMBERSHIP_FORMAT = 1
const DELETION_FORMAT = 2
const AGENT_DELETION_FORMAT = 3
// An entry that takes no one out: a channel closed to everyone then here, or a closed one handed on.
const NO_ONE_OUT_FORMAT = 4
export const INSTALLATION_ID = /^[A-Za-z0-9-]{1,64}$/
const REGISTRY = /^[0-9a-f]{16}$/

// One change that took people out of a channel: who left, who reads it from then on, and when. The id is also
// written to the installation's database, in the same transaction as the change (channel_revocations).
export interface ChannelRevocation {
  id: string
  conversationId: string
  removed: string[]
  members: string[]
  deleted?: true // erase the whole conversation on restore, including an agent DM
  keeper?: string // who looks after it from then on, when that changed
  closed?: true // an open channel closed with no one left out, so whoever comes later doesn't read it
  at: number
}

export interface AgentDeletion {
  id: string
  agentId: string
  at: number
  conversationId?: never
}

export type Revocation = ChannelRevocation | AgentDeletion

const formatFor = (r: Revocation): number => 'agentId' in r ? AGENT_DELETION_FORMAT : r.deleted ? DELETION_FORMAT : r.removed.length ? MEMBERSHIP_FORMAT : NO_ONE_OUT_FORMAT

interface Header {
  format: number
  installation: InstallationIdentity
  registry: string
}

interface Entry {
  seq: number
  revocation: Revocation
}

interface End {
  end: number
  sha256: string
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === 'string' && s.length > 0)

function validRevocation(r: unknown): r is Revocation {
  const v = r as Partial<ChannelRevocation> | null
  if (!v || typeof v !== 'object' || typeof v.id !== 'string' || !v.id.length || !Number.isFinite(v.at)) return false
  // An entry must have exactly one meaning, even when read from a damaged registry.
  if ('agentId' in v) return typeof v.agentId === 'string' && v.agentId.trim().length > 0 && Number.isSafeInteger(v.at) &&
    Object.keys(v).every((key) => key === 'agentId' || key === 'id' || key === 'at')
  return typeof v.conversationId === 'string' && v.conversationId.length > 0 && strings(v.removed) && strings(v.members) &&
    (v.removed.length > 0 || (!v.deleted && v.members.length > 0 && (v.closed === true || v.keeper !== undefined))) &&
    (v.closed === undefined || (v.closed === true && !v.deleted)) &&
    (v.deleted === undefined || (v.deleted === true && !v.members.length && v.keeper === undefined)) &&
    (v.keeper === undefined || (v.members.includes(v.keeper) && !v.removed.includes(v.keeper)))
}

// The lines of a registry, its closing line added.
const whole = (lines: string[]): string => {
  const body = lines.map((l) => l + '\n').join('')
  const end: End = { end: lines.length - 1, sha256: sha256(body) }
  return body + JSON.stringify(end) + '\n'
}

function syncDirectory(dir: string): void {
  const fd = openSync(dir, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

// Writes `text` to a new file next to `path`, forces it to disk, then puts it in place of `path` at once: over
// the old file when `replace`, otherwise only where there is none yet.
function writeWhole(path: string, text: string, replace: boolean): void {
  const temp = join(dirname(path), `.${randomBytes(6).toString('hex')}.tmp`)
  let made = false
  try {
    const fd = openSync(temp, 'wx', 0o600)
    made = true
    try {
      writeFileSync(fd, text)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    if (replace) renameSync(temp, path)
    else linkSync(temp, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`Refusing to start the revocation registry ${path}: it already exists`, { cause: error })
    throw error
  } finally {
    // Gone once renamed; otherwise, never left behind.
    if (made) rmSync(temp, { force: true })
  }
  syncDirectory(dirname(path))
}

export class RevocationLog {
  private constructor(
    readonly path: string,
    readonly identity: InstallationIdentity,
    // The registry's own id, which the installation's database and its copies keep too.
    readonly registry: string
  ) {}

  // Where an installation's registry lives in `dir`.
  static fileIn(dir: string, installationId: string): string {
    if (!INSTALLATION_ID.test(installationId)) throw new Error(`${installationId} is not an installation id a registry can be named after`)
    return join(resolve(dir), `${installationId}.revocations.jsonl`)
  }

  // Starts the registry of this installation in `dir`, an existing directory. One already there is refused: a
  // registry is never started over.
  static create(dir: string, identity: InstallationIdentity): RevocationLog {
    const folder = resolve(dir)
    const stat = lstatSync(folder, { throwIfNoEntry: false })
    if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error(`${folder} is not a directory for a revocation registry`)
    const path = RevocationLog.fileIn(folder, identity.id)
    const header: Header = { format: MEMBERSHIP_FORMAT, installation: { id: identity.id, name: identity.name, keyFingerprint: identity.keyFingerprint }, registry: randomBytes(8).toString('hex') }
    writeWhole(path, whole([JSON.stringify(header)]), false)
    return new RevocationLog(path, header.installation, header.registry)
  }

  // The registry of this installation in `dir`, once it is checked whole. A missing, damaged or unreadable one,
  // or one of another installation, is refused.
  static open(dir: string, identity: InstallationIdentity): RevocationLog {
    const path = RevocationLog.fileIn(dir, identity.id)
    return new RevocationLog(path, identity, check(path, identity).registry)
  }

  // Every revocation recorded, oldest first, once the whole file is checked again.
  read(): Revocation[] {
    return this.current().entries
  }

  // Records a revocation and forces it to disk. Called before the change commits: if this throws, the change
  // must not commit.
  record(revocation: Revocation): void {
    if (!validRevocation(revocation)) throw new Error('Refusing to record an incomplete revocation')
    const { lines, entries } = this.current()
    if (entries.some((e) => e.id === revocation.id)) throw new Error(`Revocation ${revocation.id} is already in ${this.path}`)
    // Raise the format atomically with the first entry that needs it. Older readers
    // must refuse the whole registry even after a later change to membership.
    const header = JSON.parse(lines[0]!) as Header
    const format = formatFor(revocation)
    if (format > header.format) lines[0] = JSON.stringify({ ...header, format })
    const entry: Entry = { seq: entries.length + 1, revocation }
    writeWhole(this.path, whole([...lines, JSON.stringify(entry)]), true)
  }

  private current(): { lines: string[]; entries: Revocation[] } {
    const read = check(this.path, this.identity)
    if (read.registry !== this.registry) throw new Error(`The revocation registry ${this.path} was started over since it was opened; refusing to use it`)
    return read
  }
}

function refuseRegistry(name: string, why: string, cause?: unknown): never {
  throw new Error(`The revocation registry ${name} cannot be used: ${why}`, cause ? { cause } : undefined)
}

// How far a registry goes: its first `count` revocations. A registry only grows, so a later one of the same
// installation has every earlier one's mark.
export interface RegistryMark {
  count: number
  sha256: string
}

export const markOf = (entries: Revocation[], count = entries.length): RegistryMark => ({ count, sha256: sha256(JSON.stringify(entries.slice(0, count))) })

// The registry's lines (without the closing one), its id and revocations, or why it can't be used.
function check(path: string, identity: InstallationIdentity): CheckedRegistry {
  const refuse = (why: string, cause?: unknown): never => refuseRegistry(path, why, cause)
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (!stat) refuse('it is missing')
  if (!stat!.isFile()) refuse('it is not a file')
  let text = ''
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    refuse(`it cannot be read (${(error as NodeJS.ErrnoException).code ?? 'error'})`, error)
  }
  return checkRegistry(text, identity, path)
}

export interface CheckedRegistry {
  lines: string[]
  registry: string
  entries: Revocation[]
}

// The same for a registry's text, wherever it came from. `name` is what a refusal calls it.
export function checkRegistry(text: string, identity: InstallationIdentity, name: string): CheckedRegistry {
  const refuse = (why: string, cause?: unknown): never => refuseRegistry(name, why, cause)
  if (!text.endsWith('\n')) refuse('it is empty or ends in a partial line')
  const all = text.slice(0, -1).split('\n')
  const parse = (n: number): Record<string, unknown> => {
    try {
      const value = JSON.parse(all[n]!) as unknown
      if (value && typeof value === 'object') return value as Record<string, unknown>
    } catch (error) {
      return refuse(`line ${n + 1} is not JSON`, error)
    }
    return refuse(`line ${n + 1} is not an object`)
  }
  if (all.length < 2) refuse('it has no closing line')
  const end = parse(all.length - 1) as Partial<End>
  const lines = all.slice(0, -1)
  if (typeof end.end !== 'number' || typeof end.sha256 !== 'string') refuse('its last line is not its closing line: it was cut or damaged')
  if (end.end !== lines.length - 1) refuse(`it holds ${lines.length - 1} revocations, not the ${String(end.end)} its closing line counts`)
  if (end.sha256 !== sha256(lines.map((l) => l + '\n').join(''))) refuse('its checksum does not match: it was damaged')
  const header = parse(0) as Partial<Header>
  if (header.format !== MEMBERSHIP_FORMAT && header.format !== DELETION_FORMAT && header.format !== AGENT_DELETION_FORMAT && header.format !== NO_ONE_OUT_FORMAT) refuse(`its format ${String(header.format)} is unknown`)
  if (typeof header.registry !== 'string' || !REGISTRY.test(header.registry)) refuse('it names no registry id')
  const own = header.installation
  if (own?.id !== identity.id || own.name !== identity.name || own.keyFingerprint !== identity.keyFingerprint) {
    refuse(`it belongs to installation ${String(own?.id)}, not to ${identity.id} with this key`)
  }
  const entries: Revocation[] = []
  const seen = new Set<string>()
  for (let n = 1; n < lines.length; n++) {
    const entry = parse(n) as Partial<Entry>
    if (entry.seq !== n) refuse(`line ${n + 1} is numbered ${String(entry.seq)}, not ${n}`)
    if (!validRevocation(entry.revocation)) refuse(`line ${n + 1} is not a complete revocation`)
    if (formatFor(entry.revocation!) > header.format!) refuse(`its format does not support line ${n + 1}`)
    if (seen.has(entry.revocation!.id)) refuse(`revocation ${entry.revocation!.id} is there twice`)
    seen.add(entry.revocation!.id)
    entries.push(entry.revocation!)
  }
  return { lines, registry: header.registry!, entries }
}

// The installation's registry in `dir`, claimed for its database with the migration credentials (the application
// role only reads meta): started there, and its id recorded in meta.revocation_registry, only while the database
// names none. Once it names one, that one must be in `dir`, whole and this installation's: one missing, damaged,
// started over or of another installation is refused, never replaced. A registry started by a start cut short
// before the database took its id is the one taken. `label` names the installation in what is refused.
export async function claimRegistry(pool: Pool, identity: InstallationIdentity, dir: string, label = identity.id): Promise<RevocationLog> {
  return transaction(pool, async (admin) => {
    // Two first starts must agree on the file as well as the row, even when neither exists yet.
    await admin.query('LOCK TABLE meta.revocation_registry IN SHARE ROW EXCLUSIVE MODE')
    return claimRegistryLocked(admin, identity, dir, label)
  })
}

async function claimRegistryLocked(admin: Pick<Pool, 'query'>, identity: InstallationIdentity, dir: string, label: string): Promise<RevocationLog> {
  const registryOf = async (): Promise<string | undefined> => (await admin.query<{ registry: string }>('SELECT registry FROM meta.revocation_registry')).rows[0]?.registry
  const named = await registryOf()
  const there = !!lstatSync(RevocationLog.fileIn(dir, identity.id), { throwIfNoEntry: false })
  if (named && !there) throw new Error(`The revocation registry of ${label} (${named}) is missing from ${dir}; refusing to start another`)
  const log = there ? RevocationLog.open(dir, identity) : RevocationLog.create(dir, identity)
  if (!named) await admin.query('INSERT INTO meta.revocation_registry (registry, created_at) VALUES ($1, $2) ON CONFLICT (singleton) DO NOTHING', [log.registry, Date.now()])
  const kept = await registryOf()
  if (kept !== log.registry) throw new Error(`The database of ${label} names revocation registry ${String(kept)}, not ${log.registry} in ${dir}; refusing to use it`)
  return log
}
