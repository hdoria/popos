// Real folder, real index.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sha } from '../src/core/docs-core'
import { Docs } from '../src/core/docs'
import { DocsIndex } from '../src/core/docs-db'
import { type Doc, type DocFolder, type FolderAccess } from '../src/shared/docs'
import { setLang } from '../src/shared/lang'
import type { Agent, Person } from '../src/shared/types'

const person = (id: string, role: Person['role'] = 'member'): Person => ({ id, name: id, role, about: '' })
const agent = (id: string, extra: Partial<Agent> = {}): Agent => ({ id, name: id, handle: id, role: '', color: 'sky', instructions: '', modelId: 'sonnet', effort: 'low', limit: 1_000_000, used: 0, grants: {}, memory: 'auto', computer: false, archived: false, ...extra })

const ana = person('ana', 'owner')
const adm = person('adm', 'admin')
const maria = person('maria')
const pedro = person('pedro')
const lia = person('lia')
const PEOPLE = [ana, adm, maria, pedro, lia]

let root: string
let docs: Docs
let agents: Agent[]

const deps = () => ({ dir: join(root, 'documents'), indexPath: join(root, 'docs.db'), artifactsDir: join(root, 'artifacts'), agents: () => agents, people: () => PEOPLE, artifact: () => undefined, canSeeArtifact: () => true, emit: () => {} })
const open = async (): Promise<Docs> => {
  const d = new Docs(deps())
  d.init()
  await d.loaded
  return d
}

beforeEach(async () => {
  setLang('pt')
  root = mkdtempSync(join(tmpdir(), 'tucano-docs-filing-'))
  agents = [agent('fin', { sectorName: 'Financeiro' }), agent('fina', { reportsTo: 'fin' }), agent('tec', { sectorName: 'Técnico' }), agent('bia', { reportsTo: 'tec' })]
  docs = await open()
})
afterEach(() => {
  docs.close()
  rmSync(root, { recursive: true, force: true })
  setLang('pt')
})

