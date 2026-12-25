// A wiki page edited while an agent answers with it (docs/postgres-agents.md, "A page edited meanwhile"), on a real
// queue and PostgreSQL. The provider is the test's own: it does what each step says, and keeps what it was sent.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { Pool } from "pg";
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

import type {
  AgentService,
  ReplyOutcome,
  ReplyRequest,
} from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresDocuments } from "../src/core/postgres/documents";
import { PostgresReports } from "../src/core/postgres/operations-reports";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresSkills } from "../src/core/postgres/skills";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { extractFile } from "../src/core/wiki-extract";
import { EVERYTHING } from "../src/shared/access";
import { FILE_TOOL } from "../src/shared/agent-made-files";
import type { AgentLimits } from "../src/shared/agents";
import { noAccess } from "../src/shared/docs";
import { L } from "../src/shared/lang";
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

type Step = (request: ReplyRequest) => Promise<ReplyOutcome> | ReplyOutcome;

const { general, owner } = FIXTURE;
const PAGE = "Ledger";
const OLD = "green vault";
const NEW = "blue vault";

let asked = 0;
const lookup =
  (name: string, args: Record<string, string>): Step =>
  () => ({
    calls: [{ arguments: JSON.stringify(args), name }],
    continuation: { callIds: [`call_${(asked += 1)}`], items: [] },
    cut: false,
    ok: true,
    text: "",
    tokens: 10,
  });
const open = (page = PAGE): Step => lookup("wiki_read", { page });
const index = lookup("wiki_index", {});
// An answer with what the last lookup came to, word for word.
const quote: Step = ({ reads }) => ({
  cut: false,
  ok: true,
  text: `It says ${reads?.at(-1)?.results[0]?.output ?? "nothing"}`,
  tokens: 1,
});

// What goes in a file, with all it looked up.
const quoteAll: Step = ({ reads = [] }) => ({
  cut: false,
  ok: true,
  text: reads.flatMap((r) => r.results.map((x) => x.output)).join("\n\n"),
  tokens: 1,
});

// A routine that it says is done, and that a new attempt can't propose.
const routine: Step = () => ({
  calls: [
    {
      arguments: JSON.stringify({
        name: "Sales",
        request: "Tell me the sales",
        times: ["09:00"],
        weekdays: [1],
      }),
      name: "create_routine",
    },
  ],
  continuation: { callIds: [`call_${(asked += 1)}`], items: [] },
  cut: false,
  ok: true,
  text: "Done, every Monday at nine.",
  tokens: 10,
});
const failing: Step = () => ({ ok: false, reason: "unavailable" });
const cut: Step = () => ({ cut: true, ok: true, text: "Half", tokens: 1 });
// The page, asked for together with a routine that nobody can make: it reads the page, and no routine is made.
const openWithRoutine: Step = () => ({
  calls: [
    { arguments: JSON.stringify({ page: PAGE }), name: "wiki_read" },
    { arguments: "{}", name: "create_routine" },
  ],
  continuation: {
    callIds: [`call_${(asked += 1)}`, `call_${(asked += 1)}`],
    items: [],
  },
  cut: false,
  ok: true,
  text: "",
  tokens: 10,
});
const inWords =
  (text: string): Step =>
  () => ({ cut: false, ok: true, text, tokens: 1 });

const data = (text: string): string => Buffer.from(text).toString("base64");

// What the provider does, with this done while it does it.
const during =
  (change: () => Promise<unknown>, step: Step): Step =>
  async (request) => {
    const outcome = await step(request);
    await change();
    return outcome;
  };

// What a call may look up or propose. It may make a file instead whatever it looked up (postgres-made-files.test.ts).
const tools = (request?: ReplyRequest): string[] =>
  (request?.tools ?? []).map((t) => t.name).filter((t) => t !== FILE_TOOL);
