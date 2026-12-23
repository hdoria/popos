// A subscription is the person's who signed in to it (docs/adr/0012): it goes
// when their access here ends for good.
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import type { AuditKind } from "../../shared/administration";
import type { PlanAccount } from "../engines/plan-accounts";
import type { Tx } from "./drizzle";
import { activity, aiAccounts } from "./schema";

const REMOVED: AuditKind = "ai.account_removed";

// `by`: whoever ended their access. The accounts, for the server to sign out
// of.
export async function removeAccountsOf(
  db: Tx,
  person: string,
  { at, by }: { at: number; by: string }
): Promise<PlanAccount[]> {
  const gone = await db
    .delete(aiAccounts)
    .where(eq(aiAccounts.owner, person))
    .returning();
  // One nobody ever signed in to leaves no line, as when it is removed.
  const lines = gone
    .filter((a) => a.signedInAt !== null)
    .map(({ id, name, provider }) => ({
      at,
      detail: JSON.stringify({ name, provider }),
      id: randomUUID(),
      kind: REMOVED,
      personId: by,
      target: id,
    }));
  if (lines.length > 0) {
    await db.insert(activity).values(lines);
  }
  return gone.map(({ id, provider }) => ({ id, provider }));
}
