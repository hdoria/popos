// The reactions on messages, read in the caller's transaction and put on the messages a reader gets (chat.ts, history.ts,
// opening.ts). Who may read each message was decided before.
import type { PoolClient } from "pg";

import { reactionOrder } from "../../shared/reactions";
import type { MessageReaction } from "../../shared/reactions";
import type { Message } from "../../shared/types";

// Every reaction on these messages, by message.
export async function reactionsOn(
  c: PoolClient,
  messageIds: string[]
): Promise<Map<string, MessageReaction[]>> {
  const { rows } = await c.query<{
    emoji: string;
    message_id: string;
    people: string[];
  }>(
    `SELECT message_id, emoji, array_agg(person_id ORDER BY at, person_id) AS people
       FROM message_reactions WHERE message_id = ANY($1) GROUP BY message_id, emoji`,
    [messageIds]
  );
  const found = new Map<string, MessageReaction[]>();
  for (const { emoji, message_id: id, people } of rows) {
    found.set(id, [...(found.get(id) ?? []), { emoji, people }]);
  }
  for (const list of found.values()) {
    list.sort(
      (a, b) =>
        reactionOrder(a.emoji) - reactionOrder(b.emoji) ||
        a.emoji.localeCompare(b.emoji)
    );
  }
  return found;
}

// These messages, each with its reactions, in one query. A reader gets only messages they may read, so only the
// reactions there.
export async function withReactions(
  c: PoolClient,
  list: Message[]
): Promise<Message[]> {
  const ids = list.filter((m) => m.author.kind !== "system").map((m) => m.id);
  if (ids.length === 0) {
    return list;
  }
  const found = await reactionsOn(c, ids);
  return list.map((message) => {
    const reactions = found.get(message.id);
    return reactions ? { ...message, reactions } : message;
  });
}
