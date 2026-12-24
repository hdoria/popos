// Who is writing where (docs/postgres-typing.md): told to the others who read the conversation, and kept nowhere. The
// page that hears of it lets it go by itself (src/shared/typing.ts).
import type { Pool, PoolClient } from "pg";

import type { Person } from "../../shared/types";
import { TYPING } from "../../shared/typing";
import { visibleAt } from "../message-routing";
import { permissionsIn, shareAdministration } from "./administration";
import { place, reach, readers } from "./chat";
import type { ChatDelivery, PostgresChat } from "./chat";
import { storedMessage } from "./message-store";
import { historyLimit } from "./opening";

// How many places one person is heard in within TYPING.gapMs, over all their windows. The place is what a page says it
// is: without this, one that makes up a new thread each time would take the conversation's turn each time.
const MOST_PLACES = 8;

export interface Writing {
  conversationId: string;
  // The message that started the thread they are writing in.
  threadId?: string;
}

// Whether the person asked that nobody be told (setMyTyping).
async function hides(c: PoolClient, personId: string): Promise<boolean> {
  const { rows } = await c.query<{ hidden: boolean }>(
    "SELECT prefs->'typingHidden' = 'true'::jsonb AS hidden FROM people WHERE id = $1",
    [personId]
  );
  return rows[0]?.hidden === true;
}

export class PostgresTyping {
  private readonly pool: Pool;
  private readonly chat: PostgresChat;
  // When each person was last heard writing in each place, the oldest first.
  private readonly heard = new Map<string, { at: number; personId: string }>();

  constructor(pool: Pool, chat: PostgresChat) {
    this.pool = pool;
    this.chat = chat;
  }

  async typing(personId: string, p: Writing, now: number): Promise<void> {
    if (this.enough(personId, p, now)) {
      return;
    }
    // Most of what is typed is to an agent, in a conversation nobody else reads: that takes no turn there.
    const { rows } = await this.pool.query<{ kind: string }>(
      "SELECT kind FROM conversations WHERE id = $1",
      [p.conversationId]
    );
    if (rows[0]?.kind === "dm") {
      return;
    }
    // In the conversation's turn, so nobody hears of it after they were told that they lost it. A turn that took this
    // long to come would tell of someone who may have stopped: a page still writing said it again meanwhile.
    const asked = performance.now();
    await this.chat.changeChannel(p.conversationId, async (c) => {
      if (performance.now() - asked >= TYPING.shownMs) {
        return [];
      }
      await shareAdministration(c);
      const at = await place(c, personId, p.conversationId, "FOR SHARE");
      const [person, conversation] = reach(at);
      const permissions = await permissionsIn(c, personId);
      if (
        conversation.archived === true ||
        !permissions.includes("post") ||
        (await hides(c, personId))
      ) {
        return [];
      }
      const root =
        p.threadId === undefined
          ? undefined
          : await storedMessage(c, p.threadId);
      const limit = await historyLimit(c);
      const sees = (reader: Person): boolean =>
        p.threadId === undefined ||
        (root !== undefined &&
          root.conversationId === conversation.id &&
          root.threadId === null &&
          visibleAt(reader, conversation, root.at, limit));
      if (!sees(person)) {
        return [];
      }
      return readers(at, conversation)
        .filter((reader) => reader.id !== personId && sees(reader))
        .map((reader): ChatDelivery => ({
          event: { ...p, at: now, personId, type: "typing" },
          to: reader.id,
        }));
    });
  }

  // Whether they were just heard there, or in too many places. A clock set back forgets what it heard ahead.
  private enough(personId: string, p: Writing, now: number): boolean {
    for (const [key, { at }] of this.heard) {
      if (Math.abs(now - at) < TYPING.gapMs) {
        break;
      }
      this.heard.delete(key);
    }
    const where = JSON.stringify([personId, p.conversationId, p.threadId]);
    const places = [...this.heard.values()].filter(
      (one) => one.personId === personId
    );
    if (this.heard.has(where) || places.length >= MOST_PLACES) {
      return true;
    }
    this.heard.set(where, { at: now, personId });
    return false;
  }
}
