// A copy of one installation of the PostgreSQL proof (docs/postgres-restore.md), and its restoration in a
// new, empty proof root on a server of its own.
//
// A copy is a directory with the database (pg_dump's custom format), the installation's secrets (its server
// key and its passwords) and, written last, backup.json: the installation's identity, the migrations, the
// number of rows and a digest of each table, and the size and checksum of each file. The identity, the rows
// and the dump come from one exported snapshot, so they are the same recovery point even while the
// installation keeps writing. The directory and its files are the owner's alone, and its .gitignore keeps
// them out of Git.
//
// Restoring reads only the copy and the installation's revocation registry (src/core/postgres/revocations.ts),
// kept apart from both the copy and the original: never the original's directory or server. It refuses a copy
// that is missing a file or whose files don't match backup.json, and a registry that is missing, damaged, of
// another installation or another than the copy's, before it touches anything. It then marks a new root,
// starts a new server with its own container, volume and port, restores the dump, checks that every table
// holds what the copy says and applies this code's missing migrations. Then, in one transaction and before
// anyone can sign in: every revocation of the registry that the copy doesn't hold is taken away again, every
// key the copy held stops opening anything, and every invite still open in it is taken back. Only then does it
// set up the application's role, start the installation as its server would, with the application's
// credentials, and write installation.json, which is what makes the installation usable. Any failure on the
// way removes the container, the volume and the files it made. People still here get new keys one by one
// (reissueKey).
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, createReadStream, createWriteStream, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmdirSync, rmSync, type Stats, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { eq, inArray, isNotNull, sql } from 'drizzle-orm'
import pg from 'pg'
import type { Pool, PoolClient } from 'pg'
import { hashSecret, newKey } from '../../src/core/people-rules'
import { retireAgent } from '../../src/core/postgres/agent-deletion'
import { ensureKeeper } from '../../src/core/postgres/channel-keeper'
import { eraseConversation } from '../../src/core/postgres/conversation-removal'
import { drizzleOn } from '../../src/core/postgres/drizzle'
import { agentQuestions, agentReplies, agents, documentFolderAgentAccess, documentFolders, routines, skills, toolApprovals, whatsappNumbers } from '../../src/core/postgres/schema'
import { keyFingerprint } from '../../src/core/postgres/installation'
import { loadMigrations, migrate } from '../../src/core/postgres/migrations'
import { RevocationLog } from '../../src/core/postgres/revocations'
import { transaction } from '../../src/core/postgres/transaction'
import {
  cleanProof,
  connection,
  ensureRoot,
  ensureServer,
  freePort,
  homeOf,
  inside,
  INSTALLATION_FILE,
  INSTALLATIONS,
  loadProof,
  ownedContainer,
  POSTGRES_IMAGE,
  proofInstallation,
  type ProofInstallation,
  type ProofSecrets,
  SECRETS_FILE,
  setUpRoles,
  startInstallation,
  type StoredInstallation
} from './postgres-proof'

const MARKER = 'copy.json'
const MANIFEST = 'backup.json'
const DUMP = 'database.dump'
const IGNORE = '.gitignore'
const FORMAT = 1
// The schemas a copy holds: the installation's tables, and its identity and record of migrations.
const SCHEMAS = ['public', 'meta']

// What a table holds: its number of rows and a digest of their content.
export interface TableState {
  rows: number
  digest: string
}

// What a database holds at one point: who it belongs to, the migrations applied and each table.
export interface DatabaseState {
  installation: { id: string; name: string; keyFingerprint: string } | null
  migrations: { version: number; name: string; checksum: string }[]
  tables: Record<string, TableState>
}

export interface BackupManifest {
  format: number
  takenAt: number
  image: string
  serverVersion: string
  installation: { id: string; name: string; keyFingerprint: string }
  // The id of the revocation registry the installation recorded to at the recovery point.
  registry: string
  migrations: DatabaseState['migrations']
  tables: Record<string, TableState>
  files: Record<string, { bytes: number; sha256: string }>
}

