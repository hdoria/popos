// Who is writing, as a signed-in page says it on PostgreSQL (src/core/postgres/typing.ts). The params are checked at the
// door as on SQLite; who hears of it is decided in the database, from the signed-in person's id alone.
import type { Pool } from "pg";

import { Refusal } from "../core/postgres/refusal";
import { PostgresTyping } from "../core/postgres/typing";
import type { Params } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";

// The params as the method takes them, or the refusal to say why not.
function check(params: unknown): asserts params is Params<"typing"> {
  const wrong = paramsError("typing", params) ?? limitError("typing", params);
  if (wrong !== undefined) {
    throw new Refusal(wrong);
  }
}

export function serveTyping(pages: PostgresChatPages, pool: Pool): void {
  const typing = new PostgresTyping(pool, pages.chat);
  pages.register("typing", async ({ person, params, now }) => {
    check(params);
    const { conversationId, opened, threadId } = params;
    // They only opened it, which on SQLite gets the agent ready: here there is nothing to get ready, nor to tell.
    if (opened !== true) {
      await typing.typing(
        person.id,
        { conversationId, ...(threadId === undefined ? {} : { threadId }) },
        now
      );
    }
  });
}
