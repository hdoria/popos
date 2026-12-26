// A routine has two people: whoever saved it last wrote what it asks, and it
// runs for whoever clicks Run now (docs/postgres-routines.md). What it looks
// up has to be within reach of both. In a channel every reader has to have
// it, whoever it runs for included. This is the writer's part: they still
// read the conversation, see the agent and could run the routine themselves.
// The recent messages it takes are the ones both read.
// Someone else saving the routine ends its runs (routine-runs.ts), so the writer
// stays the same for as long as one lasts.
import type { PoolClient } from "pg";

import type { Asked } from "./agent-access";
import { ownerIdIn, presentPerson } from "./agents";
import { sees } from "./opening";
import { canManageRoutine } from "./routines";

export async function writerStillRuns(
  c: PoolClient,
  { agent, conversation, person, routine }: Asked
): Promise<boolean> {
  // The same person: `stillAsked` just checked them, in this transaction.
  if (routine === undefined || routine.owner === person.id) {
    return true;
  }
  const writer = await presentPerson(c, routine.owner);
  return (
    writer !== undefined &&
    (await canManageRoutine(c, writer, await ownerIdIn(c), conversation, {
      agentId: agent.id,
      conversationId: conversation.id,
      owner: routine.owner,
      scope: routine.scope === "channel" ? "channel" : "me",
    }))
  );
}

// Which of these messages of the conversation they read too, now. In a closed
// channel, none from before they last came in, unless they kept them when it
// closed. None at all while they don't read the conversation.
export async function writerReads(
  c: PoolClient,
  { conversation, person, routine }: Asked,
  ids: readonly string[]
): Promise<ReadonlySet<string>> {
  // `stillAsked` and the caller answer for whoever it runs for.
  if (
    ids.length === 0 ||
    routine === undefined ||
    routine.owner === person.id
  ) {
    return new Set(ids);
  }
  const writer = await presentPerson(c, routine.owner);
  if (writer === undefined || !sees(writer, conversation, await ownerIdIn(c))) {
    return new Set();
  }
  if (conversation.people === undefined) {
    return new Set(ids);
  }
  const { rows } = await c.query<{ id: string }>(
    `SELECT m.id FROM messages m
       JOIN conversation_people cp ON cp.conversation_id = m.conversation_id AND cp.person_id = $3
      WHERE m.id = ANY($1) AND m.conversation_id = $2 AND (cp.kept_access OR (m.at >= cp.joined_at
        AND CASE WHEN cp.joined_after_seq IS NULL THEN m.at > cp.joined_at ELSE m.seq > cp.joined_after_seq END))`,
    [ids, conversation.id, routine.owner]
  );
  return new Set(rows.map((r) => r.id));
}
