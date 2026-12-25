// The browsers an account signed in from by email, whose next requests count
// apart from strangers' (email-limits.ts, docs/adr/0013). Each holds a secret of
// its own, kept here only by its hash, that opens nothing.
import type { PoolClient } from "pg";

import { hashSecret } from "../people-rules";

export const KNOWN_MS = 365 * 24 * 60 * 60_000;

// After `key` let this browser in. The secret it held before counts no more. Asked
// again with the same key and secret, nothing more is kept. The person is held,
// and then the key's row, so neither a removal nor a device being disconnected
// right now leaves one behind.
export async function rememberBrowser(
  c: PoolClient,
  p: { before: unknown; key: string; now: number; secret: string }
): Promise<void> {
  await c.query(
    `SELECT 1 FROM people WHERE active AND id = (SELECT person_id FROM person_keys WHERE hash = $1) FOR SHARE`,
    [hashSecret(p.key)]
  );
  await c.query(
    `INSERT INTO known_browsers (id, person_id, key_hash, created_at)
     SELECT $1, k.person_id, k.hash, $3 FROM person_keys k JOIN people p ON p.id = k.person_id
      WHERE k.hash = $2 AND p.active FOR SHARE OF k
     ON CONFLICT (id) DO NOTHING`,
    [hashSecret(p.secret), hashSecret(p.key), p.now]
  );
  await c.query("DELETE FROM known_browsers WHERE id = $1 AND id <> $2", [
    hashSecret(typeof p.before === "string" ? p.before : ""),
    hashSecret(p.secret),
  ]);
}

// Which browser this is, when it signed in before as whoever has this address.
export async function knownBrowser(
  c: PoolClient,
  secret: unknown,
  email: string,
  now: number
): Promise<string | undefined> {
  const { rows } = await c.query<{ id: string }>(
    `SELECT k.id FROM known_browsers k JOIN person_emails e ON e.person_id = k.person_id
      WHERE k.id = $1 AND e.email = $2 AND k.created_at > $3`,
    [
      hashSecret(typeof secret === "string" ? secret : ""),
      email,
      now - KNOWN_MS,
    ]
  );
  return rows[0]?.id;
}

// All of a person's, or the one that got this key.
export async function forgetBrowsers(
  c: PoolClient,
  personId: string,
  keyHash?: string
): Promise<void> {
  await c.query(
    "DELETE FROM known_browsers WHERE person_id = $1 AND key_hash = coalesce($2, key_hash)",
    [personId, keyHash ?? null]
  );
}
