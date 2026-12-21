// Inspect every main-process chunk, including lazy imports. The original core
// remains a test fixture and must never be shipped as a second entry point.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join } from 'node:path'

const dir = 'out/main'
for (const name of ['server.js', 'index.js', 'read-document.js']) {
  if (!statSync(join(dir, name)).isFile()) throw new Error('Missing build output ' + name)
}
for (const name of readdirSync(dir, { recursive: true })) {
  if (!/\.[cm]?js$/.test(name)) continue
  const source = readFileSync(join(dir, name), 'utf8')
  if (basename(name) === 'core.js' || /['"`](?:node:sqlite|better-sqlite3|sqlite3|(?:[^'"`\n]*\/)?core\.js)['"`]/.test(source)) {
    throw new Error('SQLite or the local core reached the production build in ' + name)
  }
}
