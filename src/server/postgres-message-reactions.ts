// Reacting to a message, as a signed-in page calls it on PostgreSQL (src/core/postgres/message-reactions.ts): registered
// on the chat's pages, so the opening lists it and the app offers it. The params are checked at the door as on SQLite;
// who may do it is decided in the database, from the signed-in person's id alone.
import type { Pool } from "pg";

import { PostgresMessageReactions } from "../core/postgres/message-reactions";
import { Refusal } from "../core/postgres/refusal";
import type { Params } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";

// The params as the method takes them, or the refusal to say why not.
function check(params: unknown): asserts params is Params<"react"> {
  const wrong = paramsError("react", params) ?? limitError("react", params);
  if (wrong !== undefined) {
    throw new Refusal(wrong);
  }
}

export function serveMessageReactions(
  pages: PostgresChatPages,
  pool: Pool
): void {
  const reactions = new PostgresMessageReactions(pool, pages.chat);
  pages.register("react", async ({ person, params, now }) => {
    check(params);
    await reactions.react(person.id, params, now);
  });
}
