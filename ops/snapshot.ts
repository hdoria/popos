// One recovery point of a running installation's database, read through psql in its own container: the database
// publishes no port and this host has no PostgreSQL client.
import type { Pool } from 'pg'
import { databaseState, type DatabaseState } from '../src/core/postgres/database-state'
import { type Running, start } from './age'
import { DATABASE } from './installation'

const literal = (value: string): string => `'${value.replaceAll("'", "''")}'`
const parameter = (value: unknown): string => literal(Array.isArray(value) ? `{${value.map((v) => JSON.stringify(v)).join(',')}}` : String(value))

// A psql session that answers queries as pg does, so far as databaseState needs: one at a time, rows as objects.
export class PsqlSession {
  private readonly child: Running
  private text = ''
  private wake: () => void = () => undefined
  private turn = 0

  constructor(container: string, signal: AbortSignal, env: NodeJS.ProcessEnv) {
    this.child = start('docker', ['exec', '-i', container, 'psql', '-X', '-A', '-t', '-q', '-v', 'ON_ERROR_STOP=1', '-U', 'postgres', '-d', DATABASE], signal, env)
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (d: string) => {
      this.text += d
      this.wake()
    })
  }

  private async send(sql: string): Promise<string> {
    const mark = `--end-${++this.turn}--`
    this.child.stdin.write(`${sql}\n\\echo ${mark}\n`)
    for (;;) {
      const at = this.text.indexOf(`${mark}\n`)
      if (at >= 0) {
        const said = this.text.slice(0, at)
        this.text = this.text.slice(at + mark.length + 1)
        return said
      }
      const more = new Promise<void>((done) => (this.wake = done))
      await Promise.race([more, this.child.done.then(() => { throw new Error('psql ended early') })])
    }
  }

  run(sql: string): Promise<string> {
    return this.send(`${sql};`)
  }

  async query<R>(sql: string, values: unknown[] = []): Promise<{ rows: R[] }> {
    const text = `SELECT coalesce(json_agg(q), '[]') FROM (${sql}) q`
    return { rows: JSON.parse(await this.send(values.length ? `${text} \\bind ${values.map(parameter).join(' ')} \\g` : `${text};`)) as R[] }
  }

  async end(): Promise<void> {
    this.child.stdin.end()
    await this.child.done
  }

  stop(): void {
    this.child.stdin.destroy()
    this.child.kill()
  }
}

export interface Point {
  state: DatabaseState
  registry: string
  serverVersion: string
}

// Reads what the database holds and lets `dump` export the same snapshot, while the server keeps writing: a
// REPEATABLE READ transaction sees one point, and pg_dump --snapshot reads that same one.
export async function atOnePoint<T>(container: string, signal: AbortSignal, env: NodeJS.ProcessEnv, dump: (snapshot: string, point: Point) => Promise<T>): Promise<T> {
  const psql = new PsqlSession(container, signal, env)
  try {
    await psql.run('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const snapshot = (await psql.run('SELECT pg_export_snapshot()')).trim()
    if (!/^[0-9A-F-]+$/.test(snapshot)) throw new Error('PostgreSQL gave no snapshot to copy from')
    const state = await databaseState(psql as unknown as Pick<Pool, 'query'>)
    const registry = (await psql.query<{ registry: string }>('SELECT registry FROM meta.revocation_registry')).rows[0]?.registry
    if (!registry) throw new Error('The database names no revocation registry yet, so no copy of it could be restored. Start the server once')
    const serverVersion = (await psql.run('SHOW server_version')).trim()
    const out = await dump(snapshot, { state, registry, serverVersion })
    await psql.run('COMMIT')
    await psql.end()
    return out
  } catch (error) {
    psql.stop()
    throw error
  }
}
