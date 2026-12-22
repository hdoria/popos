// Opens a copy made by ops/backup.ts as the same installation, on a Docker host that has nothing of it
// (docs/backup.md). Nobody gets back in with a key, an invite or an access that was taken away after the copy.
//   npm run restore -- acme --from /srv/fetched --key ~/popos-backup.key --dry-run
//   npm run restore -- acme --from /srv/fetched --key - < popos-backup.key
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { loadMigrations, pendingMigrations } from '../src/core/postgres/migrations'
import { checkRegistry, type CheckedRegistry, markOf } from '../src/core/postgres/revocations'
import type { Standing } from '../src/core/postgres/standing'
import type { ReconcileInput, ReconcileReport } from '../src/server/reconcile'
import { Age, checkKey, counted, opening, readAll, start, together } from './age'
import { command, DATABASE_FILE, isBrandFile, type Manifest, MANIFEST_FILE, PEOPLE_FILE, REGISTRY_FILE } from './backup'
import { type Copy, copyName, type GoodCopy, type Index, isGood, type Kind, listCopies, verify } from './copies'
import {
  checkBrand, checkDomain, checkRoot, checkSlug, DATABASE, domainTaken, type Layout, layoutOf, parseEnv, privateDir, readIdentity, rolesSql, setEnv, takeTurn, type Tls, VOLUME_LABEL,
  VOLUMES, volumeName, writeFile
} from './installation'
import { buildImage, checkHost, chooseImage, composeIn, type Docker, dockerEnv, dockerUntil, install, lines, REPO, UsageError, volumesOf, WAIT_SECONDS } from './new-client'

export const USAGE = `Usage: npm run restore -- <slug> --from <folder> --key <file or -> [options]

  --from <folder>      where the copies are: the folder that has <slug>/backups and <slug>/registry
  --key <file>         the private key that opens them, or - to read it from standard input
  --registry <folder>  another folder of copies to look in for a newer revocation registry
  --backup <name>      this backup instead of the newest, such as 20260131T030000000Z
  --dry-run            open and check every byte and say what would be made; write and start nothing
  --domain <host>      another address than the copy's
  --root <folder>      where installations keep their files (~/.config/popos/installations)
  --image <ref>        run this image instead of building one from this checkout
  --tls <mode>         public or internal, when not as in the copy

It never writes over an installation. Turn the original server off first, if it still exists.`

const RESTORE_LABEL = 'popos.restore'
const MARKER = 'restore.json'

export interface Options {
  slug: string
  from: string
  key: string
  registry?: string
  backup?: string
  dryRun: boolean
  domain?: string
  root: string
  image?: string
  tls?: Tls
}

export interface Deps {
  docker: Docker
  say: (line: string) => void
  signal: AbortSignal
  env: NodeJS.ProcessEnv
  now: () => number
  httpsWaitMs?: number
}

export interface Choice {
  backup: GoodCopy
  registry: GoodCopy
  // The newest copy that says who was removed or demoted, which the registry doesn't. Never one from before the
  // backup: someone let back in between the two would be removed.
  people: GoodCopy | undefined
  // Every index that says how far the registry of this installation goes.
  known: IndexedCopy[]
}

type IndexedCopy = Copy & { index: Index }

