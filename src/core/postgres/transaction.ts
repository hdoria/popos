// One transaction on one connection of an installation's pool, for the PostgreSQL stores.
import type { Pool, PoolClient } from 'pg'
import { databaseError } from './drizzle'

// `fn` in one transaction: committed when it returns something other than a refusal (a string), rolled back
// when it refuses or throws. `begin` opens it (a read-only snapshot, say). A connection that failed is not
// given back for reuse. A query that failed is thrown as the database said it, whoever wrote it (databaseError).
export async function transaction<T>(pool: Pool, fn: (c: PoolClient) => Promise<T>, begin = 'BEGIN'): Promise<T> {
  const client = await pool.connect()
  let broken: Error | undefined
  try {
    await client.query(begin)
    const out = await fn(client)
    await client.query(typeof out === 'string' ? 'ROLLBACK' : 'COMMIT')
    return out
  } catch (error) {
    await client.query('ROLLBACK').catch((e: Error) => void (broken = e))
    throw databaseError(error)
  } finally {
    client.release(broken)
  }
}

// A check of what may go, made again in a transaction of its own (ReplyRequest.still, src/core/ai/service.ts). What
// it refuses, or can't tell, is a no.
export const still = (pool: Pool, check: (c: PoolClient) => Promise<boolean>) => async (): Promise<boolean> => {
  try {
    return await transaction(pool, check)
  } catch {
    return false
  }
}
