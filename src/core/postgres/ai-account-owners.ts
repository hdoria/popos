// A subscription is the person's who signed in to it (docs/adr/0012): it answers
// them alone once they stop running the installation, and goes when their access
// here ends for good.
import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";

import type { AuditKind } from "../../shared/administration";
import type { AiAudience } from "../../shared/ai-accounts";
import type { PlanAccount } from "../engines/plan-accounts";
import type { Tx } from "./drizzle";
import { activity, aiAccounts } from "./schema";

type Row = typeof aiAccounts.$inferSelect;
// Whoever changed their access, and when.
interface By {
  at: number;
  by: string;
}

async function lines(
  db: Tx,
  rows: readonly Row[],
  { at, by, kind, ...detail }: By & { audience?: AiAudience; kind: AuditKind }
): Promise<void> {
  if (rows.length > 0) {
    await db.insert(activity).values(
      rows.map(({ id, name, provider }) => ({
        at,
        detail: JSON.stringify({ ...detail, name, provider }),
        id: randomUUID(),
        kind,
        personId: by,
        target: id,
      }))
    );
  }
}

// When they no longer run the installation, or are suspended: their accounts
// answer them alone from here on. Coming back doesn't undo it: they choose
// everyone again, after the warning.
export async function narrowAccountsOf(
  db: Tx,
  person: string,
  by: By
): Promise<void> {
  const narrowed = await db
    .update(aiAccounts)
    .set({ audience: "owner" })
    .where(
      and(eq(aiAccounts.owner, person), eq(aiAccounts.audience, "everyone"))
    )
    .returning();
  await lines(db, narrowed, {
    ...by,
    audience: "owner",
    kind: "ai.account_audience",
  });
}

// The accounts, for the server to sign out of.
export async function removeAccountsOf(
  db: Tx,
  person: string,
  by: By
): Promise<PlanAccount[]> {
  const gone = await db
    .delete(aiAccounts)
    .where(eq(aiAccounts.owner, person))
    .returning();
  // One nobody ever signed in to leaves no line, as when it is removed.
  await lines(
    db,
    gone.filter((a) => a.signedInAt !== null),
    { ...by, kind: "ai.account_removed" }
  );
  return gone.map(({ id, provider }) => ({ id, provider }));
}
