// Who may be in a call (docs/postgres-calls.md): whoever reads its conversation
// and may speak in it, with a device of theirs that is still connected. The same
// to enter, to connect to the room and to stay.
import type { PoolClient } from "pg";

import { AdministrationRefusal } from "../../shared/administration";
import { L } from "../../shared/lang";
import type { Conversation, Person } from "../../shared/types";
import { permissionsIn, permissionsOfEveryone } from "./administration";
import type { Seat } from "./call-store";
import { setAsideError } from "./channel-keeping";
import { readers } from "./chat";
import type { place } from "./chat";
import { deviceIdFromHash } from "./devices";
import { Refusal } from "./refusal";

// Of someone who reads the conversation: whether they take part in calls there,
// or why not.
export async function mayCall(
  c: PoolClient,
  person: Person,
  conversation: Conversation
): Promise<void> {
  if (conversation.kind === "dm") {
    throw new Refusal(L("core.calls.notHere"));
  }
  if (conversation.archived === true) {
    throw new Refusal(setAsideError());
  }
  const permissions = await permissionsIn(c, person.id);
  if (!permissions.includes("post")) {
    throw new AdministrationRefusal("not-allowed", L("core.calls.notAllowed"));
  }
}

// Everyone who may be in a call there now, given who is inside.
export async function mayStay(
  c: PoolClient,
  at: Awaited<ReturnType<typeof place>>,
  conversation: Conversation,
  seats: Map<string, Seat>
): Promise<Set<string>> {
  if (conversation.kind === "dm" || conversation.archived === true) {
    return new Set();
  }
  const permissions = await permissionsOfEveryone(c);
  const { rows } = await c.query<{ hash: string }>(
    "SELECT hash FROM person_keys WHERE person_id = ANY($1)",
    [[...seats.keys()]]
  );
  const devices = new Set(rows.map((row) => deviceIdFromHash(row.hash)));
  return new Set(
    readers(at, conversation)
      .map((person) => person.id)
      .filter((id) => {
        const device = seats.get(id)?.device ?? undefined;
        return (
          permissions.get(id)?.includes("post") === true &&
          (device === undefined || devices.has(device))
        );
      })
  );
}
