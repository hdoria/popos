// The form of an agent on the phone, when the answer to its creation never comes and when someone else changes the agent
// meanwhile: the Android app's own Store, against a real server. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import type { Agent, Person } from "../src/shared/types";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneAgent, PhoneApp, PhoneStore } from "./helpers/phone-app";
import { openPage, waitFor } from "./helpers/postgres-page";
import type { Page } from "./helpers/postgres-page";
import {
  cleanProof,
  defaultRevocations,
  discardRevocations,
  FIXTURE,
  loadProof,
  prepareProof,
  revocationsOf,
  startInstallation,
} from "./helpers/postgres-proof";

const someone = (id: string, name: string, role: Person["role"]): Person => ({
  about: "",
  id,
  name,
  role,
});
const owner = someone(FIXTURE.owner, "Ana", "owner");
/** Manages agents, and sees only the ones picked for them. */
const picked = someone("person-picked", "Enzo", "member");
const PEOPLE = new Map([owner, picked].map((p) => [p.id, p]));

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "the form of an agent, on the phone",
  () => {
    let app: PhoneApp;
    let boss: Page;
    let http: Server;
    let origin = "";
    let pages: PostgresChatPages;
    let pool: Pool;
    let root = "";
    /** Whose phone hears nothing of the next agent it makes, and the agent's name. */
    let lost: { name: string; who: Person } | null = null;
    const closing: (() => void)[] = [];

    /** The line of a phone falls as the server tells it that the agent was made. */
    const losing = (res: ServerResponse, who: Person): void => {
      const write = res.write.bind(res);
      res.write = ((chunk: unknown, ...rest: never[]) => {
        if (lost?.who === who && String(chunk).includes(lost.name)) {
          lost = null;
          res.destroy();
          return false;
        }
        return write(chunk, ...rest);
      }) as typeof res.write;
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-form-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [alpha] = loadProof(root);
      if (alpha === undefined) {
        throw new Error("An installation is needed");
      }
      pool = await startInstallation(alpha);
      await pool.query(
        "INSERT INTO people (id, name, role, access, created_at) VALUES ($1, $2, $3, $4, 1)",
        [
          picked.id,
          picked.name,
          picked.role,
          { agents: [], channels: [], mode: "picked", sectors: [] },
        ]
      );
      await pool.query(
        "INSERT INTO roles (id, name, permissions, created_at, updated_at) VALUES ('role-agents', 'Agentes', '{manage_agents}', 1, 1)"
      );
      await pool.query(
        "INSERT INTO person_roles (person_id, role_id, granted_at) VALUES ($1, 'role-agents', 1)",
        [picked.id]
      );
      pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveChannels(pages, pool);
      await pages.start();
      // The server's sign-in, in short: whom the header names, or a phone's cookie.
      http = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const cookie = req.headers.cookie?.replace(/^tucano=/u, "");
        const who = PEOPLE.get(String(req.headers["x-person"] ?? cookie));
        if (who === undefined || !pages.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        if (cookie !== undefined) {
          // What is written has to be readable here.
          delete req.headers["accept-encoding"];
          losing(res, who);
        }
        pages.handle(req, res, url, who);
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      origin = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
      app = await phoneApp();
      boss = await openPage(origin, { "x-person": owner.id });
      closing.push(boss.close);
    }, 300_000);

    afterAll(async () => {
      for (const close of closing) {
        close();
      }
      await pages?.stop();
      http?.closeAllConnections();
      http?.close();
      await pool?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    const phoneOf = async (who: Person): Promise<PhoneStore> => {
      const store = new app.Store(
        { id: randomUUID(), origin, pin: null },
        who.id
      );
      closing.push(() => {
        store.stop();
      });
      store.start();
      await waitFor("the phone opens", () => store.phase === "live");
      expect(store.managesAgents).toBeTruthy();
      return store;
    };
    const named = async (name: string): Promise<string[]> => {
      const { rows } = await pool.query<{ id: string }>(
        "SELECT id FROM agents WHERE name = $1",
        [name]
      );
      return rows.map((row) => row.id);
    };
    /** What the form does when its answer never comes, and the person taps again once the line is back. */
    const twice = async (who: Person, name: string): Promise<string | null> => {
      const fields = { ...app.newAgent, instructions: "Escreva.", name };
      const store = await phoneOf(who);
      lost = { name, who };
      await expect(
        store.createAgent(fields, false, false)
      ).rejects.toMatchObject({ offline: true });
      expect(lost).toBeNull();
      await waitFor("the line is back", () => store.phase === "live");
      return await store.createAgent(fields, false, false);
    };

    it("goes on with the agent it made when the answer was lost, and makes no other", async () => {
      const id = await twice(owner, "Vera");
      await expect(named("Vera")).resolves.toStrictEqual([id]);
    }, 90_000);

    it("makes no other for who can't see the one it made, and says only what it knows", async () => {
      await expect(twice(picked, "Nico")).rejects.toThrow(
        "talvez pelo agente que você acabou de criar"
      );
      await expect(named("Nico")).resolves.toHaveLength(1);
    }, 90_000);

    it("tells a name in use apart from the other refusals, as the form is created and as it is changed", async () => {
      const store = await phoneOf(owner);
      await boss.call("createAgent", { name: "Rui" });
      const fields = { ...app.newAgent, instructions: "Escreva.", name: "Rui" };
      await expect(
        store.createAgent(fields, false, false)
      ).rejects.toMatchObject({ code: "name-taken", name: "NameTaken" });

      const { id } = await boss.call<Agent>("createAgent", { name: "Teo" });
      await waitFor("the phone hears of it", () => store.agent(id) !== null);
      const agent = store.agent(id);
      if (agent === null) {
        throw new Error("The phone doesn't have the agent");
      }
      const was = app.agentFields(agent, []);
      await expect(
        store.updateAgent(agent, was, { ...was, name: "Rui" })
      ).rejects.toMatchObject({ code: "name-taken", name: "NameTaken" });
      await expect(named("Rui")).resolves.toHaveLength(1);
    }, 90_000);

    it("asks before a role replaces the one someone else gave meanwhile, and replaces it when told to", async () => {
      const { id } = await boss.call<Agent>("createAgent", {
        name: "Lia",
        role: "Pesquisa",
      });
      const store = await phoneOf(owner);
      const live = (): PhoneAgent => {
        const agent = store.agent(id);
        if (agent === null) {
          throw new Error("The phone doesn't have the agent");
        }
        return agent;
      };
      const roleOf = async (): Promise<string | undefined> => {
        const { agents } = await boss.call<{ agents: Agent[] }>("snapshot");
        return agents.find((a) => a.id === id)?.role;
      };
      const was = app.agentFields(live(), []);
      const now = { ...was, role: "Redação" };
      expect(app.overwritten(was, now, live())).toStrictEqual([]);

      await boss.call("updateAgent", { id, name: "Lia Nova", role: "Vendas" });
      await waitFor("the phone hears of it", () => live().name === "Lia Nova");
      expect(app.overwritten(was, now, live())).toStrictEqual(["role"]);
      await expect(roleOf()).resolves.toBe("Vendas");

      const chosen = app.agentFields(live(), []);
      expect(app.overwritten(was, now, live(), chosen)).toStrictEqual([]);
      await store.updateAgent(live(), was, now);
      await expect(roleOf()).resolves.toBe("Redação");
      // What only the other person changed stays theirs.
      await waitFor("the phone hears of its own", () => {
        const { name, role } = app.agentFields(live(), []);
        return name === "Lia Nova" && role === "Redação";
      });
    }, 90_000);
  }
);
