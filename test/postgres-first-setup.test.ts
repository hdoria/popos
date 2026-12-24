// The first setup against a real PostgreSQL (src/core/postgres/first-setup.ts):
// what the database says is missing, what the owner chose about it, and one
// first agent however many times it is asked for. Needs Docker: runs only with
// POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { firstSetup, putOffFirstSetup } from "../src/core/postgres/first-setup";
import { PostgresPeople } from "../src/core/postgres/people";
import { AdministrationRefusal } from "../src/shared/administration";
import { AgentRefusal } from "../src/shared/agents";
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

const code = async (asked: Promise<unknown>): Promise<string> => {
  try {
    await asked;
  } catch (error) {
    return error instanceof AgentRefusal ||
      error instanceof AdministrationRefusal
      ? error.code
      : String(error);
  }
  return "accepted";
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "the first setup on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let sql: Pool;
    let pool: Pool;
    let admin = "";
    let store: ReturnType<typeof agentChat>;
    const { owner } = FIXTURE;

    const count = async (): Promise<number> => {
      const { rows } = await sql.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM agents"
      );
      return rows[0]?.n ?? 0;
    };

    beforeAll(async () => {
      root = path.join(
        mkdtempSync(path.join(tmpdir(), "pg-first-setup-")),
        "proof"
      );
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("the proof made no installation");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {
        // The container goes away before the pool does.
      });
      pool = await startInstallation(alpha);
      store = agentChat(pool, {
        deliver: () => {},
        revocations: revocationsOf(alpha),
      });
      const invite = await new PostgresAdministration(pool).createInvite(
        owner,
        { role: "admin" }
      );
      const joined = await new PostgresPeople(pool).join(
        invite.code,
        "Rita Ficticia"
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      admin = joined.person.id;
    }, 300_000);

    beforeEach(async () => {
      await sql.query(
        'TRUNCATE agents, activity CASCADE; UPDATE people SET prefs = \'{"theme":"dark"}\''
      );
    });

    afterAll(async () => {
      await pool?.end();
      await sql?.end();
      if (root !== "" && existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("is missing everything for the owner alone, and nothing once an AI is there", async () => {
      await expect(firstSetup(pool, owner, false)).resolves.toStrictEqual({
        later: false,
      });
      await expect(firstSetup(pool, admin, false)).resolves.toBeNull();
      await expect(firstSetup(pool, "nobody", false)).resolves.toBeNull();
      await expect(firstSetup(pool, owner, true)).resolves.toBeNull();
    });

    it("leaves alone an installation whose agent was made another way", async () => {
      await store.agents.create(owner, { name: "Lia" });
      await expect(firstSetup(pool, owner, false)).resolves.toBeNull();
    });

    it("leaves alone an installation that took its AI away", async () => {
      await sql.query(
        "INSERT INTO activity (id, at, person_id, kind) VALUES ('gone', 1, $1, 'ai.removed')",
        [owner]
      );
      await expect(firstSetup(pool, owner, false)).resolves.toBeNull();
    });

    it("leaves alone an installation whose agents answered through the server's own key, now gone", async () => {
      const { id } = await store.agents.create(owner, {
        first: true,
        name: "Lia",
      });
      await expect(firstSetup(pool, owner, false)).resolves.not.toBeNull();
      await sql.query(
        `INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, status, created_at)
         VALUES ('r1', $1, $2, $3, $4, 'done', 1)`,
        [id, FIXTURE.general, FIXTURE.welcome, owner]
      );
      await expect(firstSetup(pool, owner, false)).resolves.toBeNull();
    });

    it("makes one agent for every tab that asks at once, and goes on with it", async () => {
      const made = await Promise.all(
        ["Lia", "Caio", "Lia", "Nina"].map(
          async (name) =>
            await store.agents.create(owner, { first: true, name })
        )
      );
      expect(new Set(made.map((a) => a.id)).size).toBe(1);
      await expect(count()).resolves.toBe(1);
      const [first] = made;
      await expect(firstSetup(pool, owner, false)).resolves.toStrictEqual({
        agentId: first?.id,
        later: false,
      });
      // Asked for again much later: the same one.
      const again = await store.agents.create(owner, {
        first: true,
        name: "Davi",
      });
      expect(again).toMatchObject({ id: first?.id, name: first?.name });
      await expect(firstSetup(pool, owner, true)).resolves.toBeNull();
    });

    it("keeps what was put off beside the other preferences", async () => {
      await putOffFirstSetup(pool, owner, true);
      await expect(firstSetup(pool, owner, false)).resolves.toStrictEqual({
        later: true,
      });
      const { rows } = await sql.query(
        "SELECT prefs FROM people WHERE id = $1",
        [owner]
      );
      expect(rows).toStrictEqual([
        { prefs: { firstSetup: "later", theme: "dark" } },
      ]);
      await putOffFirstSetup(pool, owner, false);
      await expect(firstSetup(pool, owner, false)).resolves.toStrictEqual({
        later: false,
      });
    });

    it("refuses anyone but the owner, and a name someone has", async () => {
      await expect(
        code(store.agents.create(admin, { first: true, name: "Lia" }))
      ).resolves.toBe("not-allowed");
      await expect(code(putOffFirstSetup(pool, admin, true))).resolves.toBe(
        "not-allowed"
      );
      await expect(
        code(store.agents.create(owner, { first: true, name: "Rita Ficticia" }))
      ).resolves.toBe("name-taken");
      await expect(count()).resolves.toBe(0);
      // Nothing was kept of the refused attempt.
      const { rows } = await sql.query(
        "SELECT prefs FROM people WHERE prefs ? 'firstSetup'"
      );
      expect(rows).toStrictEqual([]);
    });

    it("says a database that doesn't answer failed, and never that nothing is missing", async () => {
      const gone = new Pool({ ...connection(alpha, "admin"), port: 1 });
      await expect(firstSetup(gone, owner, false)).rejects.toThrow(
        "ECONNREFUSED"
      );
      await gone.end();
    });
  }
);
