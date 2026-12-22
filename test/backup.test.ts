// The rules of the copies that need no Docker (docs/backup.md): which ones a restore takes or refuses, what is kept,
// sent and called fresh, and that no private key is taken where it doesn't belong. The whole path is in
// backup-docker.test.ts.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { checkKey } from '../ops/age'
import { brandFiles, checkDir, checkRecipient, NOT_SENT, runStatus } from '../ops/backup'
import { copyName, DAY, freshness, type GoodCopy, type Kind, listCopies, markSent, prunable, publish, verify } from '../ops/copies'
import { layoutOf } from '../ops/installation'
import { checkExtends, choose, parseOptions } from '../ops/restore'
import { markOf, type Revocation } from '../src/core/postgres/revocations'

const NOW = Date.UTC(2026, 11, 22, 12)
const HOUR = 3_600_000
const revocations: Revocation[] = [1, 2, 3].map((n) => ({ id: `r${n}`, conversationId: 'room', removed: [`p${n}`], members: ['owner'], at: n }))
const sum = (text: string): { bytes: number; sha256: string } => ({ bytes: Buffer.byteLength(text), sha256: createHash('sha256').update(text).digest('hex') })

let home = ''
beforeEach(() => void (home = realpathSync(mkdtempSync(join(tmpdir(), 'popos-copies-')))))
afterEach(() => rmSync(home, { recursive: true, force: true }))

const make = (kind: Kind, at: number, o: { count?: number; installation?: string; slug?: string; people?: boolean; text?: string } = {}): Promise<GoodCopy> =>
  publish(home, kind, at, async (dir) => {
    const text = o.text ?? 'encrypted'
    const names = kind === 'backups' ? ['database.dump.age', 'installation.json.age'] : ['revocations.jsonl.age', ...(o.people === false ? [] : ['people.json.age'])]
    for (const name of names) writeFileSync(join(dir, name), text)
    return { slug: o.slug ?? 'acme', installation: o.installation ?? 'acme-1', registry: { id: 'aa', ...markOf(revocations, o.count ?? 0) }, files: Object.fromEntries(names.map((name) => [name, sum(text)])) }
  })
const chosen = (wanted?: string): ReturnType<typeof choose> => choose('acme', listCopies(home, 'backups'), listCopies(home, 'registry'), wanted)

describe('making a copy', () => {
  it('appears whole, for its owner alone', async () => {
    const copy = await make('backups', NOW)
    expect(copy.name).toBe('20261222T120000000Z')
    expect(statSync(copy.dir).mode & 0o777).toBe(0o700)
    expect(listCopies(home, 'backups')).toEqual([copy])
    expect(await verify(copy)).toBeUndefined()
  })

  it('leaves nothing when it fails or did not reach the disk, and keeps the ones before', async () => {
    const before = await make('backups', NOW - DAY)
    await expect(publish(home, 'backups', NOW, async (dir) => {
      writeFileSync(join(dir, 'database.dump.age'), 'half')
      throw new Error('pg_dump failed')
    })).rejects.toThrow('pg_dump failed')
    await expect(publish(home, 'backups', NOW, async (dir) => {
      writeFileSync(join(dir, 'database.dump.age'), 'cut')
      return { ...before.index, files: { 'database.dump.age': sum('whole') } }
    })).rejects.toThrow('did not reach the disk whole')
    expect(readdirSync(join(home, 'backups'))).toEqual([before.name])
  })

  it('clears up after a killed run, and not after one still going', async () => {
    await make('backups', NOW - DAY)
    const at = (pid: number): string => join(home, 'backups', `.partial-${copyName(NOW)}-${pid}`)
    mkdirSync(at(2 ** 30))
    mkdirSync(at(process.ppid))
    await make('backups', NOW)
    expect([existsSync(at(2 ** 30)), existsSync(at(process.ppid))]).toEqual([false, true])
  })

  it('tells a cut or changed copy', async () => {
    const [cut, changed] = [await make('backups', NOW - HOUR), await make('backups', NOW)]
    truncateSync(join(cut.dir, 'database.dump.age'), 3)
    writeFileSync(join(changed.dir, 'database.dump.age'), 'encryptEd')
    const [second, first] = listCopies(home, 'backups')
    expect(first!.problem).toMatch(/missing or cut/)
    expect(await verify(second as GoodCopy)).toMatch(/not what was written/)
  })
})

