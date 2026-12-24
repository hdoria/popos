// What receives someone an invite just brought, against a real PostgreSQL
// (src/core/postgres/arrival.ts): only them, only until they write or close
// it, and only the agents that would answer them. Needs Docker: runs only with
// POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import type { AiServices } from "../src/core/postgres/ai-services";
import { aiServices } from "../src/core/postgres/ai-services";
import { arrival, endArrival } from "../src/core/postgres/arrival";
import { PostgresPeople } from "../src/core/postgres/people";
import { AI_CATALOG } from "../src/shared/ai-providers";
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

const [MODEL] = AI_CATALOG.anthropic.models;

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "someone an invite just brought, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let sql: Pool;
    let pool: Pool;
    let store: ReturnType<typeof agentChat>;
    let bia = "";
    const { member, owner } = FIXTURE;

    // The installation's default answers everyone, and what an agent chose for
    // itself is the owner's own subscription.
    const everyone = aiServices({
      model: "fake",
      reply: async () => await Promise.reject(new Error("nobody asks it")),
    });
    const services: AiServices = {
      ...everyone,
      resolve: async (db, choice, askedBy) =>
        choice === null || askedBy.every((id) => id === owner)
          ? await everyone.resolve(db, null, askedBy)
          : "account-private",
    };
    const agent = async (name: string, own = false): Promise<string> => {
      const { id } = await store.agents.create(owner, { name });
      if (own) {
        await sql.query(
          "UPDATE agents SET ai_provider = 'anthropic', ai_model = $2 WHERE id = $1",
          [id, MODEL.id]
        );
      }
      return id;
    };
    const received = async (id = bia) => await arrival(pool, id, services);

    beforeAll(async () => {
      root = path.join(
        mkdtempSync(path.join(tmpdir(), "pg-arrival-")),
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
    }, 300_000);

    let joined = 0;
    beforeEach(async () => {
      await sql.query("TRUNCATE agents CASCADE");
      joined += 1;
      const invite = await new PostgresAdministration(pool).createInvite(
        owner,
        { role: "member" }
      );
      const came = await new PostgresPeople(pool).join(
        invite.code,
        `Bia Ficticia ${String(joined)}`
      );
      if ("error" in came) {
        throw new Error(came.error);
      }
      bia = came.person.id;
    });

    afterAll(async () => {
      await pool?.end();
      await sql?.end();
      if (root !== "" && existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("names who invited them and only the agents that answer them", async () => {
      await expect(received()).resolves.toStrictEqual({
        agentIds: [],
        byId: owner,
      });
      const lia = await agent("Lia");
      await agent("Rui", true);
      const caio = await agent("Caio");
      const [old, tested] = [await agent("Velho"), await agent("Teste")];
      await sql.query("UPDATE agents SET archived_at = 1 WHERE id = $1", [old]);
      await sql.query("UPDATE agents SET testing = true WHERE id = $1", [
        tested,
      ]);
      await expect(received()).resolves.toStrictEqual({
        agentIds: [lia, caio],
        byId: owner,
      });
    });

    it("names no agent they can't see, or may not write to", async () => {
      const lia = await agent("Lia");
      await agent("Caio");
      await sql.query("UPDATE people SET access = $2 WHERE id = $1", [
        bia,
        { agents: [lia], channels: [], mode: "picked", sectors: [] },
      ]);
      await expect(received()).resolves.toMatchObject({ agentIds: [lia] });
      const admin = new PostgresAdministration(pool);
      await admin.changeMemberPermissions(owner, {
        add: [],
        remove: ["dm_agents"],
      });
      try {
        await expect(received()).resolves.toMatchObject({ agentIds: [] });
      } finally {
        await admin.changeMemberPermissions(owner, {
          add: ["dm_agents"],
          remove: [],
        });
      }
    });

    it("is for nobody who was already here, nor for the owner or a stranger", async () => {
      await agent("Lia");
      await expect(received(member)).resolves.toBeNull();
      await expect(received(owner)).resolves.toBeNull();
      await expect(received("nobody")).resolves.toBeNull();
      await new PostgresAdministration(pool).removePerson(owner, bia);
      await expect(received()).resolves.toBeNull();
    });

    it("ends for good with their first message, wherever it is", async () => {
      await expect(received()).resolves.not.toBeNull();
      await sql.query(
        "INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ($1, $2, 'person', $3, 'Oi', 1)",
        [`first-${bia}`, FIXTURE.general, bia]
      );
      await expect(received()).resolves.toBeNull();
      // Even once what they wrote is gone.
      await sql.query("DELETE FROM messages WHERE id = $1", [`first-${bia}`]);
      await expect(received()).resolves.toBeNull();
    });

    it("ends when they close it, and keeps the rest of their preferences", async () => {
      const prefs = async (): Promise<unknown> => {
        const { rows } = await sql.query<{ prefs: unknown }>(
          "SELECT prefs FROM people WHERE id = $1",
          [bia]
        );
        return rows[0]?.prefs;
      };
      const before = await prefs();
      await endArrival(pool, bia);
      await endArrival(pool, bia);
      await expect(received()).resolves.toBeNull();
      await expect(prefs()).resolves.toMatchObject({
        onboarding: { done: true, guest: { byId: owner, landed: true } },
      });
      expect(before).toMatchObject({ onboarding: { guest: { byId: owner } } });
    });

    it("keeps nothing for whoever no invite brought", async () => {
      const { rows: before } = await sql.query(
        "SELECT id, prefs FROM people WHERE id = ANY($1) ORDER BY id",
        [[owner, member]]
      );
      await endArrival(pool, owner);
      await endArrival(pool, member);
      const { rows: after } = await sql.query(
        "SELECT id, prefs FROM people WHERE id = ANY($1) ORDER BY id",
        [[owner, member]]
      );
      expect(after).toStrictEqual(before);
    });

    it("says a database that doesn't answer failed", async () => {
      const gone = new Pool({ ...connection(alpha, "admin"), port: 1 });
      await expect(arrival(gone, bia, services)).rejects.toThrow(
        "ECONNREFUSED"
      );
      await gone.end();
    });
  }
);
