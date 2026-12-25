// Pausing every agent at once on PostgreSQL
// (docs/postgres-agents.md#pausing-every-agent), through signed-in pages: what
// it stops, what it refuses while it lasts, who may ask for it, what every page
// hears, and what a restart and a resume leave. The AI service is the test's
// own: nothing reaches the network. Real PostgreSQL in Docker: only with
// POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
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

import { adminError } from "../src/core/policy-people";
import { shareAdministration } from "../src/core/postgres/administration";
import { openAiService } from "../src/core/postgres/openai-responses";
import type { Transport } from "../src/core/postgres/openai-responses";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { RoutineClock } from "../src/server/postgres-routines";
import { serveTasks } from "../src/server/postgres-tasks";
import { serveTeamHistory } from "../src/server/postgres-team-history";
import { questionClientId } from "../src/shared/agent-questions";
import { L } from "../src/shared/lang";
import type { CoreEvent, Snapshot } from "../src/shared/rpc";
import type { ToolProposalView } from "../src/shared/tool-approvals";
import type {
  ActivityEntry,
  Agent,
  Person,
  Routine,
  Task,
} from "../src/shared/types";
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
const HOUR = 3_600_000;
const { general } = FIXTURE;
const owner: Person = {
  about: "",
  id: FIXTURE.owner,
  name: "Ana",
  role: "owner",
};
const admin: Person = {
  about: "",
  id: "person-admin",
  name: "Caio",
  role: "admin",
};
const member: Person = {
  about: "",
  id: FIXTURE.member,
  name: "Bia",
  role: "member",
};
const PEOPLE = new Map([owner, admin, member].map((p) => [p.id, p]));

type Output = Record<string, unknown>;

interface Call {
  aborted: () => boolean;
  answer: (said: Output) => void;
}

const text = (words: string): Output => ({
  content: [{ text: words, type: "output_text" }],
  type: "message",
});
const tool = (name: string, args: unknown): Output => ({
  arguments: JSON.stringify(args),
  call_id: "call_1",
  id: "fc_1",
  name,
  status: "completed",
  type: "function_call",
});
const channel = (name: string): Output => tool("create_channel", { name });

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

const heard = <T extends CoreEvent["type"]>(
  page: Page,
  type: T
): Extract<CoreEvent, { type: T }>[] =>
  page
    .events()
    .filter((e): e is Extract<CoreEvent, { type: T }> => e.type === type);

const pauses = (page: Page): boolean[] =>
  heard(page, "agents_paused").map((e) => e.paused);

