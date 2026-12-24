// The AI providers of an installation on PostgreSQL (docs/adr/0010): who may
// connect them, where their keys can and can't be seen, what an agent answers
// through, and what happens to all of it when a provider goes, the server
// restarts, its own key changes or a copy is restored. The providers are
// transports of the test's own. Real PostgreSQL in Docker: only with
// POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Pool } from "pg";
import type { PoolClient } from "pg";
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

import { isRecord } from "../src/core/ai/service";
import type { HttpAnswer, Probe, Transport } from "../src/core/ai/service";
import {
  PostgresAdministration,
  shareAdministration,
} from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresAiConnections } from "../src/core/postgres/ai-connections";
import { aiKeys } from "../src/core/postgres/ai-keys";
import type { ChatDelivery } from "../src/core/postgres/chat";
import { loadMigrations, migrate } from "../src/core/postgres/migrations";
import { PostgresPeople } from "../src/core/postgres/people";
import { reconcile } from "../src/core/postgres/restore";
import { answerRpc } from "../src/core/postgres/server-messages";
import { PostgresTeamHistory } from "../src/core/postgres/team-history";
import { ThreadSummaries } from "../src/core/postgres/thread-summaries";
import { AdministrationRefusal } from "../src/shared/administration";
import { AGENT_LIMITS, AgentRefusal } from "../src/shared/agents";
import { AI_CATALOG } from "../src/shared/ai-providers";
import type { AiChoice } from "../src/shared/ai-providers";
import { L } from "../src/shared/lang";
import { noPrograms } from "./helpers/fake-claude";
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

const KEY = "fixture-anthropic-key-that-opens-nothing-AbC1";
const OTHER_KEY = "fixture-anthropic-key-that-opens-nothing-XyZ2";
const GEMINI_KEY = "fixture-gemini-key-that-opens-nothing-QrS3";
const ENV_KEY = "fixture-server-key-that-opens-nothing-TuV4";
const CLAUDE: AiChoice = {
  model: AI_CATALOG.anthropic.models[0].id,
  provider: "anthropic",
};
const GEMINI: AiChoice = {
  model: AI_CATALOG.gemini.models[0].id,
  provider: "gemini",
};
const MIGRATION = 55;
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

interface Sent {
  body: Record<string, unknown>;
  headers: string;
  url: string;
}
type Answering = (sent: Sent) => unknown;

const claudeSays = (content: unknown[], stop = "end_turn"): unknown => ({
  content,
  stop_reason: stop,
  usage: { input_tokens: 11, output_tokens: 4 },
});
const words = (text: string): unknown => claudeSays([{ text, type: "text" }]);
const lookup = claudeSays(
  [{ id: "call_1", input: {}, name: "wiki_index", type: "tool_use" }],
  "tool_use"
);
const responses = (text: string): unknown => ({
  output: [
    {
      content: [{ text, type: "output_text" }],
      role: "assistant",
      type: "message",
    },
  ],
  status: "completed",
});
const openaiHello = (): unknown => responses("Hello");
const geminiSays = (text: string): unknown => ({
  status: "completed",
  steps: [{ content: [{ text, type: "text" }], type: "model_output" }],
  usage: { total_tokens: 9 },
});

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    if (
      error instanceof AgentRefusal ||
      error instanceof AdministrationRefusal
    ) {
      return error.code;
    }
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

const bodyOf = (text: string): Record<string, unknown> => {
  const body: unknown = JSON.parse(text);
  return isRecord(body) ? body : {};
};

// Everything the database holds, as a dump would have it.
const everything = async (pool: Pool): Promise<string> => {
  const { rows } = await pool.query<{ name: string }>(
    "SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public'"
  );
  const all = await Promise.all(
    rows.map(async ({ name }) => await pool.query(`SELECT * FROM "${name}"`))
  );
  return JSON.stringify(all.map((r) => r.rows as unknown));
};

