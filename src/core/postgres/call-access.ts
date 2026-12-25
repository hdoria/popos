// Who may be in a call (docs/postgres-calls.md): whoever reads its conversation
// and may speak in it, with a device of theirs that is still connected. The same
// to enter, to connect to the room and to stay. In a DM the other side is its
// agent, and only while a message there would call it (docs/adr/0019).
import type { PoolClient } from "pg";

import { seesAgent } from "../../shared/access";
import { AdministrationRefusal } from "../../shared/administration";
import type { AgentRecord } from "../../shared/agents";
import { L } from "../../shared/lang";
import type { Conversation, Person } from "../../shared/types";
import { permissionsIn, permissionsOfEveryone } from "./administration";
import { canInvoke } from "./agent-access";
import { agentsPaused } from "./agent-pause";
import { activeAgent } from "./agents";
import type { Seat } from "./call-store";
import { setAsideError } from "./channel-keeping";
import { readers } from "./chat";
import type { place } from "./chat";
import { deviceIdFromHash } from "./devices";
import { Refusal } from "./refusal";

// The agent of this DM, while this person may talk to it.
export async function agentOnCall(
  c: PoolClient,
  person: Person,
  conversation: Conversation
): Promise<AgentRecord | undefined> {
  if (
    conversation.kind !== "dm" ||
    conversation.archived === true ||
    (await agentsPaused(c)) ||
    !(await canInvoke(c, conversation, person.id))
  ) {
    return undefined;
  }
  const agent = await activeAgent(c, conversation.name);
  return agent !== undefined && seesAgent(person, [], agent.id)
    ? agent
    : undefined;
}

// Of someone who reads the conversation: whether they take part in calls there,
// or why not. Returns the agent the call is with, in its DM. `agents`: whether
// agents have a voice on this server.
export async function mayCall(
  c: PoolClient,
  person: Person,
  conversation: Conversation,
  agents: boolean
): Promise<AgentRecord | undefined> {
  if (conversation.kind === "dm") {
    if (!agents) {
      throw new Refusal(L("core.calls.notHere"));
    }
    const agent = await agentOnCall(c, person, conversation);
    if (agent === undefined) {
      throw new Refusal(L("core.calls.agentAway"));
    }
    return agent;
  }
  if (conversation.archived === true) {
    throw new Refusal(setAsideError());
  }
  const permissions = await permissionsIn(c, person.id);
  if (!permissions.includes("post")) {
    throw new AdministrationRefusal("not-allowed", L("core.calls.notAllowed"));
  }
  return undefined;
}

// Everyone who may be in a call there now, given who is inside.
export async function mayStay(
  c: PoolClient,
  at: Awaited<ReturnType<typeof place>>,
  conversation: Conversation,
  seats: Map<string, Seat>,
  agents: boolean
): Promise<Set<string>> {
  if (conversation.archived === true) {
    return new Set();
  }
  const { rows } = await c.query<{ hash: string }>(
    "SELECT hash FROM person_keys WHERE person_id = ANY($1)",
    [[...seats.keys()]]
  );
  const devices = new Set(rows.map((row) => deviceIdFromHash(row.hash)));
  const connected = readers(at, conversation).filter(({ id }) => {
    const device = seats.get(id)?.device ?? undefined;
    return device === undefined || devices.has(device);
  });
  if (conversation.kind === "dm") {
    // A DM has one person: whose it is.
    const [person] = connected;
    const agent =
      agents && person !== undefined
        ? await agentOnCall(c, person, conversation)
        : undefined;
    return new Set(agent && person ? [person.id] : []);
  }
  const permissions = await permissionsOfEveryone(c);
  return new Set(
    connected
      .map(({ id }) => id)
      .filter((id) => permissions.get(id)?.includes("post") === true)
  );
}
