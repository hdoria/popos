// The month's limit on AI use (src/core/postgres/ai-limit.ts,
// docs/postgres-reports.md#monthly-limit): what a call takes and gives back,
// what stops at the limit, who may set it and what the pages read of it. That
// every way of asking meets it is in postgres-ai-audience. The AI services are
// the test's own: nothing reaches the network. Real PostgreSQL in Docker: only
// with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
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
  test,
  vi,
} from "vitest";

import { planService } from "../src/core/ai/plan-service";
import { replayedTools } from "../src/core/ai/service";
import type {
  AgentService,
  ReplyOutcome,
  ReplyRequest,
  Transport,
} from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { PostgresAiConnections } from "../src/core/postgres/ai-connections";
import { aiKeys } from "../src/core/postgres/ai-keys";
import { limited, monthOf, roomFor } from "../src/core/postgres/ai-limit";
import { measured } from "../src/core/postgres/ai-usage";
import type { AiUse } from "../src/core/postgres/ai-usage";
import { drizzleOn } from "../src/core/postgres/drizzle";
import { loadMigrations, migrate } from "../src/core/postgres/migrations";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { transaction } from "../src/core/postgres/transaction";
import { serveAi } from "../src/server/postgres-ai";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveMessageEdits } from "../src/server/postgres-message-edits";
import { serveTeamHistory } from "../src/server/postgres-team-history";
import { AGENT_LIMITS } from "../src/shared/agents";
import { isAiLimit, LEAST_ROOM, MAX_AI_LIMIT } from "../src/shared/ai-limit";
import type { MonthlyLimit } from "../src/shared/ai-limit";
import { AI_CATALOG } from "../src/shared/ai-providers";
import type { AiChoice } from "../src/shared/ai-providers";
import { L } from "../src/shared/lang";
import type {
  ActivityEntry,
  Agent,
  Person,
  UsageReport,
} from "../src/shared/types";
import { noPrograms } from "./helpers/fake-claude";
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
  scratchDatabase,
  startInstallation,
} from "./helpers/postgres-proof";
import type { ProofInstallation } from "./helpers/postgres-proof";

const MIGRATION = 70;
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
const bia = person("person-bia", "Bia", "member");
const PEOPLE = new Map([owner, admin, bia].map((p) => [p.id, p]));

type Plan = Parameters<typeof planService>[1];

const request: ReplyRequest = {
  input: [{ role: "user", text: "Hello?" }],
  instructions: "Be brief.",
  maxOutputTokens: 100,
  still: async () => await Promise.resolve(true),
};
// The 30 bytes of ["Be brief.",["Hello?"],[],[]] at three a token, the answer's
// 100 and the room above it for thinking.
const ROOM = 10 + 100 + 4096;

const answered = (tokens?: number): ReplyOutcome => ({
  cut: false,
  ok: true,
  text: "Hi",
  ...(tokens === undefined ? {} : { tokens }),
});

const file = (kind: "image" | "pdf", bytes: number) => ({
  data: Buffer.alloc(bytes),
  kind,
  mime: "",
  name: "",
});

const giving = (outcome: ReplyOutcome) =>
  vi.fn<AgentService["reply"]>(async () => await Promise.resolve(outcome));
// A service that holds its answers until told.
const holding = (outcome: ReplyOutcome) => {
  const gate = new EventTarget();
  const reply = vi.fn<AgentService["reply"]>(async () => {
    await once(gate, "go");
    return outcome;
  });
  return {
    go: () => {
      gate.dispatchEvent(new Event("go"));
    },
    reply,
  };
};
const limitOf = async (page: Page): Promise<MonthlyLimit | undefined> => {
  const { limit } = await page.call<UsageReport>("usage");
  return limit;
};

// The month as a sum, without a database: each statement adds or takes away
// what it was given. `taking` runs while a call waits for its room.
const sumOf = (taking = (): void => {}) => {
  const month = { held: 0, tokens: 0 };
  const pool = {
    query: async (sql: string, [, tokens, held]: [string, number, number?]) => {
      if (sql.startsWith("INSERT")) {
        await Promise.resolve();
        taking();
        month.tokens += tokens;
        month.held += tokens;
      } else {
        month.tokens -= tokens;
        month.held -= held ?? 0;
      }
      return { rowCount: 1 };
    },
  };
  // oxlint-disable-next-line no-unsafe-type-assertion -- all that `limited` asks of it
  return { month, pool: pool as unknown as Pool };
};

// How many calls whoever counts them hears of.
const told = async (outcome: ReplyOutcome, account?: string) => {
  const spent = vi.fn<(use: AiUse) => Promise<void>>();
  await measured(
    { account, model: "small", reply: giving(outcome) },
    { personId: "p", purpose: "wiki" },
    spent
  ).reply(request, AbortSignal.timeout(20_000));
  return spent.mock.calls.length;
};

