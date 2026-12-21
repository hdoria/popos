// Exercise the production build check on a complete but tiny output tree. Each test adds one
// regression, including a lazy import in a chunk that no start-up smoke test would execute.
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

const check = join(import.meta.dirname, '..', 'scripts', 'check-runtime.mjs')
const entries = ['main/index.js', 'main/server.js', 'main/read-document.js', 'preload/server.cjs', 'preload/connect.cjs', 'renderer/index.html', 'renderer/assets/app.js']
describe('the complete PostgreSQL application build', () => {
  let root: string
  function put(file: string, contents: string) {
    const path = join(root, 'out', file)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, contents)
  }
  function run() {
    return spawnSync(process.execPath, [check], { cwd: root, encoding: 'utf8' })
  }
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'pg-build-check-'))
    for (const file of entries) put(file, '')
  })
  afterEach(() => rmSync(root, { recursive: true, force: true }))

  it('permits ordinary code and help text', () => {
    put('renderer/assets/app.js', 'const info = "This server does not accept a SQLite backup."')
    expect(run().status).toBe(0)
  })
  it.each([
    ['main/lazy.mjs', "import('node:sqlite')"],
    ['preload/old.cjs', "require('better-sqlite3')"],
    ['renderer/assets/old.js', "import('sqlite3')"],
    ['renderer/assets/split/lazy.js', "import('node:sqlite')"],
    ['renderer/index.html', '<script type="module">import "node:sqlite"</script>'],
    ['preload/core.js', ''],
    ['main/index.js', "import('./core.js')"]
  ] as const)('rejects %s', (file, code) => {
    put(file, code)
    const result = run()
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(file)
  })
  it.each(['preload/connect.cjs', 'renderer/index.html', 'main/server.js'])('requires %s', (file) => {
    rmSync(join(root, 'out', file))
    expect(run().status).toBe(1)
  })
})
