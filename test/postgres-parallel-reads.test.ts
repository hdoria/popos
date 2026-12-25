// An answer whose model asks for several things at once
// (docs/postgres-agents.md, "Several lookups at once"), on a real queue and
// PostgreSQL: what is made, what counts, what one that fails or loses its
// access leaves, and how many ask a service together. The AI and the services
// are the test's own. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { serviceFor } from "../src/core/ai/providers";
import { isRecord, records } from "../src/core/ai/service";
import type { AgentService, ReplyRequest } from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { ConnectorUse } from "../src/core/postgres/connector-use";
import { PostgresConnectors } from "../src/core/postgres/connectors";
import { PostgresMessageEdits } from "../src/core/postgres/message-edits";
import { sealer } from "../src/core/postgres/sealing";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { remoteFetch } from "../src/core/remote-mcp/reach";
import { MEMBER_DEFAULTS } from "../src/shared/administration";
import { failureNote } from "../src/shared/agents";
import type { AgentLimits, ReplyStep } from "../src/shared/agents";
import { AI_CATALOG } from "../src/shared/ai-providers";
import { L } from "../src/shared/lang";
import { fakeRemote, text } from "./helpers/fake-remote-mcp";
import type { FakeRemote } from "./helpers/fake-remote-mcp";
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
import { says } from "./helpers/provider-answers";
import type { Said } from "./helpers/provider-answers";

const { member, owner } = FIXTURE;
const TOKEN = "fixture-service-token-that-opens-nothing";
const ENDS = "You can look nothing more up";
const FIND = {
  annotations: { readOnlyHint: true },
  description: "Finds issues",
  inputSchema: { properties: { q: { type: "string" } }, type: "object" },
  name: "find_issues",
};
const CREATE = {
  description: "Creates an issue",
  inputSchema: { properties: { title: { type: "string" } }, type: "object" },
  name: "create_issue",
};

type Call = NonNullable<Said["calls"]>[number];
type Step = () => Said | Promise<Said>;

let serial = 0;
const call = (name: string, args: Record<string, unknown>): Call => ({
  args,
  id: `call_${(serial += 1)}`,
  name,
});
const page = (title: string): Call => call("wiki_read", { page: title });
const find = (q: string): Call =>
  call("service_read", {
    arguments: JSON.stringify({ q }),
    service: "Tracker",
    tool: FIND.name,
  });
const propose = (title: string): Call =>
  call("service_propose", {
    arguments: JSON.stringify({ title }),
    service: "Tracker",
    tool: CREATE.name,
  });
const all =
  (...calls: Call[]): Step =>
  () => ({ calls });
const three = (): Step => all(...["1", "2", "3"].map(find));
const words =
  (said: string): Step =>
  () => ({ text: said });

const until = async (done: () => boolean): Promise<void> => {
  await vi.waitFor(
    () => {
      if (!done()) {
        throw new Error("It never happened");
      }
    },
    { interval: 5, timeout: 10_000 }
  );
};

// What a request carried: the tools it offered, and for each call its id and
// what it was told.
const bodyOf = (sent = "{}"): Record<string, unknown> => {
  const body: unknown = JSON.parse(sent);
  return isRecord(body) ? body : {};
};
const offeredIn = (sent?: string): unknown[] =>
  records(bodyOf(sent).tools).map((t) => t.name);
