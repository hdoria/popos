// What a person has to read in "For you" (docs/postgres-notices.md): the
// messages of a channel that call them by name, and the answers in the threads
// they follow. Each notice is written with its message, in the message's
// transaction. Listed and read in notices-to-read.ts.
import { isNull, sql } from "drizzle-orm";
import type { PoolClient } from "pg";

import { MENTION } from "../../shared/mention-text";
import type { Conversation, Person } from "../../shared/types";
import type { NewMessage } from "../message-routing";
import { mentionedPeople } from "../person-mentions";
import { drizzleOn } from "./drizzle";
import { agents, messageNotices } from "./schema";

interface Audience {
  everyone: Person[];
  // Whom the message is shown to.
  shown: Person[];
  // Whether a person has the conversation open: what arrives outside its
  // threads is read already.
  viewing: (personId: string) => boolean;
}

// The agents' names are read only for a message that has an @.
async function calledBy(
  c: PoolClient,
  text: string,
  everyone: Person[]
): Promise<string[]> {
  if (text.search(MENTION) === -1) {
    return [];
  }
  const active = await drizzleOn(c)
    .select({ handle: agents.handle })
    .from(agents)
    .where(isNull(agents.archivedAt));
  // Only an archived agent has none.
  const handles = active.map(({ handle }) => ({ handle: handle ?? "" }));
  return mentionedPeople(text, everyone, handles).map((p) => p.id);
}

// Whoever wrote in a thread, its first message included, or was called there.
async function followers(
  c: PoolClient,
  conversationId: string,
  rootId: string
): Promise<string[]> {
  const { rows } = await c.query<{ id: string }>(
    `SELECT author_id AS id FROM messages
      WHERE conversation_id = $1 AND (id = $2 OR thread_id = $2) AND author_kind = 'person'
     UNION
     SELECT n.person_id FROM message_notices n JOIN messages m ON m.id = n.message_id
      WHERE m.conversation_id = $1 AND (m.id = $2 OR m.thread_id = $2) AND n.why = 'mention'`,
    [conversationId, rootId]
  );
  return rows.map((r) => r.id);
}

// The notices of a message just inserted, in its transaction. Returns whom
// there is news for. A direct conversation says it with its own unread count.
export async function insertNotices(
  c: PoolClient,
  message: NewMessage,
  conv: Conversation,
  to: Audience
): Promise<string[]> {
  if (conv.kind !== "channel" || conv.pair === true) {
    return [];
  }
  const { author, threadId } = message;
  const shown = new Set(to.shown.map((p) => p.id));
  if (author.kind === "person") {
    shown.delete(author.id);
  }
  if (shown.size === 0) {
    return [];
  }
  const named = await calledBy(c, message.text, to.everyone);
  const called = named.filter((id) => shown.has(id));
  const all =
    threadId === undefined ? [] : await followers(c, conv.id, threadId);
  const follow = all.filter((id) => shown.has(id) && !called.includes(id));
  const ids = [...called, ...follow];
  if (ids.length === 0) {
    return [];
  }
  // Someone looking at the channel has read the call, and follows the thread it
  // may start all the same.
  const read = new Set(threadId === undefined ? called.filter(to.viewing) : []);
  const whys = ids.map((_, i) => (i < called.length ? "mention" : "reply"));
  const readAt = ids.map((id) => (read.has(id) ? message.at : null));
  await drizzleOn(c)
    .insert(messageNotices)
    .select(
      sql`SELECT person_id, ${message.id}, why, read_at FROM unnest(
        ${sql.param(ids)}::text[], ${sql.param(whys)}::text[], ${sql.param(readAt)}::bigint[]
      ) AS n(person_id, why, read_at)`
    );
  return ids.filter((id) => !read.has(id));
}

// This person's notices ($1) of the messages `where` says ($2) are read, at $3.
// Returns whether anything changed. Always taken in the same order: two devices
// may read some of the same ones at once, and would wait for one another.
export async function readThose(
  c: PoolClient,
  where: string,
  values: [personId: string, of: string | string[], now: number]
): Promise<boolean> {
  const { rowCount } = await c.query(
    `WITH due AS MATERIALIZED (
       SELECT n.message_id FROM message_notices n JOIN messages m ON m.id = n.message_id
        WHERE n.person_id = $1 AND n.read_at IS NULL AND (${where})
        ORDER BY n.message_id FOR UPDATE OF n
     )
     UPDATE message_notices n SET read_at = $3 FROM due
      WHERE n.person_id = $1 AND n.message_id = due.message_id`,
    values
  );
  return rowCount !== 0;
}

// The person opened the conversation: what called them outside its threads is
// read. Returns whether anything changed.
export async function seeConversation(
  c: PoolClient,
  personId: string,
  conversationId: string,
  now: number
): Promise<boolean> {
  return await readThose(c, "m.conversation_id = $2 AND m.thread_id IS NULL", [
    personId,
    conversationId,
    now,
  ]);
}
