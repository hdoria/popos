// A person's own message, changed after it was sent (docs/postgres-message-edits.md): new words, or none at all.
// The change holds the conversation's row, so it waits for a send, a summary or an answer in progress there, and they
// see it once it commits. Whoever reads the message hears of it as it is now, after what was said there before.
//
// A deleted message keeps its row and loses its words, files and reactions. Nothing the installation made by itself still
// says them: a summary that covers the message goes, and so do its unread marks, its notices (notices.ts) and the answers
// still on their way to it.
// What people copied on purpose, and what others wrote after reading it, stays.
import type { Pool, PoolClient } from "pg";

import { AdministrationRefusal } from "../../shared/administration";
import {
  AGENT_LIMITS,
  agentsMentioned,
  mentionedHandles,
  refuseAgent,
} from "../../shared/agents";
import { L } from "../../shared/lang";
import type {
  Conversation,
  Person,
  PersonAccess,
  Role,
} from "../../shared/types";
import { withoutGoal } from "../job-goal";
import { visibleAt } from "../message-routing";
import { permissionsIn, shareAdministration } from "./administration";
import { forgetMemoriesFrom } from "./agent-memories";
import { tooLongForAgents } from "./agent-replies";
import { ownerIdIn, presentPerson } from "./agents";
import { withAttachments } from "./attachment-store";
import { setAsideError } from "./channel-keeping";
import { forLead, UNASKED } from "./channel-routing";
import { conversationAt, conversationEvents } from "./chat";
import type { ChatDelivery, PostgresChat } from "./chat";
import {
  historyLimit,
  KIND_COLUMNS,
  sees,
  threadSummaryColumn,
  toMessage,
} from "./opening";
import type { MessageRow } from "./opening";
import { forgetWordsAskedIn } from "./proposal-words";
import { withReactions } from "./reaction-store";
import { Refusal } from "./refusal";
import { addressesIn } from "./web-use";

// The message as its row has it now.
interface Own {
  at: number;
  deleted: boolean;
  files: boolean;
  id: string;
  seq: string;
  text: string;
  threadId: string | null;
}

// An answer that ended, or changed, with the message it was for (AgentReplies.archived).
export interface Ended {
  conversationId: string;
  id: string;
  requestedBy: string;
}

// What else changed with the message, for whoever reads the conversation to hear of.
interface Forgotten {
  channelSummary: boolean;
  // The thread's root, when the summary on it went.
  root?: string;
}

// What a change left behind besides the message itself.
interface Done {
  // The answers to it that changed too, by message.
  answers?: string[];
  // The answers it ended, and those whose question or proposal closed.
  ended?: Ended[];
  // The private conversation's summary went.
  summary?: boolean;
  unread?: boolean;
}

const gone = (): never => {
  throw new Refusal(L("core.messageEdits.gone"));
};

// Where the message is. It never moves, so this is read before its conversation's turn.
async function conversationOf(
  c: Pick<PoolClient, "query">,
  messageId: string
): Promise<string> {
  const { rows } = await c.query<{ conversation_id: string }>(
    "SELECT conversation_id FROM messages WHERE id = $1",
    [messageId]
  );
  return rows[0]?.conversation_id ?? gone();
}

// The message, when this person wrote it and still reads it. To anyone who doesn't read it, it looks like one that was
// never there.
async function ownMessage(
  c: PoolClient,
  who: Person,
  conversation: Conversation,
  limit: number,
  messageId: string
): Promise<Own> {
  const { rows } = await c.query<{
    at: string;
    author_id: string | null;
    author_kind: string;
    deleted: boolean;
    files: boolean;
    seq: string;
    text: string;
    thread_id: string | null;
  }>(
    `SELECT at, author_kind, author_id, text, thread_id, seq, deleted_at IS NOT NULL AS deleted,
            EXISTS (SELECT 1 FROM message_attachments f WHERE f.message_id = messages.id) AS files
       FROM messages WHERE id = $1 AND conversation_id = $2`,
    [messageId, conversation.id]
  );
  const [row] = rows;
  if (!row || !visibleAt(who, conversation, Number(row.at), limit)) {
    return gone();
  }
  if (row.author_kind !== "person" || row.author_id !== who.id) {
    throw new Refusal(L("core.messageEdits.notYours"));
  }
  return {
    at: Number(row.at),
    deleted: row.deleted,
    files: row.files,
    id: messageId,
    seq: row.seq,
    text: row.text,
    threadId: row.thread_id,
  };
}