export interface BackupOptions {
  // Called once the recovery point is fixed and before the dump is written: what changes from here on is not
  // in the copy.
  onSnapshot?: () => void | Promise<void>
}

export interface RestoreReport {
  root: string
  installation: ProofInstallation
  manifest: BackupManifest
  applied: number[]
  // The registry's revocations the copy didn't hold, taken away again, by id; the keys that stopped opening
  // anything and the invites taken back.
  reapplied: string[]
  keysRevoked: number
  invitesRevoked: number
  serverVersion: string
  // How long each step took, in milliseconds, and the whole restoration.
  timings: { check: number; server: number; restore: number; verify: number; total: number }
}

function lstat(path: string): Stats | undefined {
  try {
    return lstatSync(path)
  } catch {
    return undefined
  }
}

function sha256(path: string): string {
  const hash = createHash('sha256')
  const block = Buffer.allocUnsafe(64 * 1024)
  const fd = openSync(path, 'r')
  try {
    for (;;) {
      const n = readSync(fd, block)
      if (!n) return hash.digest('hex')
      hash.update(block.subarray(0, n))
    }
  } finally {
    closeSync(fd)
  }
}

// Only the proof's own installations: the names its containers, volumes and cleaning know.
function proofName(name: unknown): string {
  if (typeof name !== 'string' || !(INSTALLATIONS as readonly string[]).includes(name)) throw new Error(`${String(name)} is not an installation of the proof (${INSTALLATIONS.join(', ')})`)
  return name
}

// A directory the copy or the restoration will create: it must not exist yet, so nothing is ever written over,
// and its parent must.
function newDirectory(dir: string, what: string): string {
  const path = resolve(dir)
  if (lstat(path)) throw new Error(`Refusing ${path} for ${what}: it already exists; give a new directory`)
  if (!lstat(dirname(path))?.isDirectory()) throw new Error(`Refusing ${path} for ${what}: its parent directory does not exist`)
  return path
}

// What the database holds, read by a superuser in the caller's transaction: the identity, the migrations, and
// for each table in SCHEMAS its rows and a digest of them, in an order that doesn't depend on how they are
// stored. No table or migration is named here, so the state covers whatever the migrations created.
export async function databaseState(db: Pool | PoolClient): Promise<DatabaseState> {
  const installation = (await db.query<{ id: string; name: string; key_fingerprint: string }>('SELECT id, name, key_fingerprint FROM meta.installation')).rows[0]
  const migrations = (await db.query<{ version: number; name: string; checksum: string }>('SELECT version, name, checksum FROM meta.schema_migrations ORDER BY version')).rows
  const { rows: names } = await db.query<{ schema: string; name: string; binary: boolean }>(
    `SELECT n.nspname AS schema, c.relname AS name,
            EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.atttypid = 'bytea'::regtype AND NOT a.attisdropped) AS binary
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') AND n.nspname = ANY($1) ORDER BY 1, 2`,
    [SCHEMAS]
  )
  const tables: Record<string, TableState> = {}
  for (const { schema, name, binary } of names) {
    // Aggregate short digests for tables with file bytes. Concatenating their hex strings can exceed
    // the size of a PostgreSQL text value. Keep the original digest for pre-attachment copies.
    const row = binary ? 'md5(t::text)' : 't::text'
    const table = `${pg.escapeIdentifier(schema)}.${pg.escapeIdentifier(name)}`
    const { rows } = await db.query<{ rows: string; digest: string | null }>(`SELECT count(*) AS rows, md5(string_agg(${row}, E'\\n' ORDER BY ${row})) AS digest FROM ${table} t`)
    tables[`${schema}.${name}`] = { rows: Number(rows[0]!.rows), digest: rows[0]!.digest ?? '' }
  }
  return {
    installation: installation ? { id: installation.id, name: installation.name, keyFingerprint: installation.key_fingerprint } : null,
    migrations: migrations.map((m) => ({ version: Number(m.version), name: m.name, checksum: m.checksum })),
    tables
  }
}

