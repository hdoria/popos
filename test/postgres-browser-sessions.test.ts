// The browsers agents use, on PostgreSQL (docs/postgres-browser.md): who sets
// them up, who may use each, who has it now, and that whoever loses what using
// it takes loses it right then, however that came about. No browser runs here:
// test/agent-browser-chromium.test.ts has that. Real PostgreSQL in Docker: only
// with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { AGENT_MS, PERSON_MS } from "../src/core/browser-control";
import {
  lockAdministration,
  PostgresAdministration,
} from "../src/core/postgres/administration";
import { retireAgent } from "../src/core/postgres/agent-deletion";
import { setPaused } from "../src/core/postgres/agent-pause";
import { PostgresAgents } from "../src/core/postgres/agents";
import { BROWSERS_FREED } from "../src/core/postgres/browser-holds";
import { PostgresBrowserSessions } from "../src/core/postgres/browser-sessions";
import type { BrowserUse } from "../src/core/postgres/browser-sessions";
import { PostgresBrowserSetups } from "../src/core/postgres/browser-setups";
import { PostgresChat } from "../src/core/postgres/chat";
import { reconcile } from "../src/core/postgres/restore";
import { PostgresTeams } from "../src/core/postgres/teams";
import { transaction } from "../src/core/postgres/transaction";
import { EVERYTHING } from "../src/shared/access";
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
    let agents: PostgresAgents;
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
    const newTeam = async (personId: string): Promise<string> => {
      const id = fresh("team");
      await sql.query(
        "INSERT INTO teams (id, name, created_at, updated_at) VALUES ($1, $1, 1, 1)",
        [id]
      );
      await sql.query(
        "INSERT INTO team_people (team_id, person_id, added_at) VALUES ($1, $2, 1)",
        [id, personId]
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

    // What the history says of each change of who may use it: whoever made it let
    // themselves in, or out, or changed the others.
    const selves = async (id: string): Promise<string[]> => {
      const { rows } = await sql.query<{ self: string | null }>(
        "SELECT detail::jsonb->>'self' AS self FROM activity WHERE target = $1 AND kind = 'browser.access'",
        [id]
      );
      return rows.map(({ self }) => self ?? "others").toSorted();
    };

    const pause = async (paused: boolean): Promise<void> => {
      await transaction(pool, async (c) => {
        await lockAdministration(c);
        await setPaused(c, paused, NOW);
      });
    };
    // Until that many queries wait for a lock someone else holds.
    const waiting = async (count: number): Promise<void> => {
      await vi.waitFor(
        async () => {
          const { rows } = await sql.query(
            "SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'"
          );
          expect(rows).toHaveLength(count);
        },
        { interval: 20, timeout: 5000 }
      );
    };
    // Whether its browser, open now, is to be ended.
    const ends = async ({ id }: BrowserUse, now: number): Promise<boolean> => {
      const ended = await sessions.sweep([id], now);
      return ended.length > 0;
    };
    const resave = async (
      { id }: BrowserUse,
      more: Record<string, unknown>
    ): Promise<void> => {
      const all = await setups.all(OWNER);
      const was = all.find((one) => one.id === id);
      await setups.save(OWNER, { ...was, ...more }, NOW);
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
      agents = new PostgresAgents(
        pool,
        new PostgresChat(pool, { revocations: revocationsOf(alpha) })
      );
      sessions = new PostgresBrowserSessions(pool);
      setups = new PostgresBrowserSetups(pool);
      teams = new PostgresTeams(pool);
    }, 300_000);

    // What takes browsers back goes by the server's own clock.
    beforeEach(() => {
      vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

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
      const [agentId, removed] = [await newAgent(), await newcomer()];
      await setUp(agentId, [], { name: "Banco" });
      await administration.removePerson(OWNER, removed, NOW);
      const tries: Record<string, unknown>[] = [
        { name: "" },
        { name: "a".repeat(BROWSER_LIMITS.name + 1) },
        { name: "BANCO" },
        { sites: [] },
        { sites: ["localhost"] },
        { sites: "example.com" },
        { people: ["person-nobody"] },
        { people: [removed] },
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
      // Leaving is of whoever has it, in that turn.
      const asPerson = { by: "person", turn: 1 } as const;
      await sessions.leave({ ...others, ...asPerson }, NOW);
      await sessions.leave({ ...theirs, by: "agent", turn: 1 }, NOW);
      await sessions.leave({ ...theirs, by: "person", turn: 0 }, NOW);
      await expect(sessions.watch(theirs, NOW)).resolves.toMatchObject({
        turn: 1,
      });
      await sessions.leave({ ...theirs, ...asPerson }, NOW);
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
      await expect(ends(use, end)).resolves.toBeTruthy();
    });

    it("watching doesn't keep it for an agent that stopped", async () => {
      const use = await given();
      await sessions.begin(use, NOW);
      const late = NOW + AGENT_MS;
      await expect(sessions.watch(use, late - 1)).resolves.toMatchObject({
        turn: 1,
      });
      await expect(ends(use, late - 1)).resolves.toBeFalsy();
      await expect(ends(use, late)).resolves.toBeTruthy();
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
        async (use) => {
          await resave(use, { people: [] });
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
        await expect(ends(use, NOW)).resolves.toBeTruthy();
        // oxlint-enable no-await-in-loop
      }
    });

    it("is used through a team only while in it", async () => {
      const [agentId, personId] = [await newAgent(), await newcomer()];
      const team = await newTeam(personId);
      const id = await setUp(agentId, [], { teams: [team] });
      const use = { id, personId };
      const outside = { id, personId: await newcomer() };
      await expect(refusal(sessions.take(outside, NOW))).resolves.toBe(GONE);
      await expect(sessions.take(use, NOW)).resolves.toMatchObject({ turn: 1 });
      await sql.query("DELETE FROM team_people WHERE team_id = $1", [team]);
      await expect(refusal(sessions.watch(use, NOW))).resolves.toBe(GONE);
      await expect(teams.teams(OWNER)).resolves.toBeDefined();
    });

    it("isn't used by whoever doesn't see an agent in test", async () => {
      const use = await given();
      const setTesting = async (testing: boolean): Promise<void> => {
        await sql.query("UPDATE agents SET testing = $2 WHERE id = $1", [
          use.agentId,
          testing,
        ]);
      };
      await sessions.take(use, NOW);
      await setTesting(true);
      await expect(refusal(sessions.watch(use, NOW))).resolves.toBe(GONE);
      await expect(
        sessions.usable(use.personId, use.agentId, NOW)
      ).resolves.toStrictEqual([]);
      await setTesting(false);
      await expect(refusal(sessions.watch(use, NOW))).resolves.toBe("ok");
    });

    it("is used by whoever sees the agent only through a team", async () => {
      const use = await given();
      await sql.query("UPDATE people SET access = $2 WHERE id = $1", [
        use.personId,
        { agents: [], channels: [], mode: "picked", sectors: [] },
      ]);
      await expect(refusal(sessions.take(use, NOW))).resolves.toBe(GONE);
      const team = await newTeam(use.personId);
      await sql.query(
        "INSERT INTO team_agents (team_id, agent_id, granted_at) VALUES ($1, $2, 1)",
        [team, use.agentId]
      );
      await expect(refusal(sessions.take(use, NOW))).resolves.toBe("ok");
    });

    it("isn't used without what calling the agent takes", async () => {
      const use = await given();
      await sessions.take(use, NOW);
      for (const permission of ["post", "talk_to_agents", "dm_agents"]) {
        // oxlint-disable no-await-in-loop -- one permission after the other
        const { rowCount } = await sql.query(
          "UPDATE member_permissions SET permissions = array_remove(permissions, $1)",
          [permission]
        );
        expect(rowCount).toBe(1);
        await expect(refusal(sessions.watch(use, NOW))).resolves.toBe(GONE);
        await sql.query(
          "UPDATE member_permissions SET permissions = array_append(permissions, $1)",
          [permission]
        );
        await expect(refusal(sessions.watch(use, NOW))).resolves.toBe("ok");
        // oxlint-enable no-await-in-loop
      }
    });

    it("stops with the agents, and the person still has theirs", async () => {
      const [use, other] = [await given(), await given()];
      const { turn } = await sessions.begin(use, NOW);
      const step = { ...use, by: "agent", turn } as const;
      const theirs = await sessions.take(other, NOW);
      await pause(true);
      const PAUSED = L("core.agentPause.paused");
      await expect(refusal(sessions.inTurn(step, NOW))).resolves.toBe(PAUSED);
      await expect(refusal(sessions.begin(use, NOW))).resolves.toBe(PAUSED);
      await expect(ends(use, NOW)).resolves.toBeTruthy();
      await expect(sessions.watch(other, NOW)).resolves.toStrictEqual(theirs);
      const back = { ...other, turn: theirs.turn };
      // Two turns after: whoever takes it next isn't who it went to.
      await expect(sessions.handBack(back, NOW)).resolves.toMatchObject({
        hands: "free",
        turn: theirs.turn + 2,
      });
      await pause(false);
      await expect(refusal(sessions.inTurn(step, NOW))).resolves.toBe(CHANGED);
    });

    const REGAINED: [
      string,
      (use: BrowserUse & { agentId: string }) => Promise<unknown>,
    ][] = [
      [
        "suspended and let back in",
        async ({ personId }) => {
          await administration.suspendPerson(OWNER, personId, NOW);
          await sql.query(
            "UPDATE people SET suspended_at = NULL WHERE id = $1",
            [personId]
          );
        },
      ],
      [
        "taken off the list and put back",
        async (use) => {
          await resave(use, { people: [] });
          await resave(use, { people: [use.personId] });
        },
      ],
      [
        "out of the team that let them, and back in",
        async (use) => {
          const { personId } = use;
          const team = await newTeam(personId);
          await resave(use, { people: [], teams: [team] });
          await expect(refusal(sessions.watch(use, NOW))).resolves.toBe("ok");
          await teams.setPeople(OWNER, team, { add: [], remove: [personId] });
          await teams.setPeople(OWNER, team, { add: [personId], remove: [] });
        },
      ],
      [
        "whose agent was archived and restored",
        async ({ agentId }) => {
          await agents.archive(OWNER, agentId, true, NOW);
          await agents.archive(OWNER, agentId, false, NOW);
        },
      ],
      [
        "kept from the agent and shown it again",
        async ({ personId }) => {
          const none = { agents: [], channels: [], sectors: [] };
          const picked = { ...none, mode: "picked" } as const;
          await administration.setPersonAccess(OWNER, personId, picked, NOW);
          await administration.setPersonAccess(
            OWNER,
            personId,
            EVERYTHING,
            NOW
          );
        },
      ],
      [
        "kept from calling agents and let again",
        async () => {
          const calling = ["talk_to_agents"] as const;
          await administration.changeMemberPermissions(
            OWNER,
            { add: [], remove: [...calling] },
            NOW
          );
          await administration.changeMemberPermissions(
            OWNER,
            { add: [...calling], remove: [] },
            NOW
          );
        },
      ],
    ];

    it.each(REGAINED)("isn't still had by someone %s", async (_, regain) => {
      const use = await given();
      const { turn } = await sessions.take(use, NOW);
      await regain(use);
      const key = { ...use, by: "person", turn } as const;
      await expect(refusal(sessions.inTurn(key, NOW))).resolves.toBe(CHANGED);
      await expect(ends(use, NOW)).resolves.toBeTruthy();
    });

    it("stays with whoever may still use it when others lose theirs", async () => {
      const [use, other] = [await given(), await given()];
      const { turn } = await sessions.take(use, NOW);
      await sessions.take(other, NOW);
      await agents.archive(OWNER, other.agentId, true, NOW);
      const key = { ...use, by: "person", turn } as const;
      await expect(sessions.inTurn(key, NOW)).resolves.toMatchObject({ turn });
      await expect(ends(use, NOW)).resolves.toBeFalsy();
    });

    it("frees one whose time ended with any change, whoever had it", async () => {
      const use = await given();
      const { turn } = await sessions.begin(use, NOW - AGENT_MS);
      await administration.changeMemberPermissions(
        OWNER,
        { add: [], remove: [] },
        NOW
      );
      const { rows } = await sql.query(
        "SELECT held_by, turn::int FROM browser_sessions WHERE id = $1",
        [use.id]
      );
      expect(rows).toStrictEqual([{ held_by: null, turn: turn + 1 }]);
    });

    it("tells whoever runs the browsers of each one nobody has any more", async () => {
      const heard: string[] = [];
      const listening = await sql.connect();
      listening.on("notification", ({ channel }) => {
        heard.push(channel);
      });
      // What was told before an answer comes with it.
      const told = async (): Promise<number> => {
        await listening.query("SELECT 1");
        return heard.splice(0).length;
      };
      try {
        await listening.query(`LISTEN ${BROWSERS_FREED}`);
        const losing: ((
          use: BrowserUse & { agentId: string }
        ) => Promise<unknown>)[] = [
          async (use) => {
            await resave(use, { people: [] });
          },
          async (use) => {
            await setups.remove(OWNER, use.id, NOW);
          },
          async ({ personId }) =>
            await administration.suspendPerson(OWNER, personId, NOW),
          async ({ agentId }) =>
            await agents.archive(OWNER, agentId, true, NOW),
          async ({ agentId }) =>
            await transaction(
              pool,
              async (c) => await retireAgent(c, agentId, NOW)
            ),
          async () => {
            await pause(true);
            await pause(false);
          },
        ];
        for (const lose of losing) {
          // oxlint-disable no-await-in-loop -- one after the other, by design
          const use = await given();
          await sessions.begin(use, NOW);
          await expect(told()).resolves.toBe(0);
          await lose(use);
          await expect(told()).resolves.toBeGreaterThan(0);
          // oxlint-enable no-await-in-loop
        }
        const left = await given();
        const { turn } = await sessions.begin(left, NOW);
        await sessions.leave({ ...left, by: "agent", turn: turn - 1 }, NOW);
        await expect(told()).resolves.toBe(0);
        await sessions.leave({ ...left, by: "agent", turn }, NOW);
        await expect(told()).resolves.toBe(1);
        const taken = await sessions.take(left, NOW);
        await pause(true);
        await told();
        await sessions.handBack({ ...left, turn: taken.turn }, NOW);
        await expect(told()).resolves.toBe(1);
        await pause(false);
        const kept = await given();
        await sessions.begin(kept, NOW);
        await refusal(
          transaction(pool, async (c) => {
            await setPaused(c, true, NOW);
            throw new Error("Undone");
          })
        );
        await agents.archive(OWNER, await newAgent(), true, NOW);
        await expect(told()).resolves.toBe(0);
      } finally {
        listening.release(true);
      }
    });

    it("doesn't keep who had it once they are removed", async () => {
      const use = await given();
      await sessions.take(use, NOW);
      await administration.removePerson(OWNER, use.personId, NOW);
      const { rows } = await sql.query(
        "SELECT held_by, person_id FROM browser_sessions WHERE id = $1",
        [use.id]
      );
      expect(rows).toStrictEqual([{ held_by: null, person_id: null }]);
    });

    it("lasts from step to step", async () => {
      const use = await given();
      const { turn } = await sessions.begin(use, NOW);
      const step = { ...use, by: "agent", turn } as const;
      const early = NOW + AGENT_MS / 4;
      await expect(sessions.inTurn(step, early)).resolves.toMatchObject({
        turn,
      });
      const late = early + AGENT_MS - 1;
      await expect(sessions.inTurn(step, late)).resolves.toMatchObject({
        turn,
      });
    });

    it("a step or a picture under way is refused once it changed hands", async () => {
      const use = await given();
      const { turn } = await sessions.begin(use, NOW);
      const other = await sql.connect();
      try {
        await other.query("BEGIN");
        await other.query(
          "UPDATE browser_sessions SET held_by = 'person', turn = turn + 1, until = $2 WHERE id = $1",
          [use.id, NOW + PERSON_MS]
        );
        const step = { ...use, by: "agent", turn } as const;
        const going = refusal(sessions.inTurn(step, NOW + 60_000));
        await waiting(1);
        await other.query("COMMIT");
        await expect(going).resolves.toBe(CHANGED);
      } finally {
        other.release();
      }
      const { rows } = await sql.query<{ until: string }>(
        "SELECT until FROM browser_sessions WHERE id = $1",
        [use.id]
      );
      expect(Number(rows[0]?.until)).toBe(NOW + PERSON_MS);
    });

    it("a step or a picture under way is refused once access is lost", async () => {
      const [stepping, watching] = [await given(), await given()];
      const { turn } = await sessions.begin(stepping, NOW);
      await sessions.take(watching, NOW);
      const step = { ...stepping, by: "agent", turn } as const;
      const answers = await transaction(pool, async (c) => {
        for (const { id } of [stepping, watching]) {
          // oxlint-disable no-await-in-loop -- one connection
          await c.query(
            "DELETE FROM browser_session_people WHERE session_id = $1",
            [id]
          );
          await c.query(
            "UPDATE browser_sessions SET held_by = NULL, person_id = NULL, until = NULL, turn = turn + 1 WHERE id = $1",
            [id]
          );
          // oxlint-enable no-await-in-loop
        }
        const asked = [
          refusal(sessions.inTurn(step, NOW)),
          refusal(sessions.watch(watching, NOW)),
        ];
        await waiting(2);
        return { asked };
      });
      await expect(Promise.all(answers.asked)).resolves.toStrictEqual([
        GONE,
        GONE,
      ]);
    });

    it("leaving late undoes no turn that began meanwhile", async () => {
      const use = await given();
      const { turn } = await sessions.begin(use, NOW);
      const other = await sql.connect();
      try {
        await other.query("BEGIN");
        await other.query(
          "UPDATE browser_sessions SET held_by = 'person', turn = turn + 1, until = $2 WHERE id = $1",
          [use.id, NOW + PERSON_MS]
        );
        const leaving = sessions.leave({ ...use, by: "agent", turn }, NOW);
        await waiting(1);
        await other.query("COMMIT");
        await leaving;
      } finally {
        other.release();
      }
      await expect(sessions.watch(use, NOW)).resolves.toMatchObject({
        hands: "person",
        turn: turn + 1,
      });
    });

    it("isn't swept in the middle of a change of who may do what", async () => {
      const use = await given();
      await sessions.begin(use, NOW);
      const { ended } = await transaction(pool, async (c) => {
        await lockAdministration(c);
        // Nothing of the session's own row is held here.
        await c.query(
          "DELETE FROM browser_session_people WHERE session_id = $1",
          [use.id]
        );
        const swept = { ended: ends(use, NOW) };
        await waiting(1);
        return swept;
      });
      await expect(ended).resolves.toBeTruthy();
    });

    it("waits for a change of who may do what, and goes by it", async () => {
      const [use, held] = [await given(), await given()];
      await sessions.begin(held, NOW);
      const asked = await transaction(pool, async (c) => {
        await lockAdministration(c);
        await setPaused(c, true, NOW);
        const answers = [refusal(sessions.begin(use, NOW)), ends(held, NOW)];
        await waiting(2);
        return { answers };
      });
      const [begun, ended] = await Promise.all(asked.answers);
      expect(begun).toBe(L("core.agentPause.paused"));
      expect(ended).toBeTruthy();
      await pause(false);
    });

    it("ends only the browser of a turn that passed", async () => {
      const use = await given();
      await sessions.begin(use, NOW);
      const [ended] = await sessions.sweep([use.id], NOW + AGENT_MS);
      const next = await sessions.begin(use, NOW + AGENT_MS);
      expect(ended?.turn).toBeGreaterThanOrEqual(1);
      expect(next.turn).toBeGreaterThan(ended?.turn ?? Infinity);
      await expect(
        sessions.sweep(["session-nobody"], NOW)
      ).resolves.toStrictEqual([
        { id: "session-nobody", turn: Number.MAX_SAFE_INTEGER },
      ]);
    });

    it("with other sites, ends the browser opened with the old ones", async () => {
      const use = await given();
      await sessions.begin(use, NOW);
      await resave(use, { name: "Another name" });
      await expect(ends(use, NOW)).resolves.toBeFalsy();
      await resave(use, { sites: ["another.example"] });
      await expect(refusal(sessions.watch(use, NOW))).resolves.toBe(CHANGED);
      await expect(ends(use, NOW)).resolves.toBeTruthy();
      await expect(sessions.begin(use, NOW)).resolves.toMatchObject({
        sites: ["another.example"],
      });
    });

    it("tells the history who let themselves use it", async () => {
      const { id, personId } = await given();
      const use = { id, personId };
      await resave(use, {});
      await resave(use, { people: [personId, OWNER] });
      await resave(use, { people: [OWNER] });
      await resave(use, { people: [] });
      await expect(selves(id)).resolves.toStrictEqual(["in", "others", "out"]);
    });

    it("tells the history of the others changed along with oneself", async () => {
      const { id, personId } = await given();
      const use = { id, personId };
      await resave(use, { people: [OWNER] });
      await expect(selves(id)).resolves.toStrictEqual(["in", "others"]);
      await resave(use, { people: [personId] });
      await expect(selves(id)).resolves.toStrictEqual([
        "in",
        "others",
        "others",
        "out",
      ]);
    });

    it("tells the history of someone listed twice, by name and by team", async () => {
      const { id, personId } = await given();
      const use = { id, personId };
      await resave(use, { people: [OWNER], teams: [await newTeam(OWNER)] });
      await resave(use, { people: [] });
      await expect(selves(id)).resolves.toStrictEqual([
        "in",
        "others",
        "others",
      ]);
    });

    it("keeps no site in the history", async () => {
      const use = await given();
      await resave(use, { sites: ["secret-shop.example"] });
      await sessions.take(use, NOW);
      await setups.remove(OWNER, use.id, NOW);
      const { rows } = await sql.query<{ entry: string; kind: string }>(
        "SELECT kind, row_to_json(activity)::text AS entry FROM activity WHERE target = $1",
        [use.id]
      );
      expect(rows.map(({ kind }) => kind).toSorted()).toStrictEqual([
        "browser.changed",
        "browser.created",
        "browser.removed",
        "browser.taken",
      ]);
      const written = rows.map(({ entry }) => entry).join("\n");
      expect(written).not.toContain("example");
    });

    it("is one of up to ten of its agent", async () => {
      const agentId = await newAgent();
      const made = await Promise.all(
        Array.from(
          { length: BROWSER_LIMITS.sessions + 2 },
          async () => await refusal(setUp(agentId, []))
        )
      );
      expect(made.filter((words) => words === "ok")).toHaveLength(
        BROWSER_LIMITS.sessions
      );
    });

    it("finds nothing by an id no one could have", async () => {
      const { agentId, personId } = await given();
      const id = "a\0b";
      await expect(refusal(sessions.take({ id, personId }, NOW))).resolves.toBe(
        GONE
      );
      await expect(sessions.usable(personId, id, NOW)).resolves.toStrictEqual(
        []
      );
      await expect(refusal(setups.remove(OWNER, id, NOW))).resolves.toBe(GONE);
      await expect(
        refusal(setUp(agentId, [], { agentId: id }))
      ).resolves.not.toContain("encoding");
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
      const { rows } = await sql.query(
        "SELECT id FROM browser_sessions WHERE held_by IS NOT NULL"
      );
      expect(rows).toStrictEqual([]);
      const all = await setups.all(OWNER);
      expect(all.length).toBeGreaterThan(0);
      expect(all.flatMap((one) => [...one.people, ...one.teams])).toStrictEqual(
        []
      );
    });
  }
);