// A private conversation's summary goes too when the AI service read the message for it. One its person wrote names no
// message: only a deletion clears it, when it was written after the message was, since it may repeat it. The page says
// so before.
async function forgetPrivateSummary(
  c: PoolClient,
  conversationId: string,
  message: Own,
  deleted: boolean
): Promise<boolean> {
  if (message.threadId !== null) {
    return false;
  }
  const { rowCount } = await c.query(
    `UPDATE conversations SET summary = NULL, summary_at = NULL, summary_through = NULL
      WHERE id = $1 AND kind = 'dm' AND summary IS NOT NULL AND (summary_through >= $2 OR ($3 AND summary_at >= $4))`,
    [conversationId, message.seq, deleted, message.at]
  );
  return (rowCount ?? 0) > 0;
}

// The answers to this message still in the queue that its new words call for no longer: all of them when it has none
// left, and in a channel those of the agents whose @ went. One an agent began goes on with the words it read.
async function uncall(
  c: PoolClient,
  message: Own,
  text: string,
  now: number
): Promise<Ended[]> {
  const { rows } = await c.query<{ handle: string; id: string }>(
    `SELECT DISTINCT a.id, a.handle FROM agent_replies r JOIN agents a ON a.id = r.agent_id
      WHERE r.request_id = $1 AND r.status = 'pending'`,
    [message.id]
  );
  const named = new Set(
    agentsMentioned(mentionedHandles(text), rows).map((agent) => agent.id)
  );
  const taken =
    text === ""
      ? rows
      : agentsMentioned(mentionedHandles(message.text), rows).filter(
          (agent) => !named.has(agent.id)
        );
  // Nobody asked for the lead's, or for the one the AI chose: it stops even once it began, when the new words are for
  // someone or too long for it.
  const led = !forLead(text, AGENT_LIMITS.input);
  if (taken.length === 0 && !led) {
    return [];
  }
  const { rows: ended } = await c.query<Ended>(
    `UPDATE agent_replies SET status = 'cancelled', reason = NULL, finished_at = $3
      WHERE request_id = $1 AND ((agent_id = ANY($2) AND status = 'pending')
         OR ($4 AND status IN ('pending', 'running') AND ${UNASKED}))
      RETURNING id, requested_by AS "requestedBy", conversation_id AS "conversationId"`,
    [message.id, taken.map((agent) => agent.id), now, led]
  );
  return ended;
}

// An agent still on its way to the message takes no more than a send lets through: the rest would be cut in silence. The
// lead already stepped back (`uncall`).
async function refuseTooLong(c: PoolClient, message: Own): Promise<void> {
  const { rowCount } = await c.query(
    "SELECT 1 FROM agent_replies WHERE request_id = $1 AND status IN ('pending', 'running') LIMIT 1",
    [message.id]
  );
  if ((rowCount ?? 0) > 0 && (await tooLongForAgents(c, message.id))) {
    refuseAgent("too-long");
  }
}

