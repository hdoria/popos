// Whether what an agent proposed (tool-approvals.ts) may still be approved, as far as whoever asked, the place, their
// message and the agent go. One rule for the approval, for the call that leaves after it and for a change of who is in
// a channel or answers there (channels.ts): what could be approved until that change, and no longer can, ends with it,
// as when the agent is archived. What could be approved neither before nor after isn't its doing: whoever asked
// may call agents again by then, and an @ called that one from outside the channel too. It waits, within its time.
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PoolClient } from "pg";

import { stillAsked } from "./agent-access";
import type { Asked } from "./agent-access";
import { drizzleOn } from "./drizzle";
import type { Ended } from "./message-edits";
import { agentReplies, toolApprovals } from "./schema";

type Proposed = Pick<
  typeof toolApprovals.$inferSelect,
  "agentId" | "conversationId" | "id" | "replyId" | "requestedBy"
>;

// Whoever asked, where and the agent, as they are now, and whether that answer read what the agent knows of them in
// private: while the proposal may still be approved.
export async function stillProposed(
  c: PoolClient,
  row: Proposed
): Promise<{ asked: Asked; personal: boolean } | undefined> {
  const [reply] = await drizzleOn(c)
    .select({
      personal: agentReplies.sharesPersonalDocs,
      requestId: agentReplies.requestId,
    })
    .from(agentReplies)
    .where(eq(agentReplies.id, row.replyId));
  if (reply === undefined) {
    return undefined;
  }
  const asked = await stillAsked(c, {
    agent_id: row.agentId,
    conversation_id: row.conversationId,
    request_id: reply.requestId,
    requested_by: row.requestedBy,
  });
  return asked && { asked, personal: reply.personal };
}

// The proposals waiting in that channel that may be approved now, held until the commit: those of these agents, or of
// any. In the transaction of the change, before it, which holds the administration lock and the conversation's row, as
// an approval does before it takes the proposal.
export async function standingIn(
  c: PoolClient,
  conversationId: string,
  agents: readonly string[] | "any"
): Promise<Proposed[]> {
  if (agents.length === 0) {
    return [];
  }
  const waiting = await drizzleOn(c)
    .select()
    .from(toolApprovals)
    .where(
      and(
        eq(toolApprovals.conversationId, conversationId),
        eq(toolApprovals.status, "pending"),
        agents === "any"
          ? undefined
          : inArray(toolApprovals.agentId, [...agents])
      )
    )
    .for("update");
  const standing: Proposed[] = [];
  for (const row of waiting) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, on the transaction's connection
    if ((await stillProposed(c, row)) !== undefined) {
      standing.push(row);
    }
  }
  return standing;
}

// After the change: of those, the ones it took from whoever asked. Returns the replies whose person has news of it.
export async function endLost(
  c: PoolClient,
  standing: readonly Proposed[],
  now = Date.now()
): Promise<Ended[]> {
  const lost: string[] = [];
  for (const row of standing) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, on the transaction's connection
    if ((await stillProposed(c, row)) === undefined) {
      lost.push(row.id);
    }
  }
  if (lost.length === 0) {
    return [];
  }
  return await drizzleOn(c)
    .update(toolApprovals)
    .set({
      decidedAt: now,
      status: sql`CASE WHEN ${toolApprovals.expiresAt} <= ${now} THEN 'expired' ELSE 'revoked' END`,
    })
    .where(inArray(toolApprovals.id, lost))
    .returning({
      conversationId: toolApprovals.conversationId,
      id: toolApprovals.replyId,
      requestedBy: toolApprovals.requestedBy,
    });
}