// Which copies to restore from, or why not. Newer than what is chosen, nothing may be damaged: it could be the one
// that says who was taken out.
export function choose(slug: string, backups: Copy[], registries: Copy[], wanted?: string): Choice {
  const newest = (copies: Copy[]): Copy[] => [...copies].sort((a, b) => (a.name < b.name ? 1 : -1))
  const all = newest(backups)
  const backup = wanted === undefined ? all[0] : all.find((c) => c.name === wanted)
  if (!backup) throw new Error(wanted === undefined ? `There is no backup of ${slug} there` : `There is no backup ${wanted} of ${slug} there. There are ${all.map((c) => c.name).join(', ') || 'none'}`)
  if (!isGood(backup)) {
    const other = all.find(isGood)
    throw new Error(`${backup.dir} cannot be restored: ${backup.problem}.${other && !wanted ? ` The one before it is from ${when(other.index.takenAt)}; to lose what came after, add --backup ${other.name}` : ''}`)
  }
  const { installation } = backup.index
  const [registry] = newest(registries)
  if (!registry) throw new Error(`There is no copy of the revocation registry of ${slug} there. Without one, people taken out after the backup would be back in, so nothing is restored. Fetch <copies>/${slug}/registry, or give its folder with --registry`)
  if (!isGood(registry)) throw new Error(`The newest registry copy, ${registry.dir}, is damaged: ${registry.problem}. Fetch it again. If no whole one exists, move it away: changes only it had are then lost, and a registry known to be older than the last one is still refused`)
  const everything = [...all, ...registries]
  const blind = everything.find((c) => !c.index && c.name > registry.name)
  if (blind) throw new Error(`${blind.dir} is newer than the newest registry copy and cannot be read: ${blind.problem}. It may know of people taken out since. Fetch both again`)
  const known = everything.filter((c): c is IndexedCopy => !!c.index)
  for (const c of known) {
    if (c.index.slug !== slug) throw new Error(`${c.dir} is a copy of ${c.index.slug}, not of ${slug}`)
    if (c.index.installation !== installation || c.index.registry.id !== registry.index.registry.id) {
      throw new Error(`${c.dir} is of installation ${c.index.installation}, and ${backup.dir} is of ${installation}. Copies of two installations are mixed there. Give a folder with only this one's`)
    }
  }
  const ahead = known.find((c) => c.index.registry.count > registry.index.registry.count)
  if (ahead) throw new Error(`The newest registry copy there has ${registry.index.registry.count} entries, and ${ahead.dir} knows of ${ahead.index.registry.count}. It is older than the installation's, and people taken out since would be back in. Fetch the newer one`)
  return { backup, registry, people: newest(registries).filter(isGood).find((c) => PEOPLE_FILE in c.index.files && c.index.takenAt >= backup.index.takenAt), known }
}

// Whether a registry has everything each index says the installation's had: a later one starts with every earlier one.
export function checkExtends(entries: CheckedRegistry['entries'], known: IndexedCopy[]): void {
  for (const c of known) {
    const mark = markOf(entries, c.index.registry.count)
    if (c.index.registry.count > entries.length || mark.sha256 !== c.index.registry.sha256) throw new Error(`The registry copy is not a later one of what ${c.dir} was made with. Nothing was restored`)
  }
}

// The same copy fetched into two folders is one, and a whole one stands for a damaged one.
const oneOfEach = (copies: Copy[]): Copy[] => [...new Map([...copies].sort((a, b) => Number(isGood(a)) - Number(isGood(b))).map((c) => [c.name, c])).values()]

const when = (at: number): string => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`

function checkManifest(text: string, copy: GoodCopy, slug: string): Manifest {
  const m = JSON.parse(text) as Manifest
  if (m.format !== 1) throw new Error(`${copy.dir} was made by a newer version. Use the checkout it was made with, or a newer one`)
  if (m.slug !== slug || m.state.installation?.id !== copy.index.installation || m.takenAt !== copy.index.takenAt || JSON.stringify(m.registry) !== JSON.stringify(copy.index.registry)) {
    throw new Error(`What is inside ${copy.dir} is not what its index.json says. Its files were mixed with another copy's`)
  }
  for (const name of Object.keys(m.brand)) if (!isBrandFile(name)) throw new Error(`${copy.dir} has a brand file it should not: ${JSON.stringify(name)}`)
  return m
}

// What a restore that did not finish made, and only that: its marker's id is on each volume. The containers and the
// network only have this slug's names, so they go unless a volume says that another installation took them since.
async function removeUnfinished(slug: string, layout: Layout, run: Docker): Promise<void> {
  const { id } = JSON.parse(readFileSync(join(layout.restoring, MARKER), 'utf8')) as { id: string }
  const volumes = lines(await run(['volume', 'ls', '--filter', `label=${RESTORE_LABEL}=${id}`, '--format', '{{.Name}}'])).filter((v) => VOLUMES.some((name) => volumeName(slug, name) === v))
  if ([...(await volumesOf(run, slug)).keys()].some((v) => !volumes.includes(v))) return rmSync(layout.restoring, { recursive: true })
  const containers = [...lines(await run(['ps', '--all', '--filter', `label=com.docker.compose.project=popos-${slug}`, '--format', '{{.Names}}'])), ...lines(await run(['ps', '--all', '--filter', `name=^popos-${slug}-restore$`, '--format', '{{.Names}}']))]
  if (containers.length) await run(['rm', '--force', ...containers])
  const network = `popos-${slug}_database`
  if (lines(await run(['network', 'ls', '--format', '{{.Name}}'])).includes(network)) await run(['network', 'rm', network])
  if (volumes.length) await run(['volume', 'rm', ...volumes])
  rmSync(layout.restoring, { recursive: true })
}

