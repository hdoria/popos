// The pause of every agent at once (docs/postgres-agents.md, migration 0066).
//
// Pausing takes the administration's lock alone. What makes an agent work holds that lock shared from before it reads the
// pause until it commits: a message, an attempt, a routine, a to-do, an approved action. So each either commits
// before the pause, which then ends it, or finds the pause and starts nothing. While it lasts no reply is waiting or
// with the service, and nothing needs to look at the pause again to stay stopped.
import { inArray, sql } from "drizzle-orm";
import type { PoolClient } from "pg";

import { L } from "../../shared/lang";
import { drizzleOn } from "./drizzle";
import { Refusal } from "./refusal";
import { agentPause, agentReplies } from "./schema";

export interface Paused {
  revision: number;
  // The replies it stopped, for the server to end their calls and tell whoever asked.
  ended: { id: string; requestedBy: string; conversationId: string }[];
}

export async function agentsPaused(c: PoolClient): Promise<boolean> {
  const [row] = await drizzleOn(c)
    .select({ at: agentPause.pausedAt })
    .from(agentPause);
  return typeof row?.at === "number";
}

export async function refuseWhilePaused(c: PoolClient): Promise<void> {
  if (await agentsPaused(c)) {
    throw new Refusal(L("core.agentPause.paused"));
  }
}

// Pauses every agent, or lets them work again, inside a transaction that holds the administration's lock alone and
// has checked who asks (AgentReplies.pause). Nothing when it was so already.
export async function setPaused(
  c: PoolClient,
  paused: boolean,
  now: number
): Promise<Paused | undefined> {
  if ((await agentsPaused(c)) === paused) {
    return undefined;
  }
  const db = drizzleOn(c);
  const pausedAt = paused ? now : null;
  const [saved] = await db
    .insert(agentPause)
    .values({ pausedAt, revision: 1 })
    .onConflictDoUpdate({
      set: { pausedAt, revision: sql`${agentPause.revision} + 1` },
      target: agentPause.singleton,
    })
    .returning({ revision: agentPause.revision });
  // Cancelled, as when whoever asked stops one: they can ask for another attempt once agents work again.
  const ended = paused
    ? await db
        .update(agentReplies)
        .set({ finishedAt: now, reason: null, status: "cancelled" })
        .where(inArray(agentReplies.status, ["pending", "running"]))
        .returning({
          conversationId: agentReplies.conversationId,
          id: agentReplies.id,
          requestedBy: agentReplies.requestedBy,
        })
    : [];
  return { ended, revision: saved?.revision ?? 0 };
}
