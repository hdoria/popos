// The browsers agents use, on PostgreSQL (docs/postgres-browser.md): who sets
// them up, who may use each, who has it now, and that whoever loses what using
// it takes loses it right then, however that came about. No browser runs here:
// test/agent-browser-chromium.test.ts has that. Real PostgreSQL in Docker: only
// with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { AGENT_MS, PERSON_MS } from "../src/core/browser-control";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { retireAgent } from "../src/core/postgres/agent-deletion";
import { PostgresBrowserSessions } from "../src/core/postgres/browser-sessions";
import type { BrowserUse } from "../src/core/postgres/browser-sessions";
import { PostgresBrowserSetups } from "../src/core/postgres/browser-setups";
import { reconcile } from "../src/core/postgres/restore";
import { PostgresTeams } from "../src/core/postgres/teams";
import { transaction } from "../src/core/postgres/transaction";
import { BROWSER_LIMITS } from "../src/shared/browser-sessions";
import { L } from "../src/shared/lang";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const NOW = 1_800_000_000_000;
const { owner: OWNER } = FIXTURE;

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "the browsers agents use",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let sql: Pool;
    let pool: Pool;
    let administration: PostgresAdministration;
    let sessions: PostgresBrowserSessions;
    let setups: PostgresBrowserSetups;
    let teams: PostgresTeams;
    let serial = 0;
    const fresh = (kind: string): string => {
      serial += 1;
      return `${kind}-${serial}`;
    };

    const newcomer = async (role = "member"): Promise<string> => {
      const id = fresh("person");
      await sql.query(
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, $1, $2, 1)",
        [id, role]
      );
      return id;
    };
    const newAgent = async (): Promise<string> => {
      const id = fresh("agent");
      await sql.query(
        "INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ($1, $1, $1, 1, 1)",
        [id]
      );
      return id;
    };
    const setUp = async (
      agentId: string,
      persons: string[],
      more: Record<string, unknown> = {}
    ): Promise<string> => {
      const asked = {
        agentId,
        name: fresh("Session"),
        people: persons,
        sites: ["example.com"],
        teams: [],
        ...more,
      };
      const { id } = await setups.save(OWNER, asked, NOW);
      return id;
    };
    // Someone who may use a session of an agent of its own.
    const given = async (): Promise<BrowserUse & { agentId: string }> => {
      const [agentId, personId] = [await newAgent(), await newcomer()];
      return { agentId, id: await setUp(agentId, [personId]), personId };
    };
    const kinds = async (id: string): Promise<string[]> => {
      const { rows } = await sql.query<{ kind: string }>(
        "SELECT kind FROM activity WHERE target = $1 ORDER BY at, kind",
        [id]
      );
      return rows.map(({ kind }) => kind);
    };

    const pause = async (at: number | null): Promise<void> => {
      await sql.query(
        `INSERT INTO agent_pause (paused_at, revision) VALUES ($1, 1)
           ON CONFLICT (singleton) DO UPDATE SET paused_at = $1, revision = agent_pause.revision + 1`,
        [at]
      );
    };

    const GONE = L("core.agentBrowser.gone");
    const BUSY = L("core.agentBrowser.busy");
    const CHANGED = L("core.agentBrowser.changedHands");

    beforeAll(async () => {
      root = path.join(
        mkdtempSync(path.join(tmpdir(), "pg-browser-")),
        "proof"
      );
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      pool = await startInstallation(alpha);
      administration = new PostgresAdministration(pool);
      sessions = new PostgresBrowserSessions(pool);
      setups = new PostgresBrowserSetups(pool);
      teams = new PostgresTeams(pool);
    }, 300_000);

    afterAll(async () => {
      await pool?.end();
      await sql?.end();
      if (root !== "" && existsSync(root)) {
        await cleanProof(root);
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    it("is set up by the owner and administrators, and by no one else", async () => {
      const [agentId, member, admin] = [
        await newAgent(),
        await newcomer(),
        await newcomer("admin"),
      ];
      const asked = {
        agentId,
        name: "Loja",
        people: [member],
        sites: ["https://loja.example/entrar", "LOJA.example"],
        teams: [],
      };
      await expect(refusal(setups.save(member, asked, NOW))).resolves.not.toBe(
        "ok"
      );
      const { id } = await setups.save(admin, asked, NOW);
      const all = await setups.all(OWNER);
      expect(all.find((one) => one.id === id)).toStrictEqual({
        ...asked,
        id,
        sites: ["loja.example"],
      });
      await expect(refusal(setups.all(member))).resolves.not.toBe("ok");
      await expect(refusal(setups.remove(member, id, NOW))).resolves.not.toBe(
        "ok"
      );
      await setups.save(admin, { ...asked, id, name: "Loja 2" }, NOW + 1);
      await setups.remove(admin, id, NOW + 2);
      await expect(kinds(id)).resolves.toStrictEqual([
        "browser.created",
        "browser.changed",
        "browser.removed",
      ]);
    });

    it("refuses a setup that makes no sense", async () => {
      const agentId = await newAgent();
      await setUp(agentId, [], { name: "Banco" });
      const tries: Record<string, unknown>[] = [
        { name: "" },
        { name: "a".repeat(BROWSER_LIMITS.name + 1) },
        { name: "BANCO" },
        { sites: [] },
        { sites: ["localhost"] },
        { sites: "example.com" },
        { people: ["person-nobody"] },
        { people: [7] },
        { teams: ["team-nobody"] },
        { agentId: "agent-nobody" },
        { id: "session-nobody" },
      ];
      const said = await Promise.all(
        tries.map(async (more) => await refusal(setUp(agentId, [], more)))
      );
      expect(said.filter((words) => words === "ok")).toStrictEqual([]);
      const all = await setups.all(OWNER);
      expect(all.filter((one) => one.agentId === agentId)).toHaveLength(1);
    });

    it("is used only by whoever is listed, whatever their role", async () => {
      const { agentId, id, personId } = await given();
      await expect(
        sessions.usable(personId, agentId, NOW)
      ).resolves.toMatchObject([{ hands: "free", id }]);
      for (const other of [OWNER, await newcomer("admin"), await newcomer()]) {
        // oxlint-disable-next-line no-await-in-loop -- one session, in order
        await expect(
          sessions.usable(other, agentId, NOW)
        ).resolves.toStrictEqual([]);
        const use = { id, personId: other };
        // oxlint-disable-next-line no-await-in-loop -- one session, in order
        await expect(refusal(sessions.take(use, NOW))).resolves.toBe(GONE);
        // oxlint-disable-next-line no-await-in-loop -- one session, in order
        await expect(refusal(sessions.begin(use, NOW))).resolves.toBe(GONE);
      }
    });

    it("keeps one agent's sessions apart from another's", async () => {
      const one = await given();
      const other = await newAgent();
      const theirs = await setUp(other, [one.personId]);
      const seen = async (agentId: string): Promise<string[]> => {
        const views = await sessions.usable(one.personId, agentId, NOW);
        return views.map(({ id }) => id);
      };
      await expect(seen(one.agentId)).resolves.toStrictEqual([one.id]);
      await expect(seen(other)).resolves.toStrictEqual([theirs]);
    });

    it("goes from the agent to the person and back", async () => {
      const use = await given();
      const agent = await sessions.begin(use, NOW);
      expect(agent).toStrictEqual({
        hands: "agent",
        sites: ["example.com"],
        turn: 1,
      });
      await expect(sessions.watch(use, NOW)).resolves.toStrictEqual(agent);
      const step = { ...use, by: "agent", turn: 1 } as const;
      await expect(sessions.inTurn(step, NOW)).resolves.toStrictEqual(agent);

      await expect(sessions.take(use, NOW)).resolves.toMatchObject({
        hands: "person",
        turn: 2,
      });
      await expect(refusal(sessions.inTurn(step, NOW))).resolves.toBe(CHANGED);
      await expect(refusal(sessions.begin(use, NOW))).resolves.toBe(
        L("core.agentBrowser.withPerson")
      );
      const key = { ...use, by: "person", turn: 2 } as const;
      await expect(sessions.inTurn(key, NOW)).resolves.toMatchObject({
        turn: 2,
      });

      const late = { ...use, turn: 1 };
      await expect(refusal(sessions.handBack(late, NOW))).resolves.toBe(
        CHANGED
      );
      await expect(
        sessions.handBack({ ...use, turn: 2 }, NOW)
      ).resolves.toMatchObject({
        hands: "agent",
        turn: 3,
      });
      await expect(refusal(sessions.inTurn(key, NOW))).resolves.toBe(CHANGED);
      await expect(kinds(use.id)).resolves.toStrictEqual([
        "browser.created",
        "browser.taken",
      ]);
    });

    it("is one person's at a time, and doesn't say whose", async () => {
      const [agentId, ana, bia] = [
        await newAgent(),
        await newcomer(),
        await newcomer(),
      ];
      const id = await setUp(agentId, [ana, bia]);
      const taken = await Promise.all(
        [ana, bia].map(
          async (personId) =>
            await refusal(sessions.take({ id, personId }, NOW))
        )
      );
      expect(taken.toSorted()).toStrictEqual([BUSY, "ok"].toSorted());
      const [first, second] = taken[0] === "ok" ? [ana, bia] : [bia, ana];
      const theirs = { id, personId: first };
      const others = { id, personId: second };
      const [view] = await sessions.usable(second, agentId, NOW);
      expect(view?.hands).toBe("busy");
      expect(JSON.stringify(view)).not.toContain(first);
      await expect(refusal(sessions.watch(others, NOW))).resolves.toBe(CHANGED);
      await expect(refusal(sessions.begin(others, NOW))).resolves.toBe(BUSY);
      // Leaving is of whoever has it.
      await sessions.leave(others);
      await expect(sessions.watch(theirs, NOW)).resolves.toMatchObject({
        turn: 1,
      });
      await sessions.leave(theirs);
      await expect(refusal(sessions.watch(theirs, NOW))).resolves.toBe(CHANGED);
      await expect(sessions.begin(others, NOW)).resolves.toMatchObject({
        turn: 3,
      });
    });

    it("lasts while the person's page asks for pictures", async () => {
      const use = await given();
      await sessions.take(use, NOW);
      const later = NOW + PERSON_MS - 1;
      await expect(sessions.watch(use, later)).resolves.toMatchObject({
        turn: 1,
      });
      const muchLater = later + PERSON_MS - 1;
      await expect(sessions.watch(use, muchLater)).resolves.toMatchObject({
        turn: 1,
      });
      const end = muchLater + PERSON_MS;
      await expect(refusal(sessions.watch(use, end))).resolves.toBe(CHANGED);
      await expect(sessions.sweep([use.id], end)).resolves.toStrictEqual([
        use.id,
      ]);
    });

    it("watching doesn't keep it for an agent that stopped", async () => {
      const use = await given();
      await sessions.begin(use, NOW);
      const late = NOW + AGENT_MS;
      await expect(sessions.watch(use, late - 1)).resolves.toMatchObject({
        turn: 1,
      });
      await expect(sessions.sweep([use.id], late - 1)).resolves.toStrictEqual(
        []
      );
      await expect(sessions.sweep([use.id], late)).resolves.toStrictEqual([
        use.id,
      ]);
    });

    const LOSSES: [
      string,
      (p: {
        agentId: string;
        id: string;
        personId: string;
      }) => Promise<unknown>,
    ][] = [
      [
        "taken off the list",
        async ({ agentId, id }) => {
          const all = await setups.all(OWNER);
          const was = all.find((one) => one.id === id);
          return await setups.save(OWNER, { ...was, agentId, people: [] }, NOW);
        },
      ],
      [
        "suspended",
        async ({ personId }) =>
          await administration.suspendPerson(OWNER, personId, NOW),
      ],
      [
        "removed",
        async ({ personId }) =>
          await administration.removePerson(OWNER, personId, NOW),
      ],
      [
        "no longer shown the agent",
        async ({ personId }) =>
          await sql.query("UPDATE people SET access = $2 WHERE id = $1", [
            personId,
            { agents: [], channels: [], mode: "picked", sectors: [] },
          ]),
      ],
      [
        "left with an archived agent",
        async ({ agentId }) =>
          await sql.query("UPDATE agents SET archived_at = 2 WHERE id = $1", [
            agentId,
          ]),
      ],
      [
        "left with a session that was removed",
        async ({ id }) => {
          await setups.remove(OWNER, id, NOW);
        },
      ],
    ];

    it.each(LOSSES)("is lost midway by someone %s", async (_, lose) => {
      for (const by of ["agent", "person"] as const) {
        // oxlint-disable no-await-in-loop -- one after the other, by design
        const use = await given();
        const { turn } = await (by === "agent"
          ? sessions.begin(use, NOW)
          : sessions.take(use, NOW));
        await lose(use);
        await expect(refusal(sessions.watch(use, NOW))).resolves.toBe(GONE);
        const asked = { ...use, by, turn };
        await expect(refusal(sessions.inTurn(asked, NOW))).resolves.toBe(GONE);
        await expect(refusal(sessions.take(use, NOW))).resolves.toBe(GONE);
        await expect(sessions.sweep([use.id], NOW)).resolves.toStrictEqual([
          use.id,
        ]);
        // oxlint-enable no-await-in-loop
      }
    });

    it("is used through a team only while in it", async () => {
      const [agentId, personId] = [await newAgent(), await newcomer()];
      const team = fresh("team");
      await sql.query(
        "INSERT INTO teams (id, name, created_at, updated_at) VALUES ($1, $1, 1, 1)",
        [team]
      );
      await sql.query(
        "INSERT INTO team_people (team_id, person_id, added_at) VALUES ($1, $2, 1)",
        [team, personId]
      );
      const id = await setUp(agentId, [], { teams: [team] });
      const use = { id, personId };
      await expect(sessions.take(use, NOW)).resolves.toMatchObject({ turn: 1 });
      await sql.query("DELETE FROM team_people WHERE team_id = $1", [team]);
      await expect(refusal(sessions.watch(use, NOW))).resolves.toBe(GONE);
      await expect(teams.teams(OWNER)).resolves.toBeDefined();
    });

    it("stops with the agents, and the person still has theirs", async () => {
      const use = await given();
      const { turn } = await sessions.begin(use, NOW);
      await pause(NOW);
      const PAUSED = L("core.agentPause.paused");
      const step = { ...use, by: "agent", turn } as const;
      await expect(refusal(sessions.inTurn(step, NOW))).resolves.toBe(PAUSED);
      await expect(refusal(sessions.begin(use, NOW))).resolves.toBe(PAUSED);
      await expect(sessions.take(use, NOW)).resolves.toMatchObject({
        hands: "person",
      });
      await pause(null);
    });

    it("with other sites, ends the browser opened with the old ones", async () => {
      const use = await given();
      await sessions.begin(use, NOW);
      const change = async (more: Record<string, unknown>): Promise<void> => {
        const all = await setups.all(OWNER);
        const was = all.find((one) => one.id === use.id);
        await setups.save(OWNER, { ...was, ...more }, NOW);
      };
      await change({ name: "Another name" });
      await expect(sessions.sweep([use.id], NOW)).resolves.toStrictEqual([]);
      await change({ sites: ["another.example"] });
      await expect(refusal(sessions.watch(use, NOW))).resolves.toBe(CHANGED);
      await expect(sessions.sweep([use.id], NOW)).resolves.toStrictEqual([
        use.id,
      ]);
      await expect(sessions.begin(use, NOW)).resolves.toMatchObject({
        sites: ["another.example"],
      });
    });

    it("goes with its agent, and a list loses who left", async () => {
      const [use, other] = [await given(), await given()];
      await transaction(
        pool,
        async (c) => await retireAgent(c, use.agentId, NOW)
      );
      await administration.removePerson(OWNER, other.personId, NOW);
      const all = await setups.all(OWNER);
      expect(all.find((one) => one.id === use.id)).toBeUndefined();
      expect(all.find((one) => one.id === other.id)?.people).toStrictEqual([]);
    });

    it("is nobody's when a server starts", async () => {
      const use = await given();
      const { turn } = await sessions.take(use, NOW);
      await sessions.start();
      await expect(refusal(sessions.watch(use, NOW))).resolves.toBe(CHANGED);
      await expect(sessions.take(use, NOW)).resolves.toMatchObject({
        turn: turn + 2,
      });
    });

    it("comes back from a copy with nobody to use it", async () => {
      const use = await given();
      await sessions.take(use, NOW);
      await reconcile(sql, revocationsOf(alpha), NOW);
      await expect(refusal(sessions.take(use, NOW))).resolves.toBe(GONE);
      const all = await setups.all(OWNER);
      expect(all.length).toBeGreaterThan(0);
      expect(all.flatMap((one) => [...one.people, ...one.teams])).toStrictEqual(
        []
      );
    });
  }
);
