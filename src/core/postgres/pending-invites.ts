// The pending invites of an installation, read with Drizzle in the caller's transaction (drizzle.ts). Never their
// codes or the access they give.
import { and, asc, desc, eq, gt, isNull, isNotNull, sql } from 'drizzle-orm'
import type { PoolClient } from 'pg'
import type { InviteMail, PendingInvite } from '../../shared/administration'
import { drizzleOn } from './drizzle'
import { emailOutbox, invites } from './schema'

// Its message leaves the queue when it was sent, and also when it was given up or its invite is over.
const mailOf = (emailed: boolean, queued: string | null): InviteMail => {
  if (emailed) {
    return 'sent'
  }
  return queued === null ? 'failed' : 'waiting'
}

// The invites no one used or took back yet, newest first and by hash within the same millisecond, in the transaction
// of `c`. The hash goes by its bytes, so every installation lists them alike, whatever its database's locale. One past
// its week stays, marked expired, so it can still be renewed. `emails`: whether this server emails invites. One that
// waits where none go is not on its way.
export async function pendingInvites(c: PoolClient, now: number, { emails, mayScope }: { emails: boolean; mayScope: boolean }): Promise<PendingInvite[]> {
  const rows = await drizzleOn(c)
    .select({ id: invites.hash, role: invites.role, scoped: isNotNull(invites.access), name: invites.name, email: invites.email, about: invites.about, createdBy: invites.createdBy, createdAt: invites.createdAt, expiresAt: invites.expiresAt, emailed: invites.emailed, queued: emailOutbox.id })
    .from(invites)
    .leftJoin(emailOutbox, and(eq(emailOutbox.inviteId, invites.hash), gt(emailOutbox.expiresAt, now)))
    .where(and(isNull(invites.usedAt), isNull(invites.revokedAt)))
    .orderBy(desc(invites.createdAt), asc(sql`${invites.hash} COLLATE "C"`))
  return rows.map(({ id, role, name, email, scoped, emailed, queued, ...r }) => ({ id, role, ...(name ? { name } : {}), ...(email === null ? {} : { email }), ...(emailed === null ? {} : { mail: mailOf(emailed, emails ? queued : null) }), ...r, ...(scoped && !mayScope ? { canRenew: false as const } : {}), expired: r.expiresAt <= now }))
}