describe("a call whose room took a while", () => {
  it("isn't sent once what allowed it is over, and gives its room back", async () => {
    let stands = true;
    const still = vi.fn<() => Promise<boolean>>(
      async () => await Promise.resolve(stands)
    );
    const { month, pool } = sumOf(() => {
      stands = false;
    });
    const reply = giving(answered(7));
    const service = limited({ model: "small", reply }, pool);
    const ask = async (more: Partial<ReplyRequest>) =>
      await service.reply({ ...request, ...more }, AbortSignal.timeout(20_000));
    const unsent = { ok: false, reason: "unavailable", unsent: true };
    await expect(ask({ still })).resolves.toStrictEqual(unsent);
    expect(still).toHaveBeenCalledOnce();
    // Nor is one that can't say whether it stands.
    await expect(ask({ still: undefined })).resolves.toStrictEqual(unsent);
    expect(reply).not.toHaveBeenCalled();
    expect(month).toStrictEqual({ held: 0, tokens: 0 });
  });

  it("isn't sent once another service would answer, and gives its room back", async () => {
    let same = true;
    const { month, pool } = sumOf(() => {
      same = false;
    });
    const reply = giving(answered(7));
    const chosen = async () => await Promise.resolve(same);
    await expect(
      limited({ model: "small", reply }, pool, undefined, chosen).reply(
        request,
        AbortSignal.timeout(20_000)
      )
    ).resolves.toStrictEqual({
      ok: false,
      reason: "unavailable",
      unsent: true,
    });
    expect(reply).not.toHaveBeenCalled();
    expect(month).toStrictEqual({ held: 0, tokens: 0 });
  });

  it("is told of as a call only when there was one, or a subscription had no room", async () => {
    const no = { ok: false, unsent: true } as const;
    await expect(
      Promise.all([
        told({ ...no, reason: "unavailable" }),
        told({ ...no, reason: "timeout" }),
        told({ ...no, reason: "spending-limit" }),
        told({ ...no, reason: "spending-limit" }, "a"),
        told({ ...no, reason: "network" }),
        told({ ok: false, reason: "timeout" }),
        told({ ...no, reason: "unavailable" }, "a"),
      ])
    ).resolves.toStrictEqual([0, 0, 0, 0, 1, 1, 1]);
  });

  it("isn't sent once it was stopped, and gives its room back", async () => {
    // By a key and by a subscription.
    for (const more of [{}, { account: "a" }]) {
      const stop = new AbortController();
      const { month, pool } = sumOf(() => {
        stop.abort();
      });
      const reply = giving(answered(7));
      await expect(
        limited({ ...more, model: "small", reply }, pool).reply(
          request,
          stop.signal
        )
      ).resolves.toStrictEqual({ ok: false, reason: "timeout", unsent: true });
      expect(reply).not.toHaveBeenCalled();
      expect(month).toStrictEqual({ held: 0, tokens: 0 });
    }
  });

  it("leaves a subscription to ask by itself, right before it sends", async () => {
    const still = vi.fn<() => Promise<boolean>>(
      async () => await Promise.resolve(false)
    );
    const reply = giving(answered(7));
    const { month, pool } = sumOf();
    await limited({ account: "a", model: "small", reply }, pool).reply(
      { ...request, still },
      AbortSignal.timeout(20_000)
    );
    expect(still).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledOnce();
    expect(month).toStrictEqual({ held: 0, tokens: 7 });
  });
});

describe("the room a call takes", () => {
  it("is all it may use: its words, its files and the longest answer", () => {
    expect(roomFor(request)).toBe(ROOM);
    // As many letters, two of them with accents: two more bytes, one more token.
    expect(roomFor({ ...request, instructions: "Bê brãf.." })).toBe(ROOM + 1);
    expect(roomFor({ ...request, effort: "high" })).toBe(ROOM - 4096 + 24_576);
    const withFiles = (...files: ReturnType<typeof file>[]): number =>
      roomFor({ ...request, input: [{ files, role: "user", text: "Hello?" }] });
    expect(withFiles(file("image", 1), file("image", 5_000_000))).toBe(
      ROOM + 10_000
    );
    expect(withFiles(file("pdf", 1))).toBe(ROOM + 5000);
    expect(withFiles(file("pdf", 100_001))).toBe(ROOM + 5001);
  });

  it("counts what a later round replays and the tools it offers", () => {
    const reads = [
      { items: [], results: [{ callId: "c", output: "x".repeat(300) }] },
    ];
    const tools = replayedTools(["wiki_read", "wiki_write"]);
    // Each stands where a [] of two bytes was.
    const more = (list: unknown[]): number =>
      Math.ceil((30 - 2 + JSON.stringify(list).length) / 3) + ROOM - 10;
    expect(roomFor({ ...request, reads })).toBe(more(reads));
    expect(roomFor({ ...request, tools })).toBe(more(tools));
    expect(more(tools)).toBeGreaterThan(ROOM + 50);
    // A program that may ask the model again to use a tool takes it each time.
    expect(roomFor({ ...request, tools }, 3)).toBe(3 * more(tools));
    expect(roomFor(request, 3)).toBe(ROOM);
  });

  it("is never less than what the page says is too little for a call", () => {
    expect(
      roomFor({ ...request, maxOutputTokens: AGENT_LIMITS.outputTokens })
    ).toBe(LEAST_ROOM + 10);
  });

  it("is for as many times as each subscription may ask its model", () => {
    const asks = (["anthropic", "openai", "xai"] as const).map(
      (provider) =>
        planService(
          { account: "a", model: AI_CATALOG[provider].models[0].id, provider },
          {
            answer: vi.fn<Plan["answer"]>(),
            answered: vi.fn<Plan["answered"]>(),
          }
        )?.asks
    );
    expect(asks).toStrictEqual([undefined, undefined, 3]);
  });
});

