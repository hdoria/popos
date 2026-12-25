// A routine's run in the queue of replies (docs/postgres-routines.md, "Its
// place among the answers"). Nobody waits for one, so runs keep to places of
// their own and never to those of what a person asks. Asked again, by a new
// attempt, it is that person's.
import { and, eq, exists, inArray } from "drizzle-orm";

import type { Tx } from "./drizzle";
import type { Ended } from "./message-edits";
import { agentReplies, messages } from "./schema";

// SQL over a row of `agent_replies`, as UNASKED (channel-routing.ts).
export const BY_ROUTINE =
  "(parent_reply_id IS NULL AND EXISTS (SELECT 1 FROM messages asked WHERE asked.id = request_id AND asked.author_kind = 'routine'))";

// The runs of this routine still waiting or under way in the conversation it
// posts to, and the new attempts at them, end here: it was saved, so they ask
// what it no longer says. What had already ended is told apart by its revision
// (`stillAsked`). The caller holds the administration lock, that conversation
// and the routine, in the order an answer being sent or published takes them.
// Returns the replies it ended.
export async function endRuns(
  db: Tx,
  { conversationId, id }: { conversationId: string; id: string },
  now: number
): Promise<Ended[]> {
  const its = db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.id, agentReplies.requestId),
        eq(messages.authorKind, "routine"),
        eq(messages.authorId, id)
      )
    );
  return await db
    .update(agentReplies)
    .set({ finishedAt: now, reason: "revoked", status: "refused" })
    .where(
      and(
        eq(agentReplies.conversationId, conversationId),
        inArray(agentReplies.status, ["pending", "running"]),
        exists(its)
      )
    )
    .returning({
      conversationId: agentReplies.conversationId,
      id: agentReplies.id,
      requestedBy: agentReplies.requestedBy,
    });
}
