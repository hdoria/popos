// The address each person signs in with, as the paths that end access or invite
// someone need it. Who may sign in with one is in email-sign-in.ts.
import type { PoolClient } from "pg";

import { forgetBrowsers } from "./known-browsers";

export async function emailTaken(
  c: PoolClient,
  email: string
): Promise<boolean> {
  const { rowCount } = await c.query(
    "SELECT 1 FROM person_emails WHERE email = $1",
    [email]
  );
  return rowCount === 1;
}

export async function emailOf(
  c: PoolClient,
  personId: string
): Promise<string | undefined> {
  const { rows } = await c.query<{ email: string }>(
    "SELECT email FROM person_emails WHERE person_id = $1",
    [personId]
  );
  return rows[0]?.email;
}

// Since when it is theirs. Confirming the same one again keeps that date, by
// which the other devices tell that it changed.
export async function setEmail(
  c: PoolClient,
  personId: string,
  email: string,
  now: number
): Promise<number> {
  const { rows } = await c.query<{ confirmed_at: string }>(
    `INSERT INTO person_emails AS e (person_id, email, confirmed_at) VALUES ($1, $2, $3)
     ON CONFLICT (person_id) DO UPDATE SET email = $2,
       confirmed_at = CASE WHEN e.email = $2 THEN e.confirmed_at ELSE $3 END
     RETURNING confirmed_at`,
    [personId, email, now]
  );
  return Number(rows[0]?.confirmed_at ?? now);
}

// Whoever loses access for good loses the address too, so it may be invited
// again, and what was being confirmed, and no browser is known as theirs.
export async function forgetEmailOf(
  c: PoolClient,
  personId: string
): Promise<void> {
  await c.query("DELETE FROM person_emails WHERE person_id = $1", [personId]);
  await c.query("DELETE FROM email_codes WHERE person_id = $1", [personId]);
  await forgetBrowsers(c, personId);
}
