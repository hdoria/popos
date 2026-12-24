// The teams an invite puts whoever accepts it in, in the caller's transaction and
// under its administration lock (docs/postgres-teams.md). Who may put someone in a
// team is decided when the invite is made and again when it is accepted, by the
// rules of src/shared/teams.ts.
import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

import type { Holder, RefusalCode } from "../../shared/administration";
import { MAX_TEAMS, teamPersonRefusal, teamRight } from "../../shared/teams";
import type { TeamRight } from "../../shared/teams";

// Of these teams, those still here, each with what this person may do there.
async function rightsIn(
  c: PoolClient,
  actor: Holder,
  teamIds: readonly string[]
): Promise<Map<string, TeamRight | undefined>> {
  const { rows } = await c.query<{ id: string; manager: boolean }>(
    `SELECT t.id, coalesce(p.manager, false) AS manager
       FROM teams t LEFT JOIN team_people p ON p.team_id = t.id AND p.person_id = $2
      WHERE t.id = ANY($1) ORDER BY t.id`,
    [teamIds, actor.id]
  );
  return new Map(rows.map((r) => [r.id, teamRight(actor, r.manager)]));
}

const isRef = (id: unknown): id is string =>
  typeof id === "string" && id.length <= 200 && !id.includes("\0");
const mayAdd = (right: TeamRight | undefined): boolean =>
  right === "edit" || right === "people";

// The teams asked for in a new invite, or why it can't carry them. An invite for an
// admin carries none: they see everything, and are in no team by invite.
export async function teamsAsked(
  c: PoolClient,
  actor: Holder,
  role: "admin" | "member",
  asked: unknown
): Promise<string[] | RefusalCode> {
  if (asked === undefined || asked === null) {
    return [];
  }
  if (
    !Array.isArray(asked) ||
    asked.length > MAX_TEAMS ||
    !asked.every(isRef) ||
    new Set(asked).size !== asked.length ||
    (role !== "member" && asked.length > 0)
  ) {
    return "invalid";
  }
  const rights = await rightsIn(c, actor, asked);
  if (asked.every((id) => mayAdd(rights.get(id)))) {
    return asked;
  }
  // To a manager, a team that is gone and one they don't manage look the same.
  return actor.role === "member" ? "not-allowed" : "not-found";
}

export async function teamsOfInvite(
  c: PoolClient,
  invite: string
): Promise<string[]> {
  const { rows } = await c.query<{ team_id: string }>(
    "SELECT team_id FROM invite_teams WHERE invite = $1 ORDER BY team_id",
    [invite]
  );
  return rows.map((r) => r.team_id);
}

// The pending invites with teams, each with their names, or none for someone who may
// not add people to all of them: they learn no name, and may not renew it.
export async function teamsOnInvites(
  c: PoolClient,
  actor: Holder
): Promise<Map<string, string[] | undefined>> {
  const { rows } = await c.query<{
    invite: string;
    managed: boolean;
    names: string[];
  }>(
    `SELECT i.invite, array_agg(t.name ORDER BY lower(t.name)) AS names, bool_and(coalesce(p.manager, false)) AS managed
       FROM invite_teams i JOIN invites n ON n.hash = i.invite JOIN teams t ON t.id = i.team_id
       LEFT JOIN team_people p ON p.team_id = t.id AND p.person_id = $1
      WHERE n.used_at IS NULL AND n.revoked_at IS NULL GROUP BY i.invite`,
    [actor.id]
  );
  return new Map(
    rows.map((r) => [
      r.invite,
      mayAdd(teamRight(actor, r.managed)) ? r.names : undefined,
    ])
  );
}

export async function keepTeams(
  c: PoolClient,
  invite: string,
  teamIds: readonly string[]
): Promise<void> {
  if (teamIds.length > 0) {
    await c.query(
      "INSERT INTO invite_teams (invite, team_id) SELECT $1, unnest($2::text[])",
      [invite, teamIds]
    );
  }
}

// Puts whoever just came in in the invite's teams, by whoever made it. One deleted
// since, or where they may no longer put this person, is left out: neither keeps the
// person out.
export async function joinTeams(
  c: PoolClient,
  teamIds: readonly string[],
  p: { by: Holder; now: number; person: Holder }
): Promise<void> {
  const { by, now, person } = p;
  const rights = await rightsIn(c, by, teamIds);
  const joined = [...rights]
    .filter(
      ([, right]) =>
        teamPersonRefusal(by, right, { ...person, managing: false }, "add") ===
        undefined
    )
    .map(([id]) => id);
  if (joined.length === 0) {
    return;
  }
  await c.query(
    "INSERT INTO team_people (team_id, person_id, added_by, added_at) SELECT unnest($1::text[]), $2, $3, $4",
    [joined, person.id, by.id, now]
  );
  // As PostgresTeams.setPeople records it.
  await c.query(
    `INSERT INTO activity (id, at, person_id, kind, target, detail)
     SELECT a.id, $3, $4, 'team.people', a.team, $5 FROM unnest($1::text[], $2::text[]) AS a (id, team)`,
    [
      joined.map(() => randomUUID()),
      joined,
      now,
      by.id,
      JSON.stringify({ added: [person.id], removed: [] }),
    ]
  );
}
