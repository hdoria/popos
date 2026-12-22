// Where the encrypted copies live, on the host and off it (docs/backup.md):
//   <folder>/<slug>/backups/<time>/    the database, the files and the manifest, each encrypted, and index.json
//   <folder>/<slug>/registry/<time>/   the revocation registry and people's standing, encrypted, and index.json
// A copy is a folder that appears under its name whole, checked and forced to disk, or not at all. index.json is in the
// clear and says no more than a host needs to check, send and prune what it can't read.
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import type { RegistryMark } from '../src/core/postgres/revocations'
import { type Sum, sumOf } from './age'
import { running, writeFile } from './installation'

export type Kind = 'backups' | 'registry'
export const DAY = 86_400_000

export interface Index {
  format: 1
  kind: Kind
  slug: string
  installation: string
  takenAt: number
  registry: RegistryMark & { id: string }
  files: Record<string, Sum>
  // Registry copies only: a digest of what is inside, to tell whether anything changed since.
  content?: string
}

export interface Copy {
  dir: string
  name: string
  // Why it can't be used, when it can't.
  problem?: string
  index?: Index
  sentAt?: number
}

export type GoodCopy = Copy & { index: Index }
export const isGood = (copy: Copy): copy is GoodCopy => !copy.problem && !!copy.index

export const PEOPLE_FILE = 'people.json.age'
const SENT = 'sent.json'
export const copyName = (at: number): string => new Date(at).toISOString().replace(/[-:.]/g, '')
const NAME = /^\d{8}T\d{9}Z$/

