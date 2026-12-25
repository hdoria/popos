import { configDefaults, defineConfig } from 'vitest/config'
import { ByWeight } from './test/helpers/shards.ts'

// On Windows, tests that write a lot to SQLite run several times slower (the summary
// tests took 6 s on GitHub's runner), so they get more time there than vitest's 5 s.
// site/ has its own node:test files (`node --test site/`), which vitest can't run; mobile/
// has its own apps, each with its own tests (mobile/README.md).
// 60 s, not 30: the whole of team-round3 takes 99 s on GitHub's Windows runner, and one
// of its wiki tests crossed 30 s while a Chrome test in the same shard held the CPU — the
// worker was starved, not stuck. A real hang now costs 30 s more before it's called.
export default defineConfig({
  test: {
    globalSetup: ['./test/helpers/run-temp.ts'],
    setupFiles: ['./test/helpers/worker-temp.ts', './test/helpers/lost-requests.ts'],
    exclude: [...configDefaults.exclude, 'site/**', 'mobile/**'],
    // Split across CI's machines by how long each file takes, not by how many there are.
    sequence: { sequencer: ByWeight },
    // Half the cores on a person's computer, where agents often test at the same time: as fast as one worker a core, with
    // about a quarter less memory. CI's machines run nothing else. `--maxWorkers` still wins.
    ...(process.env.CI === undefined ? { maxWorkers: '50%' } : {}),
    // No waiting for the disk on each write to a database the test throws away (src/core/db.ts).
    env: { TUCANO_DB_SYNC: 'off' },
    testTimeout: process.platform === 'win32' ? 60_000 : 5_000,
    hookTimeout: process.platform === 'win32' ? 60_000 : 10_000,
    // The PostgreSQL proof waits for real pages, which on a busy machine take over the second `expect.poll` gives by
    // default. As long as the pages' own waits there; a check that passes ends at once all the same.
    expect: { poll: { timeout: process.env.POSTGRES_PROOF === '1' ? 20_000 : 1000 } }
  }
})
