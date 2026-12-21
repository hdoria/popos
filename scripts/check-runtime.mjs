// Inspect all entry points and their lazy chunks, even if a smoke test never opens the screen.
import { readdirSync, readFileSync, statSync } from 'node:fs'
import { basename, join, sep } from 'node:path'

const entries = ['main/server.js', 'main/index.js', 'main/read-document.js', 'preload/connect.cjs', 'preload/server.cjs', 'renderer/index.html']
for (const file of entries) {
  if (!statSync(join('out', file), { throwIfNoEntry: false })?.isFile()) throw new Error('Missing build output ' + file)
}
for (const name of readdirSync('out', { recursive: true })) {
  if (!/\.(?:[cm]?js|html)$/.test(name)) continue
  const source = readFileSync(join('out', name), 'utf8')
  if (basename(name) === 'core.js' || /['"`](?:node:sqlite|better-sqlite3|sqlite3|(?:[^'"`\n]*\/)?core\.js)['"`]/.test(source)) {
    throw new Error('SQLite or the local core reached the production build in ' + name.split(sep).join('/'))
  }
}