describe('what stays', () => {
  const days = { now: NOW, days: 30, atLeast: 7 }

  it('never deletes the last good ones, however old, and never counts a damaged one', async () => {
    for (let n = 0; n < 9; n++) await make('backups', NOW - (100 + n) * DAY)
    const names = listCopies(home, 'backups').map((c) => c.name)
    expect(prunable(listCopies(home, 'backups'), { ...days, sends: false }).map((c) => c.name)).toEqual(names.slice(7))
    truncateSync(join(home, 'backups', names[0]!, 'database.dump.age'), 1)
    expect(prunable(listCopies(home, 'backups'), { ...days, sends: false }).map((c) => c.name)).toEqual(names.slice(8))
  })

  it('keeps recent ones, and those not yet off the host while a destination is set', async () => {
    for (let n = 0; n < 9; n++) await make('backups', NOW - n * DAY)
    expect(prunable(listCopies(home, 'backups'), { ...days, sends: false })).toEqual([])
    const old = await make('backups', NOW - 40 * DAY)
    expect(prunable(listCopies(home, 'backups'), { ...days, sends: true })).toEqual([])
    markSent(old, NOW)
    expect(prunable(listCopies(home, 'backups'), { ...days, sends: true }).map((c) => c.name)).toEqual([old.name])
  })
})

describe('status', () => {
  it('is well only while a backup and a registry copy are recent, here and off the host', async () => {
    const [backup, registry] = [await make('backups', NOW - 23 * HOUR), await make('registry', NOW - HOUR)]
    const ok = (now = NOW): boolean[] => freshness(home, { now, maxHours: 24 }).map((r) => r.ok)
    expect(ok()).toEqual([true, false, true, false])
    markSent(backup, NOW)
    markSent(registry, NOW)
    expect(ok()).toEqual([true, true, true, true])
    // Counted from when the data was read, not from when it was sent.
    expect(ok(NOW + 2 * HOUR)).toEqual([false, false, true, true])
    truncateSync(join(backup.dir, 'database.dump.age'), 1)
    expect(ok()).toEqual([false, false, true, true])
  })

  it('says and fails when no destination off the host is set', async () => {
    const root = join(home, 'root')
    const copies = join(home, 'copies')
    const layout = layoutOf(root, 'acme')
    mkdirSync(layout.dir, { recursive: true })
    mkdirSync(copies)
    writeFileSync(layout.settings, "POPOS_INSTALLED='yes'\n")
    const said: string[] = []
    const status = (): boolean => runStatus('acme', root, 24, { say: (line) => said.push(line), now: () => NOW })
    expect(status).toThrow(/not set up/)
    writeFileSync(join(layout.dir, 'backup.env'), `POPOS_BACKUP_RECIPIENTS='age1${'q'.repeat(58)}'\nPOPOS_BACKUP_DIR='${copies}'\n`)
    home = join(copies, 'acme')
    await make('backups', NOW - HOUR)
    await make('registry', NOW - HOUR)
    expect(status()).toBe(false)
    expect(said).toContain(NOT_SENT)
    home = join(home, '..', '..')
  })
})

