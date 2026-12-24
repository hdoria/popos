// The invites that let someone in now, by the email they were made for or by
// their own id, in the caller's transaction.
import type { PoolClient } from "pg";

import type { PersonAccess, Role } from "../../shared/types";
import { validInvite } from "./administration";
import { emailTaken } from "./person-emails";

export interface InviteRow {
  hash: string;
  // Whom it was made for, when whoever made it said so.
  email: string | null;
  role: Exclude<Role, "owner">;
  name: string | null;
  about: string;
  access: PersonAccess | null;
  scoped: boolean;
  created_by: string;
  created_at: string;
  expires_at: string;
}

const INVITE_COLUMNS =
  "hash, email, role, name, about, access, access IS NOT NULL AS scoped, created_by, created_at, expires_at";

async function firstValid(
  c: PoolClient,
  [invite, ...older]: readonly InviteRow[]
): Promise<InviteRow | undefined> {
  if (!invite || (await validInvite(c, invite))) {
    return invite;
  }
  return await firstValid(c, older);
}

// One by its id, the hash of its code. `spend` holds it until the end.
export async function openInviteById(
  c: PoolClient,
  id: string,
  now: number,
  spend = false
): Promise<InviteRow | undefined> {
  const { rows } = await c.query<InviteRow>(
    `SELECT ${INVITE_COLUMNS} FROM invites
      WHERE hash = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2${spend ? " FOR UPDATE" : ""}`,
    [id, now]
  );
  return await firstValid(c, rows);
}

// The newest one made for this email: of two from the same millisecond, the one
// the list shows first (pending-invites.ts).
export async function openInviteFor(
  c: PoolClient,
  email: string,
  now: number,
  spend = false
): Promise<InviteRow | undefined> {
  const { rows } = await c.query<InviteRow>(
    `SELECT ${INVITE_COLUMNS} FROM invites
      WHERE email = $1 AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $2
      ORDER BY created_at DESC, hash COLLATE "C"${spend ? " FOR UPDATE" : ""}`,
    [email, now]
  );
  return await firstValid(c, rows);
}

// Whether this very invite still lets someone in and its message hasn't left:
// read when the message's turn comes, which may be long after it was made.
export async function awaitsEmail(
  c: PoolClient,
  invite: { email: string; id: string | null },
  now: number
): Promise<boolean> {
  const { rows } = await c.query<InviteRow>(
    `SELECT ${INVITE_COLUMNS} FROM invites
      WHERE hash = $1 AND email = $2 AND NOT emailed AND used_at IS NULL AND revoked_at IS NULL AND expires_at > $3`,
    [invite.id, invite.email, now]
  );
  const [row] = rows;
  return (
    row !== undefined &&
    !(await emailTaken(c, invite.email)) &&
    (await validInvite(c, row))
  );
}

// Whether an invite waits for this address. Never for one that is already
// someone's: an invite made before does not let a suspended person back in under
// another name.
export async function mayJoin(
  c: PoolClient,
  email: string,
  now: number
): Promise<boolean> {
  return (
    !(await emailTaken(c, email)) &&
    (await openInviteFor(c, email, now)) !== undefined
  );
}
