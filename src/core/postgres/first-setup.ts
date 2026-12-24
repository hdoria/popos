// A new installation's first setup (src/shared/first-setup.ts), for its owner:
// what is still missing, and what they chose about it, kept with their
// preferences. Making the agent itself is PostgresAgents.create.
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import type { FirstSetup, FirstSetupMark } from "../../shared/first-setup";
import { firstSetupOf } from "../../shared/first-setup";
import { refuse } from "./administration";
import type { Tx } from "./drizzle";
import { drizzleOn } from "./drizzle";
import { activity, agentReplies, agents, people } from "./schema";
import { transaction } from "./transaction";

const isOwner = (id: string) =>
  and(eq(people.id, id), eq(people.role, "owner"), eq(people.active, true));

const oldestAgent = async (db: Tx): Promise<string | undefined> => {
  const [row] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(isNull(agents.archivedAt))
    .orderBy(asc(agents.createdAt), asc(agents.id))
    .limit(1);
  return row?.id;
};

const mark = async (
  db: Tx,
  ownerId: string,
  value: FirstSetupMark
): Promise<boolean> => {
  const marked = await db
    .update(people)
    .set({
      prefs: sql`${people.prefs} || jsonb_build_object('firstSetup', ${value}::text)`,
    })
    .where(isOwner(ownerId))
    .returning({ id: people.id });
  return marked.length > 0;
};

// `connected`: whether an AI is connected now (AiServices.state).
export const firstSetup = async (
  pool: Pool,
  personId: string,
  connected: boolean
): Promise<FirstSetup | null> =>
  await transaction(
    pool,
    async (c) => {
      const db = drizzleOn(c);
      const [owner] = await db
        .select({ prefs: people.prefs })
        .from(people)
        .where(isOwner(personId));
      if (owner === undefined) {
        return null;
      }
      const agentId = await oldestAgent(db);
      const [anyAgent] = await db
        .select({ id: agents.id })
        .from(agents)
        .limit(1);
      const hadAgent = anyAgent !== undefined;
      if (connected && hadAgent) {
        return null;
      }
      const [removed] = await db
        .select({ id: activity.id })
        .from(activity)
        .where(inArray(activity.kind, ["ai.removed", "ai.account_removed"]))
        .limit(1);
      // An AI of the server's own settings leaves only its answers behind.
      const [answered] = await db
        .select({ id: agentReplies.id })
        .from(agentReplies)
        .where(eq(agentReplies.status, "done"))
        .limit(1);
      return firstSetupOf({
        agentId,
        hadAgent,
        hadAi: connected || removed !== undefined || answered !== undefined,
        mark: owner.prefs.firstSetup,
        owner: true,
      });
    },
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
  );

// Puts what is missing off, or takes it up again.
export const putOffFirstSetup = async (
  pool: Pool,
  personId: string,
  later: boolean
): Promise<void> => {
  const marked = await transaction(
    pool,
    async (c) => await mark(drizzleOn(c), personId, later ? "later" : "started")
  );
  if (!marked) {
    refuse("not-allowed");
  }
};

// Inside the transaction that makes the first agent, under the lock that keeps
// names apart: the agent already here, when another tab or device made it first.
// Undefined for whoever is not the owner.
export const beginFirstSetup = async (
  c: PoolClient,
  personId: string
): Promise<{ agentId: string | undefined } | undefined> => {
  const db = drizzleOn(c);
  return (await mark(db, personId, "started"))
    ? { agentId: await oldestAgent(db) }
    : undefined;
};
