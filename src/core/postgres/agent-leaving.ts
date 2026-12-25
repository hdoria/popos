// Agents taken out of a channel (channels.ts): what they were answering there ends with the change, as when one is
// archived, not once the call to the AI comes back. Only what could no longer be published: an @ calls an agent from
// outside the channel too, so what one was called for by name goes on. A reply whose agent the AI is still choosing
// isn't theirs, even while it holds the place of one: it goes on among those left (AgentReplies.choose).
import { and, eq, inArray, sql } from "drizzle-orm";
import type { PoolClient } from "pg";

import { stillAsked } from "./agent-access";
import { drizzleOn } from "./drizzle";
import type { Ended } from "./message-edits";
import { agentReplies } from "./schema";
import { endUnfinished } from "./unfinished-choice";

// `left`: out of the channel already, in this same transaction, which holds the administration lock and the
// conversation's row, as an answer being sent or published does. Returns the replies it ended.
export async function endWhereLeft(
  c: PoolClient,
  conversationId: string,
  left: readonly string[],
  now = Date.now()
): Promise<Ended[]> {
  const db = drizzleOn(c);
  const theirs = sql`${eq(agentReplies.conversationId, conversationId)} AND ${inArray(agentReplies.agentId, [...left])}`;
  const unfinished = await endUnfinished(db, theirs, now);
  const going = and(
    theirs,
    inArray(agentReplies.status, ["pending", "running"]),
    sql`${agentReplies.picked} IS DISTINCT FROM 'choosing'`
  );
  const open = await db
    .select({
      agent_id: agentReplies.agentId,
      conversation_id: agentReplies.conversationId,
      id: agentReplies.id,
      parent_reply_id: agentReplies.parentReplyId,
      picked: agentReplies.picked,
      request_id: agentReplies.requestId,
      requested_by: agentReplies.requestedBy,
    })
    .from(agentReplies)
    .where(going);
  const over: string[] = [];
  for (const reply of open) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other, on the transaction's connection
    if ((await stillAsked(c, reply)) === undefined) {
      over.push(reply.id);
    }
  }
  const revoked = await db
    .update(agentReplies)
    .set({ finishedAt: now, reason: "revoked", status: "refused" })
    .where(and(going, inArray(agentReplies.id, over)))
    .returning({
      conversationId: agentReplies.conversationId,
      id: agentReplies.id,
      requestedBy: agentReplies.requestedBy,
    });
  return [...unfinished, ...revoked];
}
