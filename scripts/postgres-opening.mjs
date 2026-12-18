// Measures a full chat opening on the SQLite core and on PostgreSQL, for the owner, an admin and a member, on
// the same install grown to 100 and then 1,000 conversations (test/postgres-opening.test.ts). Prints the
// environment, a Markdown table of queries, latency and opening size per store, and the statements a
// PostgreSQL opening sends.
//   node scripts/postgres-opening.mjs [samples, default 20] [warm-up, default 5] [conversations..., default 100 1000]
// Run it from the repository root with Node.js 24 after `npm ci`, with a running Docker engine: the test starts
// its own disposable PostgreSQL servers and removes them. It writes nothing outside the system's temporary
// folder, which it cleans.
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import { join } from 'node:path'

const [samples = '20', warmup = '5', ...rest] = process.argv.slice(2)
const sizes = rest.length ? rest : ['100', '1000']
for (const n of [samples, warmup, ...sizes]) if (!/^[1-9]\d*$/.test(n)) throw new Error(`not a positive whole number: ${n}`)

const root = join(import.meta.dirname, '..')
const dir = mkdtempSync(join(os.tmpdir(), 'postgres-opening-'))
let run
try {
  const out = join(dir, 'results.json')
  const r = spawnSync(process.execPath, [join(root, 'node_modules', 'vitest', 'vitest.mjs'), 'run', 'test/postgres-opening.test.ts'], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, POSTGRES_PROOF: '1', POSTGRES_OPENING_SIZES: sizes.join(','), POSTGRES_OPENING_SAMPLES: samples, POSTGRES_OPENING_WARMUP: warmup, POSTGRES_OPENING_OUT: out }
  })
  if (r.status !== 0) throw new Error('the measurement failed')
  run = JSON.parse(readFileSync(out, 'utf8'))
} finally {
  rmSync(dir, { recursive: true, force: true })
}

const git = (...args) => {
  try {
    return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()
  } catch {
    return ''
  }
}
const commit = git('rev-parse', '--short=12', 'HEAD')
const dirty = git('status', '--porcelain', '--untracked-files=no') ? ' (with uncommitted changes)' : ''
const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version
const cpus = os.cpus()
console.log(`Version ${version}, commit ${commit || 'unknown'}${dirty}`)
console.log(`Node.js ${run.node}, SQLite ${run.sqlite}, PostgreSQL ${run.postgres}, ${os.type()} ${os.release()} ${os.arch()}, ${cpus.length} × ${cpus[0]?.model ?? 'unknown CPU'}, ${Math.round(os.totalmem() / 2 ** 30)} GiB`)
console.log(`${run.warmup} warm-up and ${run.samples} measured openings per person and store, alternating who opens first and which store goes first\n`)
console.log('Preparing, apart from measuring:\n')
for (const r of run.results) console.log(`- ${r.conversations} conversations, ${r.messages} messages: SQLite grown in ${r.prepareMs.sqlite} ms, copied to PostgreSQL in ${r.prepareMs.copy} ms`)
console.log('\n| Conversations | Messages | Person | Store | Conversations seen | Messages in the opening | Opening bytes | Queries | Samples | Median ms | P95 ms |')
console.log('| ---: | ---: | --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |')
for (const r of run.results) {
  for (const [who, p] of Object.entries(r.people)) {
    for (const [store, m] of [['SQLite', p.sqlite], ['PostgreSQL', p.postgres]]) {
      console.log(`| ${r.conversations} | ${r.messages} | ${who} | ${store} | ${m.conversations} | ${m.messages} | ${m.bytes} | ${m.queries.join(', ')} | ${run.samples} | ${m.ms.median} | ${m.ms.p95} |`)
    }
  }
}
console.log('\nStatements of a PostgreSQL opening (the same for every person and size):\n')
const first = Object.values(run.results[0].people)[0]
for (const sql of first.postgresStatements) console.log(`- \`${sql.length > 120 ? `${sql.slice(0, 117)}...` : sql}\``)