// Why this host already has something of the installation, or undefined.
async function taken(slug: string, layout: Layout, run: Docker): Promise<string | undefined> {
  if (existsSync(layout.dir)) return `${layout.dir} already exists`
  const volumes = [...(await volumesOf(run, slug)).keys()]
  if (volumes.length) return `the volumes ${volumes.join(', ')} already exist`
  const containers = lines(await run(['ps', '--all', '--filter', `label=com.docker.compose.project=popos-${slug}`, '--format', '{{.Names}}']))
  return containers.length ? `the containers ${containers.join(', ')} already exist` : undefined
}

// True when everything answers; false when only HTTPS doesn't yet, as with new-client.
export async function restore(o: Options, d: Deps): Promise<boolean> {
  const { slug } = o
  const { docker: run, say, signal } = d
  const began = d.now()
  let lap = began
  const step = (what: string): void => {
    const at = d.now()
    say(`${what} (${((at - lap) / 1000).toFixed(1)} s)`)
    lap = at
  }

  await checkHost(run)
  const root = checkRoot(o.root)
  const layout = layoutOf(root, slug)
  const homes = [o.from, ...(o.registry === undefined ? [] : [o.registry])].map((dir) => join(resolve(dir), slug))
  const list = (kind: Kind, from: string[]): Copy[] => from.flatMap((home) => listCopies(home, kind))
  const { backup, registry, people, known } = choose(slug, list('backups', homes.slice(0, 1)), oneOfEach(list('registry', homes)), o.backup)
  for (const copy of new Set([backup, registry, ...(people ? [people] : [])])) {
    const problem = await verify(copy)
    if (problem) throw new Error(`${copy.dir} cannot be used: ${problem}. Fetch it again`)
  }

  const key = checkKey(o.key)
  const age = await Age.ready()
  const manifest = checkManifest((await age.read(join(backup.dir, MANIFEST_FILE), key, signal)).toString(), backup, slug)
  const own = manifest.state.installation!
  const registryText = (await age.read(join(registry.dir, REGISTRY_FILE), key, signal)).toString()
  const log = checkRegistry(registryText, own, `in ${registry.dir}`)
  if (log.registry !== manifest.registry.id) throw new Error(`The registry in ${registry.dir} is not the one ${backup.dir} was made with`)
  checkExtends(log.entries, known)
  const standing = people ? (JSON.parse((await age.read(join(people.dir, PEOPLE_FILE), key, signal)).toString()) as Standing[]) : undefined
  pendingMigrations(loadMigrations(), manifest.state.migrations)

  const settings = parseEnv(manifest.files['settings.env'] ?? '')
  const domain = checkDomain(o.domain ?? settings['POPOS_DOMAIN'] ?? '')
  const tls: Tls = o.tls ?? (settings['POPOS_TLS'] === 'internal' ? 'internal' : 'public')
  const unfinished = existsSync(layout.restoring)
  if (!unfinished) {
    const why = await taken(slug, layout, run)
    if (why) throw new Error(`This host already has installation ${slug}: ${why}. A restore never writes over one. Use a host without it`)
  } else if (existsSync(layout.dir)) throw new Error(`${layout.dir} already exists. A restore never writes over an installation`)
  const other = domainTaken(root, slug, domain)
  if (other) throw new Error(`${domain} already belongs to installation ${other}`)
  const { image, build } = await chooseImage(run, o.image, undefined)

  const age_ = (at: number): string => `${when(at)}, ${((began - at) / 3_600_000).toFixed(1)} h ago`
  say(`Restore of ${slug} (id ${own.id})`)
  say(`  backup      ${age_(manifest.takenAt)}. What was written after it is lost`)
  say(`  registry    ${age_(registry.index.takenAt)}, with ${log.entries.length - manifest.registry.count} newer than the backup`)
  say(`  people      ${people ? `as of ${age_(people.index.takenAt)}` : 'no copy says who was removed or demoted after the backup'}`)
  say(`  address     https://${domain}`)
  say(`  files       ${layout.dir}`)
  say(`  volumes     ${VOLUMES.map((v) => volumeName(slug, v)).join(', ')}`)
  say(`  image       ${image}${build ? ' (built from this checkout)' : ''}`)
  if (registry.index.takenAt < manifest.takenAt) say('WARNING: the registry copy is older than the backup. Nothing says what was taken away after the backup')
  if (!people) say('WARNING: compare the people in the restored installation with who should be there before letting anyone in')
  say(`Nothing here knows of accesses taken away after ${when(Math.min(registry.index.takenAt, people?.index.takenAt ?? registry.index.takenAt))}. If the original still exists, turn it off first and fetch its last registry copy`)

  // The dump, decrypted whole into `to`, is good only once age and the digest say so.
  const database = join(backup.dir, DATABASE_FILE)
  const decrypt = async (s: AbortSignal, to: NodeJS.WritableStream | undefined): Promise<void> => {
    const plain = counted()
    const child = age.decrypt(database, key, s)
    if (to) await pipeline(child.stdout, plain.through, to, { signal: s })
    else for await (const _ of plain.through(child.stdout));
    await child.done.catch((error: Error) => { throw new Error(opening(database, error), { cause: error }) })
    const sum = plain.sum()
    if (sum.sha256 !== manifest.database.sha256 || sum.bytes !== manifest.database.bytes) throw new Error(`${database} is not the database this copy was made with`)
  }
  if (o.dryRun) {
    await decrypt(signal, undefined)
    if (unfinished) say(`An earlier restore did not finish. Its files and volumes would be removed first`)
    say(`Everything opens and checks out in ${((d.now() - began) / 1000).toFixed(1)} s. Nothing was written or started (--dry-run)`)
    return true
  }

  if (!existsSync(root)) mkdirSync(root, { recursive: true, mode: 0o700 })
  const done = takeTurn(root)
  // Set once this run may make things, until they are the installation.
  let mine = false
  try {
    if (existsSync(layout.restoring)) {
      await removeUnfinished(slug, layout, run)
      say('Removed what an earlier restore left unfinished')
    }
    const why = await taken(slug, layout, run)
    if (why) throw new Error(`This host already has installation ${slug}: ${why}. A restore never writes over one. Use a host without it`)
    const id = randomBytes(8).toString('hex')
    for (const name of readdirSync(root)) if (name.startsWith(`_restoring-${slug}.`)) rmSync(join(root, name), { recursive: true })
    // Under a name of its own first, so the folder never exists without the marker.
    const making = `${layout.restoring}.${id}`
    privateDir(making)
    writeFile(join(making, MARKER), JSON.stringify({ id }) + '\n')
    renameSync(making, layout.restoring)
    mine = true

    for (const name of ['installation.env', 'postgres-password', 'server.env']) if (manifest.files[name] !== undefined) writeFile(join(layout.restoring, name), manifest.files[name])
    const identity = readIdentity(join(layout.restoring, 'installation.env'))
    if (identity.id !== own.id) throw new Error('installation.env in the copy is of another installation')
    const brandDir = join(layout.restoring, 'brand')
    for (const [name, body] of Object.entries(manifest.brand)) {
      const path = join(brandDir, name)
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, Buffer.from(body, 'base64'))
      // The server reads it as another user (checkBrand).
      chmodSync(path, 0o644)
      for (const dir of [brandDir, dirname(path)]) chmodSync(dir, 0o755)
    }
    checkBrand(brandDir, REPO)
    const stagingSettings = join(layout.restoring, 'settings.env')
    const settingsText = manifest.files['settings.env']!
    writeFile(stagingSettings, setEnv(settingsText, { POPOS_SLUG: slug, POPOS_DIR: layout.restoring, POPOS_BRAND_DIR: brandDir, POPOS_IMAGE: image }))

    if (build) {
      say(`Building ${image}`)
      await buildImage(run, image)
      step('Image ready')
    }
    for (const v of VOLUMES) await run(['volume', 'create', '--label', `${VOLUME_LABEL}=${own.id}`, '--label', `${RESTORE_LABEL}=${id}`, volumeName(slug, v)])
    // By the image's own user, whose folder a new volume takes after.
    const put = (volume: 'state' | 'revocations', at: string, file: string, text: string): Promise<string> =>
      run(['run', '--rm', '-i', '--network', 'none', '--read-only', '--cap-drop', 'ALL', '--mount', `type=volume,src=${volumeName(slug, volume)},dst=${at}`, '--entrypoint', 'sh', image, '-c', `umask 077 && cat > '${at}/${file}' && sync`], { input: text })
    await put('state', '/state', 'server.key', manifest.files['server.key']!)
    await put('revocations', '/revocations', `${own.id}.revocations.jsonl`, registryText)

    const client = composeIn(run, 'compose.yaml', stagingSettings)
    const container = `popos-${slug}-database-1`
    const psql = (db: string, sql: string): Promise<string> => run(['exec', '-i', container, 'psql', '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', db], { input: sql })
    await client(['up', '--detach', '--wait', '--wait-timeout', WAIT_SECONDS, 'database'])
    await psql('postgres', rolesSql(identity))
    // The dump makes it, with its own grants.
    await psql(DATABASE, 'DROP SCHEMA meta CASCADE;')
    step('Empty database ready')

    await together(signal, (s) => {
      const into = start('docker', ['exec', '-i', container, 'pg_restore', '-U', 'postgres', '-d', DATABASE, '--exit-on-error', '--single-transaction'], s, d.env)
      into.stdout.resume()
      return [into.done, decrypt(s, into.stdin)]
    })
    await psql('postgres', rolesSql(identity))
    await psql(DATABASE, 'ANALYZE;')
    step('Database restored')

    const input: ReconcileInput = { state: manifest.state, registry: manifest.registry.id, ...(standing ? { people: standing } : {}) }
    const said = await run([
      'run', '--rm', '-i', '--name', `popos-${slug}-restore`, '--network', `popos-${slug}_database`, '--read-only', '--tmpfs', '/tmp', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges:true',
      '--env-file', join(layout.restoring, 'installation.env'), '--env', `TUCANO_INSTALLATION_NAME=${own.name}`,
      '--mount', `type=volume,src=${volumeName(slug, 'state')},dst=/state`, '--mount', `type=volume,src=${volumeName(slug, 'revocations')},dst=/revocations`,
      image, 'node', 'out/main/server.js', 'reconcile'
    ], { input: JSON.stringify(input) })
    const report = JSON.parse(lines(said).at(-1)!) as ReconcileReport
    await client(['down'])
    step(`Rows match the copy. Taken away again: revocations ${report.revocations}, keys ${report.keys}, open invites ${report.invites}, people ${report.people.removed.length}, admin roles ${report.people.demoted.length}`)

    // Marked as installed before it has its name, so from then on nothing takes it for an empty one.
    writeFile(stagingSettings, setEnv(settingsText, { POPOS_SLUG: slug, POPOS_DIR: layout.dir, POPOS_BRAND_DIR: join(layout.dir, 'brand'), POPOS_IMAGE: image, POPOS_DOMAIN: domain, POPOS_TLS: tls, POPOS_INSTALLED: 'yes' }))
    writeFile(join(layout.restoring, MARKER), JSON.stringify({ id, backup: copyName(manifest.takenAt), registry: copyName(registry.index.takenAt), restoredAt: d.now() }) + '\n')
    signal.throwIfAborted()
    renameSync(layout.restoring, layout.dir)
    mine = false

    let up: boolean
    try {
      up = await install({ slug, root, build: false, dryRun: false, domain, tls, image }, root, { docker: run, say: () => undefined, ...(d.httpsWaitMs === undefined ? {} : { httpsWaitMs: d.httpsWaitMs }) })
    } catch (error) {
      throw new Error(`${(error as Error).message}\nThe data is restored and safe to open, but the server is not up. Fix that and run: npm run new-client -- ${slug}${o.root === defaultRoot() ? '' : ` --root ${root}`}`, { cause: error })
    }
    step(up ? 'Server up, and HTTPS answers with the brand' : `Server up, but https://${domain} does not answer yet. Point its DNS here and run npm run new-client -- ${slug}`)
    await tellNext(slug, report, run, say)
    say(`Restored in ${((d.now() - began) / 1000).toFixed(1)} s`)
    return up
  } catch (error) {
    if (!mine) throw error
    // With what was made gone, the next try starts clean. Not through `run`, which an interruption stops.
    const left = await removeUnfinished(slug, layout, dockerUntil(AbortSignal.timeout(120_000))).then(() => undefined, (e: Error) => e)
    throw new Error(`${(error as Error).message}\n${left ? `What this made could not all be removed (${left.message}). The next restore removes it` : 'Nothing was restored, and what this made was removed'}`, { cause: error })
  } finally {
    done()
  }
}