const folder = (name: string): DocFolder => docs.index.folders().find((f) => f.name === name)!
const put = (who: Person, folderName: string, name: string, text: string): Promise<Doc> => docs.add(who, { folderId: folder(folderName).id, name, data: Buffer.from(text) })
const share = (name: string, people: FolderAccess['people']): void => {
  const f = folder(name)
  docs.saveFolder(ana, { id: f.id, parentId: f.parentId, name: f.name, rule: f.rule, access: { people, sectors: f.access?.sectors ?? {}, agents: {} } })
}
const sub = (parent: string, name: string): DocFolder => docs.saveFolder(ana, { parentId: folder(parent).id, name, rule: '' })
const setApproval = (name: string, on: boolean): void => {
  const f = folder(name)
  docs.saveFolder(ana, { id: f.id, parentId: f.parentId, name: f.name, rule: f.rule, needsApproval: on })
}
const failure = async (run: () => unknown): Promise<string> => {
  try {
    await run()
  } catch (e) {
    return (e as Error).message
  }
  return 'did not fail'
}
const ids = (xs: { id: string }[]): string[] => xs.map((x) => x.id)
describe('the folder changed outside Tucano', () => {
  it('rechecks the destination after extraction, including a new parent, removal or loss of write access', async () => {
    const f = sub('Financeiro', 'A')
    const pending = put(ana, 'A', 'one.md', 'abc')
    docs.changeFolder(f.id, { parentId: folder('Técnico').id, name: 'B' })
    const doc = await pending
    expect(readFileSync(docs.filePath(doc)!, 'utf8')).toBe('abc')
    expect(existsSync(join(docs.root, 'Financeiro', 'A'))).toBe(false)
    const doomed = sub('Financeiro', 'C')
    const gone = put(ana, 'C', 'one.md', 'abc')
    docs.removeFolder(ana, doomed.id)
    await expect(gone).rejects.toThrow()
    share('Financeiro', { maria: 'edit' })
    const denied = put(maria, 'Financeiro', 'one.md', 'abc')
    share('Financeiro', {})
    await expect(denied).rejects.toThrow()
    expect(existsSync(join(docs.root, 'Financeiro', 'one.md'))).toBe(false)
  })

  it('detects equal-length replacements with older timestamps after the first scan', async () => {
    const doc = await put(ana, 'Financeiro', 'old.md', 'abc')
    await docs.scan()
    const path = docs.filePath(doc)!
    writeFileSync(path, 'xyz')
    utimesSync(path, 1, 1)
    await docs.scan()
    expect(docs.index.doc(doc.id)).toMatchObject({ version: 2, updatedBy: 'outside' })
  })

  it('picks up a file dropped on disk, written by "outside"', async () => {
    writeFileSync(join(docs.root, 'Financeiro', 'solto.md'), 'uma palavra gloriosa')
    await docs.scan()
    const found = docs.index.docs().find((d) => d.name === 'solto.md')!
    expect(found.createdBy).toBe('outside')
    expect(ids(docs.search(ana, 'gloriosa').map((h) => h.doc))).toEqual([found.id])
  })

  it('takes a directory that appeared as a folder only the owner and admins see', async () => {
    mkdirSync(join(docs.root, 'Novo'))
    writeFileSync(join(docs.root, 'Novo', 'a.md'), 'dentro do novo')
    await docs.scan()
    expect(docs.tree(ana).folders.some((f) => f.name === 'Novo')).toBe(true)
    expect(docs.tree(adm).docs.some((d) => d.name === 'a.md')).toBe(true)
    expect(docs.tree(maria).folders.some((f) => f.name === 'Novo')).toBe(false)
    expect(docs.tree(maria).docs.some((d) => d.name === 'a.md')).toBe(false)
  })

  // A restore, or a copy, writes every file with the current time. The bytes are the ones on record:
  // each is read once to see that, and the time it was read at is kept, so the next scans leave it alone.
  it('reads once a file that only got a newer time, and still sees a later edit', async () => {
    const doc = await put(ana, 'Financeiro', 'a.md', 'primeiro')
    const path = join(docs.root, 'Financeiro', 'a.md')
    const later = new Date(Date.now() + 60_000)
    utimesSync(path, later, later)
    await docs.scan()
    expect(docs.index.doc(doc.id)!.version).toBe(1)
    expect(docs.index.diskSignatures().has(doc.id)).toBe(true)
    // A full scan also handles filesystems with coarse or preserved change times.
    writeFileSync(path, 'PRIMEIRO')
    utimesSync(path, later, later)
    await docs.scan(true)
    expect(docs.index.doc(doc.id)!.version).toBe(2)
    // Only metadata changed this time.
    const after = new Date(Date.now() + 120_000)
    utimesSync(path, after, after)
    await docs.scan()
    expect(docs.index.doc(doc.id)!.version).toBe(2)
    expect(readFileSync(path, 'utf8')).toBe('PRIMEIRO')
  })

  it('makes a new version of a file edited on disk', async () => {
    const doc = await put(ana, 'Financeiro', 'a.md', 'primeiro')
    writeFileSync(join(docs.root, 'Financeiro', 'a.md'), 'segundo texto, bem maior')
    await docs.scan()
    const now = docs.index.doc(doc.id)!
    expect(now.version).toBe(2)
    expect(now.updatedBy).toBe('outside')
    expect((await docs.text(ana, doc.id)).text).toBe('segundo texto, bem maior')
  })

  it('trashes a document whose file is gone', async () => {
    const doc = await put(ana, 'Financeiro', 'a.md', 'primeiro')
    rmSync(join(docs.root, 'Financeiro', 'a.md'))
    await docs.scan()
    expect(docs.index.doc(doc.id)?.trashedAt).toBeGreaterThan(0)
  }, 10_000)

  it('does not follow a link that points outside the folder', async () => {
    const outside = join(root, 'fora')
    mkdirSync(outside)
    writeFileSync(join(outside, 'segredo.md'), 'segredo do lado de fora')
    symlinkSync(outside, join(docs.root, 'Financeiro', 'atalho'))
    symlinkSync(join(outside, 'segredo.md'), join(docs.root, 'Financeiro', 'ln.md'))
    symlinkSync(outside, join(docs.root, 'Ligado'))
    await docs.scan()
    expect(docs.search(ana, 'segredo')).toEqual([])
    expect(docs.index.docs()).toHaveLength(0)
    expect(docs.index.folders().some((f) => f.name === 'Ligado' || f.name === 'atalho')).toBe(false)
  })

  it('keeps a file that came from outside, in a folder that asks for approval, waiting', async () => {
    const f = folder('Financeiro')
    docs.saveFolder(ana, { id: f.id, parentId: null, name: f.name, rule: f.rule, needsApproval: true })
    writeFileSync(join(docs.root, 'Financeiro', 'solto.md'), 'chegou de fora')
    await docs.scan()
    expect(docs.index.docs().find((d) => d.name === 'solto.md')).toMatchObject({ status: 'review', officialVersion: null })
  })
})

