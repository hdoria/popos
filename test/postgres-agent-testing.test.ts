// An agent in test on PostgreSQL
// (docs/postgres-agents.md#testing-before-the-team-sees-it), through signed-in
// pages: who sees it before its release, what no one can do with it meanwhile,
// and what the release changes. The AI service is the test's own: nothing
// reaches the network. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  permissionsOfEveryone,
  PostgresAdministration,
} from "../src/core/postgres/administration";
import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresDocuments } from "../src/core/postgres/documents";
import { openAiService } from "../src/core/postgres/openai-responses";
import type { Transport } from "../src/core/postgres/openai-responses";
import { PostgresSkills } from "../src/core/postgres/skills";
import { PostgresTeams } from "../src/core/postgres/teams";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { MEMBER_DEFAULTS } from "../src/shared/administration";
import { noAccess } from "../src/shared/docs";
import { L } from "../src/shared/lang";
import type { CoreEvent, Snapshot } from "../src/shared/rpc";
import type { Agent, Person, PersonAccess } from "../src/shared/types";
import { phoneApp } from "./helpers/phone-app";
import type { PhoneAgentFields } from "./helpers/phone-app";
import { openPage, waitFor } from "./helpers/postgres-page";
import type { Page } from "./helpers/postgres-page";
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

const KEY = "fixture-ai-key-that-opens-nothing-1234";
const { general } = FIXTURE;
const person = (id: string, name: string, role: Person["role"]): Person => ({
  about: "",
  id,
  name,
  role,
});
const owner = person(FIXTURE.owner, "Ana", "owner");
const admin = person("person-admin", "Caio", "admin");
// Everything a member has, and one role that manages agents.
const keeper = person("person-keeper", "Duda", "member");
const member = person(FIXTURE.member, "Bia", "member");
const picked = person("person-picked", "Enzo", "member");
const PEOPLE = new Map(
  [owner, admin, keeper, member, picked].map((p) => [p.id, p])
);
const PICKED: PersonAccess = {
  agents: [],
  channels: [general],
  mode: "picked",
  sectors: [],
};

const refusal = async (p: Promise<unknown>): Promise<string> => {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
};

const agentNews = (page: Page, id: string): Agent[] =>
  page
    .events()
    .flatMap((e: CoreEvent) =>
      e.type === "agent" && e.agent.id === id ? [e.agent] : []
    );

// Whatever a page was told, from its opening on.
const told = async (page: Page): Promise<string> =>
  JSON.stringify([page.events(), await page.call("snapshot")]);