const settings = async (page: Page): Promise<Snapshot["settings"]> => {
  const snapshot = await page.call<Snapshot>("snapshot");
  return snapshot.settings;
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "pausing every agent on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let serial = 0;
    const pools: Pool[] = [];
    const running: {
      http: Server;
      list: Page[];
      pages: PostgresChatPages;
    }[] = [];

    const stop = async (one: (typeof running)[number]): Promise<void> => {
      const at = running.indexOf(one);
      if (at !== -1) {
        running.splice(at, 1);
      }
      for (const page of one.list) {
        page.close();
      }
      await one.pages.stop();
      one.http.closeAllConnections();
      one.http.close();
    };

    // A server whose AI service the test answers by hand, or at once with `auto`.
    const server = async (o: { auto?: string; running?: number } = {}) => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const calls: Call[] = [];
      const logged: string[] = [];
      const transport: Transport = async (_url, { signal }) => {
        const gate = new EventTarget();
        let output = o.auto === undefined ? undefined : text(o.auto);
        calls.push({
          aborted: () => signal.aborted,
          answer: (said) => {
            output = said;
            gate.dispatchEvent(new Event("answered"));
          },
        });
        if (output === undefined) {
          await once(gate, "answered", { signal });
        }
        return {
          json: async () =>
            await Promise.resolve({ output: [output], status: "completed" }),
          status: 200,
        };
      };
      const service = openAiService({ TUCANO_OPENAI_API_KEY: KEY }, transport);
      if (service === undefined) {
        throw new Error("No such model");
      }
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: {
          limits: { running: o.running ?? 2, timeoutMs: 30_000 },
          service,
        },
        installation: { name: "Pomar" },
        log: (line) => {
          logged.push(line);
        },
      });
      serveTasks(pages, pool);
      serveTeamHistory(pages, pool);
      await pages.start();
      // The server's sign-in, in short: whom the header names.
      const http = createServer((req, res) => {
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
      const one = { http, list: [] as Page[], pages };
      running.push(one);
      return {
        calls,
        logged,
        page: async (who: Person): Promise<Page> => {
          const page = await openPage(`http://127.0.0.1:${port}`, {
            "x-person": who.id,
          });
          one.list.push(page);
          return page;
        },
        pages,
        pool,
        settle: async (): Promise<void> => {
          await pages.replies.idle();
          await pages.chat.idle();
        },
        stop: async (): Promise<void> => {
          await stop(one);
        },
      };
    };

    // An agent and this page's own conversation with it.
    const desk = async (boss: Page, page = boss) => {
      const agent = await boss.call<Agent>("createAgent", {
        handle: `desk-${(serial += 1)}`,
        name: `Desk ${serial}`,
      });
      const dm = await page.call<string>("openDm", { agentId: agent.id });
      return { agent, dm };
    };
    const send = async (
      page: Page,
      conversationId: string,
      words: string
    ): Promise<string> => {
      await page.call("sendMessage", { conversationId, text: words });
      const { rows } = await sql.query<{ id: string }>(
        "SELECT id FROM messages WHERE conversation_id = $1 AND text = $2",
        [conversationId, words]
      );
      return rows[0]?.id ?? "";
    };
    const attempts = async (requestId: string) => {
      const { rows } = await sql.query<{
        id: string;
        reason: string | null;
        status: string;
      }>(
        "SELECT id, status, reason FROM agent_replies WHERE request_id = $1 ORDER BY parent_reply_id NULLS FIRST",
        [requestId]
      );
      return rows;
    };
    const answers = async (conversationId: string): Promise<string[]> => {
      const { rows } = await sql.query<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq",
        [conversationId]
      );
      return rows.map((r) => r.text);
    };

    const underWay = async (): Promise<number> => {
      const { rows } = await sql.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM agent_replies WHERE status IN ('pending', 'running')"
      );
      return rows[0]?.n ?? -1;
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-pause-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      await sql.query(
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, 'admin', 1)",
        [admin.id, admin.name]
      );
    }, 300_000);

    afterEach(async () => {
      vi.restoreAllMocks();
      for (const one of running.splice(0)) {
        await stop(one);
      }
      await sql.query("DELETE FROM agent_pause");
      // Every server runs what is due: at nine, one left here would call the
      // service in the middle of another test.
      await sql.query("UPDATE routines SET enabled = false, next_at = NULL");
    }, 60_000);

    afterAll(async () => {
      for (const pool of [...pools, sql]) {
        await pool.end();
      }
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("stops what is waiting and what is with the service, for everyone, and sends none of it again", async () => {
      const s = await server({ running: 1 });
      const boss = await s.page(owner);
      const other = await s.page(member);
      const mine = await desk(boss);
      const theirs = await desk(boss, other);
      const first = await send(boss, mine.dm, "Goes to the service");
      await waitFor("the call", () => s.calls.length === 1);
      const second = await send(other, theirs.dm, "Waits in line");
      await expect(attempts(second)).resolves.toMatchObject([
        { status: "pending" },
      ]);

      await boss.call("pauseAgents", { paused: true });
      await s.settle();
      expect(s.calls[0]?.aborted()).toBeTruthy();
      const stopped = [{ reason: null, status: "cancelled" }];
      await expect(attempts(first)).resolves.toMatchObject(stopped);
      await expect(attempts(second)).resolves.toMatchObject(stopped);
      for (const page of [boss, other]) {
        await waitFor("the news of the pause", () => pauses(page).length > 0);
        expect(pauses(page)).toStrictEqual([true]);
        await expect(settings(page)).resolves.toMatchObject({ paused: true });
      }
      // Whoever asked sees their own reply stopped.
      await waitFor(
        "the reply's news",
        () =>
          heard(other, "agent_replies").at(-1)?.replies[0]?.status !== "pending"
      );
      expect(heard(other, "agent_replies").at(-1)).toMatchObject({
        conversationId: theirs.dm,
        replies: [{ requestId: second, status: "cancelled" }],
      });

      // People go on talking, to an agent too: it is kept and nothing is asked.
      const meanwhile = await send(other, theirs.dm, "Sent during the pause");
      const open = await send(
        other,
        general,
        `@${theirs.agent.handle} are you there?`
      );
      await expect(attempts(meanwhile)).resolves.toStrictEqual([]);
      await expect(attempts(open)).resolves.toStrictEqual([]);

      await boss.call("pauseAgents", { paused: false });
      await s.settle();
      for (const page of [boss, other]) {
        await waitFor("the news of the end", () => pauses(page).length > 1);
        expect(pauses(page)).toStrictEqual([true, false]);
        await expect(settings(page)).resolves.not.toHaveProperty("paused");
      }
      expect(s.calls).toHaveLength(1);
      await expect(attempts(meanwhile)).resolves.toStrictEqual([]);
      await expect(answers(theirs.dm)).resolves.toStrictEqual([]);

      // Only whoever asked brings a stopped one back.
      const [reply] = await attempts(second);
      await other.call("retryAgentReply", { id: reply?.id });
      await waitFor("the second call", () => s.calls.length === 2);
      s.calls[1]?.answer(text("Here it is"));
      await s.settle();
      await expect(answers(theirs.dm)).resolves.toStrictEqual(["Here it is"]);
    }, 60_000);

    it("refuses another attempt, a to-do, a routine and an approval while it lasts", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const { agent, dm } = await desk(boss);
      const proposed = async (name: string): Promise<ToolProposalView> => {
        const before = s.calls.length;
        const id = await send(boss, dm, `Make ${name}`);
        await waitFor("the call", () => s.calls.length > before);
        s.calls.at(-1)?.answer(channel(name));
        await s.settle();
        const all = await s.pages.replies.replies(owner.id, dm);
        const proposal = all.find((r) => r.requestId === id)?.proposal;
        if (proposal === undefined) {
          throw new Error("Nothing was proposed");
        }
        return proposal;
      };
      const kept = await proposed("budget-room");
      const turnedDown = await proposed("other-room");
      const asked = await send(boss, dm, "A long question");
      await waitFor("the call", () => s.calls.length === 3);
      const task = await boss.call<Task>("saveTask", {
        task: { agentId: agent.id, title: "Write the report" },
      });
      const routine = await boss.call<Routine>("saveRoutine", {
        routine: {
          agentId: agent.id,
          conversationId: dm,
          enabled: true,
          name: "Digest",
          prompt: "Summarize the week",
          schedule: { days: [1], time: "09:00" },
        },
      });
      await boss.call("pauseAgents", { paused: true });
      const [stopped] = await attempts(asked);
      const { rows: before } = await sql.query(
        "SELECT id FROM messages ORDER BY seq"
      );

      const paused = L("core.agentPause.paused");
      for (const [method, params] of [
        ["retryAgentReply", { id: stopped?.id }],
        ["startTask", { id: task.id }],
        ["runRoutine", { id: routine.id }],
        ["decideApproval", { decision: "approved", id: kept.id }],
      ] as const) {
        await expect(refusal(boss.call(method, params))).resolves.toBe(paused);
      }
      const { rows: after } = await sql.query(
        "SELECT id FROM messages ORDER BY seq"
      );
      expect(after).toStrictEqual(before);
      await expect(attempts(asked)).resolves.toHaveLength(1);
      // Turning a proposal down needs no agent.
      await boss.call("decideApproval", {
        decision: "refused",
        id: turnedDown.id,
      });
      const states = async () => {
        const all = await s.pages.replies.replies(owner.id, dm);
        return Object.fromEntries(
          all.flatMap(({ proposal: p, status }) =>
            p === undefined ? [] : [[p.id, `${status} ${p.status}`]]
          )
        );
      };
      await expect(states()).resolves.toStrictEqual({
        [kept.id]: "done pending",
        [turnedDown.id]: "done refused",
      });

      await boss.call("pauseAgents", { paused: false });
      await boss.call("decideApproval", { decision: "approved", id: kept.id });
      await expect(states()).resolves.toMatchObject({ [kept.id]: "done done" });
      await expect(
        refusal(boss.call("startTask", { id: task.id }))
      ).resolves.toBe("ok");
    }, 60_000);

    it("keeps an agent's question waiting while it lasts, for an answer that agent can follow", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const { dm } = await desk(boss);
      await send(boss, dm, "Make the monthly report");
      await waitFor("the call", () => s.calls.length === 1);
      s.calls[0]?.answer(
        tool("ask_question", {
          choices: ["March", "April"],
          question: "Which month?",
        })
      );
      await s.settle();
      const asked = async () => {
        const all = await s.pages.replies.replies(owner.id, dm);
        const [question] = all.flatMap((r) => r.question ?? []);
        if (question === undefined) {
          throw new Error("Nothing was asked");
        }
        return question;
      };
      const question = await asked();
      await boss.call("pauseAgents", { paused: true });

      // Both ways a card sends its answer, and its refusal to answer.
      const paused = L("core.agentPause.paused");
      const card = (intent: "answer" | "decline", words: string) => ({
        clientId: questionClientId(question.id, intent),
        conversationId: dm,
        text: words,
      });
      for (const [method, params] of [
        ["sendMessage", card("answer", "April")],
        ["sendMessage", card("decline", "I would rather not")],
        ["answerQuestion", { id: question.messageId, text: "April" }],
      ] as const) {
        await expect(refusal(boss.call(method, params))).resolves.toBe(paused);
      }
      // People go on writing there: a message of theirs answers nothing.
      const said = await send(boss, dm, "I will look it up");
      await expect(attempts(said)).resolves.toStrictEqual([]);
      await expect(asked()).resolves.toMatchObject({ status: "open" });

      await boss.call("pauseAgents", { paused: false });
      await boss.call("sendMessage", card("answer", "April"));
      await expect(asked()).resolves.toMatchObject({ status: "answered" });
      await waitFor("the next call", () => s.calls.length === 2);
      s.calls[1]?.answer(text("Here is April"));
      await s.settle();
      const all = await answers(dm);
      expect(all.at(-1)).toBe("Here is April");
    }, 60_000);

    it("leaves a routine due until agents work again, then runs it once", async () => {
      const s = await server({ auto: "Digest ready" });
      const boss = await s.page(owner);
      const { agent, dm } = await desk(boss);
      const routine = await boss.call<Routine>("saveRoutine", {
        routine: {
          agentId: agent.id,
          conversationId: dm,
          enabled: true,
          name: "Digest",
          prompt: "Summarize the day",
          schedule: { days: [0, 1, 2, 3, 4, 5, 6], time: "09:00" },
        },
      });
      const due = Date.now() - HOUR;
      await sql.query("UPDATE routines SET next_at = $2 WHERE id = $1", [
        routine.id,
        due,
      ]);
      const deadline = async (): Promise<number> => {
        const { rows } = await sql.query<{ at: string }>(
          "SELECT next_at AS at FROM routines WHERE id = $1",
          [routine.id]
        );
        return Number(rows[0]?.at);
      };
      const errors: unknown[] = [];
      const tick = async (done: () => boolean): Promise<void> => {
        const clock = new RoutineClock(s.pages, s.pool, (error) => {
          errors.push(error);
        });
        clock.start();
        await waitFor("the clock's turn", done);
        await clock.stop();
      };

      await boss.call("pauseAgents", { paused: true });
      const from = Date.now();
      await tick(() => Date.now() - from > 500);
      expect(errors).toStrictEqual([]);
      // The turn that had already read it as due finds the pause.
      await expect(
        refusal(
          s.pages.chat.runRoutine({ id: owner.id }, routine.id, Date.now(), due)
        )
      ).resolves.toBe(L("core.agentPause.paused"));
      await expect(deadline()).resolves.toBe(due);
      await expect(answers(dm)).resolves.toStrictEqual([]);

      await boss.call("pauseAgents", { paused: false });
      await tick(() => s.calls.length > 0);
      await s.settle();
      expect(errors).toStrictEqual([]);
      expect(s.calls).toHaveLength(1);
      await expect(answers(dm)).resolves.toStrictEqual(["Digest ready"]);
      await expect(deadline()).resolves.toBeGreaterThan(Date.now());
    }, 60_000);

    it("is the owner's and the administrators' to ask, tells once and records who did it", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const manager = await s.page(admin);
      const other = await s.page(member);
      const { rows } = await sql.query<{ permissions: string[] }>(
        "SELECT permissions FROM member_permissions"
      );
      const from = Date.now();
      try {
        await sql.query(
          "UPDATE member_permissions SET permissions = array_append(permissions, 'manage_agents')"
        );
        await expect(
          refusal(other.call("pauseAgents", { paused: true }))
        ).resolves.toBe(adminError());
      } finally {
        await sql.query("UPDATE member_permissions SET permissions = $1", [
          rows[0]?.permissions,
        ]);
      }
      await expect(
        refusal(boss.call("pauseAgents", { paused: "yes" }))
      ).resolves.not.toBe("ok");
      // Resuming what never stopped changes nothing.
      await boss.call("pauseAgents", { paused: false });
      await expect(settings(boss)).resolves.not.toHaveProperty("paused");

      await manager.call("pauseAgents", { paused: true });
      await boss.call("pauseAgents", { paused: true });
      await expect(
        refusal(other.call("pauseAgents", { paused: false }))
      ).resolves.toBe(adminError());
      await boss.call("pauseAgents", { paused: false });
      await waitFor("the news of the end", () => pauses(other).length > 1);
      for (const page of [boss, manager, other]) {
        expect(pauses(page)).toStrictEqual([true, false]);
      }
      const told = await boss.call<ActivityEntry[]>("activity", {
        kind: "agent",
      });
      expect(
        told
          .filter((e) => e.at >= from)
          .map(({ kind, personId }) => ({ kind, personId }))
      ).toStrictEqual([
        { kind: "agent.resumed", personId: owner.id },
        { kind: "agent.paused", personId: admin.id },
      ]);
    }, 60_000);

    it("tells every page when asked again after its confirmation was lost", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const other = await s.page(member);
      const from = Date.now();
      const { replies } = s.pages;
      const pause = replies.pause.bind(replies);
      vi.spyOn(replies, "pause").mockImplementationOnce(async (...args) => {
        await pause(...args);
        throw new Error("The connection ended after the commit");
      });
      await expect(
        refusal(boss.call("pauseAgents", { paused: true }))
      ).resolves.not.toBe("ok");
      await expect(settings(boss)).resolves.toMatchObject({ paused: true });
      expect(pauses(other)).toStrictEqual([]);

      await boss.call("pauseAgents", { paused: true });
      await boss.call("pauseAgents", { paused: true });
      await waitFor("the news of the pause", () => pauses(other).length > 0);
      expect(pauses(boss)).toStrictEqual([true]);
      expect(pauses(other)).toStrictEqual([true]);
      const told = await boss.call<ActivityEntry[]>("activity", {
        kind: "agent",
      });
      expect(told.filter((e) => e.at >= from)).toHaveLength(1);
    }, 60_000);

    it("stops nothing and tells no one when the database fails halfway, and works when asked again", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const { dm } = await desk(boss);
      const asked = await send(boss, dm, "Goes to the service");
      await waitFor("the call", () => s.calls.length === 1);
      // Its last step: the pause is written and the reply ended by then.
      await sql.query(
        "CREATE FUNCTION fail_pause() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.kind = 'agent.paused' THEN RAISE EXCEPTION 'disk full'; END IF; RETURN NEW; END $$"
      );
      await sql.query(
        "CREATE TRIGGER fail_pause BEFORE INSERT ON activity FOR EACH ROW EXECUTE FUNCTION fail_pause()"
      );
      try {
        const said = await refusal(boss.call("pauseAgents", { paused: true }));
        expect(said).not.toBe("ok");
        expect(said).not.toContain("disk full");
      } finally {
        await sql.query("DROP TRIGGER fail_pause ON activity");
        await sql.query("DROP FUNCTION fail_pause()");
      }
      await expect(settings(boss)).resolves.not.toHaveProperty("paused");
      expect(pauses(boss)).toStrictEqual([]);
      expect(s.calls[0]?.aborted()).toBeFalsy();
      await expect(attempts(asked)).resolves.toMatchObject([
        { status: "running" },
      ]);

      await boss.call("pauseAgents", { paused: true });
      expect(s.calls[0]?.aborted()).toBeTruthy();
      await expect(attempts(asked)).resolves.toMatchObject([
        { status: "cancelled" },
      ]);
      expect(pauses(boss)).toStrictEqual([true]);
    }, 60_000);

    it("stays paused on a new server and answers once someone resumes", async () => {
      const before = await server();
      const first = await before.page(owner);
      const { dm } = await desk(first);
      await first.call("pauseAgents", { paused: true });
      await before.stop();

      const s = await server({ auto: "Back to work" });
      const boss = await s.page(owner);
      await expect(settings(boss)).resolves.toMatchObject({ paused: true });
      await send(boss, dm, "Anyone after the restart?");
      await s.settle();
      expect(s.calls).toStrictEqual([]);
      await boss.call("pauseAgents", { paused: false });
      await send(boss, dm, "And now?");
      await waitFor("the call", () => s.calls.length > 0);
      await s.settle();
      expect(s.calls).toHaveLength(1);
      await expect(answers(dm)).resolves.toStrictEqual(["Back to work"]);
    }, 60_000);

    it("leaves pages with the last change committed when the first one answers late", async () => {
      const s = await server();
      const boss = await s.page(owner);
      const manager = await s.page(admin);
      const { replies } = s.pages;
      const pause = replies.pause.bind(replies);
      const held = new EventTarget();
      let committed = false;
      vi.spyOn(replies, "pause").mockImplementationOnce(async (...args) => {
        const revision = await pause(...args);
        committed = true;
        await once(held, "answered");
        return revision;
      });
      const slow = boss.call("pauseAgents", { paused: true });
      await waitFor("the first change", () => committed);
      await manager.call("pauseAgents", { paused: false });
      held.dispatchEvent(new Event("answered"));
      await slow;
      await expect(settings(boss)).resolves.not.toHaveProperty("paused");
      expect(pauses(boss)).toStrictEqual([false]);
      expect(pauses(manager)).toStrictEqual([false]);
    }, 60_000);

    it("waits for a message halfway through, so it never misses the reply that one asks for", async () => {
      const s = await server();
      const boss = await s.page(owner);
      // What a message holds from before it reads the pause until it commits.
      const halfway = await sql.connect();
      try {
        await halfway.query("BEGIN");
        await shareAdministration(halfway);
        const pausing = boss.call("pauseAgents", { paused: true });
        await waitFor("the pause to wait its turn", async () => {
          const { rowCount } = await sql.query(
            "SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted"
          );
          return rowCount === 1;
        });
        expect(pauses(boss)).toStrictEqual([]);
        await halfway.query("COMMIT");
        await pausing;
      } finally {
        halfway.release();
      }
      expect(pauses(boss)).toStrictEqual([true]);
      await boss.call("pauseAgents", { paused: false });
    }, 60_000);

    it("leaves nothing running when a message arrives at the same moment", async () => {
      const s = await server({ auto: "Quick answer" });
      const boss = await s.page(owner);
      const { dm } = await desk(boss);
      const seen = new Set<string>();
      for (let round = 0; round < 12; round += 1) {
        const words = `Round ${round}`;
        const sending = send(boss, dm, words);
        await delay(round);
        await boss.call("pauseAgents", { paused: true });
        const request = await sending;
        await expect(underWay()).resolves.toBe(0);
        const calls = s.calls.length;
        await s.settle();
        expect(s.calls).toHaveLength(calls);
        const [reply] = await attempts(request);
        seen.add(reply?.status ?? "never queued");
        await boss.call("pauseAgents", { paused: false });
      }
      // At least one round had something to stop, or stopped it before it began.
      expect([...seen].some((status) => status !== "done")).toBeTruthy();
    }, 60_000);
  }
);