const resultsIn = (sent?: string): [id: unknown, output: string][] =>
  records(bodyOf(sent).input)
    .filter((i) => i.type === "function_call_output")
    .map((i) => [i.call_id, String(i.output)]);

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "several lookups at once on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let sql: Pool;
    let fake: FakeRemote | undefined;
    let server: ReturnType<typeof agentChat> | undefined;

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-several-")), "p");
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
      const wiki = new PostgresWiki(pool);
      await Promise.all(
        ["Pear", "Quince", "Medlar"].map(
          async (title) =>
            await wiki.save(owner, {
              body: `All about the ${title.toLowerCase()}`,
              kind: "Fruit",
              title,
            })
        )
      );
    }, 300_000);

    afterEach(async () => {
      await server?.replies.stop();
      await fake?.close();
      fake = undefined;
      await sql.query("DELETE FROM connectors");
    });

    afterAll(async () => {
      await pool?.end();
      await sql?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    // Someone's DM with an agent that reads the wiki and may ask one service,
    // and what the AI answers, a round at a time.
    const setup = async (
      o: { ai?: AgentService; limits?: Partial<AgentLimits> } = {}
    ) => {
      const tracker = await fakeRemote({
        auth: { token: TOKEN },
        tools: [FIND, CREATE],
      });
      fake = tracker;
      const internal = [tracker.origin];
      const connectors = new PostgresConnectors(pool, {
        callback: "https://popos.example/connectors/callback",
        fetch: remoteFetch({ internal }),
        internal,
        name: "PopOS",
        sealer: sealer(
          Buffer.from(alpha.secrets.serverKey, "base64"),
          alpha.identity.id,
          "connectors v1"
        ),
      });
      const sent: string[] = [];
      const steps: Step[] = [];
      const ai =
        o.ai ??
        serviceFor(
          { model: AI_CATALOG.openai.models[0].id, provider: "openai" },
          "fixture-ai-key-that-opens-nothing-1234",
          async (_url, init) => {
            sent.push(init.body);
            return says("openai", await (steps.shift() ?? words("Done"))());
          }
        );
      if (ai === undefined) {
        throw new Error("No such model");
      }
      const s = agentChat(pool, {
        connectors,
        deliver: () => {},
        limits: { timeoutMs: 5000, ...o.limits },
        revocations: revocationsOf(alpha),
        service: ai,
      });
      server = s;
      await s.replies.start();
      const out = await connectors.connect(owner, {
        auth: "token",
        name: "Tracker",
        token: TOKEN,
        url: tracker.url,
      });
      if (!("id" in out)) {
        throw new Error("Not connected");
      }
      const handle = `several-${(serial += 1)}`;
      const agent = await s.agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      const grant = async (level: string): Promise<void> => {
        await connectors.setAccess(owner, {
          agentId: agent.id,
          id: out.id,
          level,
        });
      };
      await grant("write");
      const dm = await s.agents.openDm(member, agent.id);
      const say = async (said: string): Promise<string> => {
        const message = await s.chat.sendMessage(
          { id: member },
          { conversationId: dm.id, text: said }
        );
        return message?.id ?? "";
      };
      const reply = async () => {
        const replies = await s.replies.replies(member, dm.id);
        return replies.toSorted((a, b) => b.createdAt - a.createdAt)[0];
      };
      const settle = async () => {
        await s.replies.idle();
        await s.chat.idle();
        return await reply();
      };
      const ask = async (...next: Step[]) => {
        steps.push(...next);
        await say("Please look these up");
        return await settle();
      };
      // How many of the agent's messages there are.
      const said = async (): Promise<number> => {
        const { rows } = await pool.query(
          "SELECT 1 FROM messages WHERE conversation_id = $1 AND author_kind = 'agent'",
          [dm.id]
        );
        return rows.length;
      };
      const last = async (): Promise<string | undefined> => {
        const { rows } = await pool.query<{ text: string }>(
          "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq DESC LIMIT 1",
          [dm.id]
        );
        return rows[0]?.text;
      };
      return {
        agent,
        ask,
        grant,
        last,
        reply,
        s,
        said,
        say,
        sent,
        settle,
        steps,
        tracker,
      };
    };

    it("reads what one answer asks for, each result with its call, and loses none to one that fails", async () => {
      const d = await setup();
      const pear = page("Pear");
      const nowhere = page("Nowhere");
      const odd = call("wiki_read", { sheet: "Quince" });
      const quince = page("Quince");
      const again = page("Pear");
      await expect(
        d.ask(all(quince, nowhere, odd, pear, again), words("All of them"))
      ).resolves.toMatchObject({ status: "done" });
      expect(d.sent).toHaveLength(2);
      expect(d.sent[0]).toContain('"parallel_tool_calls":true');
      expect(resultsIn(d.sent[1])).toStrictEqual([
        [quince.id, expect.stringContaining("All about the quince")],
        [nowhere.id, expect.not.stringContaining("All about")],
        [odd.id, expect.stringContaining("not_available")],
        [pear.id, expect.stringContaining("All about the pear")],
        [again.id, expect.stringContaining("All about the pear")],
      ]);
      // The same page twice in one round is no reason to stop looking.
      expect(d.sent[1]).not.toContain(ENDS);
    }, 60_000);

    it("goes nowhere with calls it can't tell apart, or that say again an id from before", async () => {
      const d = await setup();
      const failed = { reason: "incomplete", status: "failed" };
      const one = page("Pear");
      await expect(
        d.ask(all(one, { ...page("Quince"), id: one.id }))
      ).resolves.toMatchObject(failed);
      await expect(
        d.ask(all(page("Pear"), { ...page("Quince"), id: "" }))
      ).resolves.toMatchObject(failed);
      expect(d.sent).toHaveLength(2);
      const two = page("Pear");
      await expect(
        d.ask(all(two), all(page("Medlar"), { ...page("Quince"), id: two.id }))
      ).resolves.toMatchObject(failed);
      expect(d.sent).toHaveLength(4);
    }, 60_000);

    it("counts each lookup, and makes no more than the answer has left", async () => {
      const d = await setup({ limits: { steps: 3 } });
      const first = [page("Pear"), page("Pear")];
      const second = [
        page("Quince"),
        find("pear"),
        page("Medlar"),
        page("Fig"),
      ];
      await expect(
        d.ask(all(...first), all(...second), words("What I found"))
      ).resolves.toMatchObject({ status: "done" });
      expect(d.sent).toHaveLength(3);
      // Asked twice at once, it was looked up once: two more are left.
      expect(d.sent[1]).not.toContain(ENDS);
      expect(resultsIn(d.sent[2]).slice(2)).toStrictEqual([
        [second[0]?.id, expect.stringContaining("quince")],
        [second[1]?.id, expect.stringContaining("not_available")],
        [second[2]?.id, expect.stringContaining("medlar")],
        [second[3]?.id, expect.stringContaining("lookup_limit")],
      ]);
      expect(d.sent[2]).toContain(ENDS);
      // Only a request to change something, or a file, can still follow.
      expect(offeredIn(d.sent[2])).toStrictEqual([
        "service_propose",
        "make_file",
      ]);
    }, 60_000);

    it("reads one source, and leaves the others alone", async () => {
      const d = await setup();
      const calls = [page("Pear"), find("private"), page("Quince")];
      await d.ask(all(...calls), words("Only the wiki"));
      expect(resultsIn(d.sent[1]).map(([, said]) => said)).toStrictEqual([
        expect.stringContaining("pear"),
        expect.stringContaining("one_source_per_answer"),
        expect.stringContaining("quince"),
      ]);
      expect(offeredIn(d.sent[0])).toContain("service_read");
      expect(offeredIn(d.sent[1])).toContain("wiki_read");
      expect(offeredIn(d.sent[1])).not.toContain("service_read");
      await d.ask(all(find("plum"), page("Medlar")), words("Only the service"));
      expect(resultsIn(d.sent[3]).map(([, said]) => said)).toStrictEqual([
        expect.stringContaining("find_issues ran"),
        expect.stringContaining("one_source_per_answer"),
      ]);
      expect(d.tracker.calls.map((c) => c.args)).toStrictEqual([{ q: "plum" }]);
    }, 60_000);

    it("proposes nothing next to a lookup or to another proposal, and takes it alone after", async () => {
      const d = await setup();
      const alone = propose("Plum tree");
      const asked = await d.ask(
        all(propose("Pear tree"), find("tree")),
        all(alone)
      );
      expect(resultsIn(d.sent[1]).map(([, said]) => said)).toStrictEqual([
        expect.stringContaining("not_with_lookups"),
        expect.stringContaining("find_issues ran"),
      ]);
      expect(asked?.proposal).toMatchObject({ status: "pending" });
      expect(JSON.stringify(asked?.proposal)).toContain("Plum tree");

      // Two proposals are none. It hears so once, and not for ever.
      const two = [propose("Fig tree"), propose("Medlar tree")];
      const both = await d.ask(
        all(...two),
        all(propose("Fig tree"), propose("Medlar tree"))
      );
      const [fig, medlar] = two;
      expect(resultsIn(d.sent[3])).toStrictEqual([
        [fig?.id, expect.stringContaining("one_at_a_time")],
        [medlar?.id, expect.stringContaining("one_at_a_time")],
      ]);
      // Having looked nothing up, it may still do all it could.
      expect(offeredIn(d.sent[3])).toStrictEqual(offeredIn(d.sent[2]));
      expect(offeredIn(d.sent[3])).toContain("ask_question");
      // Then the person hears it.
      expect(both).toMatchObject({ status: "done" });
      expect(both).not.toHaveProperty("proposal");
      await expect(d.last()).resolves.toBe(
        `${L("shared.toolApprovals.noServiceAction")} ${L("shared.toolApprovals.notMadeTogether")}`
      );
      expect(d.sent).toHaveLength(4);
      // Or what it asks them instead, without the words that may call it done.
      const which = "Which tree goes first?";
      const asks = call("ask_question", {
        questions: [{ kind: "text", options: [], question: which }],
      });
      const instead = await d.ask(
        all(propose("Fig tree"), propose("Medlar tree")),
        () => ({ calls: [asks], text: "Done, both are in" })
      );
      expect(instead).toMatchObject({ question: {}, status: "done" });
      const question = await d.last();
      expect(question).toContain(which);
      expect(question).not.toContain("both are in");
      expect(question).not.toContain(L("shared.toolApprovals.noServiceAction"));
      // Nothing changed in the service.
      expect(d.tracker.calls.map((c) => c.name)).toStrictEqual([FIND.name]);
    }, 60_000);

    it("hears why a proposal next to a tool that doesn't exist wasn't taken, and sends it alone", async () => {
      const d = await setup();
      const task = call("create_task", {
        agent_does_it: false,
        due: null,
        notes: null,
        title: "Water the pear tree",
      });
      const nowhere = call("plant_everything", {});
      const asked = await d.ask(
        () => ({ calls: [task, nowhere], text: "It is on your list" }),
        all(call("create_task", task.args))
      );
      expect(resultsIn(d.sent[1])).toStrictEqual([
        [task.id, expect.stringContaining("Nothing was proposed")],
        [nowhere.id, expect.stringContaining("not_available")],
      ]);
      expect(asked?.proposal).toMatchObject({ status: "pending" });
      await expect(d.last()).resolves.not.toContain("It is on your list");
    }, 60_000);

    it("asks a service three at a time, once for the same thing, and hears each answer", async () => {
      const d = await setup();
      let most = 0;
      let open = 0;
      d.tracker.answers[FIND.name] = async ({ q }, res) => {
        open += 1;
        most = Math.max(most, open);
        await until(() => most >= 3);
        // Long enough for one more to come, if one could.
        await delay(100);
        open -= 1;
        if (q === "2") {
          res.destroy();
        }
        return q === "2" ? undefined : text(`Found ${String(q)}`);
      };
      const calls = ["1", "2", "3", "4", "5", "6", "7", "1"].map(find);
      await expect(
        d.ask(all(...calls), words("All of them"))
      ).resolves.toMatchObject({ status: "done" });
      expect(most).toBe(3);
      expect(d.tracker.calls).toHaveLength(7);
      const results = resultsIn(d.sent[1]);
      expect(results.map(([id]) => id)).toStrictEqual(calls.map((c) => c.id));
      expect(results.map(([, said]) => said)).toStrictEqual([
        expect.stringContaining("Found 1"),
        expect.stringMatching(/unreachable|protocol/u),
        expect.stringContaining("Found 3"),
        expect.stringContaining("Found 4"),
        expect.stringContaining("Found 5"),
        expect.stringContaining("Found 6"),
        expect.stringContaining("Found 7"),
        expect.stringContaining("Found 1"),
      ]);
    }, 60_000);

    it("holds no connection to the database while twelve readings of four answers wait for the service", async () => {
      const d = await setup({ limits: { pendingPerPerson: 4 } });
      let open = 0;
      d.tracker.answers[FIND.name] = async ({ q }) => {
        open += 1;
        await until(
          () =>
            open === 12 &&
            pool.waitingCount === 0 &&
            pool.idleCount === pool.totalCount
        );
        return text(`Found ${String(q)}`);
      };
      d.steps.push(three(), three(), three(), three());
      // More than the pool holds, so some wait for one a moment.
      expect(pool.options.max).toBeLessThan(12);
      for (const said of ["one", "two", "three", "four"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each message after the one before
        await d.say(`Please look up ${said}`);
      }
      await d.settle();
      expect(d.tracker.calls).toHaveLength(12);
      const { rows } = await pool.query<{ status: string }>(
        "SELECT status FROM agent_replies WHERE agent_id = $1",
        [d.agent.id]
      );
      expect(rows.map((r) => r.status)).toStrictEqual(
        Array.from({ length: 4 }, () => "done")
      );
      const found = d.sent.flatMap((sent) => resultsIn(sent));
      expect(found.filter(([, said]) => said.includes("Found "))).toHaveLength(
        12
      );
    }, 60_000);

    it("publishes nothing and asks no more once access goes, or the person stops it", async () => {
      const d = await setup();
      const admin = new PostgresAdministration(pool);
      const five = all(...["1", "2", "3", "4", "5"].map(find));
      const before = await d.said();
      // Three are under way when it happens. The first answers all the same;
      // the others only once the server lets go of them.
      const ends = async (happens: () => Promise<void>) => {
        d.tracker.calls.length = 0;
        d.sent.length = 0;
        const released: Promise<unknown>[] = [];
        let first = true;
        d.tracker.answers[FIND.name] = async (_, res) => {
          const late = !first;
          first = false;
          if (late) {
            released.push(once(res, "close"));
          } else {
            await until(() => released.length === 2);
            await happens();
          }
          return late ? undefined : text("Too late");
        };
        const began = performance.now();
        const reply = await d.ask(five);
        await Promise.all(released);
        // Let go, not waited for: a reading may take 20 seconds.
        expect(performance.now() - began).toBeLessThan(12_000);
        expect(d.tracker.calls).toHaveLength(3);
        expect(d.sent).toHaveLength(1);
        await expect(d.said()).resolves.toBe(before);
        return reply;
      };
      const revoked = { reason: "revoked", status: "refused" };
      try {
        await expect(
          ends(async () => {
            await admin.setMemberPermissions(owner, ["post"]);
          })
        ).resolves.toMatchObject(revoked);
      } finally {
        await admin.setMemberPermissions(owner, [...MEMBER_DEFAULTS]);
      }
      await expect(
        ends(async () => {
          const reply = await d.reply();
          await d.s.replies.cancel(member, reply?.id ?? "");
        })
      ).resolves.toMatchObject({ status: "cancelled" });

      // The agent's access to the service: nothing read with it is told.
      d.tracker.calls.length = 0;
      d.tracker.answers[FIND.name] = async () => {
        await d.grant("none");
        return text("Too late");
      };
      await expect(d.ask(five)).resolves.toMatchObject(revoked);
      expect(d.tracker.calls.length).toBeLessThanOrEqual(3);
      expect(d.sent).toHaveLength(2);
      await expect(d.said()).resolves.toBe(before);
    }, 60_000);

    it("lets go of the other readings when one breaks, and begins no more", async () => {
      const d = await setup();
      const released: Promise<unknown>[] = [];
      d.tracker.answers[FIND.name] = (_, res) => {
        released.push(once(res, "close"));
      };
      const broken = vi
        .spyOn(ConnectorUse.prototype, "serve")
        .mockImplementationOnce(async () => {
          await until(() => released.length === 2);
          throw new Error("The database went away");
        });
      const before = await d.said();
      const began = performance.now();
      try {
        await expect(
          d.ask(all(...["1", "2", "3", "4", "5"].map(find)))
        ).resolves.toMatchObject({ reason: "interrupted", status: "failed" });
      } finally {
        broken.mockRestore();
      }
      await Promise.all(released);
      expect(performance.now() - began).toBeLessThan(12_000);
      expect(d.tracker.calls).toHaveLength(2);
      expect(d.sent).toHaveLength(1);
      // As with any answer that fails, only the note that says so.
      await expect(d.said()).resolves.toBe(before + 1);
      await expect(d.last()).resolves.toBe(failureNote("interrupted"));
    }, 60_000);

    it("shows one step for all of them, the first it could make", async () => {
      const d = await setup();
      const seen: (ReplyStep | undefined)[] = [];
      const noting =
        (said: Said): Step =>
        async () => {
          const now = await d.reply();
          seen.push(now?.step);
          return said;
        };
      await d.ask(
        noting({
          calls: [
            call("docs_read", { document: "never offered" }),
            page("Pear"),
            call("list_skills", {}),
          ],
        }),
        noting({ text: "Done" })
      );
      d.tracker.answers[FIND.name] = async () => {
        const now = await d.reply();
        seen.push(now?.step);
        return text("Two issues");
      };
      await d.ask(all(find("1"), page("Quince")), words("Done"));
      expect(seen).toStrictEqual([
        undefined,
        { kind: "wiki" },
        { kind: "service", name: "Tracker" },
      ]);
    }, 60_000);

    it("begins no reading the answer has no time for, and answers with the others", async () => {
      // It needs 6 of its 8 seconds to look something up and then answer.
      const d = await setup({ limits: { timeoutMs: 3000, workMs: 8000 } });
      d.tracker.answers[FIND.name] = async ({ q }) => {
        await delay(2500);
        return text(`Found ${String(q)}`);
      };
      const names = ["1", "2", "3", "4", "5"];
      await expect(
        d.ask(all(...names.map(find)), words("Three of them"))
      ).resolves.toMatchObject({ status: "done" });
      expect(d.tracker.calls).toHaveLength(3);
      expect(resultsIn(d.sent[1]).map(([, said]) => said)).toStrictEqual([
        expect.stringContaining("Found 1"),
        expect.stringContaining("Found 2"),
        expect.stringContaining("Found 3"),
        expect.stringContaining("time_limit"),
        expect.stringContaining("time_limit"),
      ]);
      expect(d.sent[1]).toContain(ENDS);
    }, 60_000);

    it("asks the service nothing again when the call that follows is made up again", async () => {
      const asked: ReplyRequest[] = [];
      const meanwhile: (() => Promise<void>)[] = [];
      const d = await setup({
        ai: {
          model: "fake",
          reply: async (request) => {
            const n = asked.push(request);
            if (n === 3) {
              await meanwhile[0]?.();
            }
            if (request.still && !(await request.still())) {
              return { ok: false, reason: "unavailable" };
            }
            const calls = [find("1"), find("2")];
            return n === 2
              ? {
                  calls: calls.map((c) => ({
                    arguments: JSON.stringify(c.args),
                    name: c.name,
                  })),
                  continuation: { callIds: calls.map((c) => c.id), items: [] },
                  cut: false,
                  ok: true,
                  text: "",
                }
              : { cut: false, ok: true, text: "Here it is" };
          },
        },
      });
      const secret = await d.say("The code is 7741");
      await d.settle();
      meanwhile.push(async () => {
        await new PostgresMessageEdits(pool, d.s.chat, () => {}).delete(
          member,
          { messageId: secret },
          Date.now()
        );
      });
      await d.say("Please look these up");
      await expect(d.settle()).resolves.toMatchObject({ status: "done" });
      expect(asked).toHaveLength(4);
      expect(JSON.stringify(asked[3]?.input)).not.toContain("7741");
      expect(asked[3]?.reads).toStrictEqual(asked[2]?.reads);
      expect(asked[3]?.reads?.[0]?.results).toHaveLength(2);
      // Nor does each count twice: it may still look more up.
      expect(asked[3]?.tools).toStrictEqual(asked[2]?.tools);
      expect(d.tracker.calls).toHaveLength(2);
    }, 60_000);
  }
);