// Runs a program in the installation's container, the admin password passed through the environment, with
// its standard input or output tied to a file.
async function inContainer(installation: ProofInstallation, args: string[], io: { from: string } | { to: string }): Promise<void> {
  await ownedContainer(installation)
  const env = { ...process.env, PGPASSWORD: installation.secrets.adminPassword }
  const child = spawn('docker', ['exec', '--interactive', '--env', 'PGPASSWORD', installation.container, ...args], { env, stdio: ['pipe', 'pipe', 'pipe'] })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (chunk: string) => void (stderr += chunk))
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  let moved: Promise<void>
  if ('from' in io) {
    moved = pipeline(createReadStream(io.from), child.stdin)
    child.stdout.resume()
  } else {
    child.stdin.end()
    moved = pipeline(child.stdout, createWriteStream(io.to, { mode: 0o600, flags: 'wx' }))
  }
  // A program that stops early breaks the pipe: its own error says more than the pipe's.
  const [code, failed] = await Promise.all([exited, moved.then(() => undefined, (error: Error) => error)])
  if (code !== 0) throw new Error(`${args[0]} failed in ${installation.container}: ${stderr.trim() || `exit code ${code}`}`)
  if (failed) throw failed
}

// The connection options of a program run inside the container, from what the installation connects with.
function clientArgs(installation: ProofInstallation): string[] {
  const admin = connection(installation, 'admin')
  return ['--host=localhost', `--username=${admin.user}`, `--dbname=${admin.database}`]
}

