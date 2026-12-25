// The server keeps its installation in PostgreSQL only: nothing it runs reaches SQLite, and a setting missing or
// wrong stops it before it writes anything or listens. The graph is read from the source (always) and from the
// built server (out/main/server.js, after `npm run build`, as the proof job's test/postgres-*.test.ts run does). No
// database is needed: every start here is refused before it would connect. Every path is a temporary folder of this
// test.
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { describe, expect, it } from 'vitest'

const REPO = join(import.meta.dirname, '..')
const BUILT = join(REPO, 'out', 'main', 'server.js')

// Every module a file runs, through its imports (`import type` runs nothing), and the outside modules they name.
function graph(entry: string, resolveLocal: (from: string, spec: string) => string | undefined, statements: RegExp): { files: string[]; outside: Set<string> } {
  const files: string[] = []
  const outside = new Set<string>()
  const walk = (file: string): void => {
    if (files.includes(file)) return
    files.push(file)
    for (const m of readFileSync(file, 'utf8').matchAll(statements)) {
      const spec = m[1] ?? m[2] ?? m[3]
      if (!spec) continue
      if (!spec.startsWith('.')) outside.add(spec)
      else {
        const local = resolveLocal(file, spec)
        if (local) walk(local)
      }
    }
  }
  walk(entry)
  return { files, outside }
}