function sync(path: string): void {
  const fd = openSync(path, 'r')
  try {
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

function readIndex(dir: string, kind: Kind): Index {
  const index = JSON.parse(readFileSync(join(dir, 'index.json'), 'utf8')) as Index
  if (index.format !== 1 || index.kind !== kind || !Number.isSafeInteger(index.takenAt) || !Number.isSafeInteger(index.registry?.count) || !index.files || !Object.keys(index.files).length) throw new Error('its index.json is not one of these')
  for (const name of Object.keys(index.files)) if (!/^[a-z-]+(?:\.[a-z]+)+$/.test(name)) throw new Error('its index.json names a file it should not')
  return index
}

// Every copy of a kind, newest first, each with its files there and of the size its index says. Reading the files
// again is `verify`'s.
export function listCopies(home: string, kind: Kind): Copy[] {
  const base = join(home, kind)
  if (!existsSync(base)) return []
  return readdirSync(base).filter((name) => NAME.test(name)).sort().reverse().flatMap((name): Copy[] => {
    const dir = join(base, name)
    try {
      const index = readIndex(dir, kind)
      const wrong = Object.entries(index.files).find(([file, sum]) => statSync(join(dir, file), { throwIfNoEntry: false })?.size !== sum.bytes)
      let sentAt: number | undefined
      if (existsSync(join(dir, SENT))) sentAt = Number((JSON.parse(readFileSync(join(dir, SENT), 'utf8')) as { at?: unknown }).at) || undefined
      if (wrong && !existsSync(dir)) return []
      return [{ dir, name, index, ...(wrong ? { problem: `${wrong[0]} is missing or cut` } : {}), ...(sentAt ? { sentAt } : {}) }]
    } catch (error) {
      // Another run deletes old copies too, and one gone since the listing is not a damaged one.
      return existsSync(dir) ? [{ dir, name, problem: `its index cannot be read (${(error as Error).message})` }] : []
    }
  })
}

// Whether every file is still what was written.
export async function verify(copy: GoodCopy): Promise<string | undefined> {
  for (const [file, sum] of Object.entries(copy.index.files)) {
    const got = await sumOf(join(copy.dir, file))
    if (got.sha256 !== sum.sha256 || got.bytes !== sum.bytes) return `${file} is not what was written: it was cut or changed`
  }
  return undefined
}

// Makes a copy: `fill` writes the encrypted files into a folder with another name, which takes the copy's name only
// once every file was read back from disk and matched. What a run killed outright left is taken away by the next.
export async function publish(home: string, kind: Kind, at: number, fill: (dir: string) => Promise<Omit<Index, 'format' | 'kind' | 'takenAt'>>): Promise<GoodCopy> {
  const base = join(home, kind)
  mkdirSync(base, { recursive: true, mode: 0o700 })
  for (const name of readdirSync(base)) {
    const pid = /^\.partial-.*-(\d+)$/.exec(name)?.[1]
    if (pid && !running(Number(pid))) rmSync(join(base, name), { recursive: true, force: true })
  }
  const name = copyName(at)
  const temp = join(base, `.partial-${name}-${process.pid}`)
  mkdirSync(temp, { mode: 0o700 })
  try {
    const index: Index = { format: 1, kind, takenAt: at, ...(await fill(temp)) }
    writeFile(join(temp, 'index.json'), JSON.stringify(index, null, 2) + '\n')
    const problem = await verify({ dir: temp, name, index })
    if (problem) throw new Error(`The copy did not reach the disk whole: ${problem}`)
    sync(temp)
    const dir = join(base, name)
    renameSync(temp, dir)
    sync(base)
    return { dir, name, index }
  } finally {
    rmSync(temp, { recursive: true, force: true })
  }
}

export const markSent = (copy: Copy, at: number): void => writeFile(join(copy.dir, SENT), JSON.stringify({ at }) + '\n')

// The copies to delete, given newest first: older than `days`, and only once `atLeast` good newer ones exist. One not
// yet sent off the host stays while a destination is set. A damaged one counts for nothing and is never deleted here,
// so someone sees it.
export function prunable(copies: Copy[], o: { now: number; days: number; atLeast: number; sends: boolean }): GoodCopy[] {
  return copies.filter(isGood).slice(o.atLeast).filter((c) => c.index.takenAt < o.now - o.days * DAY && (!o.sends || c.sentAt !== undefined))
}

// Deletes a copy, or leaves it to the other run that already is. Taking its name away first, in one step, means nobody
// finds half of it, and `publish` clears up after a run killed here.
export function discard(copy: Copy): void {
  const going = join(copy.dir, '..', `.partial-${copy.name}-${process.pid}`)
  try {
    renameSync(copy.dir, going)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  rmSync(going, { recursive: true, force: true })
}

export interface Freshness {
  what: string
  at: number | undefined
  ok: boolean
  // A damaged copy newer than every whole one.
  damaged?: Copy
}

// An unchanged registry is copied again after an hour, by a timer that runs every 5 minutes. The backup copies it too,
// twice a day, so a wider limit would hide a registry timer that stopped.
const REGISTRY_HOURS = 2

// How old the newest usable one of each is, and whether the newest registry copy says who may do what. A damaged one
// newer than it is never well: a restore refuses to skip it by itself, and the disk may be failing.
export function freshness(home: string, o: { now: number; maxHours: number }): Freshness[] {
  const listed = (['backups', 'registry'] as const).map((kind) => listCopies(home, kind))
  const all = listed.map((copies) => copies.filter(isGood))
  const row = (what: string, copy: GoodCopy | undefined, hours = o.maxHours): Freshness => ({ what, at: copy?.index.takenAt, ok: !!copy && o.now - copy.index.takenAt <= hours * 3_600_000 })
  const here = (kind: 0 | 1, r: Freshness): Freshness => {
    const newest = listed[kind]![0]
    return newest && !isGood(newest) ? { ...r, ok: false, damaged: newest } : r
  }
  const often = Math.min(o.maxHours, REGISTRY_HOURS)
  const [registry] = all[1]!
  const withPeople = all[1]!.find((c) => PEOPLE_FILE in c.index.files)
  return [
    here(0, row('backup', all[0]![0])),
    row('backup off the host', all[0]!.find((c) => c.sentAt)),
    here(1, row('registry copy', registry, often)),
    row('registry off the host', all[1]!.find((c) => c.sentAt), often),
    { ...row('who may do what', withPeople, often), ...(withPeople === registry ? {} : { ok: false }) }
  ]
}