it('skips disk sync for the disposable index and keeps it on for a normal workspace', async () => {
  // PRAGMA synchronous belongs to the connection. Opening a second one would only read its default.
  const sync = () => docs.index['db'].prepare('PRAGMA synchronous').get()?.['synchronous']
  expect(sync()).toBe(0)
  docs.close()
  vi.stubEnv('TUCANO_DB_SYNC', undefined)
  try {
    docs = await open()
    expect(sync()).toBeGreaterThan(0)
  } finally {
    vi.unstubAllEnvs()
  }
})

describe('when something is wrong with the files or the index', () => {
  it('reads an index made before the newer columns existed, and saves in it', async () => {
    docs.close()
    rmSync(join(root, 'docs.db'), { force: true })
    rmSync(docs.root, { recursive: true, force: true })
    mkdirSync(join(docs.root, 'Antiga'), { recursive: true })
    writeFileSync(join(docs.root, 'Antiga', 'velho.md'), 'texto velho')
    const old = new DatabaseSync(join(root, 'docs.db'))
    old.exec(`
      CREATE TABLE folders (id TEXT PRIMARY KEY, parent_id TEXT, name TEXT NOT NULL, rule TEXT NOT NULL DEFAULT '', access TEXT, private_to TEXT, created_by TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE docs (id TEXT PRIMARY KEY, folder_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', size INTEGER NOT NULL, hash TEXT NOT NULL, version INTEGER NOT NULL, origin TEXT NOT NULL DEFAULT '{}', created_by TEXT NOT NULL, created_at INTEGER NOT NULL, updated_by TEXT NOT NULL, updated_at INTEGER NOT NULL, trashed_at INTEGER);
    `)
    old.prepare('INSERT INTO folders (id, parent_id, name, rule, access, private_to, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run('f-old', null, 'Antiga', 'de antes', null, null, 'person:ana', 1)
    old.prepare('INSERT INTO docs (id, folder_id, name, kind, summary, size, hash, version, origin, created_by, created_at, updated_by, updated_at, trashed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run('d-old', 'f-old', 'velho.md', 'markdown', 'texto velho', 11, sha(Buffer.from('texto velho')), 1, '{}', 'person:ana', 1, 'person:ana', Date.now() + 600_000, null)
    old.close()

    const index = new DocsIndex(join(root, 'docs.db'))
    expect(index.folders().find((f) => f.id === 'f-old')).toMatchObject({ needsApproval: false, access: null, privateTo: null })
    expect(index.doc('d-old')).toMatchObject({ status: null, officialVersion: null, statusBy: null, statusAt: null, statusNote: '', routineId: null, catalogedAt: null, filing: null, trashedAt: null })
    index.putDoc({ ...index.doc('d-old')!, status: 'review', officialVersion: null })
    expect(index.doc('d-old')?.status).toBe('review')
    index.close()

    docs = await open()
    const next = await docs.newVersion(ana, 'd-old', { data: Buffer.from('texto novo e maior') })
    expect(next.version).toBe(2)
    expect((await docs.text(ana, 'd-old', 1)).text).toBe('texto velho')
    expect(docs.tree(ana).folders.some((f) => f.id === 'f-old')).toBe(true)
  })

  it('opens with an index that cannot be opened: no crash, plain words for people, nothing for agents', async () => {
    docs.close()
    rmSync(join(root, 'docs.db'), { force: true })
    mkdirSync(join(root, 'docs.db')) // a folder where the file should be
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const broken = new Docs(deps())
    expect(() => broken.init()).not.toThrow()
    log.mockRestore()
    await broken.loaded
    expect(broken.ready).toBe(false)
    expect(broken.failure).toBeTruthy()
    expect(broken.foldersFor(agents[1]!, null, 'read')).toEqual([])
    expect(broken.waitingFor(ana)).toEqual([])
    expect(broken.docByArtifact(ana)).toEqual({})
    expect(broken.fileOf(ana, 'x')).toBeNull()
    expect(() => broken.tree(ana)).toThrow(/\S/)
    const message = await failure(() => broken.add(ana, { folderId: 'x', name: 'a.md', data: Buffer.from('x') }))
    expect(message).not.toBe('did not fail')
    expect(message).not.toContain(root)
    await expect(broken.scan()).resolves.toBeUndefined()
    docs = broken // afterEach closes it
  })
})