// The address of a page an answer opened is these words too: one an edit took out of them goes from under the answers to
// this message. One a search found never was, and stays. Those that changed.
async function keepPages(
  c: PoolClient,
  messageId: string,
  { now, was }: { now: string; was: string }
): Promise<string[]> {
  const { rowCount } = await c.query(
    "SELECT 1 FROM agent_replies r JOIN messages m ON m.id = r.answer_id WHERE r.request_id = $1 AND m.web_pages IS NOT NULL LIMIT 1",
    [messageId]
  );
  if ((rowCount ?? 0) === 0) {
    return [];
  }
  const kept = new Set(addressesIn(now).flat());
  const dropped = addressesIn(was)
    .flat()
    .filter((address) => !kept.has(address));
  const { rows } = await c.query<{ id: string }>(
    `UPDATE messages m
        SET web_pages = NULLIF(ARRAY(SELECT p FROM unnest(m.web_pages) WITH ORDINALITY AS w(p, n) WHERE p <> ALL($2::text[]) ORDER BY n), '{}'::text[])
       FROM agent_replies r
      WHERE r.request_id = $1 AND r.answer_id = m.id AND m.web_pages && $2::text[]
      RETURNING m.id`,
    [messageId, dropped]
  );
  return rows.map(({ id }) => id);
}

// Its new words. Undefined when they are the ones it has: nothing changed, and nobody hears of it.
async function rewrite(
  c: PoolClient,
  conversation: Conversation,
  message: Own,
  text: string,
  now: number
): Promise<Done | undefined> {
  if (message.deleted) {
    return gone();
  }
  if (!text && !message.files) {
    throw new Refusal(L("core.messageEdits.empty"));
  }
  if (text === message.text) {
    return undefined;
  }
  await c.query(
    `UPDATE messages SET text = $2, edited_at = $3, sent_with_handles = coalesce(sent_with_handles, $4) WHERE id = $1`,
    [message.id, text, now, mentionedHandles(message.text).length > 0]
  );
  // Only a channel's agents are called by name.
  const ended =
    conversation.kind === "channel" || text === ""
      ? await uncall(c, message, text, now)
      : [];
  await refuseTooLong(c, message);
  return {
    answers: await keepPages(c, message.id, { now: text, was: message.text }),
    ended,
    summary: await forgetPrivateSummary(c, conversation.id, message, false),
  };
}

// Its words and files go. The answers to it that were waiting, or with the AI service, are cancelled; what one of them
// asked, or proposed and nobody decided, is closed. Those rows stay, since what an agent looks up still tells its answer
// from one that asks or proposes nothing, but without what they said, as does what it proposed that ended before without
// being made. What an agent kept from it goes too, and so does why the AI chose the one that answered. Undefined when it
// was deleted before.
async function erase(
  c: PoolClient,
  conversation: Conversation,
  message: Own,
  now: number
): Promise<Done | undefined> {
  if (message.deleted) {
    return undefined;
  }
  await c.query(
    "UPDATE messages SET text = '', edited_at = NULL, deleted_at = $2 WHERE id = $1",
    [message.id, now]
  );
  await c.query("DELETE FROM message_attachments WHERE message_id = $1", [
    message.id,
  ]);
  await c.query("DELETE FROM message_reactions WHERE message_id = $1", [
    message.id,
  ]);
  await c.query("DELETE FROM message_notices WHERE message_id = $1", [
    message.id,
  ]);
  const unread = await c.query("DELETE FROM unread WHERE message_id = $1", [
    message.id,
  ]);
  const { rows: ended } = await c.query<Ended>(
    `UPDATE agent_replies SET status = 'cancelled', reason = NULL, finished_at = $2
      WHERE request_id = $1 AND status IN ('pending', 'running')
      RETURNING id, requested_by AS "requestedBy", conversation_id AS "conversationId"`,
    [message.id, now]
  );
  await c.query(
    `UPDATE agent_replies SET retry_note = NULL, picked_why = NULL, web_searches = NULL
      WHERE request_id = $1 AND (retry_note IS NOT NULL OR picked_why IS NOT NULL OR web_searches IS NOT NULL)`,
    [message.id]
  );
  // The AI that chose who answers wrote why from these words, for everyone there to read, and the addresses of the pages an
  // answer opened are these words. What it searched for came from them too.
  const answers = await c.query<{ id: string }>(
    `UPDATE messages m SET picked_why = NULL, web_pages = NULL, web_searches = NULL FROM agent_replies r
      WHERE r.request_id = $1 AND r.answer_id = m.id AND (m.picked_why IS NOT NULL OR m.web_pages IS NOT NULL OR m.web_searches IS NOT NULL)
      RETURNING m.id`,
    [message.id]
  );
  const asked = await c.query<Ended>(
    `UPDATE agent_questions q SET status = 'cancelled', question = '', choices = '[]', decisions = NULL, answers = NULL, closed_at = $2
       FROM agent_replies r WHERE r.id = q.reply_id AND r.request_id = $1 AND q.status = 'open'
      RETURNING r.id, r.requested_by AS "requestedBy", r.conversation_id AS "conversationId"`,
    [message.id, now]
  );
  const proposed = await c.query<Ended>(
    `UPDATE tool_approvals t SET status = 'revoked', args = '{}', decided_at = $2
       FROM agent_replies r WHERE r.id = t.reply_id AND r.request_id = $1 AND t.status = 'pending'
      RETURNING r.id, r.requested_by AS "requestedBy", r.conversation_id AS "conversationId"`,
    [message.id, now]
  );
  const unmade = await forgetWordsAskedIn(c, message.id);
  const remembered = await forgetMemoriesFrom(c, message.id);
  return {
    answers: answers.rows.map(({ id }) => id),
    ended: [
      ...ended,
      ...asked.rows,
      ...proposed.rows,
      ...unmade,
      ...remembered,
    ],
    summary: await forgetPrivateSummary(c, conversation.id, message, true),
    unread: (unread.rowCount ?? 0) > 0,
  };
}

