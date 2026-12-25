// The words of a channel, a to-do, a routine, a wiki page or a document an agent proposed that was never made: refused, past its time,
// taken back, approved and turned down by the screen's own rule, or a page or a folder that had changed. But for the name that the
// agent's message in a DM may say, they are kept nowhere else, so they go for good with the message that asked for them,
// and with the agent. The row stays, with when it was proposed, by which agent and how it ended: what an agent looks up
// tells its answers by it (src/core/postgres/thread-lookups.ts). One still waiting is closed by what takes its message
// (message-edits.ts), and one that was approved and made stays whole, as the record of what that person allowed. But
// the words of a document go with the file, once somebody deletes it for good: whoever does that expects no copy to stay.
//
// Each of these is made in the transaction of its decision, which undoes it before it writes any of these ends
// (ToolApprovals.decide): nothing was done. A tool goes in this list only if that is so of it. A call to a connected
// service is not here, however it ended: it leaves the installation, and what it tried may have to be looked up. Nor is a
// note to remember, whose words go with it even once it was kept (agent-memories.ts).
import type { PoolClient } from "pg";

const NOT_MADE = `t.tool IN ('create_channel', 'create_task', 'create_routine', 'create_wiki_page', 'edit_wiki_page', 'create_document')
  AND t.status IN ('refused', 'expired', 'revoked', 'failed', 'changed') AND t.args <> '{}'`;

// Of what this message asked for. Asked after the ones still waiting are closed: one may expire just before. Returns the
// replies whose person has news of it.
export async function forgetWordsAskedIn(
  c: PoolClient,
  messageId: string
): Promise<{ id: string; requestedBy: string; conversationId: string }[]> {
  const { rows } = await c.query<{
    id: string;
    requestedBy: string;
    conversationId: string;
  }>(
    `UPDATE tool_approvals t SET args = '{}'
       FROM agent_replies r WHERE r.id = t.reply_id AND r.request_id = $1 AND ${NOT_MADE}
      RETURNING r.id, r.requested_by AS "requestedBy", r.conversation_id AS "conversationId"`,
    [messageId]
  );
  return rows;
}

// Approved before the proposal had the number of its file: the one that person saved at that very moment, with those very
// words in its first version. While another file of theirs is of the same moment, it can't be told, and nothing is lost.
const ITS_FILE = `t.decided_by = d.created_by AND t.decided_at = d.created_at
  AND encode(sha256(convert_to(t.args ->> 'content', 'UTF8')), 'hex')
    = coalesce((SELECT v.hash FROM document_versions v WHERE v.document_id = d.id AND v.n = 1), d.hash)
  AND NOT EXISTS (SELECT 1 FROM documents o WHERE o.created_by = d.created_by AND o.created_at = d.created_at AND o.id <> ALL($1))`;

// Of the proposals saved as these documents, which are about to be deleted for good, in that same transaction. A file in
// the trash may come back, so it isn't one. Returns whose cards they were, and where.
export async function forgetWordsSavedAs(
  c: PoolClient,
  documentIds: readonly string[]
): Promise<{ requestedBy: string; conversationId: string }[]> {
  const { rows } = await c.query<{
    requestedBy: string;
    conversationId: string;
  }>(
    `UPDATE tool_approvals t SET args = '{}' FROM documents d
      WHERE d.id = ANY($1) AND t.tool = 'create_document' AND t.status = 'done'
        AND (t.args ->> 'document' = d.id OR (NOT t.args ? 'document' AND ${ITS_FILE}))
      RETURNING t.requested_by AS "requestedBy", t.conversation_id AS "conversationId"`,
    [documentIds]
  );
  return rows;
}

// Of what these agents, deleted for good, proposed.
export async function forgetWordsOf(
  c: PoolClient,
  agentIds: readonly string[]
): Promise<void> {
  await c.query(
    `UPDATE tool_approvals t SET args = '{}' WHERE t.agent_id = ANY($1) AND ${NOT_MADE}`,
    [agentIds]
  );
}
