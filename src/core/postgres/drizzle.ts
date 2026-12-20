// Drizzle on the PostgreSQL stores' own transactions: the one way to use the query builder here. A store opens its
// transaction with `transaction` (transaction.ts), as it does for plain SQL, and builds its queries on that
// connection with `drizzleOn(c)` and the tables of schema.ts. Drizzle never takes a connection of the pool, opens a
// transaction or commits: what it sends runs in the caller's transaction, after whatever that transaction locked or
// read before.
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres'
import type { PoolClient } from 'pg'

// The query builder of one transaction. Without `transaction` (Drizzle's would send a second BEGIN on the same
// connection), the raw client, or the relational queries (schema.ts declares no relations).
export type Tx = Omit<NodePgDatabase, 'transaction' | '$client' | 'query' | '_query'>

// The query builder on `c`, a connection already in a transaction of `transaction`.
export function drizzleOn(c: PoolClient): Tx {
  return drizzle({ client: c })
}