describe('which copies a restore takes', () => {
  it('the newest backup and the newest registry, or the backup asked for', async () => {
    const old = await make('backups', NOW - 2 * DAY)
    const last = await make('backups', NOW - DAY, { count: 1 })
    await make('registry', NOW - DAY + 1, { count: 1 })
    const registry = await make('registry', NOW, { count: 2, people: false })
    expect(chosen()).toMatchObject({ backup: { name: last.name }, registry: { name: registry.name }, people: { name: copyName(NOW - DAY + 1) } })
    expect(chosen(old.name).backup.name).toBe(old.name)
    expect(() => chosen('20200101T000000000Z')).toThrow(/no backup 2020/)
  })

  it('takes no list of people from before the backup', async () => {
    await make('registry', NOW - DAY)
    await make('backups', NOW)
    await make('registry', NOW + 1, { people: false })
    expect(chosen().people).toBeUndefined()
  })

  it('refuses without a registry, or with one older than any copy knows of', async () => {
    const old = await make('backups', NOW - 2 * DAY)
    expect(() => chosen()).toThrow(/no copy of the revocation registry/)
    await make('registry', NOW - 2 * DAY + 1, { count: 1 })
    expect(chosen().backup.name).toBe(old.name)
    const later = await make('backups', NOW, { count: 2 })
    expect(() => chosen(old.name)).toThrow(/older than the installation's/)
    // What it knows counts even when the backup itself is damaged.
    truncateSync(join(later.dir, 'database.dump.age'), 1)
    expect(() => chosen(old.name)).toThrow(/older than the installation's/)
    writeFileSync(join(later.dir, 'index.json'), '{')
    expect(() => chosen(old.name)).toThrow(/newer than the newest registry copy and cannot be read/)
  })

  it('does not go back to an older copy by itself when the newest is damaged', async () => {
    const good = await make('backups', NOW - DAY)
    const bad = await make('backups', NOW)
    const registry = await make('registry', NOW + 1)
    rmSync(join(bad.dir, 'installation.json.age'))
    expect(() => chosen()).toThrow(new RegExp(`add --backup ${good.name}`))
    truncateSync(join(registry.dir, 'revocations.jsonl.age'), 1)
    expect(() => chosen(good.name)).toThrow(/newest registry copy, .* is damaged/)
  })

  it("refuses another installation's, even under the same slug", async () => {
    await make('backups', NOW)
    await make('registry', NOW, { installation: 'acme-2' })
    expect(() => chosen()).toThrow(/of two installations are mixed/)
    rmSync(join(home, 'registry'), { recursive: true })
    await make('registry', NOW, { slug: 'globex' })
    expect(() => chosen()).toThrow(/is a copy of globex, not of acme/)
  })

  it('takes only a registry that starts with every earlier one', async () => {
    const known = [await make('backups', NOW, { count: 2 })]
    expect(() => checkExtends(revocations, known)).not.toThrow()
    expect(() => checkExtends(revocations.slice(0, 1), known)).toThrow(/not a later one/)
    expect(() => checkExtends([revocations[1]!, revocations[0]!, revocations[2]!], known)).toThrow(/not a later one/)
  })
})

describe('keys and folders', () => {
  const secret = `AGE-SECRET-KEY-1${'Q'.repeat(58)}`

  it('takes the public key on the host, and the private one only as a file or on standard input', async () => {
    expect(() => checkRecipient(secret)).toThrow(/private key/)
    expect(() => checkRecipient('ssh-ed25519 AAAA')).toThrow(/starts with age1/)
    const file = join(home, 'key')
    writeFileSync(file, `# created: today\n${secret}\n`)
    const none = (): Promise<string> => Promise.reject(new Error('not asked for'))
    for (const args of [['--key', secret], [`--key=${secret}`], ['--key', file, secret], ['--kee', secret]]) {
      const refused = await parseOptions(['acme', '--from', home, ...args], none).then(() => undefined, (e: Error) => e.message)
      expect(refused).toMatch(/never goes on the command line/)
      expect(refused).not.toContain(secret)
    }
    expect((await parseOptions(['acme', '--from', home, '--key', file], none)).key).toBe(readFileSync(file, 'utf8'))
    expect((await parseOptions(['acme', '--from', home, '--key', '-'], () => Promise.resolve(secret))).key).toBe(secret)
    expect(() => checkKey('-----BEGIN AGE ENCRYPTED FILE-----')).toThrow(/passphrase/)
    expect(() => checkKey('nothing')).toThrow(/not an age private key/)
  })

  it('keeps copies out of Git and out of the installations', () => {
    const root = join(home, 'root')
    mkdirSync(join(root, 'acme'), { recursive: true })
    expect(() => checkDir(join(root, 'acme'), root)).toThrow(/cannot share/)
    expect(() => checkDir('copies', root)).toThrow(/full path/)
    expect(() => checkDir(join(home, 'gone'), root)).toThrow(/exists/)
    mkdirSync(join(home, 'repo', '.git'), { recursive: true })
    expect(() => checkDir(join(home, 'repo'), root)).toThrow(/Git checkout/)
  })

  it('copies from a brand folder only what the server reads', () => {
    for (const dir of ['art', 'legal', '.git']) mkdirSync(join(home, dir))
    for (const name of ['brand.json', 'art/acme.png', 'art/acme.psd', 'legal/terms.md', '.git/config', 'notes.txt']) writeFileSync(join(home, name), name)
    symlinkSync('/etc/hosts', join(home, 'legal', 'privacy.md'))
    expect(Object.keys(brandFiles(home))).toEqual(['art/acme.png', 'brand.json', 'legal/terms.md'])
  })
})
