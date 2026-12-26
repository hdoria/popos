// What an answer in progress is doing (docs/postgres-agents.md, "What an agent is doing"), on a real queue and
// PostgreSQL. The provider is local to each test and reads the person's own replies while it has the call.
import { once } from "node:events";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { agentChat } from "../src/core/postgres/agent-chat";
import { openAiService } from "../src/core/postgres/openai-responses";
import type { HttpAnswer } from "../src/core/postgres/openai-responses";
import { stepOf } from "../src/core/postgres/reply-steps";
import { PostgresSkills } from "../src/core/postgres/skills";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { READ_TOOLS, readCall } from "../src/shared/agent-knowledge-tools";
import type { AgentReplyView, ReplyStep } from "../src/shared/agents";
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

let serial = 0;
const reads = (name: string, args: Record<string, unknown> = {}): unknown => ({
  arguments: JSON.stringify(args),
  call_id: `call_${(serial += 1)}`,
  name,
  type: "function_call",
});
const says = (words: string): unknown => ({
  content: [{ text: words, type: "output_text" }],
  type: "message",
});

const KINDS = [
  ["docs_list", "documents", { folder: null }],
  ["docs_read", "documents", { document: "Prices" }],
  ["docs_search", "documents", { folder: null, query: "a" }],
  ["list_skills", "skills", { query: "" }],
  ["read_skill", "skills", { skill: "quotes" }],
  ["read_thread", "threads", { thread: "1" }],
  ["search_memories", "memories", { query: "a" }],
  ["search_threads", "threads", { query: "a" }],
  ["wiki_index", "wiki", {}],
  ["wiki_read", "wiki", { page: "Prices" }],
  ["wiki_search", "wiki", { query: "a" }],
] as const;

