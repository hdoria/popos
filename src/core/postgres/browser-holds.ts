// Who may use an agent's browser now, and taking it back from whoever has it
// (browser-sessions.ts) in the transaction that ends what they had it by: a
// pause of the agents, a suspended or removed person, a restored copy, any
// change of who may do what. The turn goes up, so having it all again later
// doesn't bring back what was asked before. Whoever takes back holds the
// administration lock alone.
import { asc, eq, isNotNull } from "drizzle-orm";
import type { PoolClient } from "pg";

import { seesAgent } from "../../shared/access";
import type { Permission } from "../../shared/administration";
import { missingFor } from "../../shared/agents";
import type { BrowserHands } from "../../shared/browser-sessions";
import type { Person } from "../../shared/types";
import { freed } from "../browser-control";
import type { Control } from "../browser-control";
import { drizzleOn } from "./drizzle";
import type { Tx } from "./drizzle";
import {
  browserSessionPeople,
  browserSessions,
  browserSessionTeams,
  teamPeople,
} from "./schema";

export type BrowserRow = typeof browserSessions.$inferSelect;

// `permissionsIn` of administration.ts, which takes browsers back itself: given
// by whoever asks, so that neither file needs the other to load.
export type PermissionsIn = (
  c: PoolClient,
  personId: string
) => Promise<Permission[]>;

export const controlOf = ({
  heldBy,
  personId,
  turn,
  until,
}: BrowserRow): Control =>
  heldBy === null || personId === null || until === null
    ? { turn }
    : { hold: { by: heldBy, personId, until }, turn };

export async function putControl(
  db: Tx,
  id: string,
  { hold, turn }: Control
): Promise<void> {
  await db
    .update(browserSessions)
    .set({
      heldBy: hold?.by ?? null,
      personId: hold?.personId ?? null,
      turn,
      until: hold?.until ?? null,
    })
    .where(eq(browserSessions.id, id));
}

// Whoever may call this agent now, in their own conversation with it.
export async function callsAgent(
  c: PoolClient,
  { agentId, personId }: { agentId: string; personId: string },
  permissionsIn: PermissionsIn
): Promise<boolean> {
  if (agentId.includes("\0")) {
    return false;
  }
  const { rows } = await c.query<Pick<Person, "access" | "role">>(
    `SELECT p.role, effective_access(p.id, p.access) AS access
      FROM people p, agents a
      WHERE p.id = $1 AND p.active AND a.id = $2 AND a.archived_at IS NULL`,
    [personId, agentId]
  );
  const [person] = rows;
  return (
    person !== undefined &&
    seesAgent(person, [], agentId) &&
    missingFor("dm", await permissionsIn(c, personId)).length === 0
  );
}

// The sessions listed for someone, or for a team they are in.
export async function listedFor(
  db: Tx,
  personId: string
): Promise<Set<string>> {
  const rows = await db
    .select({ id: browserSessionPeople.sessionId })
    .from(browserSessionPeople)
    .where(eq(browserSessionPeople.personId, personId))
    .union(
      db
        .select({ id: browserSessionTeams.sessionId })
        .from(browserSessionTeams)
        .innerJoin(
          teamPeople,
          eq(teamPeople.teamId, browserSessionTeams.teamId)
        )
        .where(eq(teamPeople.personId, personId))
    );
  return new Set(rows.map(({ id }) => id));
}

export async function mayUse(
  c: PoolClient,
  { agentId, id, personId }: { agentId: string; id: string; personId: string },
  permissionsIn: PermissionsIn
): Promise<boolean> {
  const listed = await listedFor(drizzleOn(c), personId);
  return (
    listed.has(id) &&
    (await callsAgent(c, { agentId, personId }, permissionsIn))
  );
}

// Everyone's, or only what matches.
export async function freeHolds(
  c: PoolClient,
  { by, personId }: { by?: BrowserHands; personId?: string } = {}
): Promise<void> {
  await c.query(
    `UPDATE browser_sessions
      SET held_by = NULL, person_id = NULL, until = NULL, turn = turn + 1
      WHERE held_by IS NOT NULL
        AND ($1::text IS NULL OR held_by = $1)
        AND ($2::text IS NULL OR person_id = $2)`,
    [by ?? null, personId ?? null]
  );
}

// Of whoever may no longer use theirs, whatever they lost.
export async function freeLost(
  c: PoolClient,
  permissionsIn: PermissionsIn
): Promise<void> {
  const db = drizzleOn(c);
  const held = await db
    .select()
    .from(browserSessions)
    .where(isNotNull(browserSessions.heldBy))
    .orderBy(asc(browserSessions.id))
    .for("update");
  for (const { personId, ...row } of held) {
    const stays =
      personId !== null &&
      // oxlint-disable-next-line no-await-in-loop -- one connection
      (await mayUse(c, { ...row, personId }, permissionsIn));
    if (!stays) {
      // oxlint-disable-next-line no-await-in-loop -- one connection
      await putControl(db, row.id, freed({ turn: row.turn }));
    }
  }
}