const words = (requests: ReplyRequest[]): string =>
  JSON.stringify(requests.map((r) => [r.input, r.reads]));

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a wiki page edited while an agent answers with it, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let wiki: PostgresWiki;
    let server: ReturnType<typeof agentChat> | undefined;
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-page-edits-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      wiki = new PostgresWiki(pool);
    }, 300_000);

    const write = async (body: string, title = PAGE): Promise<void> => {
      await wiki.save(owner, { body, kind: "Project", title });
    };

    beforeEach(async () => {
      await write(OLD);
      await write("A side note", "Annex");
    });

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

    // The same, with the page edited to say this.
    const editing = (body: string, step: Step): Step =>
      during(async () => {
        await write(body);
      }, step);

    // Someone, their DM with an agent that reads the wiki, and every request the provider got.
    const setup = async (
      steps: Step[],
      o: {
        limits?: Partial<AgentLimits>;
        // As a subscription does: told of each call before its turn comes, when what waited is checked again.
        waiting?: (request: ReplyRequest) => Promise<void>;
      } = {}
    ) => {
      const sent: ReplyRequest[] = [];
      const service: AgentService = {
        ...(o.waiting === undefined ? {} : { account: "plan" }),
        model: "test",
        reply: async (request) => {
          await o.waiting?.(request);
          if (o.waiting !== undefined && (await request.still?.()) !== true) {
            return { ok: false, reason: "unavailable", unsent: true };
          }
          sent.push(request);
          const step = steps.shift();
          if (step === undefined) {
            throw new Error("One call more than expected");
          }
          return await step(request);
        },
      };
      server = agentChat(pool, {
        limits: { ...o.limits },
        revocations: revocationsOf(alpha),
        service,
      });
      const { agents, chat, replies } = server;
      await replies.start();
      const admin = new PostgresAdministration(pool);
      const { code } = await admin.createInvite(owner, { role: "member" });
      const handle = `pages-${(made += 1)}`;
      const joined = await new PostgresPeople(pool).join(
        code,
        `Person ${made}`
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      const actor = joined.person.id;
      const agent = await agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      const dm = await agents.openDm(actor, agent.id);
      // The reply once it ended, what the agent said, and each call that was counted.
      const ask = async () => {
        await chat.sendMessage(
          { id: actor },
          { conversationId: dm.id, text: "Where is it kept?" }
        );
        await replies.idle();
        await chat.idle();
        const { rows: ended } = await pool.query<{
          id: string;
          reason: string | null;
          status: string;
        }>("SELECT id, reason, status FROM agent_replies WHERE agent_id = $1", [
          agent.id,
        ]);
        const { rows: said } = await pool.query<{ text: string }>(
          "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq",
          [dm.id]
        );
        const { rows: rounds } = await pool.query<{
          round: number;
          tokens: number;
        }>(
          "SELECT round, tokens FROM reply_receipts WHERE reply_id = $1 ORDER BY round",
          [ended[0]?.id]
        );
        return {
          reply: ended[0],
          rounds: rounds.map((r) => [r.round, r.tokens]),
          said: said.map((m) => m.text),
        };
      };
      // Another attempt at the last one, or what continues it, and what the agent said last.
      const attempt = async (how: "continue" | "retry") => {
        const [last] = await replies.replies(actor, dm.id);
        await replies[how](actor, last?.id ?? "");
        await replies.idle();
        await chat.idle();
        const [reply] = await replies.replies(actor, dm.id);
        const { rows } = await pool.query<{ text: string }>(
          "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq DESC LIMIT 1",
          [dm.id]
        );
        return { reply, said: rows[0]?.text };
      };
      return {
        actor,
        admin,
        agent,
        agents,
        ask,
        attempt,
        chat,
        dm,
        replies,
        sent,
      };
    };

    it.each([
      { next: quote, tokens: 1, when: "the answer goes out" },
      { next: index, tokens: 10, when: "the next lookup" },
    ])(
      "answers with the page as it is now, when the edit came before $when",
      async ({ next, tokens }) => {
        const d = await setup([open(), editing(NEW, next), open(), quote]);
        const { reply, rounds, said } = await d.ask();
        expect(reply).toMatchObject({ reason: null, status: "done" });
        expect(said).toHaveLength(1);
        expect(said[0]).toContain(NEW);
        expect(said[0]).not.toContain(OLD);
        expect(d.sent).toHaveLength(4);
        // The second try begins as the first did, with nothing of what that one read.
        expect(d.sent[2]?.input).toStrictEqual(d.sent[0]?.input);
        expect(tools(d.sent[2])).toStrictEqual(tools(d.sent[0]));
        expect(words(d.sent.slice(2))).not.toContain(OLD);
        // Every call counts, those of the try it dropped too, here and in what the reports say of the answer.
        expect(rounds).toStrictEqual([
          [1, 10],
          [2, tokens],
          [3, 10],
          [4, 1],
        ]);
        // Only administrators read those, and each only their own DMs.
        await d.admin.setBaseRole(owner, d.actor, "admin");
        const reports = new PostgresReports(pool);
        await expect(
          reports.executions(d.actor, { agentId: d.agent.id, days: 1 })
        ).resolves.toMatchObject({ rows: [{ tokens: 21 + tokens }] });
      },
      60_000
    );

    it("forgets a routine it turned back when it starts over, and gives the new answer whole", async () => {
      const d = await setup([
        openWithRoutine,
        editing(NEW, index),
        inWords("It is kept in the hall."),
      ]);
      const { reply, said } = await d.ask();
      expect(tools(d.sent[0])).toContain("create_routine");
      expect(reply).toMatchObject({ reason: null, status: "done" });
      expect(said).toStrictEqual(["It is kept in the hall."]);
      expect(d.sent).toHaveLength(3);
    }, 60_000);

    it("starts over too when it was about to say that no routine was made", async () => {
      const d = await setup([
        openWithRoutine,
        editing(NEW, quote),
        open(),
        quote,
      ]);
      const { reply, said } = await d.ask();
      expect(reply).toMatchObject({ reason: null, status: "done" });
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(NEW);
      expect(said[0]).not.toContain(OLD);
      expect(d.sent).toHaveLength(4);
    }, 60_000);

    it("starts over once: edited again, the answer ends and says why", async () => {
      const d = await setup([
        open(),
        editing(NEW, quote),
        open(),
        editing("red vault", quote),
      ]);
      const { reply, rounds, said } = await d.ask();
      expect(reply).toMatchObject({ reason: "page-edited", status: "failed" });
      expect(said).toStrictEqual([L("core.agentNotes.pageEdited")]);
      expect(d.sent).toHaveLength(4);
      expect(rounds).toHaveLength(4);
      await expect(d.replies.replies(d.actor, d.dm.id)).resolves.toMatchObject([
        { reason: "page-edited", status: "failed" },
      ]);
    }, 60_000);

    describe("asked to try again", () => {
      const twice = [
        open(),
        editing(NEW, quote),
        open(),
        editing("red vault", quote),
      ];
      const WIKI = ["wiki_index", "wiki_search", "wiki_read"];

      it("reads the page as it is now before it answers, and reads nothing else", async () => {
        const skills = new PostgresSkills(pool);
        await skills.save(owner, {
          agents: [],
          body: "In one line",
          description: "How to answer",
          name: "short",
        });
        const d = await setup([...twice, open(), quote]);
        await d.ask();
        expect(tools(d.sent[0])).toContain("read_skill");
        const { reply, said } = await d.attempt("retry");
        expect(reply).toMatchObject({ status: "done" });
        expect(said).toContain("red vault");
        const [first, last] = d.sent.slice(4);
        expect(tools(first)).toStrictEqual(WIKI);
        expect(first?.instructions).toContain("read it as it is now");
        // Told once: it did.
        expect(last?.instructions).not.toContain("read it as it is now");
        expect(words(d.sent.slice(4))).not.toContain(NEW);
        // Nothing it could make or propose either.
        expect(first?.tools).toHaveLength(WIKI.length);
      }, 60_000);

      it("still does after an attempt that failed for something else, and not to continue what went out", async () => {
        const d = await setup([...twice, failing, open(), cut, quote]);
        await d.ask();
        await expect(d.attempt("retry")).resolves.toMatchObject({
          reply: { reason: "unavailable" },
        });
        await expect(d.attempt("retry")).resolves.toMatchObject({
          reply: { status: "done", truncated: true },
          said: "Half",
        });
        await d.attempt("continue");
        expect(d.sent.slice(4).map((r) => tools(r))).toStrictEqual([
          WIKI,
          WIKI,
          WIKI,
          [],
        ]);
      }, 60_000);

      it("ends when it calls for anything but the wiki", async () => {
        const d = await setup([...twice, routine]);
        await d.ask();
        const { reply, said } = await d.attempt("retry");
        expect(reply).toMatchObject({ reason: "incomplete", status: "failed" });
        expect(said).not.toContain("Done");
        expect(d.sent).toHaveLength(5);
      }, 60_000);

      it("reads nothing once the agent may not read the wiki, nor after any other failure", async () => {
        const d = await setup([...twice, failing, quote]);
        await d.ask();
        await d.agents.update(owner, d.agent.id, { wiki: "none" });
        await d.attempt("retry");
        const other = await setup([failing, quote]);
        await other.ask();
        await other.attempt("retry");
        for (const request of [d.sent.at(-1), other.sent.at(-1)]) {
          expect(tools(request)).toStrictEqual([]);
          expect(request?.instructions).not.toContain("read it as it is now");
        }
      }, 60_000);
    });

    const withdrawals: {
      what: string;
      withdraw: (d: Awaited<ReturnType<typeof setup>>) => Promise<unknown>;
    }[] = [
      {
        what: "the page is deleted",
        withdraw: async () => await wiki.remove(owner, PAGE),
      },
      {
        what: "another page it read is deleted",
        withdraw: async () => await wiki.remove(owner, "Annex"),
      },
      {
        what: "the agent may no longer read the wiki",
        withdraw: async ({ agent, agents }) =>
          await agents.update(owner, agent.id, { wiki: "none" }),
      },
      {
        what: "whoever asked no longer sees the agent",
        withdraw: async ({ actor, admin }) => {
          await admin.setPersonAccess(owner, actor, {
            ...EVERYTHING,
            channels: [general],
            mode: "picked",
          });
        },
      },
    ];

    it.each(
      withdrawals.flatMap((w) => [
        { ...w, next: quote, when: "the answer goes out" },
        { ...w, next: index, when: "the next lookup" },
      ])
    )(
      "ends the answer, with no second try, when it was edited and $what before $when",
      async ({ next, withdraw }) => {
        const steps = [open(), open("Annex"), next, open(), quote];
        const d = await setup(steps);
        steps[2] = during(async () => {
          await write(NEW);
          await withdraw(d);
        }, next);
        const { reply, said } = await d.ask();
        expect(reply).toMatchObject({ reason: "revoked", status: "refused" });
        expect(said).toStrictEqual([]);
        expect(d.sent).toHaveLength(3);
        expect(words(d.sent)).not.toContain(NEW);
      },
      60_000
    );

    it("ends the answer, with no second try, when a file it read has a new version too", async () => {
      const steps = [open(), quote, quote];
      const d = await setup(steps);
      const docs = new PostgresDocuments(pool, {
        extract: async (_, bytes) => await Promise.resolve(bytes.toString()),
      });
      const folder = await docs.saveFolder(owner, {
        access: {
          ...noAccess(),
          agents: { [d.agent.id]: "read" },
          people: { [d.actor]: "view" },
        },
        name: "Plans",
        parentId: null,
        rule: "",
      });
      const file = await docs.add(owner, {
        data: data("The first plan"),
        folderId: folder.value.id,
        name: "plan.txt",
      });
      steps[1] = lookup("docs_read", { document: file.id });
      steps[2] = during(async () => {
        await write(NEW);
        await docs.addVersion(owner, {
          data: data("The second plan"),
          expectedVersion: file.version,
          folderId: folder.value.id,
          id: file.id,
          name: file.name,
        });
      }, quote);
      const { reply, said } = await d.ask();
      expect(words(d.sent)).toContain("The first plan");
      expect(reply).toMatchObject({ reason: "revoked", status: "refused" });
      expect(said).toStrictEqual([]);
      expect(d.sent).toHaveLength(3);
    }, 60_000);

    it("ends the answer, with no second try, when a recipe it read was edited too", async () => {
      const skills = new PostgresSkills(pool);
      const recipe = await skills.save(owner, {
        agents: [],
        body: "Say it in one line",
        description: "How to answer",
        name: "brief",
      });
      const d = await setup([
        open(),
        lookup("read_skill", { skill: "brief" }),
        during(async () => {
          await write(NEW);
          await skills.save(
            owner,
            { ...recipe, body: "Say it in two lines" },
            recipe.updatedAt
          );
        }, quote),
      ]);
      const { reply, said } = await d.ask();
      expect(words(d.sent)).toContain("Say it in one line");
      expect(reply).toMatchObject({ reason: "revoked", status: "refused" });
      expect(said).toStrictEqual([]);
      expect(d.sent).toHaveLength(3);
    }, 60_000);

    it("ends the answer, with no second try, when what it remembers changed too", async () => {
      const steps = [open(), quote];
      const d = await setup(steps);
      const remembers = async (body: string) => {
        await pool.query(
          `INSERT INTO agent_memories (id, agent_id, conversation_id, message_id, body, read_at, read_seq, kept_by, kept_at)
           SELECT 'kept-' || $1::text, $1, m.conversation_id, m.id, $3, m.at, m.seq, $4, m.at
             FROM messages m WHERE m.conversation_id = $2 ORDER BY m.seq LIMIT 1
           ON CONFLICT (id) DO UPDATE SET body = excluded.body`,
          [d.agent.id, d.dm.id, body, d.actor]
        );
      };
      // It keeps something of a first answer, and the next one is built with it.
      steps.unshift(quote);
      await d.ask();
      await remembers("They call it the strongroom");
      steps[1] = during(async () => {
        await write(NEW);
        await remembers("They call it the cellar");
      }, quote);
      const { said } = await d.ask();
      expect(words(d.sent)).toContain("strongroom");
      expect(said).toStrictEqual(["It says nothing"]);
      expect(d.sent).toHaveLength(3);
      const replies = await d.replies.replies(d.actor, d.dm.id);
      expect(replies.map((r) => [r.status, r.reason])).toContainEqual([
        "refused",
        "revoked",
      ]);
    }, 60_000);

    it("makes the file again, with the page as it is now", async () => {
      const make = lookup(FILE_TOOL, {
        format: "docx",
        message: "Here it is.",
        name: "Where",
      });
      const d = await setup([
        open(),
        make,
        editing(NEW, quoteAll),
        open(),
        make,
        quoteAll,
      ]);
      const { reply, rounds, said } = await d.ask();
      expect(reply).toMatchObject({ reason: null, status: "done" });
      expect(said).toStrictEqual(["Here it is."]);
      expect(rounds.map(([round]) => round)).toStrictEqual([1, 2, 3, 4, 5, 6]);
      expect(words(d.sent.slice(3))).not.toContain(OLD);
      const { rows } = await pool.query<{ id: string }>(
        "SELECT a.id FROM message_attachments a JOIN messages m ON m.id = a.message_id WHERE m.conversation_id = $1",
        [d.dm.id]
      );
      expect(rows).toHaveLength(1);
      const file = await d.chat.attachmentFile(
        { id: d.actor },
        rows[0]?.id ?? ""
      );
      const text = await extractFile("a.docx", file?.data ?? Buffer.alloc(0));
      expect(text).toContain(NEW);
      expect(text).not.toContain(OLD);
    }, 60_000);

    it("reads the page again when the edit came while its call waited for a turn", async () => {
      let waited = 0;
      const d = await setup([open(), open(), quote], {
        waiting: async () => {
          waited += 1;
          if (waited === 2) {
            await write(NEW);
          }
        },
      });
      const { reply, rounds, said } = await d.ask();
      expect(reply).toMatchObject({ reason: null, status: "done" });
      expect(said[0]).toContain(NEW);
      expect(waited).toBe(4);
      expect(words(d.sent)).not.toContain(OLD);
      // The call that waited and never went is not one.
      expect(rounds).toStrictEqual([
        [1, 10],
        [2, 10],
        [3, 1],
      ]);
    }, 60_000);

    it("ends when access goes with the edit while its call waited for a turn", async () => {
      let waited = 0;
      const d = await setup([open(), open(), quote], {
        waiting: async () => {
          waited += 1;
          if (waited === 2) {
            await write(NEW);
            await d.agents.update(owner, d.agent.id, { wiki: "none" });
          }
        },
      });
      const { reply, said } = await d.ask();
      expect(reply).toMatchObject({ reason: "revoked", status: "refused" });
      expect(said).toStrictEqual([]);
      expect(d.sent).toHaveLength(1);
    }, 60_000);

    it("counts the lookups of both tries together", async () => {
      const d = await setup(
        [open(), editing(NEW, quote), open(), index, quote],
        {
          limits: { steps: 3 },
        }
      );
      const { reply } = await d.ask();
      expect(reply).toMatchObject({ reason: null, status: "done" });
      expect(tools(d.sent[3])).toContain("wiki_read");
      // The third lookup was the last of the three.
      expect(tools(d.sent[4])).toStrictEqual([]);
    }, 60_000);

    it("counts the tokens of both tries together", async () => {
      const steps = [open(), editing(NEW, index), open(), index, quote];
      const d = await setup(steps, { limits: { workTokens: 35 } });
      const { reply } = await d.ask();
      expect(reply).toMatchObject({ reason: null, status: "done" });
      expect(tools(d.sent[3])).toContain("wiki_read");
      // Four calls of 10 tokens went before it, two of them in the first try.
      expect(tools(d.sent[4])).toStrictEqual([]);
    }, 60_000);

    it("counts the time of both tries together", async () => {
      let now = Date.now();
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
      // Each call takes 40 seconds, longer than an answer that looks nothing up has.
      const slow = (step: Step): Step =>
        during(async () => {
          now += 40_000;
          await Promise.resolve();
        }, step);
      try {
        const d = await setup(
          [
            slow(open()),
            slow(editing(NEW, quote)),
            slow(open()),
            slow(index),
            slow(lookup("wiki_search", { query: "vault" })),
            slow(quote),
          ],
          { limits: { timeoutMs: 20_000 } }
        );
        const { reply } = await d.ask();
        expect(reply).toMatchObject({ reason: null, status: "done" });
        expect(d.sent).toHaveLength(6);
        expect(tools(d.sent[4])).toContain("wiki_read");
        // 200 of the 300 seconds went, 80 of them in the first try: no room for a lookup and then the answer.
        expect(tools(d.sent[5])).toStrictEqual([]);
      } finally {
        clock.mockRestore();
      }
    }, 60_000);

    it("ends, and says why, when nothing is left for a second try", async () => {
      const d = await setup([open(), index, editing(NEW, quote)], {
        limits: { steps: 2 },
      });
      const { reply, said } = await d.ask();
      expect(reply).toMatchObject({ reason: "page-edited", status: "failed" });
      expect(said).toStrictEqual([L("core.agentNotes.pageEdited")]);
      expect(d.sent).toHaveLength(3);
    }, 60_000);

    it("stays stopped when whoever asked stops it while the page is edited", async () => {
      const steps = [open(), quote, open(), quote];
      const d = await setup(steps);
      steps[1] = during(async () => {
        await write(NEW);
        const [last] = await d.replies.replies(d.actor, d.dm.id);
        await d.replies.cancel(d.actor, last?.id ?? "");
      }, quote);
      const { reply, said } = await d.ask();
      expect(reply).toMatchObject({ status: "cancelled" });
      expect(said).toStrictEqual([]);
      expect(d.sent).toHaveLength(2);
    }, 60_000);
  }
);