describe("the step a tool stands for", () => {
  it.each(KINDS)("shows %s as %s", (name, kind, args) => {
    const asked = readCall([{ arguments: JSON.stringify(args), name }], [name]);
    expect(asked && stepOf(asked, [])).toStrictEqual({ kind });
  });

  it("says that it runs code, never which", () => {
    expect(
      stepOf({ attach: [], name: "run_code", script: "cat secret.csv" }, [])
    ).toStrictEqual({ kind: "computer" });
  });

  it("says it reads a web page, never which one", () => {
    expect(
      stepOf({ name: "web_read", url: "https://example.com/plans" }, [])
    ).toStrictEqual({ kind: "web" });
  });

  it("says it searches the web, never for what, and that it reads what was found", () => {
    expect(
      stepOf({ name: "web_search", query: "team plans" }, [])
    ).toStrictEqual({ kind: "search" });
    expect(stepOf({ name: "web_open", result: 1 }, [])).toStrictEqual({
      kind: "web",
    });
  });

  it("leaves no tool that reads out", () => {
    expect(KINDS.map(([tool]) => tool)).toStrictEqual(
      Object.keys(READ_TOOLS).toSorted()
    );
  });

  it("names a service only as the team did, never as the agent wrote it", () => {
    const asked = { name: "service_read", tool: "find" } as const;
    const names = ["Mail", "Tracker"];
    expect(stepOf({ ...asked, service: "tRACKER" }, names)).toStrictEqual({
      kind: "service",
      name: "Tracker",
    });
    expect(stepOf({ ...asked, service: "Elsewhere" }, names)).toBeUndefined();
    // Asking to change something is a request, not a read.
    expect(
      stepOf({ ...asked, name: "service_propose", service: "Tracker" }, names)
    ).toBeUndefined();
  });
});

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "what an agent is doing on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let server: ReturnType<typeof agentChat> | undefined;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-reply-steps-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      await new PostgresWiki(pool).save(owner, {
        body: "Meet in the amethyst room",
        kind: "Project",
        title: "Private building",
      });
      await new PostgresSkills(pool).save(owner, {
        agents: [],
        body: "Summarize the findings.",
        description: "Write a brief",
        name: "brief",
      });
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

    // An agent that reads the wiki, someone's DM with it, and what each round of the provider answers.
    const setup = async (handle: string) => {
      let told = 0;
      const rounds: ((signal: AbortSignal) => Promise<unknown>)[] = [];
      const service = openAiService(
        { TUCANO_OPENAI_API_KEY: "fake" },
        async (_url, init): Promise<HttpAnswer> => {
          const round = rounds.shift();
          const output = [await (round?.(init.signal) ?? says("Done"))];
          return {
            json: async () =>
              await Promise.resolve({ output, status: "completed" }),
            status: 200,
          };
        }
      );
      const open = () =>
        agentChat(pool, {
          changed: () => {
            told += 1;
          },
          revocations: revocationsOf(alpha),
          service,
        });
      server = open();
      await server.replies.start();
      const agent = await server.agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      const dm = await server.agents.openDm(member, agent.id);
      const views = async (from = server): Promise<readonly AgentReplyView[]> =>
        (await from?.replies.replies(member, dm.id)) ?? [];
      const seen: { step?: ReplyStep; told: number }[] = [];
      // One round: what the person sees while the provider has the call, then what it answers.
      const round = (output: unknown) => {
        rounds.push(async () => {
          const before = told;
          const [view] = await views();
          seen.push({
            told: before,
            ...(view?.step === undefined ? {} : { step: view.step }),
          });
          return output;
        });
      };
      const send = async (): Promise<void> => {
        await server?.chat.sendMessage(
          { id: member },
          { conversationId: dm.id, text: "Please look this up" }
        );
      };
      const settle = async (): Promise<void> => {
        await server?.replies.idle();
        await server?.chat.idle();
      };
      return { open, round, rounds, seen, send, settle, views };
    };

    it("says what it went to read while the answer is written, and nothing once it ended", async () => {
      const d = await setup("step-reader");
      d.round(reads("wiki_search", { query: "amethyst" }));
      d.round(reads("wiki_read", { page: "Private building" }));
      d.round(reads("read_skill", { skill: "brief" }));
      d.round(says("In the usual room"));
      await d.send();
      await d.settle();
      expect(d.seen.map((s) => s.step)).toStrictEqual([
        undefined,
        { kind: "wiki" },
        { kind: "wiki" },
        { kind: "skills" },
      ]);
      // Their pages hear of a new step, and not of the same one again.
      const [first, second, third, fourth] = d.seen.map((s) => s.told);
      expect(second).toBe((first ?? 0) + 1);
      expect(third).toBe(second);
      expect(fourth).toBe((third ?? 0) + 1);
      // Only the kind: never what it looked for or where it found it.
      expect(JSON.stringify(d.seen)).not.toMatch(/amethyst|building|brief/iu);
      const [view] = await d.views();
      expect(view).toMatchObject({ status: "done" });
      expect(view).not.toHaveProperty("step");
    }, 60_000);

    it("starts each answer with no step, after one that failed or was stopped", async () => {
      const d = await setup("step-stopped");
      d.round(reads("wiki_index"));
      d.round(reads("docs_read", { document: "never offered" }));
      await d.send();
      await d.settle();
      const [failed] = await d.views();
      expect(failed).toMatchObject({ reason: "incomplete", status: "failed" });
      expect(failed).not.toHaveProperty("step");

      d.round(reads("wiki_index"));
      d.rounds.push(async () => {
        const [view] = await d.views();
        expect(view).toMatchObject({
          status: "running",
          step: { kind: "wiki" },
        });
        await server?.replies.cancel(member, view?.id ?? "");
        return reads("read_skill", { skill: "brief" });
      });
      await d.send();
      await d.settle();
      const [stopped] = await d.views();
      expect(stopped).toMatchObject({ status: "cancelled" });
      expect(stopped).not.toHaveProperty("step");

      d.seen.length = 0;
      d.round(says("Here it is"));
      await d.send();
      await d.settle();
      expect(d.seen.map((s) => s.step)).toStrictEqual([undefined]);
    }, 60_000);

    it("takes the step back when the answer starts over, until it looks something up again", async () => {
      const d = await setup("step-over");
      const wiki = new PostgresWiki(pool);
      const page = "Moving rooms";
      const write = async (body: string): Promise<void> => {
        await wiki.save(owner, { body, kind: "Project", title: page });
      };
      await write("The opal room");
      d.round(reads("wiki_read", { page }));
      d.rounds.push(async () => {
        const [view] = await d.views();
        expect(view?.step).toStrictEqual({ kind: "wiki" });
        await write("The topaz room");
        return says("In the opal room");
      });
      d.round(reads("wiki_read", { page }));
      d.round(says("In the topaz room"));
      await d.send();
      await d.settle();
      await expect(d.views()).resolves.toMatchObject([{ status: "done" }]);
      const [first, over, again] = d.seen;
      expect([first?.step, over?.step, again?.step]).toStrictEqual([
        undefined,
        undefined,
        { kind: "wiki" },
      ]);
      // The page was told of each: looking it up, starting over and looking it up again.
      expect((over?.told ?? 0) - (first?.told ?? 0)).toBe(2);
      expect((again?.told ?? 0) - (over?.told ?? 0)).toBe(1);
    }, 60_000);

    it("forgets the step with the server that had it", async () => {
      const d = await setup("step-restarted");
      d.round(reads("wiki_index"));
      d.rounds.push(async (signal) => {
        // Until the server that asked stops.
        await once(signal, "abort");
        return says("Too late");
      });
      await d.send();
      await vi.waitFor(async () => {
        await expect(d.views()).resolves.toMatchObject([
          { status: "running", step: { kind: "wiki" } },
        ]);
      });
      await server?.replies.stop();
      server = d.open();
      const [left] = await d.views();
      expect(left).toMatchObject({ status: "running" });
      expect(left).not.toHaveProperty("step");
      await server.replies.start();
      await d.settle();
      const [ended] = await d.views();
      expect(ended).toMatchObject({ reason: "interrupted", status: "failed" });
      expect(ended).not.toHaveProperty("step");
    }, 60_000);
  }
);
