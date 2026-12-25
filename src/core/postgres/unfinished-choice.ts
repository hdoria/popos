// A message without a mention that the channel's automatic choice gave to an agent (agent-choice.ts), when that agent
// went before any of its answer did: archived, out of the channel, or no longer seen by whoever wrote. The choice ends
// unfinished, as when none is left to choose: whoever wrote reads so, and may have another chosen among those left. It
// isn't made again by itself: the agent's call may be under way and billed already, and choosing is one more.
import { and, eq, inArray, isNotNull, notExists } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { Tx } from "./drizzle";
import { agentReplies } from "./schema";

const part = alias(agentReplies, "part");

// Ends those of `which` that are still open and returns them. One that goes on from an answer already in the channel
// isn't among them: no other agent finishes it.
export async function endUnfinished(
  db: Tx,
  which: SQL,
  now: number
): Promise<{ conversationId: string; id: string; requestedBy: string }[]> {
  return await db
    .update(agentReplies)
    .set({
      finishedAt: now,
      picked: "choosing",
      pickedWhy: null,
      reason: "interrupted",
      status: "failed",
    })
    .where(
      and(
        which,
        eq(agentReplies.picked, "auto"),
        inArray(agentReplies.status, ["pending", "running"]),
        notExists(
          db
            .select({ id: part.id })
            .from(part)
            .where(
              and(
                eq(part.requestId, agentReplies.requestId),
                eq(part.agentId, agentReplies.agentId),
                isNotNull(part.answerId)
              )
            )
        )
      )
    )
    .returning({
      conversationId: agentReplies.conversationId,
      id: agentReplies.id,
      requestedBy: agentReplies.requestedBy,
    });
}