// The summaries an AI service made from this message, in a channel and in its thread: they go with the words they were
// made from, even if someone touched them up. One written by hand from the start names no message, and stays.
async function forgetSummaries(
  c: PoolClient,
  conversationId: string,
  message: Own
): Promise<Forgotten> {
  if (message.threadId === null) {
    const channel = await c.query(
      `DELETE FROM channel_summaries WHERE channel_id = $1 AND origin_seq <= $2
         AND (until_at > $3 OR (until_at = $3 AND (covered_ids IS NULL OR $4 = ANY(covered_ids))))`,
      [conversationId, message.seq, message.at, message.id]
    );
    const thread = await c.query(
      `UPDATE messages SET thread_summary = NULL, thread_summary_at = NULL, thread_summary_until = NULL, thread_summary_through = NULL
        WHERE id = $1 AND thread_summary_through IS NOT NULL`,
      [message.id]
    );
    return {
      channelSummary: (channel.rowCount ?? 0) > 0,
      ...((thread.rowCount ?? 0) > 0 ? { root: message.id } : {}),
    };
  }
  const { rowCount } = await c.query(
    `UPDATE messages m SET thread_summary = NULL, thread_summary_at = NULL, thread_summary_until = NULL, thread_summary_through = NULL
       FROM messages last
      WHERE m.id = $1 AND m.conversation_id = $2 AND last.id = m.thread_summary_through AND last.seq >= $3`,
    [message.threadId, conversationId, message.seq]
  );
  return {
    channelSummary: false,
    ...((rowCount ?? 0) > 0 ? { root: message.threadId } : {}),
  };
}

// Who reads the conversation now. Whose private conversation it is comes with all they see, as in a send (chat.ts):
// access_in names only the agents of a channel.
async function readersOf(
  c: PoolClient,
  conversation: Conversation,
  ownerId: string
): Promise<Person[]> {
  const { rows } = await c.query<{
    about: string;
    access: PersonAccess | null;
    id: string;
    name: string;
    role: Role;
  }>(
    `SELECT id, name, role, about, CASE WHEN id = $2 THEN effective_access(id, access) ELSE access_in(id, access, $1) END AS access
       FROM people WHERE active`,
    [conversation.id, conversation.owner ?? null]
  );
  return rows
    .map(({ access, ...person }): Person => ({
      ...person,
      ...(access ? { access } : {}),
    }))
    .filter((person) => sees(person, conversation, ownerId));
}

