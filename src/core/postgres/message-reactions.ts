// Reactions to a message (docs/postgres-message-reactions.md): anyone who reads it, where a team talks, puts one or
// takes it back. A reaction writes no message: it calls no agent, no agent reads it, and nothing is left unread by it.
//
// The change holds the conversation's row, so it waits for a removal of people in progress there, and whoever reads
// the message hears of every reaction it has now, after what was said there before.
import type { Pool, PoolClient } from "pg";

import { AdministrationRefusal } from "../../shared/administration";
import { L } from "../../shared/lang";
import { isReaction } from "../../shared/reactions";
import type { Person } from "../../shared/types";
import { visibleAt } from "../message-routing";
import { permissionsIn, shareAdministration } from "./administration";
import { setAsideError } from "./channel-keeping";
import { place, readers } from "./chat";
import type { ChatDelivery, PostgresChat } from "./chat";
import { historyLimit, sees } from "./opening";
import { reactionsOn } from "./reaction-store";
import { Refusal } from "./refusal";

export interface React {
  emoji: string;
  messageId: string;
  // Whether it is there from now on.
  on: boolean;
}

// The same to whoever doesn't read the message as when there is none.
const gone = (): never => {
  throw new Refusal(L("core.messageReactions.gone"));
};

// Puts one there, or takes it back. False when it already was so.
async function change(
  c: PoolClient,
  personId: string,
  { emoji, messageId, on }: React,
  now: number
): Promise<boolean> {
  const { rowCount } = on
    ? await c.query(
        "INSERT INTO message_reactions (message_id, person_id, emoji, at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING",
        [messageId, personId, emoji, now]
      )
    : await c.query(
        "DELETE FROM message_reactions WHERE message_id = $1 AND person_id = $2 AND emoji = $3",
        [messageId, personId, emoji]
      );
  return (rowCount ?? 0) > 0;
}

export class PostgresMessageReactions {
  private readonly pool: Pool;
  private readonly chat: PostgresChat;

  constructor(pool: Pool, chat: PostgresChat) {
    this.pool = pool;
    this.chat = chat;
  }

  // The caller's own reaction, there or not. To put one takes what writing there takes; to take one back, only reading
  // the message.
  async react(personId: string, p: React, now: number): Promise<void> {
    if (p.on && !isReaction(p.emoji)) {
      throw new Refusal(L("core.messageReactions.unknown"));
    }
    // A message never moves, so where it is can be read before the conversation's turn.
    const { rows } = await this.pool.query<{ conversation_id: string }>(
      "SELECT conversation_id FROM messages WHERE id = $1",
      [p.messageId]
    );
    const conversationId = rows[0]?.conversation_id ?? gone();
    await this.chat.changeChannel(conversationId, async (c) => {
      await shareAdministration(c);
      const at = await place(c, personId, conversationId, "FOR SHARE");
      const { conversation, ownerId, person } = at;
      if (!person || !conversation || !sees(person, conversation, ownerId)) {
        return gone();
      }
      const limit = await historyLimit(c);
      const message = await c.query<{
        at: string;
        author_kind: string;
        deleted: boolean;
      }>(
        "SELECT at, author_kind, deleted_at IS NOT NULL AS deleted FROM messages WHERE id = $1",
        [p.messageId]
      );
      const [said] = message.rows;
      const seen = (reader: Person): boolean =>
        said !== undefined &&
        visibleAt(reader, conversation, Number(said.at), limit);
      if (!seen(person)) {
        return gone();
      }
      if (p.on) {
        // Its author deleted it (message-edits.ts): the reactions it had went with its words.
        if (said?.deleted === true) {
          return gone();
        }
        // Nobody else reads a private conversation with an agent, and a line of the system or a routine's order is
        // nobody's words.
        if (
          conversation.kind === "dm" ||
          (said?.author_kind !== "person" && said?.author_kind !== "agent")
        ) {
          throw new Refusal(L("core.messageReactions.notHere"));
        }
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
      }
      if (!(await change(c, personId, p, now))) {
        return [];
      }
      const { messageId } = p;
      const left = await reactionsOn(c, [messageId]);
      const reactions = left.get(messageId) ?? [];
      return readers(at, conversation)
        .filter(seen)
        .map((reader): ChatDelivery => ({
          event: {
            conversationId,
            messageId,
            reactions,
            type: "message_reactions",
          },
          to: reader.id,
        }));
    });
  }
}
