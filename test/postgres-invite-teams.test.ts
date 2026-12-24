// The teams an invite puts whoever accepts it in, on PostgreSQL
// (docs/postgres-teams.md): who may pick them, what happens to them until the invite
// is used, and what the person sees once in. Runs only with POSTGRES_PROOF=1.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import type { InviteRow } from "../src/core/postgres/invite-rows";
import { teamsAsked } from "../src/core/postgres/invite-teams";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresTeams } from "../src/core/postgres/teams";
import { AdministrationRefusal } from "../src/shared/administration";
import type { Permission } from "../src/shared/administration";
import type { Person, PersonAccess } from "../src/shared/types";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  startInstallation,
} from "./helpers/postgres-proof";

const { owner } = FIXTURE;
const NOTHING: PersonAccess = {
  agents: [],
  channels: [],
  mode: "picked",
  sectors: [],
};
const refused = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
    return "done";
  } catch (error) {
    if (error instanceof AdministrationRefusal) {
      return error.code;
    }
    throw error;
  }
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "teams on an invite",
  () => {
    let pool: Pool;
    // The migration credentials, for looking from outside the application.
    let sql: Pool;
    let admin: PostgresAdministration;
    let people: PostgresPeople;
    let teams: PostgresTeams;

    let root = "";

    beforeAll(async () => {
      root = path.join(
        mkdtempSync(path.join(tmpdir(), "pg-invite-teams-")),
        "proof"
      );
      mkdirSync(root);
      await prepareProof(root);
      const [alpha] = loadProof(root);
      if (!alpha) {
        throw new Error("no installation");
      }
      pool = await startInstallation(alpha);
      sql = new Pool(connection(alpha, "admin"));
      admin = new PostgresAdministration(pool);
      people = new PostgresPeople(pool);
      teams = new PostgresTeams(pool);
    }, 300_000);

    afterAll(async () => {
      await Promise.all([pool?.end(), sql?.end()]);
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    let n = 0;
    const named = (name: string): string => {
      n += 1;
      return `${name} ${String(n)}`;
    };
    const joined = async (code: string): Promise<Person> => {
      const out = await people.join(code, named("Colega"));
      if ("error" in out) {
        throw new Error(out.error);
      }
      return out.person;
    };
    const member = async (): Promise<string> => {
      const { code } = await admin.createInvite(owner, { role: "member" });
      const { id } = await joined(code);
      return id;
    };
    const team = async (channels: string[] = []): Promise<string> => {
      const made = await teams.createTeam(owner, { name: named("Equipe") });
      await teams.setGrants(owner, made.team.id, {
        agents: { add: [], remove: [] },
        channels: { add: channels, remove: [] },
      });
      return made.team.id;
    };
    const allow = async (id: string, permissions: Permission[]) => {
      const { role } = await admin.createRole(owner, {
        name: named("Papel"),
        permissions,
      });
      await admin.changePersonRoles(owner, id, { add: [role.id], remove: [] });
    };
    // Someone who may invite, and manages this team.
    const manager = async (teamId: string): Promise<string> => {
      const id = await member();
      await allow(id, ["invite_members"]);
      await teams.setManagers(owner, teamId, { add: [id], remove: [] });
      return id;
    };
    const inside = async (personId: string): Promise<string[]> => {
      const { rows } = await sql.query<{ team_id: string }>(
        "SELECT team_id FROM team_people WHERE person_id = $1 ORDER BY team_id",
        [personId]
      );
      return rows.map((r) => r.team_id);
    };
    // Accepts the invite: the teams the person comes into.
    const teamsBy = async (code: string): Promise<string[]> => {
      const { id } = await joined(code);
      return await inside(id);
    };
    const carried = async (invite: string): Promise<string[]> => {
      const { rows } = await sql.query<{ team_id: string }>(
        "SELECT team_id FROM invite_teams WHERE invite = $1 ORDER BY team_id",
        [invite]
      );
      return rows.map((r) => r.team_id);
    };
    // By name, as a list of invites has them.
    const namesOf = async (ids: string[]): Promise<string[]> => {
      const { rows } = await sql.query<{ name: string }>(
        "SELECT name FROM teams WHERE id = ANY($1) ORDER BY array_position($1, id)",
        [ids]
      );
      return rows.map((r) => r.name);
    };
    const channel = async (): Promise<string> => {
      const id = randomUUID();
      await sql.query(
        "INSERT INTO conversations (id, kind, name, created_at) VALUES ($1, 'channel', $2, 1)",
        [id, `canal-${id}`]
      );
      return id;
    };

    const invite = async (
      asked: string[],
      role: "admin" | "member" = "member"
    ): Promise<string> =>
      await refused(admin.createInvite(owner, { role, teams: asked }));

    it("puts whoever accepts in the teams picked, and shows where what they see comes from", async () => {
      const room = await channel();
      const [sales, stock] = [await team([room]), await team()];
      const { code } = await admin.createInvite(owner, {
        access: NOTHING,
        role: "member",
        teams: [sales, stock],
      });
      const person = await joined(code);

      // What they see is already in the answer that lets them in.
      expect(person.access).toMatchObject({ channels: [room], mode: "picked" });
      await expect(inside(person.id)).resolves.toStrictEqual(
        [sales, stock].toSorted()
      );
      const seen = await teams.effectiveAccess(owner, person.id);
      expect(seen.channels.find((c) => c.id === room)?.origins).toMatchObject([
        { from: "team", id: sales },
      ]);
      // None manages it, and the history says who put them there.
      const { rows } = await sql.query(
        `SELECT p.manager, p.added_by, a.person_id AS by, a.detail::jsonb AS detail
           FROM team_people p JOIN activity a ON a.target = p.team_id AND a.kind = 'team.people'
          WHERE p.person_id = $1 AND p.team_id = $2`,
        [person.id, sales]
      );
      expect(rows).toStrictEqual([
        {
          added_by: owner,
          by: owner,
          detail: { added: [person.id], removed: [] },
          manager: false,
        },
      ]);
      await expect(teams.teams(person.id)).resolves.toStrictEqual([]);
    });

    it("lets the person in without a team deleted meanwhile", async () => {
      const [kept, gone] = [await team(), await team()];
      const { code } = await admin.createInvite(owner, {
        role: "member",
        teams: [kept, gone],
      });
      const alone = await admin.createInvite(owner, {
        role: "member",
        teams: [gone],
      });
      await teams.deleteTeam(owner, gone);

      await expect(teamsBy(code)).resolves.toStrictEqual([kept]);
      await expect(teamsBy(alone.code)).resolves.toStrictEqual([]);
    });

    it("offers a manager only the teams they manage", async () => {
      const [mine, other] = [await team(), await team()];
      const by = await manager(mine);
      const byManager = async (asked: string[]): Promise<string> =>
        await refused(admin.createInvite(by, { role: "member", teams: asked }));

      // One that isn't theirs and one that isn't there look the same.
      await expect(byManager([mine, other])).resolves.toBe("not-allowed");
      await expect(byManager([randomUUID()])).resolves.toBe("not-allowed");
      const { code } = await admin.createInvite(by, {
        role: "member",
        teams: [mine],
      });
      await expect(teamsBy(code)).resolves.toStrictEqual([mine]);
      // Inviting alone puts no one in a team.
      const inviter = await member();
      await allow(inviter, ["invite_members"]);
      await expect(
        refused(admin.createInvite(inviter, { role: "member", teams: [mine] }))
      ).resolves.toBe("not-allowed");
    });

    it("refuses a list that makes no sense, and writes no invite", async () => {
      const real = await team();
      const before = await sql.query("SELECT hash FROM invites");
      await expect(invite([real, real])).resolves.toBe("invalid");
      await expect(invite([`${real}\0`])).resolves.toBe("invalid");
      await expect(
        invite(Array.from({ length: 101 }, () => randomUUID()))
      ).resolves.toBe("invalid");
      await expect(invite([real], "admin")).resolves.toBe("invalid");
      await expect(invite([real, randomUUID()])).resolves.toBe("not-found");
      const after = await sql.query("SELECT hash FROM invites");
      expect(after.rowCount).toBe(before.rowCount);
      await expect(invite([], "admin")).resolves.toBe("done");

      const c = await pool.connect();
      try {
        const actor = { id: owner, permissions: [], role: "owner" } as const;
        await expect(teamsAsked(c, actor, "member", real)).resolves.toBe(
          "invalid"
        );
        await expect(teamsAsked(c, actor, "member", [7])).resolves.toBe(
          "invalid"
        );
        // Left out, as the request's shape lets it be.
        await expect(
          teamsAsked(c, actor, "admin", null)
        ).resolves.toStrictEqual([]);
      } finally {
        c.release();
      }
    });

    it("leaves out a team its maker manages no more when the invite is used", async () => {
      const [kept, lost] = [await team(), await team()];
      const by = await manager(kept);
      await teams.setManagers(owner, lost, { add: [by], remove: [] });
      const { code } = await admin.createInvite(by, {
        role: "member",
        teams: [kept, lost],
      });
      await teams.setManagers(owner, lost, { add: [], remove: [by] });
      // Whoever manages members still reads that team, and adds no one to it.
      await allow(by, ["manage_members"]);

      const person = await joined(code);
      await expect(inside(person.id)).resolves.toStrictEqual([kept]);
    });

    it("renews an invite with its teams, by whoever may put someone in all of them", async () => {
      const [mine, other] = [await team(), await team()];
      const by = await manager(mine);
      const both = await admin.createInvite(owner, {
        role: "member",
        teams: [mine, other],
      });
      const one = await admin.createInvite(owner, {
        role: "member",
        teams: [mine],
      });

      // Whoever may not renew it learns no team's name.
      const names = async (reader: string, id: string) => {
        const listed = await admin.invites(reader);
        const found = listed.find((i) => i.id === id);
        return { canRenew: found?.canRenew, teams: found?.teams };
      };
      const [first, second] = await namesOf([mine, other]);
      await expect(names(by, both.id)).resolves.toStrictEqual({
        canRenew: false,
        teams: undefined,
      });
      await expect(names(by, one.id)).resolves.toStrictEqual({
        canRenew: undefined,
        teams: [first],
      });
      await expect(names(owner, both.id)).resolves.toStrictEqual({
        canRenew: undefined,
        teams: [first, second],
      });
      await expect(refused(admin.renewInvite(by, both.id))).resolves.toBe(
        "not-allowed"
      );
      // Refused, the old code still works.
      await expect(people.inviteOpen(both.code)).resolves.toBeTruthy();

      const again = await admin.renewInvite(by, one.id);
      await expect(carried(again.id)).resolves.toStrictEqual([mine]);
      const person = await joined(again.code);
      await expect(inside(person.id)).resolves.toStrictEqual([mine]);
      const byOwner = await admin.renewInvite(owner, both.id);
      await expect(carried(byOwner.id)).resolves.toStrictEqual(
        [mine, other].toSorted()
      );
      // The history keeps what each asked for, even of a team left out later.
      const { rows } = await sql.query(
        "SELECT detail::jsonb->'teams' AS teams FROM activity WHERE target = ANY($1) AND kind LIKE 'invite.%' ORDER BY at, kind",
        [[one.id, again.id]]
      );
      expect(rows).toStrictEqual([{ teams: [mine] }, { teams: [mine] }]);
    });

    it("writes the person and their teams together, or neither", async () => {
      const sales = await team();
      const { code } = await admin.createInvite(owner, {
        role: "member",
        teams: [sales],
      });
      const name = named("Colega");
      await sql.query(
        "ALTER TABLE team_people ADD CONSTRAINT no_more CHECK (team_id <> '' AND added_at < 0) NOT VALID"
      );
      try {
        await expect(people.join(code, name)).rejects.toThrow(/no_more/u);
      } finally {
        await sql.query("ALTER TABLE team_people DROP CONSTRAINT no_more");
      }
      const { rowCount } = await sql.query(
        "SELECT 1 FROM people WHERE name = $1",
        [name]
      );
      expect(rowCount).toBe(0);
      const person = await people.join(code, name);
      expect(person).not.toHaveProperty("error");
    });

    it("puts whoever comes in by email in the same teams", async () => {
      const sales = await team();
      const email = "nova.pessoa@exemplo.com";
      const made = await admin.createInvite(owner, {
        email,
        role: "member",
        teams: [sales],
      });
      const out = await people.accept(
        async (c) => {
          const { rows } = await c.query<InviteRow>(
            "SELECT *, access IS NOT NULL AS scoped FROM invites WHERE hash = $1",
            [made.id]
          );
          return rows[0] ? { email, invite: rows[0] } : null;
        },
        named("Colega"),
        Date.now(),
        { label: "teste" }
      );
      if ("error" in out) {
        throw new Error(out.error);
      }
      await expect(inside(out.person.id)).resolves.toStrictEqual([sales]);
    });

    it("says nothing of its teams on the invite's page", async () => {
      const sales = await team();
      const { code } = await admin.createInvite(owner, {
        role: "member",
        teams: [sales],
      });
      const info = await people.inviteInfo(code);
      expect(info.role).toBe("member");
      expect(JSON.stringify(info)).not.toContain(sales);
      expect(JSON.stringify(info)).not.toContain("Equipe");
    });
  }
);
