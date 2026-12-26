// An agent that runs code to answer on PostgreSQL (docs/agent-computers.md):
// what of a message goes to its computer, who may have it used, that a
// permission lost, a stop or the end of the answer ends it, and that a script
// and a connected service never meet in one answer. The door and the link are
// the real ones, and the boxes, the AI and the service the test's own. Real
// PostgreSQL in Docker: only with POSTGRES_PROOF=1.
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { queryObjects } from "node:v8";

import { Pool } from "pg";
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

import { serviceFor } from "../src/core/ai/providers";
import type { Transport } from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresChannels } from "../src/core/postgres/channels";
import { ComputerUse } from "../src/core/postgres/computer-use";
import { PostgresComputers } from "../src/core/postgres/computers";
import { PostgresConnectors } from "../src/core/postgres/connectors";
import { PostgresDocuments } from "../src/core/postgres/documents";
import { PersonalMemories } from "../src/core/postgres/memories";
import { PostgresMessageEdits } from "../src/core/postgres/message-edits";
import { Computer } from "../src/core/postgres/open-computer";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { sealer } from "../src/core/postgres/sealing";
import { answerRpc } from "../src/core/postgres/server-messages";
import { PostgresTeamHistory } from "../src/core/postgres/team-history";
import { PostgresWebSearch } from "../src/core/postgres/web-search";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { remoteFetch } from "../src/core/remote-mcp/reach";
import { Runners } from "../src/core/runners/runners.ts";
import { RUN_SPEC } from "../src/shared/agent-computer-tools";
import { READ_TOOLS } from "../src/shared/agent-knowledge-tools";
import { FILE_SPEC } from "../src/shared/agent-made-files";
import { SERVICE_TOOLS } from "../src/shared/agent-service-tools";
import { WEB_SPEC } from "../src/shared/agent-web-tools";
import type { AgentLimits, AgentReplyView } from "../src/shared/agents";
import { AI_CATALOG } from "../src/shared/ai-providers";
import { L } from "../src/shared/lang";
import { TOOL_SPECS } from "../src/shared/tool-approvals";
import { MEMORY_PROMPT_BUDGET } from "../src/shared/types";
import { FakeBox } from "./helpers/fake-box";
import { fakeRemote, text } from "./helpers/fake-remote-mcp";
import type { FakeRemote } from "./helpers/fake-remote-mcp";
import { fakeSearch } from "./helpers/fake-search-service";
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
import { runnerDoor } from "./helpers/runner-door";
import type { RunnerDoor } from "./helpers/runner-door";

const { owner } = FIXTURE;
const SHEET = "city;total\nFictional;1234\n";
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x10]);
const b64 = (data: Buffer | string): string =>
  Buffer.from(data).toString("base64");
const csv = { data: b64(SHEET), name: "sales.csv" };
const plan = { data: b64(PNG), mime: "image/png", name: "plan.png" };
const bill = { data: b64("%PDF-1.4 fictional"), name: "bill.pdf" };

type Step = (sent: string) => Said | Promise<Said>;
let calls = 0;
const calling =
  (name: string, args: Record<string, unknown>): Step =>
  () => ({ calls: [{ args, id: `call_${(calls += 1)}`, name }] });
const runs = (script: string, ...attach: string[]): Step =>
  calling("run_code", { attach, script });
const say =
  (words: string): Step =>
  () => ({ text: words });

const offers = (sent: string | undefined, tool: { description: string }) =>
  sent?.includes(JSON.stringify(tool.description));

// Whether a round offers to propose a to-do, and a page of the wiki. The day
// comes after the description each is sent with.
const proposes = (sent: string | undefined) =>
  [TOOL_SPECS.create_task, TOOL_SPECS.create_wiki_page].map((t) =>
    sent?.includes(JSON.stringify(t.description).slice(0, -1))
  );

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

// What the card of a request to a service says that came before it.
const cameBefore = (reply?: AgentReplyView) => {
  if (reply?.proposal?.tool !== "service_propose") {
    throw new Error(`No request: ${JSON.stringify(reply)}`);
  }
  const { ranCode, readOutside } = reply.proposal;
  return { ranCode, readOutside };
};
const NOTHING = { ranCode: undefined, readOutside: undefined };
const READ_ONE = { ranCode: undefined, readOutside: true };