async function tellNext(slug: string, report: ReconcileReport, run: Docker, say: (line: string) => void): Promise<void> {
  const ids = Object.values(report.people).flat()
  const names = new Map<string, string>()
  if (ids.length) {
    const rows = JSON.parse(await run(['exec', `popos-${slug}-database-1`, 'psql', '-X', '-A', '-t', '-q', '-U', 'postgres', '-d', DATABASE, '-c', "SELECT coalesce(json_agg(json_build_object('id', id, 'name', name)), '[]') FROM people"])) as { id: string; name: string }[]
    for (const row of rows) names.set(row.id, row.name)
  }
  const who = (list: string[]): string => list.map((id) => names.get(id) || id).join(', ')
  if (report.people.removed.length) say(`Removed again: ${who(report.people.removed)}`)
  if (report.people.demoted.length) say(`No longer admins, again: ${who(report.people.demoted)}`)
  if (report.people.review.length) say(`CHECK before letting them in, since their roles or access changed after the backup: ${who(report.people.review)}`)
  const pair = `docker exec popos-${slug}-server-1 node out/main/server.js pair`
  say('No old session or key opens it. A one-time link for the owner, then one for each person, good for a day:')
  say(`  ${pair}`)
  say(`  ${pair} 1440 "Their Name"`)
  say('Agents lost their access to the wiki and folders, and skills and routines are off, until an admin looks at each. Linked WhatsApp numbers must be linked again')
  say(`Backups are not set up on this host yet: npm run backup -- setup ${slug} --recipient age1... --dir <folder> --send <program>`)
}

