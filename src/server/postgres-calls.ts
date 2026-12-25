// Calls, as a signed-in page asks for them on PostgreSQL
// (src/core/postgres/calls.ts). Registered only on a server with somewhere for
// the media to go, so a page offers them nowhere else. Who may do it is decided
// in the database, from the signed-in person's id alone.
import type { Pool } from "pg";

import type { Caller } from "../core/postgres/call-store";
import { PostgresCalls } from "../core/postgres/calls";
import type { CallRooms } from "../core/postgres/calls";
import { Refusal } from "../core/postgres/refusal";
import type { Params } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages, PostgresMethod } from "./postgres-chat";

type CallMethod = "declineCall" | "joinCall" | "leaveCall" | "startCall";

// The params as the method takes them, or the refusal to say why not.
function check<M extends CallMethod>(
  method: M,
  params: unknown
): asserts params is Params<M> {
  const wrong = paramsError(method, params) ?? limitError(method, params);
  if (wrong !== undefined) {
    throw new Refusal(wrong);
  }
}

const callerOf = ({
  device,
  person,
}: Parameters<PostgresMethod>[0]): Caller => ({
  personId: person.id,
  ...(device === undefined ? {} : { device }),
});

export function serveCalls(
  pages: PostgresChatPages,
  pool: Pool,
  rooms: CallRooms,
  options: ConstructorParameters<typeof PostgresCalls>[3] = {}
): PostgresCalls {
  const calls = new PostgresCalls(pool, pages.chat, rooms, options);
  pages.onAccess(() => {
    calls.accessChanged();
  });
  pages.register("startCall", async (asked) => {
    const { params } = asked;
    check("startCall", params);
    return await calls.startCall(callerOf(asked), params.conversationId);
  });
  pages.register("joinCall", async (asked) => {
    const { params } = asked;
    check("joinCall", params);
    return await calls.joinCall(callerOf(asked), params.callId);
  });
  pages.register("leaveCall", async ({ params, person }) => {
    check("leaveCall", params);
    await calls.leaveCall(person.id, params);
  });
  pages.register("declineCall", async ({ params, person }) => {
    check("declineCall", params);
    await calls.declineCall(person.id, params.callId);
  });
  return calls;
}
