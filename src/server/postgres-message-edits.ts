// Editing and deleting one's own messages, as a signed-in page calls them on PostgreSQL
// (src/core/postgres/message-edits.ts): registered on the chat's pages, so the opening lists them and the app offers them
// on what the person wrote. The params are checked at the door as on SQLite; who may do it is decided in the database,
// from the signed-in person's id alone.
import type { Pool } from "pg";

import { PostgresMessageEdits } from "../core/postgres/message-edits";
import { Refusal } from "../core/postgres/refusal";
import type { Params } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";

// The params as the method takes them, or the refusal to say why not.
function check<M extends "deleteMessage" | "editMessage">(
  method: M,
  params: unknown
): asserts params is Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params);
  if (wrong !== undefined) {
    throw new Refusal(wrong);
  }
}

export function serveMessageEdits(pages: PostgresChatPages, pool: Pool): void {
  const edits = new PostgresMessageEdits(pool, pages.chat, (ended) => {
    pages.replies.archived(ended);
  });
  pages.register("editMessage", async ({ person, params, now }) => {
    check("editMessage", params);
    await edits.edit(person.id, params, now);
  });
  pages.register("deleteMessage", async ({ person, params, now }) => {
    check("deleteMessage", params);
    await edits.delete(person.id, params, now);
  });
}