// The service answers at once, unless the test holds it, and first looks up what
// the test asks for. `asked` is what it got each time.
const line = {
  asked: [] as string[],
  calls: 0,
  held: false,
  looks: [] as { args: object; name: string }[],
};
const transport: Transport = async (_url, { body }) => {
  line.calls += 1;
  line.asked.push(body);
  await waitFor("the service", () => !line.held);
  const look = line.looks.shift();
  return {
    json: async () =>
      await Promise.resolve({
        output: [
          look === undefined
            ? {
                content: [{ text: "Tudo certo.", type: "output_text" }],
                type: "message",
              }
            : {
                arguments: JSON.stringify(look.args),
                call_id: `look-${line.calls}`,
                name: look.name,
                type: "function_call",
              },
        ],
        status: "completed",
      }),
    status: 200,
  };
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "an agent in test on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let pool: Pool;
    let http: Server;
    let pages: PostgresChatPages;
    let base = "";
    let serial = 0;
    const open: Page[] = [];

    const pageOf = async (who: Person, late = false): Promise<Page> => {
      const page = await openPage(base, { "x-person": who.id }, late);
      open.push(page);
      return page;
    };
    const make = async (boss: Page, testing = true): Promise<Agent> => {
      serial += 1;
      return await boss.call<Agent>("createAgent", {
        handle: `trial-${serial}`,
        name: `Trial ${serial}`,
        testing,
      });
    };
    const settle = async (): Promise<void> => {
      await pages.replies.idle();
      await pages.chat.idle();
    };
    const replies = async (agentId: string) => {
      const { rows } = await sql.query<{ reason: string; status: string }>(
        "SELECT status, reason FROM agent_replies WHERE agent_id = $1 ORDER BY created_at",
        [agentId]
      );
      return rows;
    };
    const holdRole = async (personId: string, on: boolean): Promise<void> => {
      await (on
        ? sql.query(
            "INSERT INTO person_roles (person_id, role_id, granted_at) VALUES ($1, 'role-agents', 1)",
            [personId]
          )
        : sql.query("DELETE FROM person_roles WHERE person_id = $1", [
            personId,
          ]));
      await pages.peopleChanged();
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-trial-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      for (const { id, name, role } of [admin, keeper, picked]) {
        await sql.query(
          "INSERT INTO people (id, name, role, access, created_at) VALUES ($1, $2, $3, $4, 1)",
          [id, name, role, id === picked.id ? PICKED : null]
        );
      }
      await sql.query(
        "INSERT INTO roles (id, name, permissions, created_at, updated_at) VALUES ('role-agents', 'Agentes', '{manage_agents}', 1, 1)"
      );
      await sql.query(
        "INSERT INTO person_roles (person_id, role_id, granted_at) VALUES ($1, 'role-agents', 1)",
        [keeper.id]
      );
      pool = await startInstallation(alpha);
      const service = openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport);
      if (service === undefined) {
        throw new Error("No such model");
      }
      pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { limits: { running: 2, timeoutMs: 30_000 }, service },
        installation: { name: "Pomar" },
        log: () => {},
      });
      await pages.start();
      http = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        // The server's sign-in, in short: whom the header names, or a phone's cookie.
        const who = PEOPLE.get(
          String(
            req.headers["x-person"] ??
              req.headers.cookie?.replace(/^tucano=/u, "")
          )
        );
        if (who === undefined || !pages.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        pages.handle(req, res, url, who);
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      const { port } = http.address() as AddressInfo;
      base = `http://127.0.0.1:${port}`;
    }, 300_000);

    afterAll(async () => {
      for (const page of open) {
        page.close();
      }
      await pages?.stop();
      http?.closeAllConnections();
      http?.close();
      await pool?.end();
      await sql?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("is seen only by whoever manages agents, and talks to them in private", async () => {
      const boss = await pageOf(owner);
      const others = [await pageOf(member), await pageOf(picked)];
      const agent = await make(boss);
      expect(agent.testing).toBeTruthy();
      const helper = await pageOf(keeper);
      for (const page of [boss, helper]) {
        const { agents } = await page.call<Snapshot>("snapshot");
        expect(agents.find((a) => a.id === agent.id)?.testing).toBeTruthy();
        const dm = await page.call<string>("openDm", { agentId: agent.id });
        await page.call("sendMessage", { conversationId: dm, text: "Oi" });
      }
      await settle();
      await expect(replies(agent.id)).resolves.toStrictEqual([
        { reason: null, status: "done" },
        { reason: null, status: "done" },
      ]);
      // Changes made to it while in test are told to no one else either.
      await boss.call("updateAgent", { id: agent.id, role: "Testes" });
      for (const page of others) {
        await expect(
          refusal(page.call("openDm", { agentId: agent.id }))
        ).resolves.toBe(L("server.postgresAgents.notFound"));
        const all = await told(page);
        expect(all).not.toContain(agent.id);
        expect(all).not.toContain(agent.name);
        expect(all).not.toContain('"hidden"');
      }
    });

    it("answers in no channel and goes to no team or person before its release", async () => {
      const boss = await pageOf(owner);
      const agent = await make(boss);
      const before = line.calls;
      await boss.call("sendMessage", {
        conversationId: general,
        text: `@${agent.handle} oi`,
      });
      await settle();
      await expect(replies(agent.id)).resolves.toStrictEqual([]);
      expect(line.calls).toBe(before);

      const none = { add: [], remove: [] };
      await sql.query(
        "INSERT INTO teams (id, name, created_at, updated_at) VALUES ('team-one', 'Vendas', 1, 1)"
      );
      const channels = new PostgresChannels(pool, pages.chat);
      const teams = new PostgresTeams(pool);
      const administration = new PostgresAdministration(pool);
      // Where it is fixed, then what giving it to a team and to a person says.
      const give = async (): Promise<unknown[]> => {
        const agentIds = [agent.id];
        await channels.setChannelMembers(owner, { agentIds, id: general });
        await channels.createChannel(owner, { agentIds, name: "sala" });
        const { rows } = await sql.query<{ name: string }>(
          "SELECT name FROM conversations WHERE kind = 'channel' AND $1 = ANY(agent_ids)",
          [agent.id]
        );
        return [
          rows.length,
          await refusal(
            teams.setGrants(owner.id, "team-one", {
              agents: { add: agentIds, remove: [] },
              channels: none,
            })
          ),
          await refusal(
            administration.setPersonAccess(
              owner.id,
              picked.id,
              { ...PICKED, agents: agentIds },
              2,
              PICKED
            )
          ),
        ];
      };
      const [pins, ...grants] = await give();
      expect(pins).toBe(0);
      expect(grants).not.toContain("ok");
      const { agents } = await teams.effectiveAccess(owner.id, member.id);
      expect(agents.map((a) => a.id)).not.toContain(agent.id);

      await boss.call("releaseAgent", { id: agent.id });
      await sql.query("DELETE FROM conversations WHERE name = 'sala'");
      await expect(give()).resolves.toStrictEqual([2, "ok", "ok"]);
      await sql.query("UPDATE people SET access = $2 WHERE id = $1", [
        picked.id,
        PICKED,
      ]);
    });

    it("reads what names it, and what is open to every agent only after its release", async () => {
      const boss = await pageOf(owner);
      const agent = await make(boss);
      const documents = new PostgresDocuments(pool, {
        extract: async (_type, bytes) =>
          await Promise.resolve(bytes.toString()),
      });
      const skills = new PostgresSkills(pool);
      const share = async (
        name: string,
        agents: Record<string, "read">
      ): Promise<void> => {
        await documents.saveFolder(owner.id, {
          access: {
            ...noAccess(),
            agents,
            allAgents: "read",
            everyone: "view",
          },
          name,
          parentId: null,
          rule: "",
        });
        await skills.save(owner.id, {
          agents: Object.keys(agents),
          body: `What ${name} says.`,
          description: `About ${name}`,
          name,
        });
      };
      // What it was offered and read in one answer: everything the service got.
      const answer = async (...looks: typeof line.looks): Promise<string> => {
        line.asked = [];
        // A copy: the service takes each one out as it answers.
        line.looks = [...looks];
        const dm = await boss.call<string>("openDm", { agentId: agent.id });
        await boss.call("sendMessage", { conversationId: dm, text: "Oi" });
        await settle();
        const last = await replies(agent.id);
        expect(last.at(-1)).toStrictEqual({ reason: null, status: "done" });
        expect(line.asked).toHaveLength(looks.length + 1);
        return line.asked.join("\n");
      };
      const everything = [
        { args: { folder: null }, name: "docs_list" },
        { args: { query: "" }, name: "list_skills" },
        { args: { skill: "openly" }, name: "read_skill" },
      ];

      await share("openly", {});
      const nothing = await answer();
      expect(nothing).not.toMatch(/"(?:docs_list|list_skills)"/u);

      await share("byname", { [agent.id]: "read" });
      const named = await answer(...everything);
      expect(named).toMatch(/byname/u);
      expect(named).toMatch(/About byname/u);
      expect(named).not.toMatch(/About openly|What openly says/u);
      expect(named.replaceAll(/skill\W+openly/gu, "")).not.toContain("openly");

      await boss.call("releaseAgent", { id: agent.id });
      const all = await answer(...everything);
      // The folder too, whose name no skill's list says.
      expect(all).toMatch(/openly[^}]*fileCount/u);
      expect(all).toMatch(/About openly/u);
      expect(all).toMatch(/What openly says/u);
    });

    it("is released once, by whoever manages agents, and then belongs to the team", async () => {
      const boss = await pageOf(owner);
      const helper = await pageOf(keeper);
      const other = await pageOf(member);
      const narrow = await pageOf(picked);
      const agent = await make(boss);
      await expect(
        refusal(other.call("releaseAgent", { id: agent.id }))
      ).resolves.toBe(L("server.postgresAgents.notAllowed"));
      expect(agentNews(other, agent.id)).toStrictEqual([]);

      await helper.call("releaseAgent", { id: agent.id });
      await helper.call("releaseAgent", { id: agent.id });
      await waitFor("the agent", () => agentNews(other, agent.id).length > 0);
      const [news, ...more] = agentNews(other, agent.id);
      expect(more).toStrictEqual([]);
      expect(news).toMatchObject({ instructions: "", name: agent.name });
      expect(news).not.toHaveProperty("testing");
      // What else shows it is read again.
      const kinds = other.events().map((e) => e.type);
      expect(kinds).toStrictEqual(
        expect.arrayContaining(["docs", "skills_changed"])
      );
      await expect(
        other.call("openDm", { agentId: agent.id })
      ).resolves.toBeTypeOf("string");
      // Someone who sees only some agents still needs it given to them.
      await expect(
        refusal(narrow.call("openDm", { agentId: agent.id }))
      ).resolves.toBe(L("server.postgresAgents.notFound"));

      await other.call("sendMessage", {
        conversationId: general,
        text: `@${agent.handle} agora sim`,
      });
      await settle();
      await expect(replies(agent.id)).resolves.toMatchObject([
        { status: "done" },
      ]);
      const log = await new PostgresAdministration(pool).audit(owner.id);
      expect(
        log.filter((e) => e.kind === "agent.released" && e.target === agent.id)
      ).toMatchObject([{ actor: keeper.id, detail: { fields: ["testing"] } }]);
    });

    it("leaves whoever stops managing agents, with the reply under way, until the permission or its release", async () => {
      const boss = await pageOf(owner);
      const helper = await pageOf(keeper);
      const agent = await make(boss);
      const dm = await helper.call<string>("openDm", { agentId: agent.id });
      line.held = true;
      const before = line.calls;
      await helper.call("sendMessage", { conversationId: dm, text: "Oi" });
      await waitFor("the call", () => line.calls > before);
      await holdRole(keeper.id, false);
      line.held = false;
      await settle();
      await expect(replies(agent.id)).resolves.toStrictEqual([
        { reason: "revoked", status: "refused" },
      ]);
      const { rows: said } = await sql.query(
        "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent'",
        [dm]
      );
      expect(said).toStrictEqual([]);
      const lost = await pageOf(keeper);
      const snapshot = await lost.call<Snapshot>("snapshot");
      expect(snapshot.agents.map((a) => a.id)).not.toContain(agent.id);
      expect(snapshot.conversations.map((c) => c.id)).not.toContain(dm);
      await expect(
        refusal(lost.call("sendMessage", { conversationId: dm, text: "?" }))
      ).resolves.not.toBe("ok");
      await expect(
        refusal(lost.call("releaseAgent", { id: agent.id }))
      ).resolves.toBe(L("server.postgresAgents.notAllowed"));

      // Its conversation shows again, on a page opened anew. A page that never
      // lost it stays open.
      const returns = async (page: Page): Promise<Page> => {
        await waitFor("the page to open again", () => page.ended());
        const back = await pageOf(keeper);
        const { conversations } = await back.call<Snapshot>("snapshot");
        expect(conversations.map((c) => c.id)).toContain(dm);
        return back;
      };
      await holdRole(keeper.id, true);
      const kept = await returns(lost);
      await holdRole(picked.id, true);
      await holdRole(picked.id, false);
      expect(kept.ended()).toBeFalsy();
      // Nor does a page still to be told what its person sees.
      const opening = await pageOf(keeper, true);
      await pages.peopleChanged();
      const { conversations } = await opening.call<Snapshot>("snapshot");
      expect(conversations.map((c) => c.id)).toContain(dm);
      expect(opening.ended()).toBeFalsy();
      await holdRole(keeper.id, false);
      const waiting = await pageOf(keeper);
      await waiting.call("snapshot");
      await boss.call("releaseAgent", { id: agent.id });
      await returns(waiting);
      await holdRole(keeper.id, true);
    });

    it("is made, changed and released from a phone, by whoever may", async () => {
      const app = await phoneApp();
      const hangUps: (() => void)[] = [];
      const phoneOf = (who: Person) => {
        const link = new app.Link(base, who.id, null, undefined, app.fetchHttp);
        hangUps.push(link.incoming(() => {}));
        const releases = new app.AgentReleases(
          {
            request: async (method, params) => await link.call(method, params),
          },
          () => {}
        );
        const create = async (
          chosen: Partial<PhoneAgentFields>
        ): Promise<string> => {
          serial += 1;
          const fields = {
            ...app.firstAsked,
            instructions: "Ajude a equipe.",
            name: `Phone ${serial}`,
            ...chosen,
          };
          const made = await link.call(
            "createAgent",
            app.creation(fields, false)
          );
          return app.Agent.decode(made).id;
        };
        return { create, link, releases };
      };
      const boss = await pageOf(owner);
      const seen = async (id: string): Promise<Agent | undefined> => {
        const { agents } = await boss.call<Snapshot>("snapshot");
        return agents.find((a) => a.id === id);
      };
      try {
        const phone = phoneOf(keeper);
        const other = phoneOf(member);
        // As the form opens: in test, and without the wiki.
        const id = await phone.create({});
        await expect(seen(id)).resolves.toMatchObject({
          testing: true,
          wiki: "none",
        });
        const reader = await seen(
          await phone.create({ testing: false, wiki: "read" })
        );
        expect(reader?.wiki).toBe("read");
        expect(reader?.testing).toBeUndefined();

        // Another field leaves the wiki as it is, and the wiki goes alone.
        const edit = async (
          of: string,
          change: (was: PhoneAgentFields) => PhoneAgentFields
        ): Promise<void> => {
          const was = app.agentFields(app.Agent.decode(await seen(of)), []);
          const params = app.changes(of, was, change(was));
          await phone.link.call("updateAgent", params ?? {});
        };
        const readerId = reader?.id ?? "";
        await edit(readerId, (was) => ({ ...was, role: "Leitura" }));
        await expect(seen(readerId)).resolves.toMatchObject({
          role: "Leitura",
          wiki: "read",
        });
        await edit(readerId, (was) => app.withWiki(was, was, false));
        await expect(seen(readerId)).resolves.toMatchObject({
          role: "Leitura",
          wiki: "none",
        });
        await edit(id, (was) => app.withWiki(was, was, true));
        await expect(seen(id)).resolves.toMatchObject({
          testing: true,
          wiki: "read",
        });

        // Whoever doesn't manage agents is refused all of it, with the reason.
        const refused = L("server.postgresAgents.notAllowed");
        await expect(refusal(other.create({}))).resolves.toBe(refused);
        await expect(
          refusal(other.link.call("updateAgent", { id, wiki: "none" }))
        ).resolves.toBe(refused);
        await expect(refusal(other.releases.release(id))).resolves.toBe(
          refused
        );
        await expect(seen(id)).resolves.toMatchObject({
          testing: true,
          wiki: "read",
        });

        await expect(phone.releases.release(id)).resolves.toBeTruthy();
        const released = await seen(id);
        expect(released?.testing).toBeUndefined();
        expect(released?.wiki).toBe("read");
      } finally {
        for (const hangUp of hangUps) {
          hangUp();
        }
      }
    }, 90_000);

    it("is taken from the selection of whoever does not manage agents, and nothing else is", async () => {
      const boss = await pageOf(owner);
      const agent = await make(boss);
      const shown = await make(boss, false);
      const sees = async (who: Person, access: unknown): Promise<unknown> => {
        const { rows } = await sql.query<{ now: unknown }>(
          "SELECT effective_access($1, $2::jsonb) AS now",
          [who.id, JSON.stringify(access)]
        );
        return rows[0]?.now;
      };
      const given = { ...PICKED, agents: ["gone", agent.id, shown.id] };
      await expect(sees(picked, given)).resolves.toStrictEqual({
        ...given,
        agents: ["gone", shown.id],
      });
      await expect(sees(keeper, given)).resolves.toStrictEqual(given);
      // What its team gives stays, and a selection it can't read gives no more.
      await sql.query(
        "INSERT INTO teams (id, name, created_at, updated_at) VALUES ('team-kept', 'Suporte', 1, 1)"
      );
      await sql.query(
        "INSERT INTO team_people (team_id, person_id, added_at) VALUES ('team-kept', $1, 1)",
        [picked.id]
      );
      await sql.query(
        "INSERT INTO team_agents (team_id, agent_id, granted_at) VALUES ('team-kept', $1, 1)",
        [shown.id]
      );
      await expect(
        sees(picked, { ...PICKED, agents: [agent.id] })
      ).resolves.toStrictEqual({ ...PICKED, agents: [shown.id] });
      await sql.query("DELETE FROM teams WHERE id = 'team-kept'");
      await expect(
        sees(picked, { ...PICKED, agents: agent.id })
      ).resolves.toStrictEqual({ ...PICKED, agents: agent.id });
      // Released, it is seen by whoever has it in their selection.
      await boss.call("releaseAgent", { id: agent.id });
      await expect(sees(picked, given)).resolves.toStrictEqual(given);
    });

    it("agrees with the permissions about who manages agents", async () => {
      const boss = await pageOf(owner);
      const agent = await make(boss);
      const compare = async (): Promise<string[]> => {
        const held = await permissionsOfEveryone(sql);
        const { rows } = await sql.query<{
          access: PersonAccess | null;
          id: string;
          manages: boolean;
        }>(
          "SELECT id, manages_agents(id) AS manages, effective_access(id, access) AS access FROM people WHERE active ORDER BY id"
        );
        for (const { access, id, manages } of rows) {
          expect([id, manages]).toStrictEqual([
            id,
            held.get(id)?.includes("manage_agents"),
          ]);
          const hides = access?.hidden?.includes(agent.id) === true;
          expect([id, hides]).toStrictEqual([
            id,
            !manages && access?.mode !== "picked",
          ]);
        }
        return rows.filter((r) => r.manages).map((r) => r.id);
      };
      await expect(compare()).resolves.toStrictEqual(
        [admin.id, keeper.id, owner.id].toSorted()
      );
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        [...MEMBER_DEFAULTS, "manage_agents"],
      ]);
      await expect(compare()).resolves.toHaveLength(PEOPLE.size);
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        [...MEMBER_DEFAULTS],
      ]);
    });
  }
);
