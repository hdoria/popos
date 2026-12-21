// Opt-in HTTP measurement. See docs/plans/postgres-decision.md. Never point this at an existing installation.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import pg from 'pg'
import { expect, it } from 'vitest'
import { hashSecret } from '../src/core/people-rules'
import { INSTANCE_LOCK_APPLICATION } from '../src/server/instance-lock'
import type { Snapshot } from '../src/shared/rpc'
import { stats } from './helpers/postgres-opening'
import { cleanProof, connection, defaultRevocations, discardRevocations, FIXTURE, freePort, loadProof, prepareProof } from './helpers/postgres-proof'

const enabled = process.env['POSTGRES_PROOF'] === '1' && process.env['POSTGRES_WEB_OPENING'] === '1'

// Time the bridge's first request through the parsed reply. Polling for hello or the reply adds
// up to one polling interval to each leg, so read both directly from the stream.
async function open(base: string, key: string) {
  const headers = { origin: base, cookie: 'tucano=' + key }
  const signal = AbortSignal.timeout(20_000)
  const start = performance.now()
  const stream = await fetch(base + '/events', { headers: { ...headers, 'user-agent': 'Mozilla/5.0', 'accept-encoding': 'gzip' }, signal })
  if (!stream.ok || !stream.body) throw new Error('Could not connect to the event stream')
  if (stream.headers.get('content-encoding') !== 'gzip') {
    await stream.body.cancel()
    throw new Error('Expected the compressed event stream used by browsers')
  }
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffer = ''
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) throw new Error('The page closed before the opening')
      buffer += chunk.value
      let cut: number
      while ((cut = buffer.indexOf('\n\n')) >= 0) {
        const block = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        const data = /^data: (.*)$/m.exec(block)?.[1]
        if (!data) continue
        if (block.startsWith('event: hello')) {
          const sent = await fetch(base + '/rpc?c=' + encodeURIComponent(data), {
            method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ id: 1, method: 'snapshot', params: {} }), signal
          })
          if (sent.status !== 204) throw new Error('The server refused snapshot')
        } else if (!block.startsWith('event:')) {
          const answer = JSON.parse(data) as { id?: number; result?: Snapshot }
          if (answer.id !== 1 || !answer.result) throw new Error('Expected the opening first')
          return { ms: performance.now() - start, snap: answer.result }
        }
      }
    }
  } finally {
    await reader.cancel()
  }
}

