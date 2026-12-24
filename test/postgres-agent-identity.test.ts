// An agent's role, look and long instructions on PostgreSQL (src/core/postgres/agents.ts,
// db/migrations/0061_agent_identity.sql). It starts real PostgreSQL servers in Docker, so it runs only with
// POSTGRES_PROOF=1, as the PostgreSQL proof workflow does.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { cleanLook } from "../src/core/agent-look";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import type { ChatDelivery } from "../src/core/postgres/chat";
import { loadMigrations, migrate } from "../src/core/postgres/migrations";
import { PostgresPeople } from "../src/core/postgres/people";
import { AGENT_LIMITS, AgentRefusal } from "../src/shared/agents";
import { FACE } from "../src/shared/felt";
import {
  cleanProof,
  connection,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  scratchDatabase,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const ASKED = { avatar: FACE, avatarFinish: "felt", color: "rose" } as const;
// As it is kept: the same face, with its path written the validator's way.
const FELT = { ...ASKED, avatar: cleanLook({ avatar: FACE }).avatar };

async function refusal(change: Promise<unknown>): Promise<string> {
  try {
    await change;
  } catch (error) {
    return error instanceof AgentRefusal ? error.code : String(error);
  }
  return "accepted";
}

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "an agent's role, look and instructions on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let sql: Pool;
    let pool: Pool;
    let member = "";
    let store: ReturnType<typeof agentChat>;
    const heard: ChatDelivery[] = [];

    beforeAll(async () => {
      root = path.join(
        mkdtempSync(path.join(tmpdir(), "pg-agent-identity-")),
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
        deliver: (out) => {
          heard.push(...out);
        },
        revocations: revocationsOf(alpha),
      });
      const { code } = await new PostgresAdministration(pool).createInvite(
        FIXTURE.owner,
        { role: "member" }
      );
      const joined = await new PostgresPeople(pool).join(code, "Role reader");
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      member = joined.person.id;
    }, 300_000);

    afterAll(async () => {
      await pool?.end();
      await sql?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("leaves every agent made before the migration as it was", async () => {
      const scratch = await scratchDatabase(alpha, sql);
      try {
        const all = loadMigrations();
        const at = all.findIndex((m) => m.name === "agent_identity");
        await migrate(scratch.pool, all.slice(0, at));
        await scratch.pool.query(
          `INSERT INTO agents (id, name, handle, instructions, created_at, updated_at) VALUES ('old', 'Old', 'old', 'Be kind.', 1, 1)`
        );
        await migrate(scratch.pool, all);
        const { rows } = await scratch.pool.query(
          "SELECT role, look, effort, instructions FROM agents"
        );
        expect(rows).toStrictEqual([
          { effort: "low", instructions: "Be kind.", look: null, role: "" },
        ]);
      } finally {
        await scratch.drop();
      }
    }, 60_000);

    it("keeps a role and a look, shows both to everyone who sees the agent, and goes back to the default look", async () => {
      const made = await store.agents.create(FIXTURE.owner, {
        handle: "buyer",
        look: ASKED,
        name: "Buyer",
        role: "  Answers\n sup\u0000pliers\u200B ",
      });
      expect(made).toMatchObject({ ...FELT, role: "Answers suppliers" });

      // What an update leaves out stays.
      const renamed = await store.agents.update(FIXTURE.owner, made.id, {
        name: "Buyer Two",
      });
      expect(renamed).toMatchObject({ ...FELT, role: "Answers suppliers" });
      const listed = await store.agents.list(member);
      expect(listed.find((a) => a.id === made.id)).toMatchObject({
        ...FELT,
        instructions: "",
        role: "Answers suppliers",
      });

      await store.chat.idle();
      heard.length = 0;
      const plain = await store.agents.update(FIXTURE.owner, made.id, {
        look: null,
        role: "",
      });
      expect(plain.role).toBe("");
      expect(plain).not.toHaveProperty("avatar");
      await store.chat.idle();
      expect(
        heard.some(
          ({ event, to }) =>
            to === member &&
            event.type === "agent" &&
            event.agent.id === made.id &&
            event.agent.role === "" &&
            event.agent.avatar === undefined
        )
      ).toBeTruthy();

      // The audit names the fields, never their values.
      const { rows } = await sql.query<{ detail: string }>(
        `SELECT detail FROM activity WHERE kind = 'agent.updated' AND target = $1 ORDER BY at DESC, id LIMIT 5`,
        [made.id]
      );
      expect(rows.map((r): unknown => JSON.parse(r.detail))).toContainEqual({
        fields: ["role", "look"],
      });
    }, 60_000);

    it("refuses a role that is too long, a look no page could draw and whoever may not manage agents", async () => {
      const { id } = await store.agents.create(FIXTURE.owner, {
        handle: "strict",
        name: "Strict",
      });
      const change = async (
        p: Record<string, unknown>,
        by: string = FIXTURE.owner
      ) => await refusal(store.agents.update(by, id, p));
      await expect(
        change({ role: "x".repeat(AGENT_LIMITS.role + 1) })
      ).resolves.toBe("too-long");
      for (const look of [
        {},
        { color: "mauve" },
        { color: "rose", picture: "data:image/png;base64,AAAA" },
        { color: "rose", customColor: "red" },
        { color: "rose", customColor: ["#ff00aa"] },
        { color: "rose", avatarFinish: "felt" },
        { avatar: { ...FACE, version: 2 }, color: "rose" },
        { avatar: FACE, avatarFinish: "gold", color: "rose" },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- one change at a time on one agent
        await expect(change({ look })).resolves.toBe("invalid");
      }
      await expect(change({ role: "Mine" }, member)).resolves.toBe(
        "not-allowed"
      );
      const { rows } = await sql.query(
        "SELECT role, look FROM agents WHERE id = $1",
        [id]
      );
      expect(rows).toStrictEqual([{ look: null, role: "" }]);
    }, 60_000);

    it("keeps how much an agent thinks, tells only who manages agents, and refuses any other word", async () => {
      const made = await store.agents.create(FIXTURE.owner, {
        handle: "thinker",
        name: "Thinker",
      });
      expect(made.effort).toBe("low");
      const more = await store.agents.update(FIXTURE.owner, made.id, {
        effort: "high",
      });
      expect(more.effort).toBe("high");
      // What an update leaves out stays.
      const renamed = await store.agents.update(FIXTURE.owner, made.id, {
        name: "Thinker Two",
      });
      expect(renamed.effort).toBe("high");
      const seenBy = async (who: string) => {
        const list = await store.agents.list(who);
        return list.find((a) => a.id === made.id)?.effort;
      };
      await expect(seenBy(FIXTURE.owner)).resolves.toBe("high");
      await expect(seenBy(member)).resolves.toBe("low");

      for (const effort of ["max", "", null, 3, ["high"]]) {
        const change = store.agents.update(FIXTURE.owner, made.id, { effort });
        // oxlint-disable-next-line no-await-in-loop -- one change at a time on one agent
        await expect(refusal(change)).resolves.toBe("invalid");
      }
      await expect(
        refusal(store.agents.update(member, made.id, { effort: "low" }))
      ).resolves.toBe("not-allowed");
      await expect(seenBy(FIXTURE.owner)).resolves.toBe("high");

      const { rows } = await sql.query<{ detail: string }>(
        `SELECT detail FROM activity WHERE kind = 'agent.updated' AND target = $1`,
        [made.id]
      );
      expect(rows.map((r): unknown => JSON.parse(r.detail))).toContainEqual({
        fields: ["effort"],
      });
    }, 60_000);

    it("takes instructions up to the limit, in characters and in bytes", async () => {
      const { id } = await store.agents.create(FIXTURE.owner, {
        handle: "long",
        name: "Long",
      });
      const longest = "ã".repeat(AGENT_LIMITS.instructions);
      const saved = await store.agents.update(FIXTURE.owner, id, {
        instructions: longest,
      });
      expect(saved.instructions).toBe(longest);
      await expect(
        refusal(
          store.agents.update(FIXTURE.owner, id, {
            instructions: `${longest}a`,
          })
        )
      ).resolves.toBe("too-long");
      await expect(
        refusal(
          store.agents.update(FIXTURE.owner, id, {
            instructions: "漢".repeat(AGENT_LIMITS.instructions),
          })
        )
      ).resolves.toBe("too-long");
    }, 60_000);

    it("clears the role of a deleted agent", async () => {
      const { id } = await store.agents.create(FIXTURE.owner, {
        handle: "leaving",
        look: ASKED,
        name: "Leaving",
        role: "Leaves",
      });
      await store.agents.archive(FIXTURE.owner, id, true);
      await store.agents.delete(FIXTURE.owner, id);
      const listed = await store.agents.list(member);
      expect(listed.find((a) => a.id === id)).toMatchObject({
        color: "rose",
        deleted: true,
        role: "",
      });
      const { rows } = await sql.query(
        "SELECT role FROM agents WHERE id = $1",
        [id]
      );
      expect(rows).toStrictEqual([{ role: "" }]);
    }, 60_000);
  }
);
