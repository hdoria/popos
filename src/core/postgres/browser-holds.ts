// Takes agents' browsers back from whoever has them (browser-sessions.ts), in
// the transaction that ends what they had them by: a pause of the agents, a
// suspended or removed person, a restored copy. The turn goes up, so having it
// all again later doesn't bring back what was asked before. The caller holds
// the administration lock alone.
import type { PoolClient } from "pg";

import type { BrowserHands } from "../../shared/browser-sessions";

// Everyone's, or only what matches.
export async function freeHolds(
  c: PoolClient,
  { by, personId }: { by?: BrowserHands; personId?: string } = {}
): Promise<void> {
  await c.query(
    `UPDATE browser_sessions
      SET held_by = NULL, person_id = NULL, until = NULL, turn = turn + 1
      WHERE held_by IS NOT NULL
        AND ($1::text IS NULL OR held_by = $1)
        AND ($2::text IS NULL OR person_id = $2)`,
    [by ?? null, personId ?? null]
  );
}
