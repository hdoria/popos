// The notices of notices.ts, for the person they are for: listed by the rules
// the chat reads by, so whoever loses the conversation loses the notice and its
// words, and marked as read on every device.
import { and, desc, eq, gte, inArray, isNull, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Pool, PoolClient } from "pg";

import { refuseAgent } from "../../shared/agents";
import { INBOX_NOTICES } from "../../shared/inbox-notices";
import type { Inbox, InboxNotice, Person } from "../../shared/types";
import { isRecord } from "../ai/service";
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

const isId = (id: unknown): id is string =>
  typeof id === "string" &&
  id !== "" &&
  id.length <= LONGEST_ID &&
  !id.includes("\0");

// What is read: these messages, or a thread, which is the message that started
// it and every answer there.
type Reading = [where: string, value: string | string[]];
function readingOf(asked: unknown): Reading | undefined {
  const { ids, threadId } = isRecord(asked) ? asked : {};
  if (ids === undefined) {
    return isId(threadId)
      ? ["m.id = $2 OR m.thread_id = $2", threadId]
      : undefined;
  }
  const listed =
    threadId === undefined &&
    Array.isArray(ids) &&
    ids.length <= INBOX_NOTICES &&
    ids.every(isId);
  return listed ? ["m.id = ANY($2::text[])", ids] : undefined;
}

// The notices of what is asked ({ ids } or { threadId }) are read. Another
// person's, or one already read, has the same answer.
export async function readNotices(
  pool: Pool,
  personId: string,
  asked: unknown,
  now: number
): Promise<boolean> {
  const reading = readingOf(asked);
  if (reading === undefined) {
    return refuseAgent("invalid");
  }
  const [where, value] = reading;
  return await transaction(pool, async (c) => {
    await shareAdministration(c);
    if (!(await presentPerson(c, personId))) {
      refuseAgent("not-allowed");
    }
    const { rowCount } = await c.query(
      `UPDATE message_notices n SET read_at = $3 FROM messages m
        WHERE n.person_id = $1 AND n.read_at IS NULL AND m.id = n.message_id AND (${where})`,
      [personId, value, now]
    );
    return rowCount !== 0;
  });
}

// `more`: the message goes on after this text.
function wordsOf(text: string, more: boolean): string {
  const flat = text.replaceAll(/\s+/gu, " ").trim();
  if (flat.length <= WORDS && !more) {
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
// now and of those only what they can open.
export async function noticesFor(
  c: PoolClient,
  me: Person
): Promise<Pick<Inbox, "moreNotices" | "notices">> {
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
    return {};
  }
  const named = await conversationsNamed(
    c,
    places.map((p) => p.id)
  );
  const ownerId = await ownerIdIn(c);
  const readable = named.filter((conv) => sees(me, conv, ownerId));
  if (readable.length === 0) {
    return {};
  }
  // As visibleAt and threadOf (message-routing.ts): before the history limit, a
  // channel's messages are the owner's, and so are the threads started then.
  const since = me.role === "owner" ? 0 : await historyLimit(c);
  const start = alias(messages, "start");
  const rows = await db
    .select({
      at: messages.at,
      authorId: messages.authorId,
      authorKind: messages.authorKind,
      conversationId: messages.conversationId,
      id: messages.id,
      more: sql<boolean>`char_length(${messages.text}) > ${READ}`,
      text: sql<string>`left(${messages.text}, ${READ})`,
      threadId: messages.threadId,
      why: messageNotices.why,
    })
    .from(messageNotices)
    .innerJoin(messages, eq(messages.id, messageNotices.messageId))
    .leftJoin(start, eq(start.id, messages.threadId))
    .where(
      and(
        mine,
        inArray(
          messages.conversationId,
          readable.map((conv) => conv.id)
        ),
        gte(messages.at, since),
        or(isNull(start.id), gte(start.at, since))
      )
    )
    .orderBy(desc(messages.at), desc(messages.seq))
    .limit(INBOX_NOTICES + 1);
  if (rows.length === 0) {
    return {};
  }
  const notices = rows
    .slice(0, INBOX_NOTICES)
    .map(
      ({
        at,
        authorId,
        authorKind,
        conversationId,
        id,
        more,
        text,
        threadId,
        why,
      }): InboxNotice => ({
        at,
        author: authorOf(authorKind, authorId),
        conversationId,
        id,
        text: wordsOf(text, more),
        ...(threadId === null ? {} : { threadId }),
        why,
      })
    );
  return rows.length > INBOX_NOTICES
    ? { moreNotices: true, notices }
    : { notices };
}
