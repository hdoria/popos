// A routine has two people: whoever saved it last wrote what it asks, and it
// runs for whoever clicks Run now (docs/postgres-routines.md). What it looks
// up has to be within reach of both. In a channel every reader has to have
// it, whoever it runs for included. This is the writer's part: they still
// read the conversation, see the agent and could run the routine themselves.
// Whoever saves the routine during a run answers for it from there on.
import type { PoolClient } from "pg";

import type { Asked } from "./agent-access";
import { ownerIdIn, presentPerson } from "./agents";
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
