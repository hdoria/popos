// A new device's key, kept only by its hash. The caller holds the person.
import type { PoolClient } from "pg";

import { hashSecret } from "../people-rules";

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