// A connection that says when it read a table, and gives what it read only
// once released.
const heldAt = (
  client: PoolClient,
  table: string,
  steps: EventTarget,
  release: Promise<unknown>
): PoolClient =>
  new Proxy(client, {
    get: (target, name): unknown => {
      const value: unknown = Reflect.get(target, name, target);
      if (typeof value !== "function") {
        return value;
      }
      return async (...args: unknown[]): Promise<unknown> => {
        const out: unknown = await Reflect.apply(value, target, args);
        if (name === "query" && JSON.stringify(args[0]).includes(table)) {
          steps.dispatchEvent(new Event("read"));
          await release;
        }
        return out;
      };
    },
  });

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "AI providers on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let beta: ProofInstallation;
    let sql: Pool;
    const pools: Pool[] = [];
    const servers: { replies: { stop: () => Promise<void> } }[] = [];
    let logged: unknown[][] = [];
    const keepLog = (...args: unknown[]): void => {
      logged.push(args);
    };
    let joined = 0;

    const server = async (
      o: {
        answer?: Answering;
        env?: Record<string, string>;
        installation?: ProofInstallation;
        probe?: number;
        serverKey?: Buffer;
        timeoutMs?: number;
      } = {}
    ) => {
      const installation = o.installation ?? alpha;
      const pool = await startInstallation(installation);
      pools.push(pool);
      const sent: Sent[] = [];
      const probed: string[] = [];
      const answering = { with: o.answer ?? (() => words("Hello")) };
      const check: { status: number; with?: Probe } = {
        status: o.probe ?? 200,
      };
      const transport: Transport = async (url, init): Promise<HttpAnswer> => {
        const one = {
          body: bodyOf(init.body),
          headers: JSON.stringify(init.headers),
          url,
        };
        sent.push(one);
        const body = await answering.with(one);
        return { json: async () => body, status: 200 };
      };
      const probe: Probe = async (url, init) => {
        probed.push(url);
        return (
          (await check.with?.(url, init)) ?? {
            json: async () => ({}),
            status: check.status,
          }
        );
      };
      const serverKey =
        o.serverKey ?? Buffer.from(installation.secrets.serverKey, "base64");
      const ai = new PostgresAiConnections(pool, {
        env: o.env ?? {},
        keys: aiKeys(serverKey, installation.identity.id),
        probe,
        programs: noPrograms(),
        transport,
      });
      await ai.load();
      const heard: unknown[] = [];
      const wired = agentChat(pool, {
        deliver: (out: ChatDelivery[]) => {
          heard.push(...out);
        },
        limits: { timeoutMs: o.timeoutMs ?? 5000 },
        revocations: revocationsOf(installation),
        service: ai,
      });
      servers.push(wired);
      await wired.replies.start();
      const admin = new PostgresAdministration(pool);
      const people = new PostgresPeople(pool);
      const joins = async (role: "admin" | "member"): Promise<string> => {
        const { code } = await admin.createInvite(FIXTURE.owner, { role });
        const out = await people.join(code, `Fictional ${(joined += 1)}`);
        if ("error" in out) {
          throw new Error(out.error);
        }
        return out.person.id;
      };
      // One question to an agent in its DM, and how it ended.
      const ask = async (agentId: string, text = "Hello?") => {
        const who = { id: FIXTURE.member };
        const dm = await wired.agents.openDm(who.id, agentId);
        await wired.chat.sendMessage(who, { conversationId: dm.id, text });
        await wired.replies.idle();
        await wired.chat.idle();
        const [last] = await wired.replies.replies(who.id, dm.id);
        return last;
      };
      return {
        admin,
        ai,
        answering,
        ask,
        check,
        heard,
        joins,
        pool,
        probed,
        sent,
        ...wired,
      };
    };

    const receiptsOf = async (
      replyId: string | undefined
    ): Promise<unknown[]> => {
      const { rows } = await sql.query<Record<string, unknown>>(
        "SELECT provider, model, tokens, status FROM reply_receipts WHERE reply_id = $1 ORDER BY round",
        [replyId]
      );
      return rows;
    };

    // What is kept, and how many changes the history tells.
    const kept = async (): Promise<unknown[]> => {
      const { rows } = await sql.query<Record<string, unknown>>(
        "SELECT *, (SELECT count(*) FROM activity WHERE kind LIKE 'ai.%') AS told FROM ai_connections ORDER BY provider"
      );
      return rows;
    };

    // Whether a change waits for whoever reads the keys, as every call does.
    const waits = async (change: () => Promise<void>): Promise<boolean> => {
      const reader = await sql.connect();
      try {
        await reader.query("BEGIN");
        await shareAdministration(reader);
        const changing = change();
        const waiting = async (): Promise<boolean> => {
          const { rows } = await sql.query(
            "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
          );
          return rows.length > 0;
        };
        const until = Date.now() + 5000;
        let found = await waiting();
        while (!found && Date.now() < until) {
          await delay(20);
          found = await waiting();
        }
        await reader.query("COMMIT");
        await changing;
        return found;
      } finally {
        reader.release();
      }
    };

    beforeAll(async () => {
      process.env.TUCANO_LOCALE = "en";
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-ai-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first, second] = loadProof(root);
      if (first === undefined || second === undefined) {
        throw new Error("Two installations are needed");
      }
      alpha = first;
      beta = second;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
    }, 300_000);

    beforeEach(() => {
      logged = [];
      for (const level of ["log", "info", "warn", "error"] as const) {
        vi.spyOn(console, level).mockImplementation(keepLog);
      }
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      for (const s of servers.splice(0)) {
        await s.replies.stop();
      }
      await sql.query("DELETE FROM ai_connections");
      await sql.query("DELETE FROM ai_default");
      // One test's questions never count against another's limit.
      await sql.query("DELETE FROM agent_replies");
      await sql.query("UPDATE agents SET ai_provider = NULL, ai_model = NULL");
    });

    afterAll(async () => {
      for (const pool of pools.splice(0)) {
        await pool.end().catch(() => {});
      }
      await sql?.end().catch(() => {});
      if (root && existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root) {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    it("lets only the owner and administrators touch providers, and whoever manages agents pick one", async () => {
      const s = await server();
      const [boss, member, manager] = [
        await s.joins("admin"),
        await s.joins("member"),
        await s.joins("member"),
      ];
      const { role } = await s.admin.createRole(FIXTURE.owner, {
        name: "Agent keeper",
        permissions: ["manage_agents"],
      });
      await s.admin.changePersonRoles(FIXTURE.owner, manager, {
        add: [role.id],
        remove: [],
      });

      for (const who of [member, manager, "nobody"]) {
        const attempts = [
          s.ai.settings(who),
          s.ai.connect(who, { key: KEY, provider: "anthropic" }),
          s.ai.check(who, "anthropic"),
          s.ai.remove(who, "anthropic"),
          s.ai.setDefault(who, CLAUDE),
        ];
        await expect(Promise.all(attempts.map(refusal))).resolves.toStrictEqual(
          attempts.map(() => "not-allowed")
        );
      }
      // A refused person never makes the server call a provider.
      expect(s.probed).toStrictEqual([]);

      await s.ai.connect(boss, { key: KEY, provider: "anthropic" });
      await s.ai.connect(FIXTURE.owner, {
        key: GEMINI_KEY,
        provider: "gemini",
      });
      await expect(refusal(s.ai.options(member))).resolves.toBe("not-allowed");
      await expect(s.ai.options(manager)).resolves.toStrictEqual({
        accounts: [],
        default: CLAUDE,
        providers: ["anthropic", "gemini"],
      });

      const made = await s.agents.create(manager, {
        ai: GEMINI,
        handle: "picks",
        name: "Picks",
      });
      expect(made.ai).toStrictEqual(GEMINI);
      const seenBy = async (who: string) => {
        const list = await s.agents.list(who);
        return list.find((a) => a.id === made.id);
      };
      await expect(seenBy(manager)).resolves.toMatchObject({ ai: GEMINI });
      await expect(seenBy(member)).resolves.not.toHaveProperty("ai");
      await expect(
        refusal(s.agents.update(member, made.id, { ai: CLAUDE }))
      ).resolves.toBe("not-allowed");
      // An update that doesn't say it keeps it; null gives it back.
      const renamed = await s.agents.update(manager, made.id, { name: "Pick" });
      expect(renamed.ai).toStrictEqual(GEMINI);
      const back = await s.agents.update(manager, made.id, { ai: null });
      expect(back).not.toHaveProperty("ai");
      for (const wrong of [
        { ...CLAUDE, url: "https://example.com" },
        { model: "made-up", provider: "anthropic" },
        "anthropic",
      ]) {
        const attempt = s.agents.update(manager, made.id, { ai: wrong });
        await expect(refusal(attempt)).resolves.toBe("invalid");
      }
      const absent = {
        model: AI_CATALOG.deepseek.models[0].id,
        provider: "deepseek",
      };
      await expect(
        refusal(s.agents.update(manager, made.id, { ai: absent }))
      ).resolves.toBe(L("core.ai.notConnected"));
    }, 60_000);

    it("keeps a key only once its provider took it, and shows it nowhere", async () => {
      const s = await server({ probe: 401 });
      const connecting = async () => {
        await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      };
      await expect(refusal(connecting())).resolves.toBe(
        L("core.ai.keyRefused")
      );
      s.check.status = 503;
      await expect(refusal(connecting())).resolves.toBe(
        L("core.ai.checkFailed")
      );
      await expect(
        refusal(
          s.ai.connect(FIXTURE.owner, { key: "a b", provider: "anthropic" })
        )
      ).resolves.toBe(L("core.ai.keyInvalid"));
      await expect(
        refusal(
          s.ai.connect(FIXTURE.owner, {
            key: "k".repeat(513),
            provider: "anthropic",
          })
        )
      ).resolves.toBe(L("core.ai.keyTooLong", { max: 512 }));
      await expect(s.ai.settings(FIXTURE.owner)).resolves.toMatchObject({
        connections: [],
      });
      expect(s.ai.state()).toBe("unavailable");

      s.check.status = 200;
      await connecting();
      expect(s.ai.state()).toBe("available");
      const settings = await s.ai.settings(FIXTURE.owner);
      expect(settings.connections[0]?.checkedAt).toBeGreaterThan(0);
      expect(settings).toStrictEqual({
        accounts: [],
        connections: [
          {
            agents: 0,
            checkedAt: settings.connections[0]?.checkedAt,
            last4: "AbC1",
            provider: "anthropic",
            source: "settings",
            state: "ready",
          },
        ],
        default: CLAUDE,
      });
      const agent = await s.agents.create(FIXTURE.owner, {
        ai: CLAUDE,
        handle: "quiet-key",
        name: "Quiet",
      });
      await expect(s.ask(agent.id)).resolves.toMatchObject({ status: "done" });
      expect(s.sent[0]?.headers).toContain(KEY);
      await s.ai.connect(FIXTURE.owner, {
        key: OTHER_KEY,
        provider: "anthropic",
      });
      await s.ai.check(FIXTURE.owner, "anthropic");
      await s.ai.setDefault(FIXTURE.owner, {
        ...CLAUDE,
        model: AI_CATALOG.anthropic.models[1]?.id,
      });
      await s.ai.remove(FIXTURE.owner, "anthropic");

      const history = await new PostgresTeamHistory(s.pool).activity(
        FIXTURE.owner,
        { kind: "ai" }
      );
      // Connecting also set the first default, at the same instant.
      expect(
        history
          .slice(0, 6)
          .map((e) => e.kind)
          .toSorted()
      ).toStrictEqual([
        "ai.checked",
        "ai.connected",
        "ai.default",
        "ai.default",
        "ai.removed",
        "ai.replaced",
      ]);
      expect(
        history.find((e) => e.kind === "ai.connected")?.detail
      ).toStrictEqual({
        provider: "anthropic",
      });
      const seen = JSON.stringify([
        settings,
        await s.ai.options(FIXTURE.owner),
        history,
        s.heard,
        logged,
      ]);
      for (const text of [seen, await everything(sql)]) {
        expect(text).not.toContain("opens-nothing");
      }
      // Its last characters are the settings screen's alone.
      const audit = await sql.query(
        "SELECT detail FROM activity WHERE kind LIKE 'ai.%'"
      );
      expect(JSON.stringify(audit.rows)).not.toMatch(/AbC1|XyZ2/u);
    }, 60_000);

    it("answers through each agent's own provider and records which, or through the default", async () => {
      const s = await server({
        answer: ({ url }) =>
          url.includes("anthropic") ? words("Claude") : geminiSays("Gemini"),
      });
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      await s.ai.connect(FIXTURE.owner, {
        key: GEMINI_KEY,
        provider: "gemini",
      });
      const own = await s.agents.create(FIXTURE.owner, {
        ai: GEMINI,
        handle: "own-ai",
        name: "Own",
      });
      const plain = await s.agents.create(FIXTURE.owner, {
        handle: "plain-ai",
        name: "Plain",
      });
      const first = await s.ask(own.id);
      const second = await s.ask(plain.id);
      await expect(receiptsOf(first?.id)).resolves.toStrictEqual([
        { ...GEMINI, status: "ok", tokens: 9 },
      ]);
      await expect(receiptsOf(second?.id)).resolves.toStrictEqual([
        { ...CLAUDE, status: "ok", tokens: 15 },
      ]);
      expect(s.sent.map((x) => new URL(x.url).host)).toStrictEqual([
        "generativelanguage.googleapis.com",
        "api.anthropic.com",
      ]);
      expect(s.sent[0]?.headers).not.toContain(KEY);
      // Whoever asked hears nothing of the provider.
      expect(JSON.stringify([first, second])).not.toMatch(/claude|gemini/iu);
    }, 60_000);

    it("finishes a call with the key it left with, and makes the next one with the new key", async () => {
      const s = await server();
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      const agent = await s.agents.create(FIXTURE.owner, {
        handle: "swaps",
        name: "Swaps",
        wiki: "read",
      });
      s.answering.with = async () => {
        if (s.sent.length > 1) {
          return words("Done");
        }
        await s.ai.connect(FIXTURE.owner, {
          key: OTHER_KEY,
          provider: "anthropic",
        });
        return lookup;
      };
      await expect(s.ask(agent.id)).resolves.toMatchObject({ status: "done" });
      expect(s.sent).toHaveLength(2);
      expect(s.sent[0]?.headers).toContain(KEY);
      expect(s.sent[1]?.headers).toContain(OTHER_KEY);
    }, 60_000);

    it("asks for as much thinking as the agent says and its model takes, and waits for it", async () => {
      const s = await server({ timeoutMs: 1500 });
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      await s.ai.connect(FIXTURE.owner, { key: OTHER_KEY, provider: "zai" });
      const agent = await s.agents.create(FIXTURE.owner, {
        ai: CLAUDE,
        effort: "high",
        handle: "ponders",
        name: "Ponders",
      });
      // Longer than an answer with little thinking may take.
      s.answering.with = async () => {
        await delay(2500);
        return words("Thought through");
      };
      await expect(s.ask(agent.id)).resolves.toMatchObject({ status: "done" });
      expect(s.sent.at(-1)?.body).toMatchObject({
        max_tokens: AGENT_LIMITS.outputTokens + 24_576,
        output_config: { effort: "high" },
      });

      await s.agents.update(FIXTURE.owner, agent.id, { effort: "low" });
      await expect(s.ask(agent.id)).resolves.toMatchObject({
        reason: "timeout",
        status: "failed",
      });
      expect(s.sent.at(-1)?.body).toMatchObject({
        output_config: { effort: "low" },
      });

      // Z.ai refuses "medium", so its models get the level below.
      await s.agents.update(FIXTURE.owner, agent.id, {
        ai: { model: AI_CATALOG.zai.models[0].id, provider: "zai" },
        effort: "medium",
      });
      s.answering.with = () => ({
        choices: [
          {
            finish_reason: "stop",
            message: { content: "Hi", role: "assistant" },
          },
        ],
      });
      await expect(s.ask(agent.id)).resolves.toMatchObject({ status: "done" });
      expect(s.sent.at(-1)?.body).toMatchObject({ reasoning_effort: "low" });
    }, 60_000);

    it("never gives one model's words to another in the middle of an answer", async () => {
      const s = await server();
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      await s.ai.connect(FIXTURE.owner, {
        key: GEMINI_KEY,
        provider: "gemini",
      });
      const agent = await s.agents.create(FIXTURE.owner, {
        handle: "moves",
        name: "Moves",
        wiki: "read",
      });
      s.answering.with = async () => {
        await s.agents.update(FIXTURE.owner, agent.id, { ai: GEMINI });
        return lookup;
      };
      await expect(s.ask(agent.id)).resolves.toMatchObject({
        reason: "interrupted",
        status: "failed",
      });
      expect(s.sent).toHaveLength(1);
    }, 60_000);

    it("stops an agent whose provider was removed, on nobody else's account", async () => {
      const s = await server({ env: { TUCANO_OPENAI_API_KEY: ENV_KEY } });
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      // The server's own settings already answered: the default stays there.
      await expect(s.ai.settings(FIXTURE.owner)).resolves.toMatchObject({
        default: null,
        serverModel: "gpt-5.4-mini",
      });
      const agent = await s.agents.create(FIXTURE.owner, {
        ai: CLAUDE,
        handle: "orphan",
        name: "Orphan",
      });
      await expect(s.ai.settings(FIXTURE.owner)).resolves.toMatchObject({
        connections: [{ agents: 0 }, { agents: 1, provider: "anthropic" }],
      });
      await s.ai.remove(FIXTURE.owner, "anthropic");
      await expect(s.ask(agent.id)).resolves.toMatchObject({
        reason: "provider-unavailable",
        status: "failed",
      });
      expect(s.sent).toStrictEqual([]);
      const list = await s.agents.list(FIXTURE.owner);
      const listed = list.find((a) => a.id === agent.id);
      expect(listed?.ai).toStrictEqual(CLAUDE);
      await s.ai.connect(FIXTURE.owner, {
        key: OTHER_KEY,
        provider: "anthropic",
      });
      await expect(s.ask(agent.id)).resolves.toMatchObject({ status: "done" });
    }, 60_000);

    it("goes on with the server's own settings alone, exactly as before", async () => {
      const s = await server({
        answer: () => responses("As ever"),
        env: {
          TUCANO_OPENAI_API_KEY: ENV_KEY,
          TUCANO_OPENAI_MODEL: "gpt-5.5",
        },
      });
      expect(s.ai.state()).toBe("available");
      const agent = await s.agents.create(FIXTURE.owner, {
        handle: "as-ever",
        name: "Ever",
      });
      const reply = await s.ask(agent.id);
      expect(reply).toMatchObject({ status: "done" });
      expect(s.sent[0]).toMatchObject({
        body: { model: "gpt-5.5", store: false },
        url: "https://api.openai.com/v1/responses",
      });
      await expect(receiptsOf(reply?.id)).resolves.toMatchObject([
        { model: "gpt-5.5", provider: "openai" },
      ]);
      await expect(s.ai.settings(FIXTURE.owner)).resolves.toStrictEqual({
        accounts: [],
        connections: [
          { agents: 0, provider: "openai", source: "server", state: "ready" },
        ],
        default: null,
        serverModel: "gpt-5.5",
      });
      await s.ai.setDefault(FIXTURE.owner, null);
      const none = await server();
      await expect(
        refusal(none.ai.setDefault(FIXTURE.owner, null))
      ).resolves.toBe("invalid");
    }, 60_000);

    it("uses the key saved here before the server's own, with no default chosen", async () => {
      const env = {
        TUCANO_OPENAI_API_KEY: ENV_KEY,
        TUCANO_OPENAI_MODEL: "gpt-5.5",
      };
      const s = await server({ answer: openaiHello, env });
      const agent = await s.agents.create(FIXTURE.owner, {
        handle: "saved-first",
        name: "Saved",
      });
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "openai" });
      await expect(s.ai.settings(FIXTURE.owner)).resolves.toMatchObject({
        default: null,
      });
      await expect(s.ask(agent.id)).resolves.toMatchObject({ status: "done" });
      expect(s.sent[0]?.headers).toContain(KEY);
      expect(s.sent[0]?.body.model).toBe("gpt-5.5");

      const stopped = async (on: typeof s) => {
        const before = on.sent.length;
        await expect(on.ask(agent.id)).resolves.toMatchObject({
          reason: "provider-unavailable",
          status: "failed",
        });
        expect(on.sent).toHaveLength(before);
      };
      await sql.query("UPDATE ai_connections SET status = 'review'");
      await stopped(s);
      await s.ai.check(FIXTURE.owner, "openai");
      await expect(s.ask(agent.id)).resolves.toMatchObject({ status: "done" });
      expect(s.sent[1]?.headers).toContain(KEY);
      await s.replies.stop();

      // Nor is the server's key used when the saved one can't be read, by
      // default or for an agent that chose OpenAI itself.
      const other = await server({
        answer: openaiHello,
        env,
        serverKey: Buffer.alloc(32, 7),
      });
      await stopped(other);
      const model = AI_CATALOG.openai.models[0].id;
      await other.agents.update(FIXTURE.owner, agent.id, {
        ai: { model, provider: "openai" },
      });
      await stopped(other);
      await other.agents.update(FIXTURE.owner, agent.id, { ai: null });
      await other.ai.remove(FIXTURE.owner, "openai");
      await expect(other.ask(agent.id)).resolves.toMatchObject({
        status: "done",
      });
      expect(other.sent[0]?.headers).toContain(ENV_KEY);
    }, 60_000);

    it("sums up a thread of a DM through the provider of its own agent", async () => {
      const s = await server({
        answer: ({ url }) =>
          url.includes("anthropic") ? words("Claude") : geminiSays("Gemini"),
      });
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      await s.ai.connect(FIXTURE.owner, {
        key: GEMINI_KEY,
        provider: "gemini",
      });
      const agent = await s.agents.create(FIXTURE.owner, {
        ai: GEMINI,
        handle: "threads",
        name: "Threads",
      });
      const who = { id: FIXTURE.member };
      const dm = await s.agents.openDm(who.id, agent.id);
      const asked = await s.chat.sendMessage(who, {
        conversationId: dm.id,
        text: "A private question",
      });
      await s.replies.idle();
      await new ThreadSummaries(s.pool, s.ai).summarize(
        who.id,
        asked?.id ?? ""
      );
      expect(s.sent.map((x) => new URL(x.url).host)).toStrictEqual([
        "generativelanguage.googleapis.com",
        "generativelanguage.googleapis.com",
      ]);
      expect(JSON.stringify(s.sent[1]?.body)).toContain("A private question");
    }, 60_000);

    it("looks at the files again right before they would leave", async () => {
      const before = await server();
      await before.ai.connect(FIXTURE.owner, {
        key: KEY,
        provider: "deepseek",
      });
      const { models } = AI_CATALOG.deepseek;
      const agent = await before.agents.create(FIXTURE.owner, {
        ai: { model: models[0].id, provider: "deepseek" },
        handle: "late-change",
        name: "Late",
      });
      const who = { id: FIXTURE.member };
      const dm = await before.agents.openDm(who.id, agent.id);
      // Written while nothing answers, then the agent gets a model of words.
      await before.replies.stop();
      await answerRpc(before.chat, who, "sendMessage", {
        conversationId: dm.id,
        images: [{ data: PNG, mime: "image/png", name: "a.png" }],
        shareFiles: true,
        text: "Look",
      });
      const textOnly = models.find((m) => !m.images);
      await before.agents.update(FIXTURE.owner, agent.id, {
        ai: { model: textOnly?.id, provider: "deepseek" },
      });
      const after = await server();
      await after.replies.idle();
      const [last] = await after.replies.replies(who.id, dm.id);
      expect(last).toMatchObject({
        reason: "files-unsupported",
        status: "failed",
      });
      expect(after.sent).toStrictEqual([]);
    }, 60_000);

    it("changes nothing while a call that may read the keys is being sent", async () => {
      const s = await server();
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      const changes = [
        async () => {
          await s.ai.setDefault(FIXTURE.owner, null).catch(() => {});
        },
        async () => {
          await s.ai.check(FIXTURE.owner, "anthropic");
        },
        async () => {
          const key = OTHER_KEY;
          await s.ai.connect(FIXTURE.owner, { key, provider: "anthropic" });
        },
        async () => {
          await s.ai.remove(FIXTURE.owner, "anthropic");
        },
      ];
      for (const change of changes) {
        await expect(waits(change)).resolves.toBeTruthy();
      }
    }, 60_000);

    it("answers after a provider is connected, even when an older read of the providers ends last", async () => {
      const { pool } = await server();
      const steps = new EventTarget();
      const read = once(steps, "read");
      const release = once(steps, "release");
      // The first connection taken holds what it read of the providers.
      let first = true;
      const holding = new Proxy(pool, {
        get: (target, name): unknown => {
          if (name !== "connect") {
            return Reflect.get(target, name, target);
          }
          return async () => {
            const client = await target.connect();
            const held = first;
            first = false;
            return held
              ? heldAt(client, "ai_connections", steps, release)
              : client;
          };
        },
      });
      const ai = new PostgresAiConnections(holding, {
        env: {},
        keys: aiKeys(
          Buffer.from(alpha.secrets.serverKey, "base64"),
          alpha.identity.id
        ),
        probe: async () => ({ json: async () => ({}), status: 200 }),
        programs: noPrograms(),
      });

      const older = ai.load();
      await read;
      const connecting = ai.connect(FIXTURE.owner, {
        key: KEY,
        provider: "anthropic",
      });
      await vi.waitFor(async () => {
        await expect(kept()).resolves.toHaveLength(1);
      }, 5000);
      // Long enough for the newer read to end first, if nothing holds it.
      await delay(300);
      steps.dispatchEvent(new Event("release"));
      await Promise.all([older, connecting]);

      expect(ai.state()).toBe("available");
    }, 60_000);

    it("keeps a key it saved and answers with it, even when reading the providers again fails", async () => {
      const { pool } = await server();
      // Who asks, the change, and only then the read that fails.
      let taken = 0;
      const failing = new Proxy(pool, {
        get: (target, name): unknown => {
          if (name !== "connect") {
            return Reflect.get(target, name, target);
          }
          return async () => {
            taken += 1;
            if (taken === 3) {
              throw new Error("The database went away");
            }
            return await target.connect();
          };
        },
      });
      const ai = new PostgresAiConnections(failing, {
        env: {},
        keys: aiKeys(
          Buffer.from(alpha.secrets.serverKey, "base64"),
          alpha.identity.id
        ),
        probe: async () => ({ json: async () => ({}), status: 200 }),
        programs: noPrograms(),
      });
      await ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      expect(taken).toBe(3);
      await expect(kept()).resolves.toHaveLength(1);
      expect(ai.state()).toBe("available");
    }, 60_000);

    it("keeps nothing for an administrator suspended while the provider was checking, even if already back", async () => {
      const s = await server();
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      const before = await kept();
      const changes = [
        async (by: string) => {
          await s.ai.connect(by, { key: OTHER_KEY, provider: "anthropic" });
        },
        async (by: string) => {
          await s.ai.connect(by, { key: OTHER_KEY, provider: "gemini" });
        },
        async (by: string) => {
          await s.ai.check(by, "anthropic");
        },
      ];
      for (const change of changes) {
        for (const back of [false, true]) {
          const admin = await s.joins("admin");
          s.check.with = async () => {
            await s.admin.suspendPerson(FIXTURE.owner, admin);
            if (back) {
              await s.admin.reactivatePerson(FIXTURE.owner, admin);
            }
            return { json: async () => ({}), status: 200 };
          };
          await expect(refusal(change(admin))).resolves.toBe("not-allowed");
          await expect(kept()).resolves.toStrictEqual(before);
        }
      }
      // What they ask for once back is theirs to do.
      const admin = await s.joins("admin");
      await s.admin.suspendPerson(FIXTURE.owner, admin);
      await s.admin.reactivatePerson(FIXTURE.owner, admin);
      s.check.with = async () => ({ json: async () => ({}), status: 200 });
      await s.ai.check(admin, "anthropic");
      await expect(kept()).resolves.not.toStrictEqual(before);
    }, 60_000);

    it("gives up on a check the provider doesn't answer within 15 seconds", async () => {
      const s = await server();
      const late = new AbortController();
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) =>
        ms === 15_000 ? late.signal : timeout(ms)
      );
      s.check.with = async (_url, { signal }) => {
        const gone = once(signal, "abort");
        late.abort();
        await gone;
        throw new Error("aborted");
      };
      await expect(
        refusal(
          s.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" })
        )
      ).resolves.toBe(L("core.ai.checkFailed"));
      await expect(s.ai.settings(FIXTURE.owner)).resolves.toMatchObject({
        connections: [],
      });
    }, 60_000);

    it("says before sending that a model doesn't take the files", async () => {
      const s = await server();
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "deepseek" });
      const textOnly = AI_CATALOG.deepseek.models.find((m) => !m.images);
      const agent = await s.agents.create(FIXTURE.owner, {
        ai: { model: textOnly?.id, provider: "deepseek" },
        handle: "no-pictures",
        name: "Reader",
      });
      const who = { id: FIXTURE.member };
      const dm = await s.agents.openDm(who.id, agent.id);
      const send = answerRpc(s.chat, who, "sendMessage", {
        conversationId: dm.id,
        images: [{ data: PNG, mime: "image/png", name: "a.png" }],
        shareFiles: true,
        text: "Look",
      });
      await expect(refusal(send)).resolves.toBe(
        L("core.ai.filesUnsupported", { name: "Reader" })
      );
      expect(s.sent).toStrictEqual([]);
    }, 60_000);

    it("refuses before sending a picture its provider doesn't take, and says why", async () => {
      const s = await server();
      await s.ai.connect(FIXTURE.owner, { key: KEY, provider: "zai" });
      const agent = await s.agents.create(FIXTURE.owner, {
        ai: { model: AI_CATALOG.zai.models[0].id, provider: "zai" },
        handle: "strict-pictures",
        name: "Strict",
      });
      const who = { id: FIXTURE.member };
      const dm = await s.agents.openDm(who.id, agent.id);
      const send = async (bytes: Buffer): Promise<string> =>
        await refusal(
          answerRpc(s.chat, who, "sendMessage", {
            conversationId: dm.id,
            // What a page says of a file proves nothing.
            images: [
              {
                data: bytes.toString("base64"),
                mime: "image/png",
                name: "a.png",
              },
            ],
            shareFiles: true,
            text: "Look",
          })
        );
      const png = Buffer.from(PNG, "base64");
      await expect(send(Buffer.from("GIF89a fictional"))).resolves.toBe(
        L("core.ai.pictureFormat", { formats: "JPEG, PNG", name: "Strict" })
      );
      await expect(
        send(Buffer.concat([png, Buffer.alloc(5_000_000)]))
      ).resolves.toBe(L("core.ai.pictureSize", { mb: 5, name: "Strict" }));
      expect(s.sent).toStrictEqual([]);
      await expect(send(png)).resolves.toBe("ok");
      await s.replies.idle();
      expect(s.sent).toHaveLength(1);
    }, 60_000);

    it("comes back after a restart, and stops clearly under another server key", async () => {
      const before = await server();
      await before.ai.connect(FIXTURE.owner, {
        key: KEY,
        provider: "anthropic",
      });
      const agent = await before.agents.create(FIXTURE.owner, {
        handle: "restarts",
        name: "Restarts",
      });
      await before.replies.stop();
      const after = await server();
      expect(after.ai.state()).toBe("available");
      await expect(after.ask(agent.id)).resolves.toMatchObject({
        status: "done",
      });
      expect(after.sent[0]?.headers).toContain(KEY);
      await after.replies.stop();

      const changed = await server({ serverKey: Buffer.alloc(32, 7) });
      await expect(changed.ask(agent.id)).resolves.toMatchObject({
        reason: "provider-unavailable",
        status: "failed",
      });
      expect(changed.sent).toStrictEqual([]);
      const { connections } = await changed.ai.settings(FIXTURE.owner);
      expect(connections).toMatchObject([{ state: "unreadable" }]);
      await expect(
        refusal(changed.ai.check(FIXTURE.owner, "anthropic"))
      ).resolves.toBe(L("core.ai.unreadable"));
      await changed.ai.connect(FIXTURE.owner, {
        key: OTHER_KEY,
        provider: "anthropic",
      });
      await expect(changed.ask(agent.id)).resolves.toMatchObject({
        status: "done",
      });
    }, 60_000);

    it("keeps two installations apart, even with a row copied from one to the other", async () => {
      const a = await server();
      const b = await server({ installation: beta });
      await a.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
      await expect(b.ai.settings(FIXTURE.owner)).resolves.toMatchObject({
        connections: [],
      });

      const other = new Pool(connection(beta, "admin"));
      try {
        const { rows } = await sql.query<Record<string, unknown>>(
          "SELECT * FROM ai_connections"
        );
        const [row] = rows;
        await other.query(
          "INSERT INTO ai_connections SELECT * FROM json_populate_record(NULL::ai_connections, $1)",
          [JSON.stringify(row)]
        );
        await expect(b.ai.settings(FIXTURE.owner)).resolves.toMatchObject({
          connections: [{ state: "unreadable" }],
        });
        // Nor in its own database, moved to another provider's row.
        await sql.query("UPDATE ai_connections SET provider = 'gemini'");
        await expect(a.ai.settings(FIXTURE.owner)).resolves.toMatchObject({
          connections: [{ provider: "gemini", state: "unreadable" }],
        });

        // A restored copy waits for an administrator to check its keys.
        await other.query("DELETE FROM ai_connections");
        await b.ai.connect(FIXTURE.owner, { key: KEY, provider: "anthropic" });
        await reconcile(other, revocationsOf(beta), Date.now());
        const agent = await b.agents.create(FIXTURE.owner, {
          handle: "restored",
          name: "Restored",
        });
        await expect(b.ai.settings(FIXTURE.owner)).resolves.toMatchObject({
          connections: [{ state: "review" }],
        });
        await expect(b.ask(agent.id)).resolves.toMatchObject({
          reason: "provider-unavailable",
        });
        expect(b.sent).toStrictEqual([]);
        await b.ai.check(FIXTURE.owner, "anthropic");
        await expect(b.ask(agent.id)).resolves.toMatchObject({
          status: "done",
        });
      } finally {
        await other.end();
      }
    }, 60_000);

    it("migrates an installation with agents and receipts, changing nothing they do", async () => {
      const { drop, pool } = await scratchDatabase(alpha, sql);
      try {
        const all = loadMigrations();
        await migrate(
          pool,
          all.filter((m) => m.version < MIGRATION)
        );
        await pool.query(`
          INSERT INTO people (id, name, role, created_at) VALUES ('p', 'Reader', 'owner', 1);
          INSERT INTO conversations (id, kind, name, owner, created_at) VALUES ('c', 'dm', 'a', 'p', 1);
          INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('a', 'Old', 'old', 1, 1);
          INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ('m', 'c', 'person', 'p', 'Question', 1);
          INSERT INTO agent_replies (id, agent_id, conversation_id, request_id, requested_by, created_at, status) VALUES ('r', 'a', 'c', 'm', 'p', 1, 'done');
          INSERT INTO reply_receipts (reply_id, round, model, tokens, ms, status) VALUES ('r', 1, 'gpt-5.4-mini', 10, 5, 'ok')`);
        await migrate(pool, all);
        const read = async (query: string): Promise<unknown[]> => {
          const { rows } = await pool.query<Record<string, unknown>>(query);
          return rows;
        };
        await expect(
          read("SELECT ai_provider, ai_model FROM agents")
        ).resolves.toStrictEqual([{ ai_model: null, ai_provider: null }]);
        await expect(
          read("SELECT provider, model FROM reply_receipts")
        ).resolves.toStrictEqual([
          { model: "gpt-5.4-mini", provider: "openai" },
        ]);
        await expect(
          read("SELECT * FROM ai_connections")
        ).resolves.toStrictEqual([]);
        await expect(read("SELECT * FROM ai_default")).resolves.toStrictEqual(
          []
        );
        await expect(
          pool.query("UPDATE agents SET ai_provider = 'openai'")
        ).rejects.toThrow(/agents_ai_check/u);
      } finally {
        await drop();
      }
    }, 60_000);
  }
);