// Long enough for a busy machine: one second isn't.
const SOON = { timeout: 15_000 };
const started = async (box: FakeBox | undefined): Promise<void> => {
  await vi.waitFor(() => {
    expect(box?.busy).toBeTruthy();
  }, SOON);
};
const ended = async (box: FakeBox | undefined): Promise<void> => {
  await vi.waitFor(() => {
    expect(box?.env).toBeUndefined();
  }, SOON);
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "agents running code on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let sql: Pool;
    let root = "";
    let pool: Pool;
    let admin: PostgresAdministration;
    let computers: PostgresComputers;
    let runners: Runners;
    let door: RunnerDoor;
    let remote: FakeRemote;
    let serial = 0;
    let analysts = "";
    const running: { stop: () => Promise<void> }[] = [];

    const server = async (
      o: {
        limits?: Partial<AgentLimits>;
        search?: PostgresWebSearch;
        with?: PostgresComputers;
      } = {}
    ) => {
      const key = Buffer.from(alpha.secrets.serverKey, "base64");
      const internal = [remote.origin];
      const connectors = new PostgresConnectors(pool, {
        callback: "https://popos.example/connectors/callback",
        fetch: remoteFetch({ internal }),
        internal,
        name: "PopOS",
        sealer: sealer(key, alpha.identity.id, "connectors v1"),
      });
      const sent: string[] = [];
      const steps: Step[] = [];
      const transport: Transport = async (_url, init) => {
        sent.push(init.body);
        return says("openai", await (steps.shift() ?? say("Done"))(init.body));
      };
      const service = serviceFor(
        { model: AI_CATALOG.openai.models[0].id, provider: "openai" },
        "fixture-ai-key-that-opens-nothing-1234",
        transport
      );
      if (service === undefined) {
        throw new Error("No such model");
      }
      const wired = agentChat(pool, {
        computers: o.with ?? computers,
        connectors,
        deliver: () => {},
        limits: { timeoutMs: 5000, ...o.limits },
        readPage: async (url) =>
          await Promise.resolve({
            text: `Ten a month at ${url}`,
            title: "Plans",
          }),
        revocations: revocationsOf(alpha),
        search: o.search,
        service,
      });
      running.push(wired.replies, wired.tools);
      await wired.replies.start();
      const settle = async (): Promise<void> => {
        await wired.replies.idle();
        await wired.chat.idle();
      };
      return { ...wired, connectors, sent, settle, steps };
    };
    type Server = Awaited<ReturnType<typeof server>>;

    // A computer whose link came in, with so many boxes.
    const connected = async (many = 1): Promise<FakeBox[]> => {
      const boxes = Array.from(
        { length: many },
        (_, i) => new FakeBox(`${i + 1}`)
      );
      const { id, key } = await computers.add(owner, `Main ${(serial += 1)}`);
      door.link(key, boxes);
      await vi.waitFor(() => {
        expect(runners.line(id).free("code")).toBe(many);
      }, SOON);
      return boxes;
    };
    const agent = async (s: Server, allowed = true) => {
      const handle = `calc${(serial += 1)}`;
      const made = await s.agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      if (allowed) {
        await computers.setAccess(owner, { agentId: made.id, allowed });
      }
      return made;
    };
    // Someone whose role lets them have an agent run code, or not.
    const joins = async (may = true) => {
      const { code } = await admin.createInvite(owner, { role: "member" });
      const out = await new PostgresPeople(pool).join(
        code,
        `Fictional ${(serial += 1)}`
      );
      if ("error" in out) {
        throw new Error(out.error);
      }
      const { id } = out.person;
      // One for all of them: an installation has only so many.
      if (analysts === "") {
        const { role } = await admin.createRole(owner, {
          name: "Analysts",
          permissions: ["use_computers"],
        });
        analysts = role.id;
      }
      const change = async (add: string[], remove: string[]) => {
        await admin.changePersonRoles(owner, id, { add, remove });
      };
      if (may) {
        await change([analysts], []);
      }
      return {
        id,
        loses: async () => {
          await change([], [analysts]);
        },
      };
    };

    const desk = async (
      s: Server,
      o: { agent?: boolean; person?: boolean } = {}
    ) => {
      const person = await joins(o.person);
      const its = await agent(s, o.agent);
      const dm = await s.agents.openDm(person.id, its.id);
      const send = async (more: Record<string, unknown> = {}) => {
        await answerRpc(s.chat, { id: person.id }, "sendMessage", {
          conversationId: dm.id,
          text: "What do the sales add up to?",
          ...more,
        });
      };
      const reply = async (): Promise<AgentReplyView | undefined> => {
        const all = await s.replies.replies(person.id, dm.id);
        return all.toSorted((a, b) => b.createdAt - a.createdAt)[0];
      };
      const ask = async (steps: Step[], more?: Record<string, unknown>) => {
        s.steps.push(...steps);
        await send(more);
        await s.settle();
        return await reply();
      };
      return { agent: its, ask, dm, person, reply, send };
    };
    // Boxes no answer holds, as the server has it right now. Read as soon as an
    // answer ends: the check every few seconds would free one too, only later.
    const free = (): number =>
      runners
        .withRoom("code")
        .reduce((sum, [, line]) => sum + line.free("code"), 0);
    const agreed = { shareAnyFile: true, shareFiles: true };
    const withSheet = { files: [csv], ...agreed };

    beforeAll(async () => {
      process.env.TUCANO_LOCALE = "en";
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-run-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
      remote = await fakeRemote({
        tools: [
          {
            annotations: { readOnlyHint: true },
            description: "Finds issues",
            inputSchema: { properties: {}, type: "object" },
            name: "find_issues",
          },
          {
            description: "Closes an issue",
            inputSchema: { properties: {}, type: "object" },
            name: "close_issue",
          },
        ],
      });
      remote.answers.find_issues = () => text("Two issues");
    }, 300_000);

    beforeEach(async () => {
      remote.calls.length = 0;
      pool = await startInstallation(alpha);
      runners = new Runners();
      computers = new PostgresComputers(pool, {
        runners,
        server: "https://popos.example",
      });
      admin = new PostgresAdministration(pool);
      door = await runnerDoor(computers, runners);
    });

    afterEach(async () => {
      await Promise.all(
        running.splice(0).map(async (r) => {
          await r.stop();
        })
      );
      await door.close();
      await sql.query("DELETE FROM runners");
      await sql.query("DELETE FROM computer_access");
      await sql.query("DELETE FROM agent_pause");
      await pool.end();
    });

    afterAll(async () => {
      await remote?.close();
      await sql?.end();
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root !== "") {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    it("reads a spreadsheet sent with the message and answers with what it found", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      let step: unknown;
      const reply = await d.ask(
        [
          runs("cat /work/sales.csv"),
          async () => {
            step = await d.reply();
            // Still the same one.
            expect(box?.env).toBeDefined();
            return await runs("echo 1234")("");
          },
          say("They add up to 1234."),
        ],
        withSheet
      );
      expect(free()).toBe(1);
      expect(reply).toMatchObject({ status: "done" });
      expect(step).toMatchObject({ step: { kind: "computer" } });
      expect(box?.ran).toStrictEqual(["cat /work/sales.csv", "echo 1234"]);

      // The model hears where the file is, and gets only what the script wrote.
      const [first, second] = s.sent;
      expect(offers(first, RUN_SPEC)).toBeTruthy();
      expect(first).toContain(
        String.raw`on your computer: \"/work/sales.csv\"]`
      );
      expect(first).not.toContain("can't open");
      for (const kept of ["Fictional;1234", csv.data]) {
        expect(first).not.toContain(kept);
      }
      expect(second).toContain("Fictional;1234");

      await ended(box);
      const { rows: receipts } = await sql.query(
        "SELECT status, tool FROM reply_receipts WHERE reply_id = $1 ORDER BY round",
        [reply?.id]
      );
      expect(receipts).toStrictEqual([
        { status: "ok", tool: "run_code" },
        { status: "ok", tool: "run_code" },
        { status: "ok", tool: null },
      ]);
      const { rows: used } = await sql.query(
        "SELECT detail FROM activity WHERE kind = 'computer.used' AND person_id = $1",
        [d.person.id]
      );
      expect(used).toHaveLength(1);
      expect(JSON.stringify(used)).not.toMatch(/sales|1234/u);
    }, 60_000);

    it("shows a picture to the model and puts it on the computer too", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      await d.ask([runs("cat /work/plan.png")], {
        ...withSheet,
        images: [plan],
      });
      expect(s.sent[0]).toContain(b64(PNG));
      expect(s.sent[0]).toContain("/work/sales.csv");
      expect(box?.ran).toHaveLength(1);
      expect(s.sent[1]).not.toContain("No such file");
    }, 60_000);

    it("puts nothing there that the person did not agree to send", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      // Ticked where the option said only pictures and PDFs.
      await d.ask([runs("cat /work/sales.csv")], {
        files: [csv],
        images: [plan],
        shareFiles: true,
      });
      expect(s.sent[0]).toContain(b64(PNG));
      expect(s.sent[0]).toContain("can't open: 1 CSV file");
      expect(s.sent[0]).not.toMatch(/sales\.csv|plan\.png|on your computer:/u);
      expect(s.sent[1]).toContain("No such file");
      expect(box?.ran).toHaveLength(1);
      await ended(box);

      // Ticked for any, with one of those it calls without a computer.
      const none = await agent(s, false);
      const channels = new PostgresChannels(pool, s.chat);
      const conversationId = await channels.createChannel(
        { id: owner },
        { name: `mixed-${(serial += 1)}`, people: [d.person.id] }
      );
      s.sent.length = 0;
      await d.send({
        ...withSheet,
        conversationId,
        images: [plan],
        text: `@${d.agent.handle} @${none.handle} look`,
      });
      await s.settle();
      expect(s.sent).toHaveLength(2);
      for (const body of s.sent) {
        expect(body).toContain("can't open: 1 CSV file");
        expect(body).not.toContain("sales.csv");
      }
    }, 60_000);

    it("tells of the pictures that went only to the computer, once it is gone", async () => {
      await connected();
      const s = await server();
      const d = await desk(s);
      const images = Array.from({ length: 4 }, (_, i) => ({
        ...plan,
        name: `${i}.png`,
      }));
      await d.ask([], { ...agreed, images });
      expect(s.sent[0]).toContain("/work/3.png");
      expect(s.sent[0]).not.toContain(b64(PNG));
      await d.ask([], { text: "And now?" });
      expect(s.sent[1]).toContain("can't open: 4 pictures");
    }, 60_000);

    it("says so when the computer goes away before the first script", async () => {
      await connected();
      const s = await server();
      const d = await desk(s);
      const look = calling("wiki_index", {});
      await d.ask(
        [
          async (sent) => {
            await sql.query("DELETE FROM runners");
            await door.close();
            return await look(sent);
          },
        ],
        withSheet
      );
      expect(s.sent[1]).toContain("You can't run code any more");
      expect(offers(s.sent[1], RUN_SPEC)).toBeFalsy();
    }, 60_000);

    it("never runs code and searches the person's notes in one answer", async () => {
      await connected();
      const s = await server();
      const d = await desk(s);
      const notes = new PersonalMemories(pool, () => {});
      // The two newer ones fill what goes with every message.
      const half = MEMORY_PROMPT_BUDGET / 2 - 1;
      const texts = [
        "Old sale",
        "One".padEnd(half, "."),
        "Two".padEnd(half, "."),
      ];
      for (const [i, note] of texts.entries()) {
        const at = Date.now() - 100 + i;
        // oxlint-disable-next-line no-await-in-loop -- one after the other
        await notes.save(
          d.person.id,
          { op: "add", scope: "me", text: note },
          at
        );
      }
      const search = READ_TOOLS.search_memories;
      await d.ask([runs("ls")], withSheet);
      expect(offers(s.sent[0], search)).toBeTruthy();
      expect(offers(s.sent[1], search)).toBeFalsy();
      s.sent.length = 0;
      await d.ask([calling("search_memories", { query: "sale" })], withSheet);
      expect(offers(s.sent[0], RUN_SPEC)).toBeTruthy();
      expect(offers(s.sent[1], RUN_SPEC)).toBeFalsy();
    }, 60_000);

    it("proposes nothing once a script ran, not even a page of the wiki", async () => {
      await connected();
      const s = await server();
      const d = await desk(s);
      const page = { text: "They add up to 1234.", title: "Sales" };
      const reply = await d.ask(
        [
          runs("cat /work/sales.csv"),
          calling("create_wiki_page", page),
          say("They add up to 1234."),
        ],
        withSheet
      );
      expect(proposes(s.sent[0])).toStrictEqual([true, true]);
      expect(proposes(s.sent[1])).toStrictEqual([false, false]);
      const { rows } = await sql.query(
        "SELECT 1 FROM tool_approvals WHERE reply_id = $1",
        [reply?.id]
      );
      expect(rows).toStrictEqual([]);
    }, 60_000);

    it("starts each answer on an empty one, with the files of its message alone", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      await d.ask([runs("cat /work/sales.csv")], withSheet);
      await ended(box);
      // Sent without the choice, a file stays in the chat.
      await d.ask([runs("cat /work/notes.csv")], {
        files: [{ ...csv, name: "notes.csv" }],
      });
      expect(s.sent[2]).toContain("can't open: 1 CSV file");
      expect(s.sent[2]).not.toContain("on your computer:");
      expect(s.sent[3]).toContain("No such file");
      await ended(box);
      await d.ask([runs("cat /work/sales.csv")]);
      expect(s.sent[5]).toContain("No such file");
    }, 60_000);

    it("opens none for an answer that runs nothing", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      const checked = box?.opened.length;
      const reply = await d.ask([say("No need")], withSheet);
      expect(reply).toMatchObject({ status: "done" });
      expect(box?.opened).toHaveLength(checked ?? -1);
    }, 60_000);

    it("is offered only to a person who may, with an agent that may, while a computer is connected", async () => {
      const s = await server();
      const nothing = L("core.postgresAgentFiles.nothing");
      const without = async (d: Awaited<ReturnType<typeof desk>>) => {
        await expect(refusal(d.send(withSheet))).resolves.toBe(nothing);
        const before = s.sent.length;
        // One that asks for it anyway runs nothing.
        const reply = await d.ask([runs("ls")]);
        expect(offers(s.sent[before], RUN_SPEC)).toBeFalsy();
        expect(reply).toMatchObject({ reason: "incomplete", status: "failed" });
      };
      const early = await desk(s);
      await expect(computers.usableBy(early.person.id)).resolves.toStrictEqual(
        []
      );
      await without(early);

      const [box] = await connected();
      await expect(computers.usableBy(early.person.id)).resolves.toContain(
        early.agent.id
      );
      const unable = await desk(s, { person: false });
      await expect(computers.usableBy(unable.person.id)).resolves.toStrictEqual(
        []
      );
      await without(unable);
      const off = await desk(s, { agent: false });
      await expect(computers.usableBy(off.person.id)).resolves.not.toContain(
        off.agent.id
      );
      await without(off);
      expect(box?.ran).toStrictEqual([]);
    }, 90_000);

    it("sends any file in a channel only when every agent it calls has one", async () => {
      const boxes = await connected(2);
      const s = await server();
      const person = await joins();
      const [one, two, none] = [
        await agent(s),
        await agent(s),
        await agent(s, false),
      ];
      const channels = new PostgresChannels(pool, s.chat);
      const conversationId = await channels.createChannel(
        { id: owner },
        { name: `sheets-${(serial += 1)}`, people: [person.id] }
      );
      const send = async (words: string) =>
        await refusal(
          answerRpc(s.chat, { id: person.id }, "sendMessage", {
            ...withSheet,
            conversationId,
            text: words,
          })
        );
      await expect(
        send(`@${one.handle} @${none.handle} add these up`)
      ).resolves.toBe(L("core.postgresAgentFiles.nothing"));
      expect(s.sent).toHaveLength(0);
      await expect(
        send(`@${one.handle} @${two.handle} add these up`)
      ).resolves.toBe("ok");
      await s.settle();
      const views = await s.replies.replies(person.id, conversationId);
      expect(views.map((v) => v.status)).toStrictEqual(["done", "done"]);
      expect(
        s.sent.filter((body) => body.includes("/work/sales.csv"))
      ).toHaveLength(2);
      expect(boxes.flatMap((b) => b.ran)).toStrictEqual([]);
    }, 60_000);

    it("ends what runs once the person may no longer, and offers it no more", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      s.steps.push(runs("wait"), say("I could not"));
      await d.send(withSheet);
      await started(box);
      await d.person.loses();
      await s.settle();
      expect(s.sent[1]).toContain("not_allowed");
      expect(offers(s.sent[1], RUN_SPEC)).toBeFalsy();
      await expect(d.reply()).resolves.toMatchObject({ status: "done" });
      await ended(box);
    }, 60_000);

    it("ends what runs when the person stops the answer", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      s.steps.push(runs("wait"));
      await d.send(withSheet);
      await started(box);
      const view = await d.reply();
      await s.replies.cancel(d.person.id, view?.id ?? "");
      expect(free()).toBe(1);
      await ended(box);
      await s.settle();
      expect(s.sent).toHaveLength(1);
      await expect(d.reply()).resolves.toMatchObject({ status: "cancelled" });
    }, 60_000);

    it("ends what runs when the server stops", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      s.steps.push(runs("wait"));
      await d.send();
      await started(box);
      expect(free()).toBe(0);
      const stopping = s.replies.stop();
      expect(free()).toBe(1);
      await stopping;
      await ended(box);
      expect(s.sent).toHaveLength(1);
    }, 60_000);

    it("ends what runs with the time of the answer", async () => {
      const [box] = await connected();
      const s = await server({ limits: { timeoutMs: 500, workMs: 2000 } });
      const d = await desk(s);
      const before = Date.now();
      const reply = await d.ask([runs("wait")]);
      // Of its 2 seconds, and not of the 10 a script has at least.
      expect(Date.now() - before).toBeLessThan(8000);
      expect(free()).toBe(1);
      expect(reply).toMatchObject({ reason: "timeout", status: "failed" });
      await ended(box);
    }, 60_000);

    it("runs no more once the answer may not go on, whatever the person still may", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      await d.ask([
        runs("echo 1"),
        async (sent) => {
          // As if it had ended elsewhere: nothing tells this server so.
          await sql.query(
            "UPDATE agent_replies SET status = 'cancelled' WHERE requested_by = $1",
            [d.person.id]
          );
          return await runs("echo 2")(sent);
        },
      ]);
      expect(box?.ran).toStrictEqual(["echo 1"]);
      expect(free()).toBe(1);
    }, 60_000);

    it("starts over on an empty one", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      const wiki = new PostgresWiki(pool);
      const title = `Prices ${(serial += 1)}`;
      const write = async (body: string) => {
        await wiki.save(owner, { body, kind: "Project", title });
      };
      await write("One each");
      let left = -1;
      const reply = await d.ask(
        [
          calling("wiki_read", { page: title }),
          runs("cat /work/sales.csv"),
          async (sent) => {
            expect(free()).toBe(0);
            await write("Two each");
            return await say("They cost one each")(sent);
          },
          async (sent) => {
            left = free();
            return await runs("echo again")(sent);
          },
          say("Done again"),
        ],
        withSheet
      );
      expect(left).toBe(1);
      expect(reply).toMatchObject({ status: "done" });
      // Nothing of the first try goes with the second.
      expect(s.sent[3]).not.toContain("Fictional;1234");
      expect(box?.ran).toStrictEqual(["cat /work/sales.csv", "echo again"]);
      expect(free()).toBe(1);
    }, 60_000);

    it("keeps nothing of an answer in memory once it ended", async () => {
      const boxes = await connected(2);
      const s = await server();
      const [one, two] = [await desk(s), await desk(s)];
      await one.ask([runs("cat /work/sales.csv"), say("1234")], withSheet);
      // Nor of one that was stopped.
      s.steps.push(runs("wait"));
      await two.send(withSheet);
      await vi.waitFor(() => {
        expect(boxes.some((b) => b.busy)).toBeTruthy();
      }, SOON);
      const view = await two.reply();
      await s.replies.cancel(two.person.id, view?.id ?? "");
      await s.settle();
      // The check every few seconds may hold one until its next turn.
      await vi.waitFor(
        () => {
          expect({
            open: queryObjects(Computer, { format: "count" }),
            used: queryObjects(ComputerUse, { format: "count" }),
          }).toStrictEqual({ open: 0, used: 0 });
        },
        { interval: 500, timeout: 20_000 }
      );
    }, 60_000);

    it("leaves room for others when one person asks for two at once", async () => {
      const boxes = await connected(2);
      const s = await server();
      const [first, other] = [await desk(s), await desk(s)];
      const second = await s.agents.openDm(first.person.id, other.agent.id);
      s.steps.push(runs("wait"));
      await first.send();
      await vi.waitFor(() => {
        expect(boxes.some((b) => b.busy)).toBeTruthy();
      }, SOON);
      s.steps.push(runs("echo 2"), say("I could not"));
      await first.send({ conversationId: second.id });
      await vi.waitFor(() => {
        expect(s.sent).toHaveLength(3);
      }, SOON);
      // Nothing of the other answer: in a channel, others read what it says.
      expect(s.sent[2]).toContain("The computer is in use, and nothing ran.");
      expect(s.sent[2]).not.toMatch(/another answer|each person/iu);
      expect(free()).toBe(1);

      s.steps.push(runs("echo 3"), say("Done"));
      await other.send();
      await vi.waitFor(() => {
        expect(s.sent).toHaveLength(5);
      }, SOON);
      const ran = boxes.flatMap((b) => b.ran);
      expect(ran.toSorted()).toStrictEqual(["echo 3", "wait"]);

      // Once the first ends, it is theirs again.
      const view = await first.reply();
      await s.replies.cancel(first.person.id, view?.id ?? "");
      await s.settle();
      s.steps.push(runs("echo 4"), say("Done"));
      await first.send({ conversationId: second.id });
      await s.settle();
      expect(boxes.flatMap((b) => b.ran)).toContain("echo 4");
    }, 60_000);

    // The files that went out with the messages of a conversation.
    const sentFiles = async (conversationId: string) => {
      const { rows } = await sql.query<{ data: Buffer; name: string }>(
        `SELECT f.name, f.data FROM message_attachments f
           JOIN messages m ON m.id = f.message_id
          WHERE m.conversation_id = $1 AND m.author_kind = 'agent'
          ORDER BY m.seq, f.ordinal`,
        [conversationId]
      );
      return rows.map(({ data, name }) => [name, data.toString("latin1")]);
    };

    it("sends the files it made with its answer", async () => {
      const [box] = await connected();
      box?.makes.set("/work/sums.csv", Buffer.from("city,total\n"));
      box?.makes.set("/work/chart.png", PNG);
      box?.makes.set("/work/page.html", Buffer.from("<script>"));
      const s = await server();
      const d = await desk(s);
      const reply = await d.ask(
        [
          runs("make", "sums.csv", "chart.png", "page.html", "none.pdf"),
          say("The sums are attached"),
        ],
        withSheet
      );
      expect(reply).toMatchObject({ status: "done" });
      expect(s.sent[0]).toContain("goes out with your answer");
      const told = s.sent[1] ?? "";
      expect(told).toContain(
        String.raw`\"attached\":[\"sums.csv\",\"chart.png\"]`
      );
      expect(told).toContain("/work/page.html");
      expect(told).toContain("There is no such file.");
      // Nor does it write another file in the same answer.
      expect(offers(s.sent[0], FILE_SPEC)).toBeTruthy();
      expect(offers(told, FILE_SPEC)).toBeFalsy();
      await expect(sentFiles(d.dm.id)).resolves.toStrictEqual([
        ["sums.csv", "city,total\n"],
        ["chart.png", PNG.toString("latin1")],
      ]);
      // The next answer has none of them.
      await d.ask([say("Nothing more")]);
      await expect(sentFiles(d.dm.id)).resolves.toHaveLength(2);
    }, 60_000);

    it("sends none when the answer never goes out", async () => {
      const [box] = await connected();
      box?.makes.set("/work/sums.csv", Buffer.from("city,total\n"));
      const s = await server();
      const d = await desk(s);
      s.steps.push(runs("make", "sums.csv"), async () => {
        // Between the script and the answer, the agent is taken away.
        await s.agents.archive(owner, d.agent.id, true);
        return { text: "Attached" };
      });
      await d.send(withSheet);
      await s.settle();
      expect(s.sent[1]).toContain("sums.csv");
      await expect(sentFiles(d.dm.id)).resolves.toStrictEqual([]);
    }, 60_000);

    // A service whose changes an agent may ask for.
    const tracker = async (s: Server) => {
      const name = `Tracker ${(serial += 1)}`;
      const service = await s.connectors.connect(owner, {
        auth: "none",
        name,
        url: remote.url,
      });
      if (!("id" in service)) {
        throw new Error("Not connected");
      }
      return {
        allows: async (agentId: string) => {
          await s.connectors.setAccess(owner, {
            agentId,
            id: service.id,
            level: "write",
          });
        },
        finds: calling("service_read", {
          arguments: "{}",
          service: name,
          tool: "find_issues",
        }),
        lists: calling("service_tools", { query: "issue", service: name }),
        propose: calling("service_propose", {
          arguments: "{}",
          service: name,
          tool: "close_issue",
        }),
      };
    };

    it("says on what it asks of a service that code ran before", async () => {
      await connected();
      const s = await server();
      const [d, quiet] = [await desk(s), await desk(s)];
      const { allows, propose } = await tracker(s);
      await allows(d.agent.id);
      await allows(quiet.agent.id);
      const after = await d.ask(
        [runs("cat /work/sales.csv", "sales.csv"), propose],
        withSheet
      );
      // The file it attached is with the request, not lost.
      await expect(sentFiles(d.dm.id)).resolves.toStrictEqual([
        ["sales.csv", SHEET],
      ]);
      expect(after?.proposal).toMatchObject({
        call: "close_issue",
        ranCode: true,
        status: "pending",
      });
      const plain = await quiet.ask([propose]);
      expect(plain?.proposal).toMatchObject({ call: "close_issue" });
      expect(plain?.proposal).not.toHaveProperty("ranCode");
      // Nor when it asked for a computer and none was free.
      const { id } = await joins();
      const taken = await computers.open({
        agentId: d.agent.id,
        personId: id,
      });
      const nothingRan = await quiet.ask([
        runs("cat /work/sales.csv"),
        propose,
      ]);
      taken.close();
      expect(s.sent.at(-1)).toContain("Every environment is in use");
      expect(nothingRan?.proposal).toMatchObject({ call: "close_issue" });
      expect(nothingRan?.proposal).not.toHaveProperty("ranCode");
    }, 60_000);

    it("says so too when an earlier answer of the conversation ran it", async () => {
      await connected();
      // With room for one message, what ran comes only through others.
      const s = await server({ limits: { contextMessages: 1 } });
      const d = await desk(s);
      const { allows, propose } = await tracker(s);
      await allows(d.agent.id);
      await d.ask([runs("cat /work/sales.csv"), say("May I?")], withSheet);
      const yes = await d.ask([propose], { text: "Yes" });
      expect(yes?.proposal).toMatchObject({ ranCode: true });
      // Of the same agent, in a conversation with someone else, nothing did.
      const { id } = await joins();
      const dm = await s.agents.openDm(id, d.agent.id);
      s.steps.push(propose);
      await answerRpc(s.chat, { id }, "sendMessage", {
        conversationId: dm.id,
        text: "Close it",
      });
      await s.settle();
      const [other] = await s.replies.replies(id, dm.id);
      expect(other?.proposal).toMatchObject({ call: "close_issue" });
      expect(other?.proposal).not.toHaveProperty("ranCode");
    }, 60_000);

    // Someone and an agent that may ask that service for changes, with a
    // computer only where it is asked for.
    const asking = async (s: Server, o: { computer?: boolean } = {}) => {
      const d = await desk(s, { agent: o.computer === true });
      const its = await tracker(s);
      await its.allows(d.agent.id);
      // The person deletes the message that called this answer.
      const deletes = async (reply?: AgentReplyView) => {
        const { rows } = await sql.query<{ messageId: string }>(
          `SELECT request_id AS "messageId" FROM agent_replies WHERE id = $1`,
          [reply?.id]
        );
        await new PostgresMessageEdits(pool, s.chat, () => {}).delete(
          d.person.id,
          { messageId: rows[0]?.messageId ?? "" },
          Date.now()
        );
      };
      return { ...d, ...its, deletes };
    };

    it("says on what it asks of a service that it was sent a picture or a PDF", async () => {
      const s = await server();
      for (const sent of [{ images: [plan] }, { files: [bill] }]) {
        // oxlint-disable-next-line no-await-in-loop -- they share the AI's steps
        const d = await asking(s);
        // Neither with nothing, nor with what stays in the chat.
        // oxlint-disable-next-line no-await-in-loop -- one message after the other
        expect(cameBefore(await d.ask([d.propose]))).toStrictEqual(NOTHING);
        // oxlint-disable-next-line no-await-in-loop -- one message after the other
        expect(cameBefore(await d.ask([d.propose], sent))).toStrictEqual(
          NOTHING
        );
        // oxlint-disable-next-line no-await-in-loop -- one message after the other
        const reply = await d.ask([d.propose], { ...sent, shareFiles: true });
        expect(cameBefore(reply)).toStrictEqual(READ_ONE);
      }
    }, 60_000);

    it("says so too when an earlier answer of the conversation was sent one", async () => {
      // With room for one message, what it said comes only through others.
      const s = await server({ limits: { contextMessages: 1 } });
      const d = await asking(s);
      await d.ask([say("May I?")], { images: [plan], shareFiles: true });
      const yes = await d.ask([d.propose], { text: "Yes" });
      expect(s.sent.at(-1)).not.toContain(b64(PNG));
      expect(cameBefore(yes)).toStrictEqual(READ_ONE);

      // Of the same person with another agent, and of the same agent with
      // someone else, no answer was.
      const other = await agent(s, false);
      await d.allows(other.id);
      const { id } = await joins();
      for (const [personId, agentId] of [
        [d.person.id, other.id],
        [id, d.agent.id],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- they share the AI's steps
        const dm = await s.agents.openDm(personId, agentId);
        s.steps.push(d.propose);
        // oxlint-disable-next-line no-await-in-loop -- they share the AI's steps
        await answerRpc(s.chat, { id: personId }, "sendMessage", {
          conversationId: dm.id,
          text: "Close it",
        });
        // oxlint-disable-next-line no-await-in-loop -- they share the AI's steps
        await s.settle();
        // oxlint-disable-next-line no-await-in-loop -- they share the AI's steps
        const [reply] = await s.replies.replies(personId, dm.id);
        expect(cameBefore(reply)).toStrictEqual(NOTHING);
      }
    }, 60_000);

    it("says so in a channel, to whoever asks another agent there", async () => {
      const s = await server({ limits: { contextMessages: 1 } });
      const d = await asking(s);
      const reads = await agent(s, false);
      const { id } = await joins();
      const conversationId = await new PostgresChannels(
        pool,
        s.chat
      ).createChannel(
        { id: owner },
        { name: `read-${(serial += 1)}`, people: [d.person.id, id] }
      );
      const asks = async (step: Step, more: Record<string, unknown>) => {
        s.steps.push(step);
        await answerRpc(s.chat, { id }, "sendMessage", {
          conversationId,
          ...more,
        });
        await s.settle();
        const all = await s.replies.replies(id, conversationId);
        return all.find((r) => r.proposal !== undefined);
      };
      await d.send({
        conversationId,
        images: [plan],
        shareFiles: true,
        text: `@${reads.handle} look`,
      });
      await s.settle();
      expect(s.sent.at(-1)).toContain(b64(PNG));
      const reply = await asks(d.propose, {
        text: `@${d.agent.handle} close it`,
      });
      expect(s.sent.at(-1)).not.toContain(b64(PNG));
      expect(cameBefore(reply)).toStrictEqual(READ_ONE);
    }, 60_000);

    it("says so when an earlier answer opened a web page, also once its address is gone", async () => {
      const page = "https://example.com/plans";
      const s = await server({ limits: { contextMessages: 1 } });
      const d = await asking(s);
      await s.agents.update(owner, d.agent.id, { web: true });
      expect(cameBefore(await d.ask([d.propose]))).toStrictEqual(NOTHING);
      const read = await d.ask(
        [calling("web_read", { url: page }), say("May I?")],
        { text: `Read ${page}` }
      );
      expect(s.sent.at(-1)).toContain("Ten a month");
      const yes = await d.ask([d.propose], { text: "Yes" });
      expect(cameBefore(yes)).toStrictEqual(READ_ONE);
      await d.deletes(read);
      const again = await d.ask([d.propose], { text: "Yes, again" });
      expect(cameBefore(again)).toStrictEqual(READ_ONE);
    }, 60_000);

    it("says so when an earlier answer searched the web", async () => {
      const fake = await fakeSearch();
      try {
        const key = Buffer.from(alpha.secrets.serverKey, "base64");
        const search = new PostgresWebSearch(pool, {
          fetch: fake.fetch,
          sealer: sealer(key, alpha.identity.id, "web search v1"),
        });
        await search.connect(owner, "search-key-that-opens-nothing-1234");
        const s = await server({ limits: { contextMessages: 1 }, search });
        const d = await asking(s);
        await s.agents.update(owner, d.agent.id, {
          web: true,
          webSearch: true,
        });
        expect(cameBefore(await d.ask([d.propose]))).toStrictEqual(NOTHING);
        await d.ask([calling("web_search", { query: "plans" }), say("Yes?")], {
          searchWeb: true,
          text: "Find me plans",
        });
        const [first, second] = s.sent.slice(-2);
        expect(second).toContain("Ten a month");
        // What came of it goes to no connected service, nor asks for a change in one.
        for (const tool of Object.values(SERVICE_TOOLS)) {
          expect(offers(first, tool)).toBeTruthy();
          expect(offers(second, tool)).toBeFalsy();
        }
        const both = await d.ask(
          [calling("web_search", { query: "plans" }), d.propose],
          { searchWeb: true, text: "Find me plans" }
        );
        expect(both).not.toHaveProperty("proposal");
        const yes = await d.ask([d.propose], { text: "Yes" });
        expect(cameBefore(yes)).toStrictEqual(READ_ONE);
      } finally {
        await fake.close();
      }
    }, 60_000);

    // What the card says once this answer looked something up, and when only an earlier one did: with room for one
    // message, what it read comes only through others.
    const saysAfter = async (
      s: Server,
      looks: (d: Awaited<ReturnType<typeof asking>>) => Promise<Step> | Step
    ) => {
      const [own, other] = [await asking(s), await asking(s)];
      expect(cameBefore(await own.ask([own.propose]))).toStrictEqual(NOTHING);
      const now = await own.ask([await looks(own), own.propose]);
      const read = s.sent.at(-1);
      await other.ask([await looks(other), say("May I?")]);
      const yes = await other.ask([other.propose], { text: "Yes" });
      const next = s.sent.at(-1);
      return { later: cameBefore(yes), next, now: cameBefore(now), own, read };
    };

    it("says so when this answer or an earlier one read a document", async () => {
      const s = await server({ limits: { contextMessages: 1 } });
      const docs = new PostgresDocuments(pool, {
        extract: async (_, bytes) => await Promise.resolve(bytes.toString()),
      });
      const search = calling("docs_search", { folder: null, query: "amber" });
      const together: Step = async (sent) => {
        const [one, other] = await Promise.all([
          search(sent),
          calling("docs_list", { folder: null })(sent),
        ]);
        return { calls: [...(one.calls ?? []), ...(other.calls ?? [])] };
      };
      // A file this person and this agent alone may read.
      const given = async (d: Awaited<ReturnType<typeof asking>>) => {
        const { value: folder } = await docs.saveFolder(owner, {
          access: {
            agents: { [d.agent.id]: "read" },
            allAgents: null,
            everyone: null,
            people: { [d.person.id]: "edit" },
          },
          name: `Terms ${(serial += 1)}`,
          needsApproval: false,
          parentId: null,
          rule: "",
        });
        await docs.add(owner, {
          data: b64("The amber room"),
          folderId: folder.id,
          name: "Terms.txt",
        });
      };
      for (const look of [
        calling("docs_list", { folder: null }),
        search,
        calling("docs_read", { document: "Terms.txt" }),
        together,
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- they share the AI's steps
        const said = await saysAfter(s, async (d) => {
          await given(d);
          return look;
        });
        expect(said.read).toContain("amber room");
        expect(said.next).not.toContain("amber room");
        expect(said).toMatchObject({ later: READ_ONE, now: READ_ONE });
      }
    }, 90_000);

    it("says so when this answer or an earlier one read what a service said", async () => {
      const s = await server({ limits: { contextMessages: 1 } });
      const said = await saysAfter(s, (d) => d.finds);
      expect(said.read).toContain("Two issues");
      expect(said.next).not.toContain("Two issues");
      expect(said).toMatchObject({ later: READ_ONE, now: READ_ONE });

      // Of the same agent, in a conversation with someone else, nothing was read.
      const { id } = await joins();
      const dm = await s.agents.openDm(id, said.own.agent.id);
      s.steps.push(said.own.propose);
      await answerRpc(s.chat, { id }, "sendMessage", {
        conversationId: dm.id,
        text: "Close it",
      });
      await s.settle();
      const [other] = await s.replies.replies(id, dm.id);
      expect(cameBefore(other)).toStrictEqual(NOTHING);

      // Nor does a request from before the server kept it say so.
      await sql.query(
        "UPDATE tool_approvals SET args = args - 'readOutside' WHERE conversation_id = $1",
        [said.own.dm.id]
      );
      expect(cameBefore(await said.own.reply())).toStrictEqual(NOTHING);
    }, 60_000);

    it("says nothing of the team's wiki, nor of which tools a service has", async () => {
      const s = await server();
      const title = `Closing ${(serial += 1)}`;
      await new PostgresWiki(pool).save(owner, {
        body: "Close what is done",
        kind: "Project",
        title,
      });
      for (const [look, words] of [
        [calling("wiki_index", {}), title],
        [calling("wiki_search", { query: "done" }), "Close what is"],
        [calling("wiki_read", { page: title }), "Close what is"],
        [undefined, "Finds issues"],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- they share the AI's steps
        const said = await saysAfter(s, (d) => look ?? d.lists);
        expect(said.read).toContain(words);
        expect(said).toMatchObject({ later: NOTHING, now: NOTHING });
      }
    }, 90_000);

    it("tells what only its computer got from what went to the model", async () => {
      await connected();
      const s = await server();
      const four = Array.from({ length: 4 }, () => plan);
      const script = runs("cat /work/sales.csv");
      const kept: unknown[] = [];
      const after = async (steps: Step[], more: Record<string, unknown>) => {
        const d = await asking(s, { computer: true });
        const own = await d.ask([...steps, d.propose], { ...agreed, ...more });
        // Decided, the request still says it, and so does the team's history.
        await s.tools.decide(d.person.id, own?.proposal?.id ?? "", "refused");
        const decided = await d.reply();
        expect(decided?.proposal?.status).toBe("refused");
        expect(cameBefore(decided)).toStrictEqual(cameBefore(own));
        const told = await new PostgresTeamHistory(pool).activity(owner, {
          kind: "connector.action",
          personId: d.person.id,
        });
        kept.push(...told.map((e) => e.detail?.before));
        const next = await d.ask([d.propose], { text: "Again" });
        expect(cameBefore(next)).toStrictEqual(cameBefore(own));
        // With the message gone, nobody can tell what was among its files.
        await d.deletes(own);
        const late = await d.ask([d.propose], { text: "And now" });
        expect(cameBefore(late).readOutside).toBeTruthy();
        return cameBefore(own);
      };
      // A spreadsheet, and more pictures than the model takes, that no script read.
      await expect(after([], { files: [csv] })).resolves.toStrictEqual(NOTHING);
      await expect(after([], { images: four })).resolves.toStrictEqual(NOTHING);
      await expect(
        after([], { files: [csv], images: [plan] })
      ).resolves.toStrictEqual(READ_ONE);
      await expect(after([script], { files: [csv] })).resolves.toStrictEqual({
        ranCode: true,
        readOutside: undefined,
      });
      await expect(
        after([script], { files: [csv], images: [plan] })
      ).resolves.toStrictEqual({ ranCode: true, readOutside: true });
      expect(kept).toStrictEqual([
        undefined,
        undefined,
        "reading",
        "code",
        "both",
      ]);
    }, 90_000);

    it("tells the model when every one is in use, and still answers", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      const { id } = await joins();
      const other = await computers.open({
        agentId: d.agent.id,
        personId: id,
      });
      const reply = await d.ask([runs("ls"), say("Try again later")]);
      expect(s.sent[1]).toContain("Every environment is in use");
      expect(reply).toMatchObject({ status: "done" });
      expect(box?.ran).toStrictEqual([]);
      other.close();
    }, 60_000);

    it("tells the agent what it can't open when the computer went away before the answer", async () => {
      await connected();
      const queue = await server({ limits: { running: 0 } });
      const d = await desk(queue);
      await d.send(withSheet);
      await queue.replies.stop();
      const away = new PostgresComputers(pool, {
        runners: new Runners(),
        server: "https://popos.example",
      });
      const s = await server({ with: away });
      await s.settle();
      expect(s.sent).toHaveLength(1);
      expect(s.sent[0]).toContain("can't open: 1 CSV file");
      expect(offers(s.sent[0], RUN_SPEC)).toBeFalsy();
      const [view] = await s.replies.replies(d.person.id, d.dm.id);
      expect(view).toMatchObject({ status: "done" });
    }, 60_000);

    it("never runs code and reads a connected service in one answer", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      const service = await s.connectors.connect(owner, {
        auth: "none",
        name: `Tracker ${(serial += 1)}`,
        url: remote.url,
      });
      if (!("id" in service)) {
        throw new Error("Not connected");
      }
      await s.connectors.setAccess(owner, {
        agentId: d.agent.id,
        id: service.id,
        level: "read",
      });
      const read = calling("service_read", {
        arguments: "{}",
        service: `Tracker ${serial}`,
        tool: "find_issues",
      });
      await d.ask([runs("cat /work/sales.csv"), say("Added up")], withSheet);
      const [before, after] = s.sent;
      expect(offers(before, SERVICE_TOOLS.service_read)).toBeTruthy();
      expect(offers(before, RUN_SPEC)).toBeTruthy();
      expect(before).toContain("no service once you used your computer");
      expect(offers(after, SERVICE_TOOLS.service_read)).toBeFalsy();
      expect(offers(after, RUN_SPEC)).toBeTruthy();
      await ended(box);

      s.sent.length = 0;
      await d.ask([read, runs("ls")], withSheet);
      expect(remote.calls.map((c) => c.name)).toStrictEqual(["find_issues"]);
      expect(s.sent[1]).toContain("Two issues");
      expect(offers(s.sent[1], RUN_SPEC)).toBeFalsy();
      expect(box?.ran).toStrictEqual(["cat /work/sales.csv"]);
      await expect(d.reply()).resolves.toMatchObject({ status: "failed" });

      // In the same round, the one asked for first.
      s.sent.length = 0;
      const both: Step = async (sent) => {
        const [one, other] = await Promise.all([runs("ls")(sent), read(sent)]);
        return { calls: [...(one.calls ?? []), ...(other.calls ?? [])] };
      };
      await d.ask([both]);
      expect(remote.calls).toHaveLength(1);
      expect(s.sent[1]).toContain("one_source_per_answer");
      expect(box?.ran).toStrictEqual(["cat /work/sales.csv", "ls"]);
    }, 90_000);

    it("never runs code and opens a web page in one answer", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      await s.agents.update(owner, d.agent.id, { web: true });
      const url = "https://example.com/plans";
      const asks = { ...withSheet, text: `Compare the sales with ${url}` };
      const read = calling("web_read", { url });
      await d.ask([runs("cat /work/sales.csv"), say("Added up")], asks);
      const [before, after] = s.sent;
      expect(offers(before, WEB_SPEC)).toBeTruthy();
      expect(offers(before, RUN_SPEC)).toBeTruthy();
      expect(offers(after, WEB_SPEC)).toBeFalsy();
      expect(offers(after, RUN_SPEC)).toBeTruthy();
      await ended(box);

      // What a page says never chooses what runs.
      s.sent.length = 0;
      await d.ask([read, runs("ls")], asks);
      expect(s.sent[1]).toContain("Ten a month");
      expect(offers(s.sent[1], WEB_SPEC)).toBeTruthy();
      expect(offers(s.sent[1], RUN_SPEC)).toBeFalsy();
      expect(box?.ran).toStrictEqual(["cat /work/sales.csv"]);
    }, 90_000);

    it("runs nothing for a message that called no one", async () => {
      const [box] = await connected();
      const queue = await server({ limits: { running: 0 } });
      const d = await desk(queue);
      await d.send();
      await queue.replies.stop();
      // As when it leads the channel (channel-routing.ts).
      await sql.query(
        "UPDATE agent_replies SET picked = 'lead' WHERE requested_by = $1",
        [d.person.id]
      );
      const s = await server();
      await s.settle();
      expect(s.sent).toHaveLength(1);
      expect(offers(s.sent[0], RUN_SPEC)).toBeFalsy();
      expect(box?.ran).toStrictEqual([]);
    }, 60_000);

    it("runs nothing for a routine or another attempt", async () => {
      const [box] = await connected();
      const s = await server();
      const d = await desk(s);
      const routine = await new PostgresRoutines(pool).save(d.person.id, {
        agentId: d.agent.id,
        conversationId: d.dm.id,
        enabled: false,
        name: "Sales",
        prompt: "Add up the sales",
        schedule: { days: [1], time: "09:00" },
      });
      s.steps.push(runs("ls"));
      await s.chat.runRoutine({ id: d.person.id }, routine.id);
      await s.settle();
      const failed = await d.ask([calling("unknown_tool", {})], withSheet);
      expect(failed).toMatchObject({ status: "failed" });
      s.steps.push(runs("ls"));
      await s.replies.retry(d.person.id, failed?.id ?? "");
      await s.settle();
      expect(s.sent.map((body) => offers(body, RUN_SPEC))).toStrictEqual([
        false,
        true,
        false,
      ]);
      expect(s.sent[2]).toContain("can't open: 1 CSV file");
      expect(box?.ran).toStrictEqual([]);
    }, 60_000);
  }
);