// These messages as each reader has them now, for those who see them: a thread's summary is only for whoever may read
// it. The first one goes first.
async function asRead(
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

type Change = (
  c: PoolClient,
  conversation: Conversation,
  message: Own
) => Promise<Done | undefined>;

export class PostgresMessageEdits {
  private readonly pool: Pool;
  private readonly chat: PostgresChat;
  private readonly archived: (ended: Ended[]) => void;

  // `archived`: once the change committed, ends the calls of the answers that went with it, and tells whoever asked.
  constructor(
    pool: Pool,
    chat: PostgresChat,
    archived: (ended: Ended[]) => void
  ) {
    this.pool = pool;
    this.chat = chat;
    this.archived = archived;
  }

  // New words for a message of the caller's own. It calls no agent and changes nothing decided on it, or waiting to be:
  // agents read the new words from their next answer on.
  async edit(
    personId: string,
    p: { messageId: string; text: string },
    now: number
  ): Promise<void> {
    if (p.text.includes("\0")) {
      throw new Refusal(L("core.postgresTasks.invalid"));
    }
    const text = withoutGoal(p.text.trim());
    await this.change(personId, p.messageId, async (c, conversation, own) => {
      if (conversation.archived === true) {
        throw new Refusal(setAsideError());
      }
      const permissions = await permissionsIn(c, personId);
      if (!permissions.includes("post")) {
        throw new AdministrationRefusal(
          "not-allowed",
          L("core.postgresChannels.youCantSendMessages")
        );
      }
      return await rewrite(c, conversation, own, text, now);
    });
  }

  // The caller's own message goes, with its files, for everyone. It takes no permission but reading it there, and works
  // in a channel set aside too: taking back what one wrote is not writing.
  async delete(
    personId: string,
    p: { messageId: string },
    now: number
  ): Promise<void> {
    await this.change(
      personId,
      p.messageId,
      async (c, conversation, own) => await erase(c, conversation, own, now)
    );
  }

  // One change to a person's own message, in its conversation's turn: `make` answers nothing when there is nothing to
  // change.
  private async change(
    personId: string,
    messageId: string,
    make: Change
  ): Promise<void> {
    const id = await conversationOf(this.pool, messageId);
    let ended: Ended[] = [];
    await this.chat.changeChannel(id, async (c) => {
      await shareAdministration(c);
      const who = await presentPerson(c, personId);
      const conversation = await conversationAt(c, id, "FOR NO KEY UPDATE");
      const ownerId = await ownerIdIn(c);
      if (!who || !conversation || !sees(who, conversation, ownerId)) {
        return gone();
      }
      const limit = await historyLimit(c);
      const own = await ownMessage(c, who, conversation, limit, messageId);
      const done = await make(c, conversation, own);
      if (!done) {
        return [];
      }
      ended = done.ended ?? [];
      // The digest of what was sent is of words that are gone. The send is still known if it comes again.
      await c.query(
        "UPDATE message_receipts SET content_hash = NULL WHERE message_id = $1",
        [messageId]
      );
      const { channelSummary, root } = await forgetSummaries(c, id, own);
      const audience = await readersOf(c, conversation, ownerId);
      const ids = [
        ...new Set([messageId, root ?? messageId, ...(done.answers ?? [])]),
      ];
      const events = await asRead(c, conversation, audience, limit, ids);
      if (channelSummary) {
        events.push(
          ...audience.map((q): ChatDelivery => ({
            event: { conversationId: id, type: "channel_summary_changed" },
            to: q.id,
          }))
        );
      }
      if (done.unread === true || done.summary === true) {
        const now = (await conversationAt(c, id)) ?? conversation;
        events.push(...(await conversationEvents(c, now, audience)));
      }
      return events;
    });
    if (ended.length > 0) {
      this.archived(ended);
    }
  }
}
