// The notices of notices.ts, for the person they are for: listed by the rules
// the chat reads by, so whoever loses the conversation loses the notice and its
// words, and marked as read on every device.
import { and, desc, eq, gte, inArray, isNull, sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import { refuseAgent } from "../../shared/agents";
import { INBOX_NOTICES } from "../../shared/inbox-notices";
import type { InboxNotice, Person } from "../../shared/types";
import { shareAdministration } from "./administration";
import { ownerIdIn, presentPerson } from "./agents";
import { drizzleOn } from "./drizzle";
import { conversationsNamed } from "./history";
import { historyLimit, sees } from "./opening";
import { conversations, messageNotices, messages } from "./schema";
import { transaction } from "./transaction";

// The words a notice carries, on one line. The screen shows two lines of them.
const WORDS = 200;
// What is read of a message to find them: one may have a million characters.
const READ = 1000;
const LONGEST_ID = 128;

const areIds = (ids: unknown): ids is string[] =>
  Array.isArray(ids) &&
  ids.length <= INBOX_NOTICES &&
  ids.every(
    (id) =>
      typeof id === "string" &&
      id !== "" &&
      id.length <= LONGEST_ID &&
      !id.includes("\0")
  );

// The notices of these messages are read. Another person's, or one already
// read, has the same answer.
export async function readNotices(
  pool: Pool,
  personId: string,
  messageIds: unknown,
  now: number
): Promise<boolean> {
  if (!areIds(messageIds)) {
    return refuseAgent("invalid");
  }
  return await transaction(pool, async (c) => {
    await shareAdministration(c);
    if (!(await presentPerson(c, personId))) {
      refuseAgent("not-allowed");
    }
    const { rowCount } = await c.query(
      `UPDATE message_notices SET read_at = $3
        WHERE person_id = $1 AND message_id = ANY($2::text[]) AND read_at IS NULL`,
      [personId, messageIds, now]
    );
    return rowCount !== 0;
  });
}

function wordsOf(text: string): string {
  const flat = text.replaceAll(/\s+/gu, " ").trim();
  if (flat.length <= WORDS) {
    return flat;
  }
  // Never half of an emoji.
  const cut = flat.slice(0, WORDS).replace(/\p{Surrogate}$/u, "");
  return `${cut.trimEnd()}…`;
}

function authorOf(kind: string, id: string | null): InboxNotice["author"] {
  if (id !== null && (kind === "person" || kind === "agent")) {
    return { id, kind };
  }
  return { kind: "system" };
}

// What this person has to read, newest first, in the conversations they read
// now and of those only what they see.
export async function noticesFor(
  c: PoolClient,
  me: Person
): Promise<InboxNotice[]> {
  const db = drizzleOn(c);
  const mine = and(
    eq(messageNotices.personId, me.id),
    isNull(messageNotices.readAt)
  );
  const places = await db
    .selectDistinct({ id: messages.conversationId })
    .from(messageNotices)
    .innerJoin(messages, eq(messages.id, messageNotices.messageId))
    .innerJoin(conversations, eq(conversations.id, messages.conversationId))
    .where(and(mine, eq(conversations.archived, false)));
  if (places.length === 0) {
    return [];
  }
  const named = await conversationsNamed(
    c,
    places.map((p) => p.id)
  );
  const ownerId = await ownerIdIn(c);
  const readable = named.filter((conv) => sees(me, conv, ownerId));
  if (readable.length === 0) {
    return [];
  }
  // As visibleAt (message-routing.ts): before the history limit, a channel's
  // messages are the owner's.
  const since = me.role === "owner" ? 0 : await historyLimit(c);
  const rows = await db
    .select({
      at: messages.at,
      authorId: messages.authorId,
      authorKind: messages.authorKind,
      conversationId: messages.conversationId,
      id: messages.id,
      text: sql<string>`left(${messages.text}, ${READ})`,
      threadId: messages.threadId,
      why: messageNotices.why,
    })
    .from(messageNotices)
    .innerJoin(messages, eq(messages.id, messageNotices.messageId))
    .where(
      and(
        mine,
        inArray(
          messages.conversationId,
          readable.map((conv) => conv.id)
        ),
        gte(messages.at, since)
      )
    )
    .orderBy(desc(messages.at), desc(messages.seq))
    .limit(INBOX_NOTICES);
  return rows.map(
    ({
      at,
      authorId,
      authorKind,
      conversationId,
      id,
      text,
      threadId,
      why,
    }) => ({
      at,
      author: authorOf(authorKind, authorId),
      conversationId,
      id,
      text: wordsOf(text),
      ...(threadId === null ? {} : { threadId }),
      why,
    })
  );
}
