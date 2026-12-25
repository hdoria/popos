// The pause of every agent at once (docs/postgres-agents.md, migration 0067).
//
// Pausing takes the administration's lock alone. What makes an agent work holds that lock shared from before it reads the
// pause until it commits: a message, an attempt, a routine, a to-do, an approved action. So each either commits
// before the pause, which then ends it, or finds the pause and starts nothing. While it lasts no reply is waiting or
// with the service, and nothing needs to look at the pause again to stay stopped.
import { inArray, sql } from "drizzle-orm";
import type { PoolClient } from "pg";

import { L } from "../../shared/lang";
import { freeHolds } from "./browser-holds";
import { drizzleOn } from "./drizzle";
import { Refusal } from "./refusal";
import { agentPause, agentReplies } from "./schema";

export interface Paused {
  // False when agents were so already: nothing to record or to end.
  changed: boolean;
  // Goes up with each pause and each resume.
  revision: number;
  // The replies it stopped, for the server to end their calls and tell whoever asked.
  ended: { id: string; requestedBy: string; conversationId: string }[];
}

async function pauseNow(
  c: PoolClient
): Promise<{ paused: boolean; revision: number }> {
  const [row] = await drizzleOn(c)
    .select({ at: agentPause.pausedAt, revision: agentPause.revision })
    .from(agentPause);
  return { paused: typeof row?.at === "number", revision: row?.revision ?? 0 };
}

export async function agentsPaused(c: PoolClient): Promise<boolean> {
  const { paused } = await pauseNow(c);
  return paused;
}

// Returns the revision agents work under, for what is allowed now and leaves later (neverPausedSince).
export async function refuseWhilePaused(c: PoolClient): Promise<number> {
  const { paused, revision } = await pauseNow(c);
  if (paused) {
    throw new Refusal(L("core.agentPause.paused"));
  }
  return revision;
}

// Whether agents have worked without a pause since `revision`. A pause resumed in between still ends what it found.
export async function neverPausedSince(
  c: PoolClient,
  revision: number
): Promise<boolean> {
  const now = await pauseNow(c);
  return !now.paused && now.revision === revision;
}

// Pauses every agent, or lets them work again, inside a transaction that holds the administration's lock alone and
// has checked who asks (AgentReplies.pause).
export async function setPaused(
  c: PoolClient,
  paused: boolean,
  now: number
): Promise<Paused> {
  const before = await pauseNow(c);
  if (before.paused === paused) {
    return { changed: false, ended: [], revision: before.revision };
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
  if (paused) {
    await freeHolds(c, { by: "agent" });
  }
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
  return { changed: true, ended, revision: saved?.revision ?? 0 };
}
