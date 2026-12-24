// What receives someone who came in with an invite (src/shared/arrival.ts):
// who invited them, and which agents answer them. An agent they see may answer
// through a subscription that is only someone else's, so each choice of AI is
// asked for this person, as a message of theirs would be.
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import { seesAgent } from "../../shared/access";
import { missingFor } from "../../shared/agents";
import type { Arrival } from "../../shared/arrival";
import { guestOf } from "../../shared/arrival";
import type { Person } from "../../shared/types";
import { permissionsIn } from "./administration";
import { releasedAgents } from "./agent-rows";
import { presentPerson } from "./agents";
import type { AiServices } from "./ai-services";
import type { Tx } from "./drizzle";
import { drizzleOn } from "./drizzle";
import { messages, people } from "./schema";
import { transaction } from "./transaction";

const answering = async (
  c: PoolClient,
  db: Tx,
  person: Person,
  services: AiServices
): Promise<string[]> => {
  if (missingFor("dm", await permissionsIn(c, person.id)).length > 0) {
    return [];
  }
  // Most agents share one choice.
  const answers = new Map<string, boolean>();
  const ids: string[] = [];
  for (const agent of await releasedAgents(c)) {
    if (seesAgent(person, [], agent.id)) {
      const choice = agent.ai ?? null;
      const key = JSON.stringify(choice);
      let answer = answers.get(key);
      if (answer === undefined) {
        // oxlint-disable-next-line no-await-in-loop -- one connection, one question at a time
        const service = await services.resolve(db, choice, [person.id]);
        answer = typeof service !== "string";
        answers.set(key, answer);
      }
      if (answer) {
        ids.push(agent.id);
      }
    }
  }
  return ids;
};

// They closed the card, or wrote: it doesn't open again, on any device.
export const endArrival = async (
  pool: Pool,
  personId: string
): Promise<void> => {
  await transaction(pool, async (c) => {
    await drizzleOn(c)
      .update(people)
      .set({
        prefs: sql`jsonb_set(${people.prefs}, '{onboarding,guest,landed}', 'true')`,
      })
      .where(
        and(
          eq(people.id, personId),
          eq(people.active, true),
          ne(people.role, "owner"),
          isNotNull(sql`${people.prefs} #> '{onboarding,guest}'`)
        )
      );
  });
};

export const arrival = async (
  pool: Pool,
  personId: string,
  services: AiServices
): Promise<Arrival | null> => {
  const received = await transaction(
    pool,
    async (c) => {
      const db = drizzleOn(c);
      const person = await presentPerson(c, personId);
      if (person === undefined || person.role === "owner") {
        return null;
      }
      const [row] = await db
        .select({ prefs: people.prefs })
        .from(people)
        .where(eq(people.id, personId));
      const guest = guestOf(row?.prefs);
      if (guest === null) {
        return null;
      }
      const [wrote] = await db
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.authorKind, "person"),
            eq(messages.authorId, personId)
          )
        )
        .limit(1);
      if (wrote !== undefined) {
        return "wrote";
      }
      const by = await presentPerson(c, guest.byId);
      const agentIds = await answering(c, db, person, services);
      return { agentIds, ...(by === undefined ? {} : { byId: by.id }) };
    },
    "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"
  );
  // Kept, as what they wrote may be deleted with its conversation.
  if (received === "wrote") {
    await endArrival(pool, personId);
    return null;
  }
  return received;
};
