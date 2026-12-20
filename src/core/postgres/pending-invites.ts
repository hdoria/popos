// The pending invites of an installation, read with Drizzle in the caller's transaction (drizzle.ts). Never their
// codes or the access they give.
import { and, asc, desc, isNull } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import type { PendingInvite } from '../../shared/administration'
import { drizzleOn } from './drizzle'
import { invites } from './schema'

// The invites no one used or took back yet, newest first and by hash within the same millisecond, in the transaction
// of `c`. One past its week stays, marked expired, so it can still be renewed.
export async function pendingInvites(c: PoolClient, now: number): Promise<PendingInvite[]> {
  const rows = await drizzleOn(c)
    .select({ id: invites.hash, role: invites.role, name: invites.name, about: invites.about, createdBy: invites.createdBy, createdAt: invites.createdAt, expiresAt: invites.expiresAt })
    .from(invites)
    .where(and(isNull(invites.usedAt), isNull(invites.revokedAt)))
    .orderBy(desc(invites.createdAt), asc(invites.hash))
  return rows.map(({ id, role, name, ...r }) => ({ id, role, ...(name ? { name } : {}), ...r, expired: r.expiresAt <= now }))
}
