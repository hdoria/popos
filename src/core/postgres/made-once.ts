// Something a person asks to have made, asked again: the page or the app names
// each request with an id of its own (clientId) and, having lost the answer, asks
// again with the same one. The second hears what the first made, by the receipt
// that one left in its transaction, and makes nothing. Messages have their own
// receipts (message-receipts.ts), by conversation, with the same rules.
import { createHash } from "node:crypto";

import { and, eq } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import { L } from "../../shared/lang";
import type { Method } from "../../shared/rpc";
import { drizzleOn } from "./drizzle";
import { isClientId, RECEIPT_RETENTION_MS } from "./message-receipts";
import { Refusal } from "./refusal";
import { madeReceipts } from "./schema";

// Whose request it is. The id is that person's own, for that method: from anyone
// else, or for another method, the same one is another request.
export interface MadeRequest {
  clientId: string;
  method: Method;
  personId: string;
}

const receiptOf = ({ clientId, method, personId }: MadeRequest) =>
  and(
    eq(madeReceipts.personId, personId),
    eq(madeReceipts.method, method),
    eq(madeReceipts.clientId, clientId)
  );

// The ids of what this request made before, or nothing when it is the first, and
// then `recordMade` says in the same transaction what it made. One being written
// is waited for: its receipt holds the place until it commits, or fails and gives
// the place back. The caller has checked that the person may ask. `content` is
// what was sent, and only its digest stays.
export async function madeBefore(
  c: PoolClient,
  request: MadeRequest,
  content: string,
  now: number
): Promise<string[] | undefined> {
  if (!isClientId(request.clientId)) {
    throw new Refusal(
      L("shared.rpcShapes.invalidRequestField", { field: "clientId" })
    );
  }
  const contentHash = createHash("sha256").update(content).digest("hex");
  const db = drizzleOn(c);
  const { clientId, method, personId } = request;
  const taken = await db
    .insert(madeReceipts)
    .values({ at: now, clientId, contentHash, method, personId })
    .onConflictDoNothing()
    .returning({ at: madeReceipts.at });
  if (taken.length > 0) {
    return undefined;
  }
  const [before] = await db
    .select({ contentHash: madeReceipts.contentHash, made: madeReceipts.made })
    .from(madeReceipts)
    .where(receiptOf(request));
  if (before === undefined) {
    throw new Error("The receipt went away while it was read");
  }
  if (before.contentHash !== contentHash) {
    throw new Refusal(L("core.madeOnce.conflict"));
  }
  return before.made;
}

export async function recordMade(
  c: PoolClient,
  request: MadeRequest,
  made: string[]
): Promise<void> {
  await drizzleOn(c)
    .update(madeReceipts)
    .set({ made })
    .where(receiptOf(request));
}

// The receipts nobody will ask for again go.
export async function pruneMade(pool: Pool, now: number): Promise<void> {
  await pool.query("DELETE FROM made_receipts WHERE at < $1", [
    now - RECEIPT_RETENTION_MS,
  ]);
}