it.skipIf(!enabled)('measures a web opening with warm and empty PostgreSQL pools', async () => {
  if (!existsSync('out/main/server.js')) throw new Error('Run npm run build before measuring the web server')
  const dir = mkdtempSync(join(tmpdir(), 'pg-web-opening-'))
  const root = join(dir, 'proof')
  const data = mkdtempSync(join(dir, 'data-'))
  try {
    await prepareProof(root)
    const db = loadProof(root)[0]!
    const app = connection(db, 'app')
    const migrate = connection(db, 'admin')
    const admin = new pg.Pool(migrate)
    const port = await freePort()
    const base = 'http://127.0.0.1:' + port
    const people = [FIXTURE.owner, FIXTURE.member]
    const keys = people.map(() => 'p_' + randomBytes(32).toString('base64url'))
    writeFileSync(join(data, 'server.key'), db.secrets.serverKey, { mode: 0o600 })
    const server = spawn(process.execPath, ['--no-experimental-sqlite', 'out/main/server.js'], {
      stdio: 'ignore',
      env: {
        PATH: process.env.PATH, TUCANO_HOST: '127.0.0.1', TUCANO_PORT: String(port), TUCANO_DATA: data,
        TUCANO_REVOCATIONS: defaultRevocations(root), TUCANO_INSTALLATION_ID: db.identity.id, TUCANO_INSTALLATION_NAME: db.identity.name,
        TUCANO_DATABASE_MIGRATION_URL: `postgres://${migrate.user}:${migrate.password}@${migrate.host}:${migrate.port}/${migrate.database}`,
        TUCANO_DATABASE_URL: `postgres://${app.user}:${app.password}@${app.host}:${app.port}/${app.database}`
      }
    })
    try {
      for (const [i, person] of people.entries()) {
        await admin.query('INSERT INTO person_keys (hash, person_id, created_at) VALUES ($1,$2,$3)', [hashSecret(keys[i]!), person, Date.now()])
      }
      // Never echo server output or the generated database URL on failure.
      await expect.poll(async () => {
        if (server.exitCode !== null || server.signalCode !== null) return 'server exited before listening: ' + (server.exitCode ?? server.signalCode)
        const page = await fetch(base).catch(() => undefined)
        await page?.body?.cancel()
        return page?.status ?? 'waiting'
      }, { timeout: 30_000 }).not.toBe('waiting')
      if (server.exitCode !== null || server.signalCode !== null) throw new Error('Server stopped before opening the chat (' + (server.exitCode ?? server.signalCode) + ')')
      const anonymous = await fetch(base)
      await anonymous.body?.cancel()
      expect(anonymous.status).toBe(401)
      // The dedicated instance lock stays connected even after the application
      // pool empties. Check that it exists and measure only pooled connections.
      const connections = async () => {
        const { rows: [row] } = await admin.query<{ locks: number; pooled: number }>(
          `SELECT count(*) FILTER (WHERE application_name = $2)::int AS locks,
                  count(*) FILTER (WHERE application_name <> $2)::int AS pooled
             FROM pg_stat_activity WHERE usename = $1 AND datname = current_database()`,
          [app.user, INSTANCE_LOCK_APPLICATION])
        expect(row!.locks).toBe(1)
        return row!.pooled
      }
      console.log(process.version, (await admin.query('SHOW server_version')).rows[0].server_version)
      let existing = 2 // general and the owner's closed channel, one message each
      for (const size of [100, 1000]) {
        await admin.query(`WITH added AS (
          INSERT INTO conversations (id, kind, name, created_at)
          SELECT 'room-'||i, 'channel', 'room-'||i, 1700000000000 FROM generate_series($1::int,$2::int) i RETURNING id
        ) INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
          SELECT id||'-'||j, id, 'person', $3, 'note '||j, 1700000000000+j FROM added CROSS JOIN generate_series(1,3) j`,
          [existing + 1, size, FIXTURE.owner])
        existing = size
        for (const mode of ['warm-single', 'warm-pair', 'cold-pair']) {
          const times = [[], []] as number[][]
          const cold = mode === 'cold-pair'
          for (let i = cold ? 0 : -3; i < (cold ? 5 : 20); i++) {
            if (cold) {
              await wait(10_100)
              await expect.poll(connections, { timeout: 10_000 }).toBe(0)
            } else if (i >= 0) expect(await connections()).toBeGreaterThan(0)
            const both = mode === 'warm-single'
              ? [await open(base, keys[0]!), await open(base, keys[1]!)]
              : await Promise.all(keys.map((key) => open(base, key)))
            for (const [index, { ms, snap }] of both.entries()) {
              expect(snap.you).toBe(index ? FIXTURE.member : FIXTURE.owner)
              expect(snap.conversations).toHaveLength(size - index)
              expect(snap.conversations.some((c) => c.id === FIXTURE.closed)).toBe(index === 0)
              expect(snap.messages).toHaveLength(3 * (size - 2) + 2 - index)
              expect(snap.messages.some((m) => m.id === FIXTURE.secret)).toBe(index === 0)
              if (i >= 0) times[index]!.push(ms)
            }
          }
          for (const [index, values] of times.entries()) console.log(size, mode, index ? 'member' : 'owner', values.length, stats(values))
        }
      }
    } finally {
      if (server.exitCode === null && server.signalCode === null) {
        const stopped = new Promise((resolve) => server.once('exit', resolve))
        server.kill()
        await stopped
      }
      await admin.end()
    }
  } finally {
    if (existsSync(join(root, 'proof.json'))) await cleanProof(root)
    discardRevocations(defaultRevocations(root))
    rmSync(dir, { recursive: true, force: true })
  }
}, 300_000)
