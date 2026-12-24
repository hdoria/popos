// Whether everyone who reads a channel now can also read one message there. In
// a closed channel, whoever came in after it can't (docs/postgres-channels.md),
// and nobody reads what was written before the installation's first invite.
import type { PoolClient } from "pg";

import type { Conversation } from "../../shared/types";
import { historyLimit } from "./opening";

export async function everyReaderSees(
  c: PoolClient,
  conversation: Conversation,
  messageId: string
): Promise<boolean> {
  if (conversation.kind === "dm") {
    return true;
  }
  const { rowCount } = await c.query(
    `SELECT 1 FROM messages m
      WHERE m.id = $1 AND m.conversation_id = $2 AND m.at >= $3
        AND NOT EXISTS (
          SELECT 1 FROM conversation_people cp JOIN people p ON p.id = cp.person_id
           WHERE $4::boolean AND cp.conversation_id = m.conversation_id AND NOT cp.kept_access AND p.removed_at IS NULL
             AND NOT (m.at >= cp.joined_at AND CASE WHEN cp.joined_after_seq IS NULL THEN m.at > cp.joined_at ELSE m.seq > cp.joined_after_seq END))`,
    [
      messageId,
      conversation.id,
      await historyLimit(c),
      conversation.people !== undefined,
    ]
  );
  return rowCount === 1;
}