// A module of the source, or nothing for a file it reads as data (a catalog's JSON, a guide's Markdown).
const sourceFile = (from: string, spec: string): string | undefined => {
  const base = resolve(dirname(from), spec)
  if (/\.(json|md|css|svg|png)$/.test(base) && existsSync(base)) return undefined
  const found = [...(base.endsWith('.ts') ? [base] : []), `${base}.ts`, `${base}.tsx`, join(base, 'index.ts')].find((f) => existsSync(f))
  if (!found) throw new Error(`${spec}, imported by ${from}, is not there`)
  return found
}
// `import x from '…'` and `export … from '…'` (not `import type`), a bare `import '…'`, and `import('…')`.
const SOURCE = /^(?:import\s+(?!type\b)[\w$*\s,{}]*?|export\s*(?:\*|\{[^}]*\})\s*)from\s*'([^']+)'|^import\s+'([^']+)'|\bimport\(\s*'([^']+)'\s*\)/gm
const BUNDLE = /^(?:import|export)\s*[\w$*\s,{}]*?from\s*"([^"]+)"|^import\s*"([^"]+)"|\bimport\(\s*"([^"]+)"\s*\)/gm

describe('what the server runs', () => {
  it('reaches no SQLite and no core from its source', () => {
    const { files, outside } = graph(join(REPO, 'src', 'server', 'index.ts'), sourceFile, SOURCE)
    const relative = files.map((f) => f.slice(REPO.length + 1).split(sep).join('/'))
    expect(outside).not.toContain('node:sqlite')
    for (const module of ['src/core/db.ts', 'src/core/restore.ts', 'src/core/index.ts', 'src/core/docs-db.ts', 'src/core/wiki.ts', 'src/core/whatsapp/store.ts']) expect(relative, module).not.toContain(module)
    expect(relative).toContain('src/core/restore-pending.ts')
    // The core is never loaded by a path the bundler can't follow either.
    expect(readFileSync(join(REPO, 'src', 'server', 'index.ts'), 'utf8')).not.toMatch(/core\.js|pathToFileURL/)
  })

  it.skipIf(!existsSync(BUILT))('reaches no SQLite and no core once built', () => {
    const { files, outside } = graph(BUILT, (from, spec) => resolve(dirname(from), spec), BUNDLE)
    expect(outside).not.toContain('node:sqlite')
    for (const file of files) {
      const text = readFileSync(file, 'utf8')
      expect(text, file).not.toMatch(/["']node:sqlite["']/)
      expect(text, file).not.toMatch(/["'][^"']*\bcore\.js["']/)
    }
  })
})

describe.skipIf(!existsSync(BUILT))('the built server refusing to start', () => {
  const DB = 'postgres://chat_app:s3cret@127.0.0.1:1/chat'

  // A start in a fresh folder: its exit code, what it said, and what it left there.
  function start(settings: Record<string, string>, args: string[] = []): { code: number | null; out: string; left: string[] } {
    const root = mkdtempSync(join(tmpdir(), 'server-pg-only-'))
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('TUCANO_') && name !== 'BRAND_DIR'))
    const resolved = Object.fromEntries(Object.entries(settings).map(([name, value]) => [name, value.replaceAll('<root>', root)]))
    const r = spawnSync(process.execPath, [BUILT, ...args], {
      cwd: REPO,
      env: { ...env, HOME: join(root, 'home'), TUCANO_DATA: join(root, 'data'), TUCANO_HOST: '127.0.0.1', TUCANO_PORT: '0', ...resolved },
      encoding: 'utf8',
      timeout: 30_000
    })
    return { code: r.status, out: `${r.stdout}${r.stderr}`, left: readdirSync(root, { recursive: true, encoding: 'utf8' }) }
  }

  it('without a database URL, says so and makes no data directory, key or registry', () => {
    for (const args of [[], ['owner', 'Ana Ficticia'], ['pair'], ['link']]) {
      const r = start({}, args)
      expect(r.code, args.join(' ')).toBe(1)
      expect(r.out, args.join(' ')).toMatch(/TUCANO_DATABASE_URL is not set: the server keeps its installation in PostgreSQL only/)
      expect(r.out).not.toMatch(/Tucano server: http/)
      expect(r.left, args.join(' ')).toEqual([])
    }
  })

  it('with a setting it cannot take, names it, never repeats a password, and leaves nothing behind', () => {
    const cases: [Record<string, string>, RegExp][] = [
      [{ TUCANO_INSTALLATION_ID: 'acme-1' }, /TUCANO_INSTALLATION_ID set without TUCANO_DATABASE_URL/],
      [{ TUCANO_REVOCATIONS: '<root>/registry' }, /TUCANO_REVOCATIONS set without TUCANO_DATABASE_URL/],
      [{ TUCANO_DATABASE_URL: DB }, /TUCANO_INSTALLATION_ID must be/],
      [{ TUCANO_DATABASE_URL: 'mysql://chat_app:s3cret@db.internal/chat', TUCANO_INSTALLATION_ID: 'acme-1' }, /TUCANO_DATABASE_URL must be a URL like/],
      [{ TUCANO_DATABASE_URL: DB, TUCANO_INSTALLATION_ID: 'acme-1', TUCANO_TOKEN: 'a-token-chosen-by-the-operator' }, /TUCANO_TOKEN set with TUCANO_DATABASE_URL/],
      [{ TUCANO_DATABASE_URL: DB, TUCANO_INSTALLATION_ID: 'acme-1', TUCANO_PORT: 'seventy' }, /TUCANO_PORT must be a port number/],
      [{ TUCANO_DATABASE_URL: DB, TUCANO_INSTALLATION_ID: 'acme-1', TUCANO_REVOCATIONS: '<root>/data/registry' }, /TUCANO_REVOCATIONS must be a directory apart from the data directory/]
    ]
    for (const [settings, said] of cases) {
      const r = start(settings)
      expect(r.code, JSON.stringify(settings)).toBe(1)
      expect(r.out, JSON.stringify(settings)).toMatch(said)
      expect(r.out).not.toMatch(/s3cret|a-token-chosen/)
      expect(r.left, JSON.stringify(settings)).toEqual([])
    }
  })

  it('refuses `link`, which signed a browser in with a token this server has none of, before writing anything', () => {
    const r = start({ TUCANO_DATABASE_URL: DB, TUCANO_INSTALLATION_ID: 'acme-1', TUCANO_REVOCATIONS: '<root>/registry' }, ['link'])
    expect(r.code).toBe(1)
    expect(r.out).toMatch(/`link` signed a browser in with a server token/)
    expect(r.out).not.toMatch(/token=/)
    expect(r.left).toEqual([])
  })

  // A name typed where the minutes go once made a link for the owner, and nothing said so.
  it('makes no link when `pair` is given anything but minutes first', () => {
    for (const first of ['Ana Ficticia', '0', '-5', '1.5', '10081', '10 ', '']) {
      const r = start({ TUCANO_DATABASE_URL: DB, TUCANO_INSTALLATION_ID: 'acme-1', TUCANO_REVOCATIONS: '<root>/registry' }, ['pair', first])
      expect(r.code, first).toBe(1)
      expect(r.out, first).toContain(`${JSON.stringify(first)} is not a whole number of minutes from 1 to 10080`)
      expect(r.out, first).not.toMatch(/code=/)
      expect(r.left.filter((f) => f.includes('pair-codes')), first).toEqual([])
    }
  })

  it('refuses a brand with a problem before writing anything', () => {
    const root = mkdtempSync(join(tmpdir(), 'server-pg-only-brand-'))
    mkdirSync(join(root, 'brand'))
    writeFileSync(join(root, 'brand', 'brand.json'), JSON.stringify({ name: 'Acme Works', support: { url: 'javascript:alert(1)' } }))
    const r = start({ TUCANO_DATABASE_URL: DB, TUCANO_INSTALLATION_ID: 'acme-1', TUCANO_REVOCATIONS: '<root>/registry', BRAND_DIR: join(root, 'brand') })
    expect(r.code).toBe(1)
    expect(r.out).toContain('support.url must be an https address')
    expect(r.left).toEqual([])
  })
})