test("a limit is a whole number of tokens, zero included, up to a trillion", () => {
  const right = [0, 1, MAX_AI_LIMIT];
  const wrong = [-1, 1.5, MAX_AI_LIMIT + 1, Number.NaN, "5", null, undefined];
  expect([...right, ...wrong].filter(isAiLimit)).toStrictEqual(right);
});

type Output = Record<string, unknown>;

const words = (text: string): Output => ({
  content: [{ text, type: "output_text" }],
  type: "message",
});

async function refused(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "the month's limit on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let pool: Pool;
    let sql: Pool;
    let serial = 0;
    const ends: (() => Promise<void>)[] = [];

    const held = async (): Promise<number> => {
      const { rows } = await sql.query<{ held: number }>(
        "SELECT coalesce(sum(held), 0)::int AS held FROM ai_months"
      );
      return rows[0]?.held ?? 0;
    };
    const used = async (month = monthOf(Date.now())): Promise<number> => {
      const { rows } = await sql.query<{ tokens: string }>(
        "SELECT tokens FROM ai_months WHERE month = $1",
        [month]
      );
      return Number(rows[0]?.tokens ?? 0);
    };
    const limitTo = async (tokens: number): Promise<void> => {
      await sql.query(
        "INSERT INTO ai_limit (tokens) VALUES ($1) ON CONFLICT (singleton) DO UPDATE SET tokens = excluded.tokens",
        [tokens]
      );
    };
    const failed = vi.fn<(error: unknown) => void>();
    // One call of a service that answers `reply`.
    const calling = async (
      reply: AgentService["reply"],
      signal = AbortSignal.timeout(20_000)
    ): Promise<ReplyOutcome> =>
      await limited({ model: "small", reply }, pool, failed).reply(
        request,
        signal
      );

    beforeAll(async () => {
      process.env.TUCANO_LOCALE = "en";
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-limit-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
    }, 300_000);

    beforeEach(async () => {
      failed.mockReset();
      await sql.query(
        "DELETE FROM ai_limit; DELETE FROM ai_months; DELETE FROM ai_usage; DELETE FROM activity WHERE kind = 'ai.limit'"
      );
      for (const { id, name, role } of [admin, bia]) {
        await sql.query(
          "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, $3, 1) ON CONFLICT (id) DO UPDATE SET role = excluded.role, removed_at = NULL, purged_at = NULL",
          [id, name, role]
        );
      }
    });

    afterEach(async () => {
      vi.useRealTimers();
      for (const end of ends.splice(0)) {
        await end();
      }
    }, 60_000);

    afterAll(async () => {
      await sql?.end();
      await pool?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    // What stays counted, and how much of it no count vouches for.
    it.each<[string, ReplyOutcome, number, number?]>([
      ["answered with a count", answered(7), 7],
      ["answered for nothing", answered(0), 0],
      ["used more than its room", answered(ROOM + 9), ROOM + 9],
      ["answered without a count", answered(), ROOM, ROOM],
      ["failed with a count", { ok: false, reason: "refusal", tokens: 3 }, 3],
      ["ran out of time", { ok: false, reason: "timeout" }, ROOM, ROOM],
      // The count of what went in, before the answer was over.
      ["was cut", { ok: false, reason: "timeout", tokens: 3 }, ROOM, ROOM - 3],
      [
        "lost its account halfway",
        { ok: false, reason: "account-private", tokens: 3 },
        ROOM,
        ROOM - 3,
      ],
      [
        "was cut past its room",
        { ok: false, reason: "network", tokens: ROOM + 9 },
        ROOM + 9,
      ],
      ["never left", { ok: false, reason: "timeout", unsent: true }, 0],
      ["never arrived", { ok: false, reason: "network", unsent: true }, 0],
      ["was lost on the way", { ok: false, reason: "network" }, ROOM, ROOM],
      [
        "lost its service halfway",
        { ok: false, reason: "unavailable" },
        ROOM,
        ROOM,
      ],
      [
        "met a failing service",
        { ok: false, reason: "unavailable", unbilled: true },
        0,
      ],
      ["met a busy service", { ok: false, reason: "rate-limited" }, 0],
      ["was turned away", { ok: false, reason: "rejected" }, 0],
      ["met a full plan", { ok: false, reason: "plan-limit" }, 0],
      ["met a signed-out account", { ok: false, reason: "signed-out" }, 0],
      ["met a managed account", { ok: false, reason: "account-managed" }, 0],
      ["met no program", { ok: false, reason: "program-missing" }, 0],
    ])("counts a call that %s", async (_name, outcome, counted, unsure = 0) => {
      await expect(calling(giving(outcome))).resolves.toBe(outcome);
      await expect(used()).resolves.toBe(counted);
      await expect(held()).resolves.toBe(unsure);
      expect(failed).not.toHaveBeenCalled();
    });

    it("sends nothing, and counts nothing, for a call already over", async () => {
      const reply = giving(answered(7));
      await expect(calling(reply, AbortSignal.abort())).resolves.toStrictEqual({
        ok: false,
        reason: "timeout",
        unsent: true,
      });
      expect(reply).not.toHaveBeenCalled();
      await expect(used()).resolves.toBe(0);
    });

    it("sends what fits exactly, and nothing for one token less", async () => {
      const reply = giving(answered());
      const over = { ok: false, reason: "spending-limit", unsent: true };
      await limitTo(ROOM - 1);
      await expect(calling(reply)).resolves.toStrictEqual(over);
      expect(reply).not.toHaveBeenCalled();
      await expect(used()).resolves.toBe(0);

      await limitTo(ROOM);
      await expect(calling(reply)).resolves.toMatchObject({ ok: true });
      await expect(calling(reply)).resolves.toStrictEqual(over);
      await limitTo(2 * ROOM - 1);
      await expect(calling(reply)).resolves.toStrictEqual(over);
      await limitTo(2 * ROOM);
      await expect(calling(reply)).resolves.toMatchObject({ ok: true });
      // Lowered below what was used, then taken away.
      await limitTo(5);
      await expect(calling(reply)).resolves.toStrictEqual(over);
      await limitTo(0);
      await expect(calling(reply)).resolves.toStrictEqual(over);
      await sql.query("DELETE FROM ai_limit");
      await expect(calling(reply)).resolves.toMatchObject({ ok: true });
      expect(reply).toHaveBeenCalledTimes(3);
      await expect(used()).resolves.toBe(3 * ROOM);
    });

    it("keeps room for as many times as the service may ask its model", async () => {
      const reply = giving(answered());
      const withTool = { ...request, tools: replayedTools(["wiki_read"]) };
      const service = { asks: 3, model: "small", reply };
      const ask = async () =>
        await limited(service, pool, failed).reply(
          withTool,
          AbortSignal.timeout(20_000)
        );
      const room = 3 * roomFor(withTool);
      await limitTo(room - 1);
      await expect(ask()).resolves.toMatchObject({ reason: "spending-limit" });
      expect(reply).not.toHaveBeenCalled();
      await limitTo(room);
      await expect(ask()).resolves.toMatchObject({ ok: true });
      await expect(used()).resolves.toBe(room);
    });

    it("never lets calls that arrive together pass the limit", async () => {
      await limitTo(3 * ROOM + ROOM - 1);
      const { go, reply } = holding(answered(1));
      const outcomes: ReplyOutcome[] = [];
      const calls = Array.from({ length: 10 }, async () => {
        outcomes.push(await calling(reply));
      });
      await waitFor("the seven refusals", () => outcomes.length === 7);
      expect(outcomes.some((o) => o.ok)).toBeFalsy();
      expect(reply).toHaveBeenCalledTimes(3);
      await expect(used()).resolves.toBe(3 * ROOM);
      go();
      await Promise.all(calls);
      expect(outcomes.filter((o) => o.ok)).toHaveLength(3);
      // What they didn't use is free again.
      await expect(used()).resolves.toBe(3);
      await expect(calling(giving(answered(1)))).resolves.toMatchObject({
        ok: true,
      });
    });

    it("counts a call in the month it left, and starts each month from nothing", async () => {
      vi.useFakeTimers({
        now: new Date(2026, 11, 31, 23, 59, 59),
        toFake: ["Date"],
      });
      await limitTo(ROOM);
      const { go, reply } = holding(answered(9));
      const late = calling(reply);
      await waitFor("the call", () => reply.mock.calls.length === 1);
      await expect(calling(reply)).resolves.toMatchObject({
        reason: "spending-limit",
      });
      vi.setSystemTime(new Date(2027, 0, 1));
      await expect(calling(giving(answered(4)))).resolves.toMatchObject({
        ok: true,
      });
      go();
      await late;
      await expect(used("2026-12")).resolves.toBe(9);
      await expect(used("2027-01")).resolves.toBe(4);
    });

    it("sends nothing it can't count, and keeps the room of what it can't settle", async () => {
      const { go, reply } = holding(answered(1));
      const out = calling(reply);
      await waitFor("the call", () => reply.mock.calls.length === 1);
      await sql.query("ALTER TABLE ai_months RENAME TO ai_months_away");
      try {
        const unsent = giving(answered(1));
        await expect(calling(unsent)).resolves.toStrictEqual({
          ok: false,
          reason: "unavailable",
          unsent: true,
        });
        expect(unsent).not.toHaveBeenCalled();
        expect(failed).toHaveBeenCalledOnce();
        go();
        await expect(out).resolves.toMatchObject({ ok: true, text: "Hi" });
        expect(failed).toHaveBeenCalledTimes(2);
      } finally {
        await sql.query("ALTER TABLE ai_months_away RENAME TO ai_months");
      }
      await expect(used()).resolves.toBe(ROOM);
    });

    // A server with its pages, whose AI service answers from `outputs`, each
    // held until the test lets it go when `hold` says so.
    const server = async (outputs: Output[] = [], tokens = 30) => {
      const calls: { go: () => void; sent: string }[] = [];
      const o = { hold: false };
      const transport: Transport = async (_url, { body, signal }) => {
        const gate = new EventTarget();
        const output = outputs.shift() ?? words("Noted.");
        calls.push({
          go: () => {
            gate.dispatchEvent(new Event("go"));
          },
          sent: body,
        });
        if (o.hold) {
          await once(gate, "go", { signal });
        }
        return {
          json: async () =>
            await Promise.resolve({
              output: [output],
              status: "completed",
              usage: { total_tokens: tokens },
            }),
          status: 200,
        };
      };
      const ai = new PostgresAiConnections(pool, {
        changed: () => {},
        env: { TUCANO_OPENAI_API_KEY: KEY },
        keys: aiKeys(
          Buffer.from(alpha.secrets.serverKey, "base64"),
          alpha.identity.id
        ),
        probe: async () =>
          await Promise.resolve({
            json: async () => await Promise.resolve({}),
            status: 200,
          }),
        programs: noPrograms(),
        transport,
      });
      await ai.load();
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { service: ai },
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveAi(pages, ai);
      serveTeamHistory(pages, pool);
      serveChannels(pages, pool);
      serveMessageEdits(pages, pool);
      await pages.start();
      const http: Server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const who = PEOPLE.get(String(req.headers["x-person"]));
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
      const open: Page[] = [];
      ends.push(async () => {
        for (const page of open) {
          page.close();
        }
        await pages.stop();
        http.closeAllConnections();
        http.close();
      });
      return {
        ai,
        calls,
        o,
        page: async (who: Person): Promise<Page> => {
          const page = await openPage(`http://127.0.0.1:${port}`, {
            "x-person": who.id,
          });
          open.push(page);
          return page;
        },
        pages,
        settle: async (): Promise<void> => {
          await pages.replies.idle();
          await pages.chat.idle();
        },
      };
    };
    type Running = Awaited<ReturnType<typeof server>>;

    const agentOf = async (boss: Page, more = {}): Promise<Agent> =>
      await boss.call<Agent>("createAgent", {
        handle: `limit-${(serial += 1)}`,
        name: `Limit ${serial}`,
        ...more,
      });
    // What came of the last question there, and what the agent said.
    const last = async (s: Running, conversationId: string) => {
      await s.settle();
      const { rows } = await sql.query<{ id: string; reason: string | null }>(
        "SELECT id, status, reason FROM agent_replies WHERE conversation_id = $1 ORDER BY created_at DESC, id LIMIT 1",
        [conversationId]
      );
      const said = await sql.query<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq DESC",
        [conversationId]
      );
      const receipts = await sql.query(
        "SELECT round, tokens::int AS tokens FROM reply_receipts WHERE reply_id = $1 ORDER BY round",
        [rows[0]?.id]
      );
      return {
        ...rows[0],
        receipts: receipts.rows,
        said: said.rows.map((r) => r.text),
      };
    };
    const STOPPED = {
      reason: "spending-limit",
      receipts: [],
      said: [L("core.agentNotes.spendingLimit")],
      status: "failed",
    };

    it("is set, changed and taken away by the owner or an administrator, and every page hears it", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const manager = await s.page(admin);
      const other = await s.page(bia);
      await expect(limitOf(boss)).resolves.toStrictEqual({
        held: 0,
        limit: null,
        used: 0,
      });
      const steps: [Page, number | null][] = [
        [boss, 5000],
        // The same again is no change.
        [manager, 5000],
        [manager, 0],
        [boss, null],
        [boss, null],
        [manager, MAX_AI_LIMIT],
      ];
      for (const [page, tokens] of steps) {
        await page.call("setAiLimit", { tokens });
        await expect(limitOf(manager)).resolves.toStrictEqual({
          held: 0,
          limit: tokens,
          used: 0,
        });
      }
      await waitFor(
        "the news",
        () => other.events().filter((e) => e.type === "ai").length === 6
      );

      const history = await boss.call<ActivityEntry[]>("activity", {
        kind: "ai.limit",
      });
      expect(
        history.map((e) => [e.personId, e.detail]).toReversed()
      ).toStrictEqual([
        [owner.id, { tokens: 5000 }],
        [admin.id, { tokens: 0, was: 5000 }],
        [owner.id, { was: 0 }],
        [admin.id, { tokens: MAX_AI_LIMIT }],
      ]);
    }, 60_000);

    it("refuses anyone else, whoever lost the role, and what is no limit", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const manager = await s.page(admin);
      const other = await s.page(bia);
      await boss.call("setAiLimit", { tokens: 700 });
      const denied = L("server.postgresPeople.youDontHavePermission");
      await expect(
        refused(other.call("setAiLimit", { tokens: null }))
      ).resolves.toBe(denied);
      await expect(refused(other.call("usage"))).resolves.not.toBe("ok");
      for (const tokens of [-1, 1.5, "5", MAX_AI_LIMIT + 1, {}]) {
        await expect(
          refused(boss.call("setAiLimit", { tokens }))
        ).resolves.not.toBe("ok");
      }
      await expect(
        refused(boss.call("setAiLimit", { tokens: 1.5 }))
      ).resolves.toBe(L("server.postgresPeople.thatRequestIsNotValid"));

      await sql.query("UPDATE people SET role = 'member' WHERE id = $1", [
        admin.id,
      ]);
      await expect(
        refused(manager.call("setAiLimit", { tokens: null }))
      ).resolves.toBe(denied);
      await expect(limitOf(boss)).resolves.toStrictEqual({
        held: 0,
        limit: 700,
        used: 0,
      });
    }, 60_000);

    it("stops agents and routines with a note, until it goes up", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const other = await s.page(bia);
      const agent = await agentOf(boss);
      const dm = await other.call<string>("openDm", { agentId: agent.id });
      const ask = async () => {
        await other.call("sendMessage", { conversationId: dm, text: "Hello?" });
        return await last(s, dm);
      };
      await boss.call("setAiLimit", { tokens: 0 });
      await expect(ask()).resolves.toMatchObject(STOPPED);

      await sql.query(
        "UPDATE conversations SET agent_ids = ARRAY[$1] WHERE id = $2",
        [agent.id, general]
      );
      const routine = await new PostgresRoutines(pool).save(owner.id, {
        agentId: agent.id,
        conversationId: general,
        enabled: true,
        name: "Morning",
        prompt: "Say good morning",
        schedule: { days: [1], time: "09:00" },
        scope: "channel",
      });
      await s.pages.chat.runRoutine({ id: owner.id }, routine.id);
      await expect(last(s, general)).resolves.toMatchObject(STOPPED);
      expect(s.calls).toStrictEqual([]);
      await expect(limitOf(boss)).resolves.toStrictEqual({
        held: 0,
        limit: 0,
        used: 0,
      });

      await boss.call("setAiLimit", { tokens: 1_000_000 });
      await expect(ask()).resolves.toMatchObject({
        reason: null,
        receipts: [{ round: 1, tokens: 30 }],
        said: ["Noted.", ...STOPPED.said],
        status: "done",
      });
      await expect(limitOf(boss)).resolves.toStrictEqual({
        held: 0,
        limit: 1_000_000,
        used: 30,
      });
    }, 60_000);

    it("stops an answer that has no room for its next round, once", async () => {
      const read: Output = {
        arguments: JSON.stringify({ page: "Harvest" }),
        call_id: "call_1",
        name: "wiki_read",
        type: "function_call",
      };
      const s = await server([read]);
      const boss = await s.page(owner);
      const agent = await agentOf(boss, { wiki: "read" });
      const dm = await boss.call<string>("openDm", { agentId: agent.id });
      s.o.hold = true;
      await boss.call("sendMessage", { conversationId: dm, text: "Harvest?" });
      await waitFor("the first round", () => s.calls.length === 1);
      await limitTo(1000);
      s.calls[0]?.go();
      await expect(last(s, dm)).resolves.toMatchObject({
        ...STOPPED,
        receipts: [{ round: 1, tokens: 30 }],
      });
      expect(s.calls).toHaveLength(1);
      await expect(used()).resolves.toBe(30);
    }, 60_000);

    it("keeps the room of an answer someone stopped", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const agent = await agentOf(boss);
      const dm = await boss.call<string>("openDm", { agentId: agent.id });
      s.o.hold = true;
      await boss.call("sendMessage", { conversationId: dm, text: "Hello?" });
      await waitFor("the call", () => s.calls.length === 1);
      const taken = await used();
      expect(taken).toBeGreaterThan(4096);
      await expect(held()).resolves.toBe(taken);
      const { rows } = await sql.query<{ id: string }>(
        "SELECT id FROM agent_replies WHERE conversation_id = $1",
        [dm]
      );
      await boss.call("cancelAgentReply", { id: rows[0]?.id });
      await s.settle();
      // Told apart from what was used, for whoever wonders where it went.
      await expect(limitOf(boss)).resolves.toStrictEqual({
        held: taken,
        limit: null,
        used: taken,
      });
    }, 60_000);

    // What came of a question when `change` ran while its call waited for its room.
    const changedWaiting = async (
      s: Running,
      change: (o: {
        agent: Agent;
        boss: Page;
        question: string;
      }) => Promise<unknown>
    ) => {
      const boss = await s.page(owner);
      const agent = await agentOf(boss);
      const dm = await boss.call<string>("openDm", { agentId: agent.id });
      const lock = await sql.connect();
      try {
        await lock.query("BEGIN; LOCK TABLE ai_months");
        await boss.call("sendMessage", { conversationId: dm, text: "Hello?" });
        await waitFor("the wait for its room", async () => {
          const { rows } = await sql.query(
            "SELECT 1 FROM pg_locks WHERE relation = 'ai_months'::regclass AND NOT granted"
          );
          return rows.length > 0;
        });
        const { rows } = await sql.query<{ id: string }>(
          "SELECT id FROM messages WHERE conversation_id = $1",
          [dm]
        );
        await change({ agent, boss, question: rows[0]?.id ?? "" });
        await lock.query("COMMIT");
      } finally {
        lock.release(true);
      }
      return await last(s, dm);
    };

    it("sends nothing when its access ends while it waits for its room", async () => {
      const s = await server();
      await expect(
        changedWaiting(
          s,
          async ({ agent }) =>
            await sql.query("UPDATE agents SET archived_at = 1 WHERE id = $1", [
              agent.id,
            ])
        )
      ).resolves.toMatchObject({
        reason: "revoked",
        receipts: [],
        said: [],
        status: "refused",
      });
      expect(s.calls).toStrictEqual([]);
      await expect(used()).resolves.toBe(0);
      await expect(held()).resolves.toBe(0);
    }, 60_000);

    it("counts one call when an edit has it made up again while it waits for its room", async () => {
      const s = await server();
      await expect(
        changedWaiting(s, async ({ boss, question }) => {
          await boss.call("editMessage", {
            messageId: question,
            text: "Goodbye?",
          });
        })
      ).resolves.toMatchObject({
        receipts: [{ round: 1, tokens: 30 }],
        said: ["Noted."],
        status: "done",
      });
      expect(s.calls).toHaveLength(1);
      expect(s.calls[0]?.sent).toContain("Goodbye?");
      expect(s.calls[0]?.sent).not.toContain("Hello?");
      await expect(used()).resolves.toBe(30);
      await expect(held()).resolves.toBe(0);
    }, 60_000);

    it("holds the call an edit had made up again to the limit there is by then", async () => {
      const s = await server();
      await expect(
        changedWaiting(s, async ({ boss, question }) => {
          await boss.call("editMessage", {
            messageId: question,
            text: "Goodbye?",
          });
          await limitTo(1000);
        })
      ).resolves.toMatchObject(STOPPED);
      expect(s.calls).toStrictEqual([]);
      await expect(used()).resolves.toBe(0);
      await expect(held()).resolves.toBe(0);
    }, 60_000);

    it("sends nothing for a question deleted while it waits for its room", async () => {
      const s = await server();
      await expect(
        changedWaiting(s, async ({ boss, question }) => {
          await boss.call("deleteMessage", { messageId: question });
        })
      ).resolves.toMatchObject({
        receipts: [],
        said: [],
        status: "cancelled",
      });
      expect(s.calls).toStrictEqual([]);
      // The answer ends before its call has taken the room, and given it back.
      // Until then there is nothing to read: the month's first room makes its row.
      await waitFor("the room given back", async () => {
        const { rows } = await sql.query(
          "SELECT 1 FROM ai_months WHERE tokens = 0"
        );
        return rows.length > 0;
      });
      await expect(used()).resolves.toBe(0);
      await expect(held()).resolves.toBe(0);
    }, 60_000);

    it("sends nothing with a key that was removed or replaced, or to a model no longer chosen, since the call was prepared", async () => {
      const s = await server();
      const provider = "anthropic";
      const [first] = AI_CATALOG[provider].models;
      const second = AI_CATALOG[provider].models.at(-1) ?? first;
      const saved = { key: `${KEY}-saved`, provider };
      // Prepared as every way of asking does it, then changed before it goes.
      const after = async (
        choice: AiChoice | null,
        change = async (): Promise<void> => {
          await Promise.resolve();
        }
      ): Promise<ReplyOutcome> => {
        const service = await transaction(
          pool,
          async (c) => await s.ai.resolve(drizzleOn(c), choice, [owner.id])
        );
        if (typeof service === "string") {
          throw new TypeError(service);
        }
        await change();
        return await service.reply(request, AbortSignal.timeout(20_000));
      };
      const unsent = { ok: false, reason: "unavailable", unsent: true };
      const chosen: AiChoice = { model: first.id, provider };
      try {
        await s.ai.connect(owner.id, saved);
        await after(chosen);
        await after(null);
        expect(s.calls).toHaveLength(2);
        const before = await used();
        await expect(
          after(chosen, async () => {
            await s.ai.connect(owner.id, saved);
          })
        ).resolves.toStrictEqual(unsent);
        await expect(
          after(null, async () => {
            await s.ai.setDefault(owner.id, chosen);
          })
        ).resolves.toStrictEqual(unsent);
        await expect(
          after(null, async () => {
            await s.ai.setDefault(owner.id, { model: second.id, provider });
          })
        ).resolves.toStrictEqual(unsent);
        await expect(
          after(chosen, async () => {
            await s.ai.remove(owner.id, provider);
          })
        ).resolves.toStrictEqual(unsent);
        expect(s.calls).toHaveLength(2);
        await expect(used()).resolves.toBe(before);
      } finally {
        await sql.query("DELETE FROM ai_default; DELETE FROM ai_connections");
      }
    }, 60_000);

    it("counts what was used by conversations and people no longer here", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const other = await s.page(bia);
      const agent = await agentOf(boss);
      const dm = await other.call<string>("openDm", { agentId: agent.id });
      await other.call("sendMessage", { conversationId: dm, text: "Hello?" });
      await expect(last(s, dm)).resolves.toMatchObject({ status: "done" });
      await expect(used()).resolves.toBe(30);

      await other.call("deleteConversation", { id: dm });
      const { rows } = await sql.query(
        "SELECT 1 FROM reply_receipts r JOIN agent_replies a ON a.id = r.reply_id WHERE a.conversation_id = $1",
        [dm]
      );
      expect(rows).toStrictEqual([]);
      await sql.query("UPDATE people SET removed_at = 1 WHERE id = $1", [
        bia.id,
      ]);
      await new PostgresAdministration(pool).purgePerson(owner.id, bia.id);
      await expect(limitOf(boss)).resolves.toStrictEqual({
        held: 0,
        limit: null,
        used: 30,
      });
    }, 60_000);

    it("starts from the counts there are, each in its month, on an installation already in use", async () => {
      const { drop, pool: old } = await scratchDatabase(alpha, sql);
      try {
        const all = loadMigrations();
        await migrate(
          old,
          all.filter((m) => m.version < MIGRATION)
        );
        await old.query(`
          INSERT INTO people (id, name, role, created_at) VALUES ('ana', 'Ana', 'owner', 1);
          INSERT INTO agents (id, name, handle, created_at, updated_at) VALUES ('a', 'A', 'agent-a', 1, 1);
          INSERT INTO conversations (id, name, kind, created_at) VALUES ('c', 'c', 'channel', 1);
          INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ('q', 'c', 'person', 'ana', '?', 1), ('p', 'c', 'person', 'ana', '?', 1);
          CREATE TEMP TABLE times AS SELECT (extract(epoch FROM date_trunc('month', now())) * 1000)::bigint AS start;
          INSERT INTO agent_replies (id, request_id, conversation_id, agent_id, requested_by, status, reason, created_at, finished_at)
            SELECT 'now', 'q', 'c', 'a', 'ana', 'failed', 'timeout', 1, start FROM times
            UNION ALL SELECT 'before', 'p', 'c', 'a', 'ana', 'cancelled', NULL, 1, start - 1 FROM times;
          INSERT INTO reply_receipts (reply_id, round, model, tokens, ms, status) VALUES ('now', 1, 'm', 10, 1, 'ok'), ('now', 2, 'm', NULL, 1, 'failed'), ('before', 1, 'm', 1000, 1, 'ok');
          INSERT INTO ai_usage (purpose, model, tokens, ms, status, at)
            SELECT 'wiki', 'm', 5, 1, 'ok', start FROM times UNION ALL SELECT 'wiki', 'm', 500, 1, 'ok', start - 1 FROM times`);
        await migrate(old, all);
        const { rows } = await old.query(
          `SELECT month = to_char(now(), 'YYYY-MM') AS this_month, month = to_char(now() - interval '1 month', 'YYYY-MM') AS last_month, tokens::int AS tokens
             FROM ai_months ORDER BY month DESC`
        );
        expect(rows).toStrictEqual([
          { last_month: false, this_month: true, tokens: 15 },
          { last_month: true, this_month: false, tokens: 1500 },
        ]);
        const limits = await old.query("SELECT 1 FROM ai_limit");
        expect(limits.rows).toStrictEqual([]);
      } finally {
        await drop();
      }
    }, 60_000);
  }
);
