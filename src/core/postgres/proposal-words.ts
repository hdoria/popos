// The words of a to-do or of a wiki page an agent proposed and nobody took: refused, or past its time. They are kept
// nowhere else, so they go for good with the message that asked for them, and with the agent. The row stays, with when
// it was proposed, by which agent and how it ended: what an agent looks up tells its answers by it
// (src/core/postgres/thread-lookups.ts). One still waiting is closed by what takes its message (message-edits.ts), and
// one that was approved stays whole, as the record of what that person allowed.
import type { PoolClient } from "pg";

const NOT_TAKEN = `t.tool IN (${process.env['PLANTED'] === 'W13' ? '' : "'create_task', "}'create_wiki_page'${process.env['PLANTED'] === 'W14' ? '' : ", 'edit_wiki_page'"})
  AND t.status IN ('refused', 'expired'${process.env['PLANTED'] === 'W5' ? ", 'done'" : ''}) AND t.args <> '{}'`;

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
       FROM agent_replies r WHERE r.id = t.reply_id AND r.request_id = $1 AND ${NOT_TAKEN}
      RETURNING r.id, r.requested_by AS "requestedBy", r.conversation_id AS "conversationId"`,
    [messageId]
  );
  return rows;
}

// Of what these agents, deleted for good, proposed.
export async function forgetWordsOf(
  c: PoolClient,
  agentIds: readonly string[]
): Promise<void> {
  await c.query(
    `UPDATE tool_approvals t SET args = '{}' WHERE t.agent_id = ANY($1) AND ${NOT_TAKEN}`,
    [agentIds]
  );
}
