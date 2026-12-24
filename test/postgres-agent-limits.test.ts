// How long an answer goes on looking things up (docs/postgres-agents.md, "Limits of an answer that looks things up"),
// on a real queue and PostgreSQL. The provider is the test's own, and looks something up for as long as it may.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import type { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import type { AgentService, ReplyRequest } from "../src/core/ai/service";
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresMessageEdits } from "../src/core/postgres/message-edits";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { AGENT_LIMITS } from "../src/shared/agents";
import type { AgentLimits, AgentReplyView } from "../src/shared/agents";
import { AGENT_EFFORTS } from "../src/shared/effort";
import type { AgentEffort } from "../src/shared/effort";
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
import type { ProofInstallation } from "./helpers/postgres-proof";

const { member, owner } = FIXTURE;
const WIKI = ["wiki_index", "wiki_search", "wiki_read"];
const ENDS = "look nothing more up";

interface Options {
  limits?: Partial<AgentLimits>;
  // What it looks up in each call, from 1. A new thing every time, unless said.
  query?: (n: number) => string;
  // What happens while the provider has the call.
  during?: (n: number, request: ReplyRequest) => Promise<unknown>;
  effort?: AgentEffort;
  // Asks for one more lookup even when there is none to ask for.
  stubborn?: boolean;
  tokens?: number;
  // Answers as a subscription does: a call that waited is checked again, and not sent if it may no longer go.
  waited?: boolean;
}

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "an answer that looks many things up, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let wiki: PostgresWiki;
    let server: ReturnType<typeof agentChat> | undefined;
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-agent-limits-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      wiki = new PostgresWiki(pool);
    }, 300_000);

    afterEach(async () => {
      await server?.replies.stop();
    });

    afterAll(async () => {
      await pool?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    // An agent that reads the wiki, someone's DM with it, and every call it made to the provider.
    const setup = async (o: Options = {}) => {
      const calls: { ends: boolean; tools: string[] }[] = [];
      const service: AgentService = {
        ...(o.waited === true ? { account: "plan" } : {}),
        efforts: AGENT_EFFORTS,
        model: "test",
        reply: async (request) => {
          const n = calls.length + 1;
          const tools = (request.tools ?? []).map((t) => t.name);
          calls.push({ ends: request.instructions.includes(ENDS), tools });
          await o.during?.(n, request);
          if (o.waited === true && (await request.still?.()) !== true) {
            return { ok: false, reason: "unavailable", unsent: true };
          }
          const used = o.tokens === undefined ? {} : { tokens: o.tokens };
          if (!tools.includes("wiki_search") && o.stubborn !== true) {
            return { cut: false, ok: true, text: `Found ${n - 1}`, ...used };
          }
          return {
            calls: [
              {
                arguments: JSON.stringify({ query: o.query?.(n) ?? `v${n}` }),
                name: "wiki_search",
              },
            ],
            continuation: { callIds: [`call_${n}`], items: [] },
            cut: false,
            ok: true,
            text: "",
            ...used,
          };
        },
      };
      server = agentChat(pool, {
        limits: { ...o.limits },
        revocations: revocationsOf(alpha),
        service,
      });
      const { agents, chat, replies } = server;
      await replies.start();
      const handle = `limits-${(made += 1)}`;
      const agent = await agents.create(owner, {
        ...(o.effort === undefined ? {} : { effort: o.effort }),
        handle,
        name: handle,
        wiki: "read",
      });
      const dm = await agents.openDm(member, agent.id);
      const view = async (): Promise<AgentReplyView | undefined> => {
        const [last] = await replies.replies(member, dm.id);
        return last;
      };
      // The reply once it ended, and what the agent said.
      const ask = async () => {
        await chat.sendMessage(
          { id: member },
          { conversationId: dm.id, text: "Please look this up" }
        );
        await replies.idle();
        await chat.idle();
        const { rows } = await pool.query<{ text: string }>(
          "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq",
          [dm.id]
        );
        return { reply: await view(), said: rows.map((r) => r.text) };
      };
      // The person takes back the first thing they wrote there.
      const takeBack = async () => {
        const { rows } = await pool.query<{ id: string }>(
          "SELECT id FROM messages WHERE conversation_id = $1 AND author_kind = 'person' ORDER BY seq LIMIT 1",
          [dm.id]
        );
        const edits = new PostgresMessageEdits(pool, chat, () => {});
        await edits.delete(
          member,
          { messageId: rows[0]?.id ?? "" },
          Date.now()
        );
      };
      return { agent, agents, ask, calls, replies, takeBack, view };
    };

    it("looks up as many things as an answer may, then answers with them", async () => {
      const d = await setup();
      const { reply, said } = await d.ask();
      expect(reply).toMatchObject({ status: "done" });
      expect(said).toStrictEqual([`Found ${AGENT_LIMITS.steps}`]);
      expect(d.calls).toHaveLength(AGENT_LIMITS.steps + 1);
      // Only the last one is told to end, and has nothing to look things up with: it may still answer with a file.
      const last = d.calls.pop();
      expect(last).toStrictEqual({ ends: true, tools: ["make_file"] });
      expect(d.calls.map((c) => c.ends)).not.toContain(true);
      for (const { tools } of d.calls) {
        expect(tools).toStrictEqual(expect.arrayContaining(WIKI));
      }
    }, 60_000);

    it("ends one that asks for more all the same", async () => {
      const d = await setup({ limits: { steps: 2 }, stubborn: true });
      const { reply } = await d.ask();
      expect(reply).toMatchObject({ reason: "incomplete", status: "failed" });
      expect(d.calls).toHaveLength(3);
    }, 60_000);

    it("stops at what its calls used, as the provider counts it", async () => {
      const d = await setup({ limits: { workTokens: 100 }, tokens: 40 });
      const { said } = await d.ask();
      expect(said).toStrictEqual(["Found 3"]);
    }, 60_000);

    it("counts the most a call may have used when the provider doesn't say", async () => {
      const d = await setup({ limits: { workTokens: 1500 } });
      const { said } = await d.ask();
      expect(said).toStrictEqual(["Found 1"]);
    }, 60_000);

    it("counts nothing for a call that waited and never went", async () => {
      const d = await setup({
        during: async (n) => {
          if (n === 5) {
            await d.takeBack();
          }
        },
        limits: { steps: 2, workTokens: 1500 },
        tokens: 40,
        waited: true,
      });
      await d.ask();
      // The second lookup waited while a message it carried was deleted. It is made up again, and is still a lookup.
      const { reply } = await d.ask();
      expect(reply).toMatchObject({ status: "done" });
      expect(d.calls.map((c) => c.ends)).toStrictEqual([
        false,
        false,
        true,
        false,
        false,
        false,
        true,
      ]);
    }, 60_000);

    it("stops once the same lookup brings the same back, and goes on while it brings something new", async () => {
      const d = await setup({
        during: async (n) => {
          if (n === 2) {
            await wiki.save(owner, {
              body: "Meet in the amethyst room",
              kind: "Project",
              title: "Building",
            });
          }
        },
        query: () => "amethyst",
      });
      // Nothing, then the new page, then the same page again.
      const { said } = await d.ask();
      expect(said).toStrictEqual(["Found 3"]);
    }, 60_000);

    // Each call well within its own time. With a high effort that is four times
    // as long, and what the answer needs is known only from the calls before it.
    it.each([
      { effort: "low", limits: { timeoutMs: 1000, workMs: 4000 }, takes: 500 },
      { effort: "high", limits: { timeoutMs: 500, workMs: 5000 }, takes: 1200 },
    ] as const)(
      "answers while there is still time for it, with a $effort effort",
      async ({ effort, limits, takes }) => {
        const d = await setup({
          during: async () => {
            await delay(takes);
          },
          effort,
          limits: { ...limits, steps: 1000 },
        });
        const { reply, said } = await d.ask();
        expect(reply).toMatchObject({ status: "done" });
        expect(said).toHaveLength(1);
        expect(d.calls.length).toBeGreaterThan(1);
        expect(d.calls.at(-1)).toStrictEqual({ ends: true, tools: [] });
      },
      60_000
    );

    it("answers before its wait for a turn runs out", async () => {
      const d = await setup({
        during: async (_n, { waits }) => {
          waits?.(true);
          await delay(2200);
          waits?.(false);
        },
        // Up to 6 seconds of waiting in all: two such waits, and not a third.
        limits: { running: 2, timeoutMs: 1500 },
      });
      const { reply } = await d.ask();
      expect(reply).toMatchObject({ status: "done" });
      expect(d.calls.map((c) => c.ends)).toStrictEqual([false, true]);
    }, 60_000);

    it("answers all that run at once, on an account that takes one call at a time", async () => {
      let line = Promise.resolve();
      const d = await setup({
        during: async (_n, { waits }) => {
          const ahead = line;
          let leave: (() => void) | undefined;
          line = new Promise<void>((resolve) => {
            leave = resolve;
          });
          waits?.(true);
          await ahead;
          waits?.(false);
          await delay(600);
          leave?.();
        },
        // Each of the four waits for the other three in every call.
        limits: { pendingPerPerson: 4, steps: 3, timeoutMs: 1000 },
      });
      const [{ said }] = await Promise.all([
        d.ask(),
        d.ask(),
        d.ask(),
        d.ask(),
      ]);
      expect(said).toHaveLength(4);
      for (const words of said) {
        expect(words).toMatch(/^Found /u);
      }
      // All of their steps, and the answer.
      expect(d.calls).toHaveLength(4 * 4);
    }, 60_000);

    it("publishes nothing once the access it read with is gone, however far it went", async () => {
      const d = await setup({
        during: async (n) => {
          if (n === 5) {
            await d.agents.update(owner, d.agent.id, { wiki: "none" });
          }
        },
      });
      const { reply, said } = await d.ask();
      expect(reply).toMatchObject({ reason: "revoked", status: "refused" });
      expect(said).toStrictEqual([]);
      expect(d.calls).toHaveLength(5);
    }, 60_000);

    it("stops when the person says so, however far it went", async () => {
      const d = await setup({
        during: async (n) => {
          if (n === 5) {
            const running = await d.view();
            await d.replies.cancel(member, running?.id ?? "");
          }
        },
      });
      const { reply, said } = await d.ask();
      expect(reply).toMatchObject({ status: "cancelled" });
      expect(said).toStrictEqual([]);
      expect(d.calls).toHaveLength(5);
    }, 60_000);

    it("leaves room for other answers beside the long ones", async () => {
      let free: (() => void) | undefined;
      const all = new Promise<void>((resolve) => {
        free = resolve;
      });
      const d = await setup({
        during: async () => {
          // Three at once, or this one never ends and the reply times out.
          if (d.calls.length === 3) {
            free?.();
          }
          await all;
        },
        limits: { steps: 1, timeoutMs: 20_000 },
      });
      const asks = await Promise.all([d.ask(), d.ask(), d.ask()]);
      expect(asks.map((a) => a.reply?.status)).toStrictEqual([
        "done",
        "done",
        "done",
      ]);
    }, 60_000);
  }
);
