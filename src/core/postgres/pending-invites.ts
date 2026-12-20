// The pending invites of an installation, read with Drizzle on a connection already in a transaction: a pilot of the
// query builder on one reading (issue #46). The table stays the SQL migrations' (db/migrations), described here only
// as far as this reading needs, never their codes or the access they give.
import { and, asc, desc, isNull } from 'drizzle-orm'
import { drizzle } from 'drizzle-orm/node-postgres'
import { bigint, pgTable, text } from 'drizzle-orm/pg-core'
import type { PoolClient } from 'pg'
import type { PendingInvite } from '../../shared/administration'

const invites = pgTable('invites', {
  hash: text('hash').primaryKey(),
  role: text('role', { enum: ['admin', 'member'] }).notNull(),
  name: text('name'),
  about: text('about').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: bigint('created_at', { mode: 'number' }).notNull(),
  expiresAt: bigint('expires_at', { mode: 'number' }).notNull(),
  revokedAt: bigint('revoked_at', { mode: 'number' }),
  usedAt: bigint('used_at', { mode: 'number' })
})

// The invites no one used or took back yet, newest first and by hash within the same millisecond, in the transaction
// of `c`. One past its week stays, marked expired, so it can still be renewed.
export async function pendingInvites(c: PoolClient, now: number): Promise<PendingInvite[]> {
  const rows = await drizzle({ client: c })
    .select({ id: invites.hash, role: invites.role, name: invites.name, about: invites.about, createdBy: invites.createdBy, createdAt: invites.createdAt, expiresAt: invites.expiresAt })
    .from(invites)
    .where(and(isNull(invites.usedAt), isNull(invites.revokedAt)))
    .orderBy(desc(invites.createdAt), asc(invites.hash))
  return rows.map(({ id, role, name, ...r }) => ({ id, role, ...(name ? { name } : {}), ...r, expired: r.expiresAt <= now }))
}
