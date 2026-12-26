// A message that changed after it was written, for the pages of whoever reads it:
// one its author edited or took back (message-edits.ts), or a routine's request
// whose run had nothing new to say (routine-silence.ts).
import type { PoolClient } from "pg";

import type { Conversation, Person } from "../../shared/types";
import { visibleAt } from "../message-routing";
import { withAttachments } from "./attachment-store";
import type { ChatDelivery } from "./chat";
import { KIND_COLUMNS, threadSummaryColumn, toMessage } from "./opening";
import type { MessageRow } from "./opening";
import { withReactions } from "./reaction-store";

// These messages as each reader has them now, for those who see them: a thread's summary is only for whoever may read
// it. The first one goes first.
export async function asRead(
  c: PoolClient,
  conversation: Conversation,
  audience: Person[],
  limit: number,
  ids: string[]
): Promise<ChatDelivery[]> {
  const { rows } = await c.query<MessageRow & { reader: string }>(
    `SELECT viewer.id AS reader, m.id, m.conversation_id, m.author_kind, m.author_id, m.text, m.at, m.thread_id, m.routine_run,
            m.edited_at, m.deleted_at, m.picked, m.picked_why, m.web_pages, m.web_searches, ${KIND_COLUMNS}, ${threadSummaryColumn("viewer.id", "$4")}
       FROM messages m CROSS JOIN unnest($3::text[]) viewer(id)
      WHERE m.id = ANY($1) AND m.conversation_id = $2 ORDER BY m.id <> $5`,
    [ids, conversation.id, audience.map((q) => q.id), limit, ids[0]]
  );
  const messages = new Map(rows.map((r) => [r.id, toMessage(r)]));
  const complete = await withReactions(
    c,
    await withAttachments(c, [...messages.values()])
  );
  const extras = new Map(
    complete.map(({ attachments, id, reactions }) => [
      id,
      {
        ...(attachments ? { attachments } : {}),
        ...(reactions ? { reactions } : {}),
      },
    ])
  );
  const people = new Map(audience.map((q) => [q.id, q]));
  return rows.flatMap((row): ChatDelivery[] => {
    const message = toMessage(row);
    const reader = people.get(row.reader);
    if (!reader || !visibleAt(reader, conversation, message.at, limit)) {
      return [];
    }
    return [
      {
        event: {
          message: { ...message, ...extras.get(message.id) },
          type: "message_changed",
        },
        to: reader.id,
      },
    ];
  });
}