const defaultRoot = (): string => join(homedir(), '.config', 'popos', 'installations')

export async function parseOptions(argv: string[], stdin: () => Promise<string>): Promise<Options> {
  let parsed
  try {
    parsed = parseArgs({
      args: argv, allowPositionals: true,
      options: {
        from: { type: 'string' }, key: { type: 'string' }, registry: { type: 'string' }, backup: { type: 'string' }, 'dry-run': { type: 'boolean', default: false }, domain: { type: 'string' },
        root: { type: 'string' }, image: { type: 'string' }, tls: { type: 'string' }
      }
    })
  } catch (error) {
    // Its message repeats the argument, which could be a key.
    throw new UsageError(/AGE-SECRET-KEY-/i.test(argv.join(' ')) ? 'A private key never goes on the command line' : (error as Error).message)
  }
  const { values: v, positionals } = parsed
  if (/AGE-SECRET-KEY-/i.test(argv.join(' '))) throw new UsageError('A private key never goes on the command line, where every user of this machine can read it. Give its file, or - and the key on standard input')
  if (positionals.length !== 1 || !v.from || !v.key) throw new UsageError('Give one slug, --from and --key')
  if (v.tls !== undefined && v.tls !== 'public' && v.tls !== 'internal') throw new UsageError('--tls is public or internal')
  if (v.image !== undefined && !/^[a-zA-Z0-9][\w./:@-]*$/.test(v.image)) throw new UsageError('--image must be an image reference')
  return {
    slug: checkSlug(positionals[0]!), from: v.from, key: v.key === '-' ? await stdin() : readFileSync(v.key, 'utf8'), dryRun: v['dry-run'], root: v.root ?? defaultRoot(),
    ...(v.registry === undefined ? {} : { registry: v.registry }), ...(v.backup === undefined ? {} : { backup: v.backup }), ...(v.domain === undefined ? {} : { domain: checkDomain(v.domain) }),
    ...(v.image === undefined ? {} : { image: v.image }), ...(v.tls === undefined ? {} : { tls: v.tls })
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await command(USAGE, async (signal) =>
    restore(await parseOptions(process.argv.slice(2), () => readAll(process.stdin)), { signal, say: console.log, docker: dockerUntil(signal), env: dockerEnv(process.env), now: Date.now }))
}
