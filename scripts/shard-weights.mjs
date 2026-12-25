/// <reference types="node" />
// Writes test/shard-weights.json: how long each test file took on each system in one CI run, and in the
// PostgreSQL proof, which is what test/helpers/shards.ts splits the tests by. Run it again when one
// machine of a pull request takes much longer than the others (a new heavy test file, or tests that moved).
//
//   node scripts/shard-weights.mjs            the last runs that passed on main
//   node scripts/shard-weights.mjs 45520079143   that run, of any of the workflows; the others' times stay
//
// Needs the GitHub CLI (gh), signed in, new enough to know --allow-escape-sequences.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const gh = (...args) => execFileSync('gh', args, { encoding: 'utf-8', maxBuffer: 256 * 1024 * 1024, timeout: 120_000 })
// Which list a job's times go in, by its name: "Two isolated installations (1/3)", "ubuntu-latest (1/3)",
// "test-macos (macos-latest, 1/4)". The first that fits: the proof's own files take their own time.
/** @type {[RegExp, string | undefined][]} */
const LISTS = [
  [/^Two isolated installations/u, 'postgres-proof'],
  [/held to its folders \(ubuntu-latest\)/u, 'confined'],
  [/held to its folders/u, undefined],
  [/ubuntu-latest/u, 'linux'],
  [/macos-latest/u, 'darwin'],
  [/windows-latest/u, 'win32']
]
// Files quicker than this are left out, and count as quick ones (UNKNOWN in shards.ts).
const LEAST_SECONDS = 1

const lastOf = (workflow) => gh('run', 'list', `--workflow=${workflow}`, '--branch=main', '--status=success', '--limit=1', '--json=databaseId', '--jq=.[].databaseId').trim()
const runs = (process.argv.length > 2 ? process.argv.slice(2) : [lastOf('ci.yml'), lastOf('postgres-proof.yml'), lastOf('confined.yml')]).filter((run) => run !== '')
if (runs.length === 0) {
  throw new Error('no run to read')
}

const FILE = new URL('../test/shard-weights.json', import.meta.url)
const jobs = runs.flatMap((run) => gh('api', `repos/{owner}/{repo}/actions/runs/${run}/jobs?per_page=100`, String.raw`--jq=.jobs[] | "\(.id) \(.name)"`).trim().split('\n'))
/** @type {Record<string, Record<string, number>>} */
const weights = {}
for (const job of jobs) {
  const [id = ''] = job.split(' ', 1)
  const system = LISTS.find(([name]) => name.test(job.slice(id.length + 1)))?.[1]
  if (system === undefined) {
    continue
  }
  // The log has colours in it, which newer versions of gh print only when told to.
  const log = gh('api', '--allow-escape-sequences', `repos/{owner}/{repo}/actions/jobs/${id}/logs`).replace(/\x1b\[[0-9;]*m/g, '')
  // " ✓ test/threads.test.ts (24 tests | 2 skipped) 76927ms"
  for (const [, file, ms] of log.matchAll(/^\S+\s+\S\s+(test\/\S+)\s+\(\d+ tests?[^)]*\)\s+(\d+)\s*ms/gm)) {
    const seconds = Math.round(Number(ms) / 1000)
    if (seconds >= LEAST_SECONDS) (weights[system] ??= {})[file] = seconds
  }
}

// A list none of these runs measured stays as it was.
/** @type {Record<string, Record<string, number>>} */
const before = JSON.parse(readFileSync(FILE, 'utf-8'))
const all = { ...before, ...weights }
const sorted = Object.fromEntries(
  Object.keys(all).sort().map((system) => [system, Object.fromEntries(Object.entries(all[system]).sort(([a], [b]) => (a < b ? -1 : 1)))])
)
writeFileSync(FILE, JSON.stringify(sorted, null, 2) + '\n')
for (const [system, files] of Object.entries(weights)) {
  const total = Object.values(files).reduce((a, b) => a + b, 0)
  console.log(`${system}: ${Object.keys(files).length} files of ${LEAST_SECONDS} s or more, ${total} s in all (run ${runs.join(', ')})`)
}
