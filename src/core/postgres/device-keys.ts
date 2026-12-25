// A device's key, kept only by its hash.
import type { Pool, PoolClient } from "pg";

import { hashSecret } from "../people-rules";
import { transaction } from "./transaction";

// How long after the yes that let someone in the same one still opens: a second
// click, or Enter held down, whose first answer the browser gave up on.
export const SECOND_CLICK_MS = 10_000;

// By this server's clock, whichever way it was set since.
export const isSecondClick = (first: number, now: number): boolean =>
  Math.abs(now - first) < SECOND_CLICK_MS;

// A new device's. The caller holds the person.
export async function keepKey(
  c: PoolClient,
  key: string,
  p: { label: unknown; now: number; personId: string }
): Promise<void> {
  const label =
    typeof p.label === "string" && p.label !== ""
      ? p.label.slice(0, 120)
      : "aparelho";
  await c.query(
    "INSERT INTO person_keys (hash, person_id, label, created_at) VALUES ($1, $2, $3, $4)",
    [hashSecret(key), p.personId, label, p.now]
  );
}

// The same device under another key, `next` (src/server/folder-key.ts): what it is told of while the app is
// closed and the browser that signed in by email go with it. `key` still opens the installation, until
// PostgresDevices.remove. Asked again, nothing more changes. False when `key` opens nothing now, or when
// `next` was disconnected since.
export async function renewKey(
  pool: Pool,
  key: string,
  next: string
): Promise<boolean> {
  const hashes = [hashSecret(key), hashSecret(next)];
  return await transaction(pool, async (c) => {
    const person = await c.query(
      `SELECT 1 FROM people
        WHERE active AND id = (SELECT person_id FROM person_keys WHERE hash = $1) FOR SHARE`,
      [hashes[0]]
    );
    // Held before looking at what was disconnected: a removal holds all of a person's keys, so it is over or
    // it waits for this.
    const own = await c.query(
      "SELECT 1 FROM person_keys WHERE hash = $1 FOR UPDATE",
      [hashes[0]]
    );
    const ended = await c.query("SELECT 1 FROM revoked_keys WHERE hash = $1", [
      hashes[1],
    ]);
    if (
      person.rows.length === 0 ||
      own.rows.length === 0 ||
      ended.rows.length > 0
    ) {
      return false;
    }
    await c.query(
      `INSERT INTO person_keys (hash, person_id, label, created_at, last_seen)
       SELECT $2, person_id, label, created_at, last_seen FROM person_keys WHERE hash = $1
       ON CONFLICT (hash) DO NOTHING`,
      hashes
    );
    await c.query(
      `UPDATE push_devices SET key_hash = $2
        WHERE key_hash = $1 AND NOT EXISTS (SELECT 1 FROM push_devices WHERE key_hash = $2)`,
      hashes
    );
    await c.query(
      "UPDATE known_browsers SET key_hash = $2 WHERE key_hash = $1",
      hashes
    );
    return true;
  });
}