// Copies the installation `name` of the proof in `root` to `dir`, a directory this creates. Its identity
// files must be the ones its database holds; the copy is refused otherwise.
export async function backupInstallation(root: string, name: string, dir: string, options: BackupOptions = {}): Promise<BackupManifest> {
  proofName(name)
  const path = newDirectory(dir, 'a copy')
  const installation = loadProof(root, [name])[0]!
  mkdirSync(path, { mode: 0o700 })
  try {
    // Before anything else: the copy holds keys and passwords, and only a directory marked as a copy is ever
    // emptied by discardBackup.
    writeFileSync(join(path, MARKER), JSON.stringify({ copy: randomBytes(8).toString('hex') }) + '\n', { mode: 0o600, flag: 'wx' })
    writeFileSync(join(path, IGNORE), '*\n', { flag: 'wx' })
    const admin = new pg.Pool(connection(installation, 'admin'))
    admin.on('error', () => undefined)
    let state: DatabaseState
    let serverVersion: string
    let takenAt: number
    let registry: string
    try {
      const client = await admin.connect()
      try {
        // The recovery point: the identity, the rows and the dump are all read from this one snapshot.
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
        const snapshot = (await client.query<{ id: string }>('SELECT pg_export_snapshot() AS id')).rows[0]!.id
        takenAt = Date.now()
        serverVersion = (await client.query<{ server_version: string }>('SHOW server_version')).rows[0]!.server_version
        state = await databaseState(client)
        const own = state.installation
        if (own?.id !== installation.identity.id || own.keyFingerprint !== installation.identity.keyFingerprint) {
          throw new Error(`The database of ${name} does not hold the identity and key of its files; refusing to copy them together`)
        }
        // No copy can be restored without the registry it was taken with.
        const named = (await client.query<{ registry: string }>('SELECT registry FROM meta.revocation_registry')).rows[0]?.registry
        if (!named) throw new Error(`The database of ${name} names no revocation registry; prepare it first`)
        registry = named
        await options.onSnapshot?.()
        // Session schemas contain linked device keys. Exclude them at the source. Naming
        // public explicitly would ask pg_restore to create the target's default schema again.
        await inContainer(installation, ['pg_dump', ...clientArgs(installation), '--exclude-schema=wa_*', '--format=custom', `--snapshot=${snapshot}`], { to: join(path, DUMP) })
        await client.query('COMMIT')
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        client.release()
      }
    } finally {
      await admin.end()
    }
    writeFileSync(join(path, SECRETS_FILE), JSON.stringify(installation.secrets, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    const files = Object.fromEntries([DUMP, SECRETS_FILE].map((file) => [file, { bytes: lstatSync(join(path, file)).size, sha256: sha256(join(path, file)) }]))
    const manifest: BackupManifest = {
      format: FORMAT,
      takenAt,
      image: POSTGRES_IMAGE,
      serverVersion,
      installation: state.installation!,
      registry,
      migrations: state.migrations,
      tables: state.tables,
      files
    }
    // Last: a copy without it is incomplete, and restoring refuses it.
    writeFileSync(join(path, MANIFEST), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    return manifest
  } catch (error) {
    if (lstat(join(path, MARKER))) discardBackup(path)
    else rmdirSync(path)
    throw error
  }
}

// The copy's manifest and secrets, once every file it lists is there and matches it. Touches nothing.
export function checkBackup(dir: string): { path: string; manifest: BackupManifest; secrets: ProofSecrets } {
  const path = resolve(dir)
  const stat = lstat(path)
  if (!stat?.isDirectory() || stat.isSymbolicLink()) throw new Error(`${path} is not a directory`)
  const manifestStat = lstat(join(path, MANIFEST))
  if (!manifestStat?.isFile()) throw new Error(`${path} holds no complete copy: ${MANIFEST} is missing`)
  let manifest: BackupManifest
  try {
    manifest = JSON.parse(readFileSync(join(path, MANIFEST), 'utf8')) as BackupManifest
  } catch (error) {
    throw new Error(`${MANIFEST} in ${path} cannot be read: ${(error as Error).message}`, { cause: error })
  }
  if (manifest.format !== FORMAT) throw new Error(`${path} holds a copy in format ${String(manifest.format)}, not ${FORMAT}`)
  if (typeof manifest.installation?.id !== 'string') throw new Error(`${MANIFEST} in ${path} names no installation`)
  proofName(manifest.installation.name)
  for (const file of [DUMP, SECRETS_FILE]) {
    const expected = manifest.files?.[file]
    const got = lstat(join(path, file))
    if (!expected || !got?.isFile()) throw new Error(`${path} holds no complete copy: ${file} is missing`)
    if (got.size !== expected.bytes || sha256(join(path, file)) !== expected.sha256) throw new Error(`${file} in ${path} does not match ${MANIFEST}: the copy is incomplete or damaged`)
  }
  const secrets = JSON.parse(readFileSync(join(path, SECRETS_FILE), 'utf8')) as ProofSecrets
  if (![secrets.adminPassword, secrets.appPassword, secrets.serverKey].every((s) => typeof s === 'string' && s.length > 0)) throw new Error(`${SECRETS_FILE} in ${path} is not complete`)
  if (keyFingerprint(Buffer.from(secrets.serverKey, 'base64')) !== manifest.installation.keyFingerprint) throw new Error(`The server key in ${path} is not the installation's`)
  return { path, manifest, secrets }
}

function sameState(restored: DatabaseState, manifest: BackupManifest): string | undefined {
  if (JSON.stringify(restored.installation) !== JSON.stringify(manifest.installation)) return 'the installation identity differs'
  if (JSON.stringify(restored.migrations) !== JSON.stringify(manifest.migrations)) return 'the migrations differ'
  const names = new Set([...Object.keys(restored.tables), ...Object.keys(manifest.tables)])
  for (const name of [...names].sort()) {
    const a = restored.tables[name]
    const b = manifest.tables[name]
    if (!a || !b) return `${name} is ${a ? 'not in the copy' : 'missing'}`
    if (a.rows !== b.rows) return `${name} holds ${a.rows} rows, not the copy's ${b.rows}`
    if (a.digest !== b.digest) return `${name} holds other rows than the copy`
  }
  return undefined
}

// The installation's revocation registry in `dir`, for this copy: its own, whole, the one the copy was taken
// with, and kept apart from the copy and the new root.
function registryFor(dir: string, manifest: BackupManifest, copy: string, target: string): RevocationLog {
  const file = RevocationLog.fileIn(dir, manifest.installation.id)
  if (inside(file, copy) || inside(copy, dirname(file)) || inside(file, target) || inside(target, dirname(file))) throw new Error(`Refusing the revocation registry ${file}: it must be kept apart from the copy and the restored installation`)
  if (typeof manifest.registry !== 'string' || !manifest.registry) throw new Error('The copy names no revocation registry; it cannot be restored safely')
  const log = RevocationLog.open(dir, manifest.installation)
  if (log.registry !== manifest.registry) throw new Error(`The revocation registry ${file} is ${log.registry}, not ${manifest.registry} the copy was taken with; refusing it`)
  return log
}

// Before anyone signs in to a restored database: takes away again the registry's revocations the copy doesn't
// hold, in the order they were recorded, and records them as done; then makes every key the copy held stop
// opening anything and takes back every invite still open. All in one transaction. A revocation the copy holds
// and the registry doesn't means the registry is not complete for this copy, and nothing is done.
//
// Taking one away again never gives anyone more than the copy did: from a closed channel, it takes out who the
// revocation took out; an open channel becomes closed, with the people the revocation left in it, among those
// still here. Changes that gave access after the copy are not in the registry and are not redone.
async function reconcile(admin: Pool, log: RevocationLog, now: number): Promise<{ reapplied: string[]; keysRevoked: number; invitesRevoked: number }> {
  const recorded = log.read()
  return transaction(admin, async (c) => {
    const held = (await c.query<{ id: string; conversation_id: string | null; agent_id: string | null }>(
      `SELECT id, conversation_id, NULL::text AS agent_id FROM channel_revocations
       UNION ALL SELECT id, NULL, agent_id FROM agent_revocations`
    )).rows
    const known = new Map(recorded.map((r) => [r.id, r]))
    const missing = held.filter((row) => {
      const entry = known.get(row.id)
      return !entry || ('agentId' in entry ? entry.agentId !== row.agent_id : entry.conversationId !== row.conversation_id)
    }).map((row) => row.id)
    if (missing.length) throw new Error(`The revocation registry ${log.path} lacks ${missing.length} revocation(s) the copy holds (${missing.slice(0, 3).join(', ')}); refusing it`)
    const done = new Set(held.map((row) => row.id))
    const reapplied: string[] = []
    for (const r of recorded) {
      if (done.has(r.id)) continue
      if ('agentId' in r) {
        // Even an agent created after this snapshot counts as reconciled. Never recreate it.
        await retireAgent(c, r.agentId, r.at)
        await c.query('INSERT INTO agent_revocations (id, agent_id, at) VALUES ($1, $2, $3)', [r.id, r.agentId, r.at])
        reapplied.push(r.id)
        continue
      }
      const conv = (await c.query<{ kind: string; closed: boolean; pair: boolean }>('SELECT kind, closed, pair FROM conversations WHERE id = $1 FOR UPDATE', [r.conversationId])).rows[0]
      if (r.deleted && conv) {
        if (conv.pair) throw new Error('The revocation registry cannot delete a conversation between two people')
        await eraseConversation(c, r.conversationId)
      } else if (conv?.kind === 'channel' && !conv.pair) {
        if (conv.closed) {
          await c.query('DELETE FROM conversation_people WHERE conversation_id = $1 AND person_id = ANY($2)', [r.conversationId, r.removed])
        } else {
          // Open in the copy: closed now to its later people who read it in the copy (still here, and not
          // restricted to other channels), which narrows it.
          await c.query('DELETE FROM conversation_people WHERE conversation_id = $1', [r.conversationId])
          await c.query(
            `INSERT INTO conversation_people (conversation_id, person_id, joined_at)
              SELECT $1, p.id, $3 FROM people p
               WHERE p.id = ANY($2) AND NOT p.id = ANY($4) AND p.removed_at IS NULL
                 AND (p.role <> 'member' OR p.access IS NULL OR p.access->>'mode' IS DISTINCT FROM 'picked' OR coalesce(p.access->'channels', '[]') ? $1)`,
            [r.conversationId, r.members, r.at, r.removed]
          )
          await c.query('UPDATE conversations SET closed = true WHERE id = $1', [r.conversationId])
        }
        await ensureKeeper(c, r.conversationId, r.at, r.keeper)
      }
      await c.query('INSERT INTO channel_revocations (id, conversation_id, at) VALUES ($1, $2, $3)', [r.id, r.conversationId, r.at])
      reapplied.push(r.id)
    }
    const db = drizzleOn(c)
    // The registry omits changes to read grants. Any agent's access may have been revoked
    // since the copy, including grants held by archived agents or on nested folders.
    await db.update(agents).set({ wiki: 'none' }).where(eq(agents.wiki, 'read'))
    await db.delete(documentFolderAgentAccess)
    await db.update(documentFolders).set({ allAgents: null }).where(isNotNull(documentFolders.allAgents))
    // A phone may have been unlinked since the copy. Its grants, contacts, messages and events cascade.
    await db.delete(whatsappNumbers)
    // The recipe or its assignments may have been withdrawn after the copy.
    await db.update(skills).set({ state: 'archived', updatedAt: sql`greatest(${skills.updatedAt} + 1, ${now})` })
      .where(eq(skills.state, 'active'))
    // The original may have run or cancelled a routine after the snapshot. Keep its schedule for review.
    await db.update(routines).set({ enabled: false, nextAt: null })
    // The original server may have dispatched these calls since the recovery point. Only an ordinary
    // restart may resume them. Keep the requests and completed replies in the restored history.
    await db.update(agentReplies)
      .set({ status: 'failed', reason: 'interrupted', finishedAt: now })
      .where(inArray(agentReplies.status, ['pending', 'running']))
    // A decision made after the snapshot must not become available for a second approval.
    await db.update(toolApprovals)
      .set({ status: 'expired', decidedAt: now })
      .where(eq(toolApprovals.status, 'pending'))
    // A restored question may already have received an answer on the original server.
    await db.update(agentQuestions)
      .set({ status: 'expired', answers: null, closedAt: now })
      .where(eq(agentQuestions.status, 'open'))
    const keys = await c.query('DELETE FROM person_keys')
    // Taken back, not deleted: the first invite still sets the history limit.
    const invites = await c.query('UPDATE invites SET revoked_at = $1 WHERE used_at IS NULL AND revoked_at IS NULL', [now])
    return { reapplied, keysRevoked: keys.rowCount ?? 0, invitesRevoked: invites.rowCount ?? 0 }
  })
}

// Restores the copy in `dir` as a new proof root at `root`, a directory this creates, with a server of its
// own, with the installation's revocation registry in `revocations`. Needs nothing of the original. The
// installation is usable once this returns, and only then, with no key that opens anything yet.
export async function restoreBackup(dir: string, root: string, revocations: string): Promise<RestoreReport> {
  const started = performance.now()
  const lap = (() => {
    let last = started
    return () => {
      const now = performance.now()
      const ms = Math.round(now - last)
      last = now
      return ms
    }
  })()
  const { path: from, manifest, secrets } = checkBackup(dir)
  const target = newDirectory(root, 'a restored installation')
  if (typeof revocations !== 'string' || !revocations) throw new Error('Restoring needs the installation\'s revocation registry; none was given')
  const log = registryFor(revocations, manifest, from, target)
  const stored: StoredInstallation = { id: manifest.installation.id, port: await freePort() }
  const check = lap()
  const { path, id } = ensureRoot(target)
  const name = manifest.installation.name
  const installation = proofInstallation(path, id, name, stored, secrets)
  try {
    mkdirSync(homeOf(path, name))
    writeFileSync(join(installation.home, SECRETS_FILE), JSON.stringify(secrets, null, 2) + '\n', { mode: 0o600, flag: 'wx' })
    await ensureServer(installation)
    stored.port = installation.port
    const server = lap()
    await inContainer(installation, ['pg_restore', ...clientArgs(installation), '--no-privileges', '--exit-on-error', '--single-transaction'], { from: join(from, DUMP) })
    const restore = lap()
    const admin = new pg.Pool(connection(installation, 'admin'))
    admin.on('error', () => undefined)
    let applied: number[]
    let serverVersion: string
    let undone: Awaited<ReturnType<typeof reconcile>>
    try {
      const differs = sameState(await databaseState(admin), manifest)
      if (differs) throw new Error(`The restored database is not the copy: ${differs}`)
      const named = (await admin.query<{ registry: string }>('SELECT registry FROM meta.revocation_registry')).rows[0]?.registry
      if (named !== manifest.registry) throw new Error('The restored database names another revocation registry than the copy')
      serverVersion = (await admin.query<{ server_version: string }>('SHOW server_version')).rows[0]!.server_version
      applied = await migrate(admin, loadMigrations())
      // Before the application's role exists: no one signs in until this is done.
      undone = await reconcile(admin, log, Date.now())
      await setUpRoles(admin, installation)
    } finally {
      await admin.end()
    }
    // As its server would start it: the application's credentials, failing closed.
    await (await startInstallation(installation)).end()
    // Last: from here on the installation can be loaded and opened.
    writeFileSync(join(installation.home, INSTALLATION_FILE), JSON.stringify(stored, null, 2) + '\n', { flag: 'wx' })
    const verify = lap()
    return { root: path, installation, manifest, applied, ...undone, serverVersion, timings: { check, server, restore, verify, total: Math.round(performance.now() - started) } }
  } catch (error) {
    const undone = await cleanProof(path).then(
      () => 'what it made was removed',
      (e: Error) => `removing what it made failed too (${e.message})`
    )
    throw new Error(`Restoring ${from} failed, and ${undone} (container ${installation.container}, volume ${installation.volume}): ${(error as Error).message}`, { cause: error })
  }
}

// A new key for a person still here in a restored installation of the proof, after the restore made the keys
// it held stop opening anything. The key is never written or logged here: `deliver` gets it once, inside the
// transaction that makes it, and if `deliver` fails the key is never made. Give it to that person alone. A
// removed person, or someone not there, gets none. What the key opens is what the person reads now.
export async function reissueKey(root: string, name: string, personId: string, deliver: (key: string) => void | Promise<void>, now = Date.now()): Promise<void> {
  const installation = loadProof(root, [proofName(name)])[0]!
  const admin = new pg.Pool(connection(installation, 'admin'))
  admin.on('error', () => undefined)
  try {
    await transaction(admin, async (c) => {
      const here = (await c.query('SELECT 1 FROM people WHERE id = $1 AND removed_at IS NULL FOR UPDATE', [personId])).rows.length > 0
      if (!here) throw new Error(`${personId} is not a person with access to ${name}; no key was made`)
      const key = newKey()
      await c.query('INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)', [hashSecret(key), personId, 'restore', now])
      await deliver(key)
    })
  } finally {
    await admin.end()
  }
}

// Removes a copy: the files a copy holds, then the directory if nothing else is left there. A directory that
// isn't marked as a copy is refused and left as it is.
export function discardBackup(dir: string): void {
  const path = resolve(dir)
  const stat = lstat(path)
  if (!stat) return
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error(`Refusing ${path}: it is a link or not a directory`)
  let marked = false
  try {
    const marker = join(path, MARKER)
    marked = !!lstat(marker)?.isFile() && /^[0-9a-f]{16}$/.test(String((JSON.parse(readFileSync(marker, 'utf8')) as { copy?: unknown }).copy))
  } catch {
    // Unreadable: not a copy.
  }
  if (!marked) throw new Error(`${path} is not a copy of the PostgreSQL proof (no valid ${MARKER}); refusing to touch it`)
  for (const file of [MANIFEST, DUMP, SECRETS_FILE, IGNORE]) rmSync(join(path, file), { force: true })
  rmSync(join(path, MARKER)) // last: until here, discarding again finds the copy
  if (!readdirSync(path).length) rmdirSync(path)
}
