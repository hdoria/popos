// `server.js reconcile`: the last step before a restored installation may open (docs/backup.md). ops/restore.ts runs
// it once, in a container of its own, on a database just restored that no server has used. Standard input says what
// the copy holds and, when the registry copy brought it, who could do what later.
import { type DatabaseState, databaseState, stateDifference } from '../core/postgres/database-state'
import { connectionRefusal, keyFingerprint } from '../core/postgres/installation'
import { migrate, type Migration } from '../core/postgres/migrations'
import { openPool } from '../core/postgres/pool'
import { applyStanding, type Lowered, reconcile } from '../core/postgres/restore'
import { RevocationLog } from '../core/postgres/revocations'
import type { AccessList } from '../core/postgres/standing'
import { holdInstanceLock } from './instance-lock'
import { checkDatabase, type PostgresDatabase } from './postgres-mode'

export interface ReconcileInput {
  state: DatabaseState
  registry: string
  access?: AccessList
}

export interface ReconcileReport {
  migrated: number[]
  revocations: number
  keys: number
  invites: number
  // Missing when no list of who may do what came with it.
  people?: Lowered
}

// A database that differs from the copy is refused, so running this on an installation in use changes nothing.
export async function reconcileRestored(database: PostgresDatabase, o: { key: Uint8Array; migrations: Migration[]; revocations: string; input: ReconcileInput }): Promise<ReconcileReport> {
  const { state, registry, access } = o.input
  const lock = await holdInstanceLock(database.connection, { onLost: (error) => { throw error } })
  const admin = openPool(database.migrationConnection)
  try {
    await checkDatabase(admin, 'the restored installation')
    const log = RevocationLog.open(o.revocations, { ...database.installation, keyFingerprint: keyFingerprint(o.key) })
    const differs = stateDifference(await databaseState(admin), state)
    if (differs) throw new Error(`The restored database is not the copy: ${differs}`)
    const named = (await admin.query<{ registry: string }>('SELECT registry FROM meta.revocation_registry')).rows[0]?.registry
    if (named !== registry || log.registry !== registry) throw new Error('The database, the copy and the revocation registry name different registries')
    const migrated = await migrate(admin, o.migrations)
    const done = await reconcile(admin, log, Date.now())
    return { migrated, revocations: done.reapplied.length, keys: done.keysRevoked, invites: done.invitesRevoked, ...(access ? { people: await applyStanding(admin, access) } : {}) }
  } catch (error) {
    throw connectionRefusal(admin, error, database.migrationConnection, 'reconciling the restored installation') ?? error
  } finally {
    await admin.end().catch(() => undefined)
    await lock.release()
  }
}
