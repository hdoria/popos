// What a routine looks up by itself (docs/postgres-routines.md, "What a run looks up"), on a real queue and PostgreSQL:
// the same sources as an answer to a person, only what both its writer and whoever it runs for may have, the recent
// messages of a channel included, and nothing once one of them lost access. The provider is the test's own: it does what each step says, and keeps what it was sent.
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
} from "vitest";

import type {
  AgentService,
  ReplyOutcome,
  ReplyRequest,
} from "../src/core/ai/service";
import { PostgresAdministration } from "../src/core/postgres/administration";
import { agentChat } from "../src/core/postgres/agent-chat";
import { PostgresChannels } from "../src/core/postgres/channels";
import { PostgresDocuments } from "../src/core/postgres/documents";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { PostgresSkills } from "../src/core/postgres/skills";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { EVERYTHING } from "../src/shared/access";
import { failureNote, routineFailureNote } from "../src/shared/agents";
import { noAccess } from "../src/shared/docs";
import { routineRunNote } from "../src/shared/proposal-refusals";
import type { Message, RoutineInput } from "../src/shared/types";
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

const { owner } = FIXTURE;
const PAGE = "Open calls";
const OLD = "seven calls wait";
const NEW = "three calls wait";
const WIKI = ["wiki_index", "wiki_read", "wiki_search"];
const DOCS = ["docs_list", "docs_read", "docs_search"];
const SKILLS = ["list_skills", "read_skill"];
const PROMPT = "Sum up the open calls";
const SOONER = "The sooner one";
const LATER = "The later one";

let asked = 0;
const lookup =
  (name: string, args: Record<string, string | null>, text = ""): Step =>
  () => ({
    calls: [{ arguments: JSON.stringify(args), name }],
    continuation: { callIds: [`call_${(asked += 1)}`], items: [] },
    cut: false,
    ok: true,
    text,
    tokens: 10,
  });
const open = lookup("wiki_read", { page: PAGE });
const files = (query: string): Step =>
  lookup("docs_search", { folder: null, query });
const failing: Step = () => ({ ok: false, reason: "unavailable" });
// An answer with what the last lookup came to, word for word.
const quote: Step = ({ reads }) => ({
  cut: false,
  ok: true,
  text: `It says ${reads?.at(-1)?.results[0]?.output ?? "nothing"}`,
  tokens: 1,
});
// An answer that was cut.
const cut: Step = () => ({
  cut: true,
  ok: true,
  text: "The first half",
  tokens: 1,
});
const nothing = async (): Promise<void> => {
  await Promise.resolve();
};
// What the provider does, with this done while it does it.
const during =
  (change: () => Promise<unknown>, step: Step): Step =>
  async (request) => {
    const outcome = await step(request);
    await change();
    return outcome;
  };

const data = (text: string): string => Buffer.from(text).toString("base64");
const tools = (request?: ReplyRequest): string[] =>
  (request?.tools ?? []).map((t) => t.name).toSorted();
// What the messages it was given say, without who wrote each.
const given = (request?: ReplyRequest): (string | undefined)[] =>
  (request?.input ?? []).map(({ text }) => text.split(": ").at(-1));

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "what a routine looks up, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let admin: PostgresAdministration;
    let docs: PostgresDocuments;
    let routines: PostgresRoutines;
    let wiki: PostgresWiki;
    let server: ReturnType<typeof agentChat> | undefined;
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-routine-knowledge-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      admin = new PostgresAdministration(pool);
      docs = new PostgresDocuments(pool, {
        extract: async (_name, bytes) => await Promise.resolve(String(bytes)),
      });
      routines = new PostgresRoutines(pool);
      wiki = new PostgresWiki(pool);
    }, 300_000);

    const edit = async (body: string): Promise<void> => {
      await wiki.save(owner, { body, kind: "Project", title: PAGE });
    };

    beforeEach(async () => {
      await edit(OLD);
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

    const join = async (role: "admin" | "member"): Promise<string> => {
      const { code } = await admin.createInvite(owner, { role });
      const joined = await new PostgresPeople(pool).join(
        code,
        `Person ${(made += 1)}`
      );
      if ("error" in joined) {
        throw new Error(joined.error);
      }
      return joined.person.id;
    };

    // An earlier thread of this conversation, answered.
    const discussed = async (id: string, person: string, thread: string) => {
      await pool.query(
        `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES
             ($1, $2, 'person', $3, $4, $5, NULL), ($6, $2, 'person', $3, 'It is settled', $5, $1)`,
        [
          thread,
          id,
          person,
          `Harbour in ${thread}`,
          Date.now(),
          `${thread}-answer`,
        ]
      );
    };

    const says = async (channel: string, text: string, at = Date.now()) => {
      await pool.query(
        `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at) VALUES ($1, $2, 'person', $3, $4, $5)`,
        [`said-${(made += 1)}`, channel, owner, text, at]
      );
    };
    const seat = async (channel: string, ...people: string[]) => {
      await server?.chat.setChannelPeople(
        { id: owner },
        { id: channel, people: [owner, ...people] }
      );
    };

    // An agent that reads the wiki, every request the provider got, and how a routine of that agent runs to its end.
    const setup = async (...steps: Step[]) => {
      const sent: ReplyRequest[] = [];
      const service: AgentService = {
        model: "test",
        reply: async (request) => {
          sent.push(request);
          const step = steps.shift();
          if (step === undefined) {
            throw new Error("One call more than expected");
          }
          return await step(request);
        },
      };
      server = agentChat(pool, { revocations: revocationsOf(alpha), service });
      const { agents, chat, replies } = server;
      await replies.start();
      const handle = `keeper-${(made += 1)}`;
      const agent = await agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      const save = async (
        person: string,
        conversationId: string,
        scope: NonNullable<RoutineInput["scope"]> = "me",
        id?: string
      ) =>
        await routines.save(person, {
          agentId: agent.id,
          conversationId,
          enabled: true,
          ...(id === undefined ? {} : { id }),
          name: "Calls",
          prompt: PROMPT,
          schedule: { days: [1], time: "09:00" },
          scope,
        });
      // The reply to this request once it ended, and what the agent said there.
      const settled = async (start: Message | undefined) => {
        await replies.idle();
        await chat.idle();
        const { rows } = await pool.query<{
          id: string;
          reason: string | null;
          status: string;
          text: string | null;
        }>(
          `SELECT r.id, r.reason, r.status, m.text FROM agent_replies r LEFT JOIN messages m ON m.id = r.answer_id
            WHERE r.request_id = $1 ORDER BY r.created_at DESC, r.parent_reply_id NULLS LAST LIMIT 1`,
          [start?.id]
        );
        return rows[0];
      };
      const run = async (person: string, id: string) =>
        await settled(await chat.runRoutine({ id: person }, id));
      // What the clock does with a routine that is due.
      const due = async (person: string, id: string) => {
        const at = Date.now();
        await pool.query("UPDATE routines SET next_at = $2 WHERE id = $1", [
          id,
          at,
        ]);
        return await chat.runRoutine({ id: person }, id, at, at);
      };
      const enabled = async (id: string): Promise<boolean | undefined> => {
        const { rows } = await pool.query<{ enabled: boolean }>(
          "SELECT enabled FROM routines WHERE id = $1",
          [id]
        );
        return rows[0]?.enabled;
      };
      const channel = async (...people: string[]): Promise<string> =>
        await new PostgresChannels(pool, chat).createChannel(
          { id: owner },
          { agentIds: [agent.id], name: `calls-${(made += 1)}`, people }
        );
      // A folder of the team that these people see and the agent reads, with one file.
      const folder = async (text: string, ...people: string[]) => {
        const access = {
          ...noAccess(),
          agents: { [agent.id]: "read" as const },
          people: Object.fromEntries(people.map((p) => [p, "view" as const])),
        };
        const { value } = await docs.saveFolder(owner, {
          access,
          name: `Calls ${(made += 1)}`,
          needsApproval: false,
          parentId: null,
          rule: "",
        });
        await docs.add(owner, {
          data: data(text),
          folderId: value.id,
          name: "calls.txt",
        });
        return value;
      };
      return {
        agent,
        agents,
        channel,
        chat,
        due,
        enabled,
        folder,
        replies,
        run,
        save,
        sent,
        settled,
      };
    };

    it("reads what an answer to its person reads, and is offered nothing to propose, ask, make or remember", async () => {
      const d = await setup(
        open,
        files("violet"),
        lookup("read_skill", { skill: "triage" }),
        quote
      );
      const actor = await join("member");
      const dm = await d.agents.openDm(actor, d.agent.id);
      await d.folder("violet calls of the team", actor);
      const tree = await docs.tree(actor);
      const own = tree.folders.find((f) => f.privateTo === actor);
      await docs.add(actor, {
        data: data("violet calls of mine"),
        folderId: own?.id,
        name: "mine.txt",
      });
      const skills = new PostgresSkills(pool);
      const skill = await skills.save(owner, {
        agents: [d.agent.id],
        body: "Sort them by age.",
        description: "How calls are sorted",
        name: "triage",
      });
      // An earlier thread of theirs, which it may search.
      await pool.query(
        `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at, thread_id) VALUES
           ('calls-before', $1, 'person', $2, 'The calls of last week', $3, NULL),
           ('calls-answer', $1, 'person', $2, 'All of them closed', $3, 'calls-before')`,
        [dm.id, actor, Date.now()]
      );
      const routine = await d.save(actor, dm.id);
      const reply = await d.run(actor, routine.id);
      await skills.remove(owner, skill.id, skill.updatedAt);

      expect(reply).toMatchObject({ reason: null, status: "done" });
      expect(reply?.text).toContain("Sort them by age.");
      expect(d.sent.map(tools)).toStrictEqual([
        [...DOCS, ...SKILLS, "search_threads", ...WIKI].toSorted(),
        [...DOCS, ...SKILLS, ...WIKI].toSorted(),
        [...DOCS, ...SKILLS, ...WIKI].toSorted(),
        [...DOCS, ...SKILLS, ...WIKI].toSorted(),
      ]);
      const [page, found] = d.sent.at(-1)?.reads ?? [];
      expect(page?.results[0]?.output).toContain(OLD);
      expect(found?.results[0]?.output).toContain("violet calls of the team");
      expect(JSON.stringify(d.sent)).not.toContain("violet calls of mine");
    }, 60_000);

    it("searches an earlier thread of the same conversation, and only that", async () => {
      const d = await setup(
        lookup("search_threads", { query: "harbour" }),
        lookup("read_thread", { thread: "1" }),
        quote
      );
      const actor = await join("member");
      const [dm, other] = [
        await d.agents.openDm(actor, d.agent.id),
        await d.agents.openDm(owner, d.agent.id),
      ];
      await discussed(dm.id, actor, "their-thread");
      await discussed(other.id, owner, "another-dm");
      const routine = await d.save(actor, dm.id);
      const reply = await d.run(actor, routine.id);
      expect(reply?.status).toBe("done");
      expect(reply?.text).toContain("Harbour in their-thread");
      expect(JSON.stringify(d.sent)).not.toContain("another-dm");
    }, 60_000);

    it("looks nothing up in a new attempt, but for the wiki after a page it had read was edited", async () => {
      const d = await setup(
        failing,
        quote,
        open,
        during(async () => {
          await edit("one");
        }, quote),
        open,
        during(async () => {
          await edit(NEW);
        }, quote),
        open,
        quote
      );
      const actor = await join("member");
      const dm = await d.agents.openDm(actor, d.agent.id);
      await d.folder("violet", actor);
      const routine = await d.save(actor, dm.id);
      const again = async () => {
        const start = await d.chat.runRoutine({ id: actor }, routine.id);
        const failed = await d.settled(start);
        await d.replies.retry(actor, failed?.id ?? "");
        return { failed, reply: await d.settled(start) };
      };
      await expect(again()).resolves.toMatchObject({
        failed: { reason: "unavailable", status: "failed" },
        reply: { status: "done" },
      });
      expect(tools(d.sent[0])).toStrictEqual([...DOCS, ...WIKI]);
      expect(tools(d.sent[1])).toStrictEqual([]);

      const second = await again();
      expect(second.failed).toMatchObject({ reason: "page-edited" });
      expect(second.reply?.text).toContain(NEW);
      expect(tools(d.sent[6])).toStrictEqual(WIKI);
    }, 60_000);

    it("says what happened to nobody in particular, and to whoever tries again as usual", async () => {
      const task = { title: "Call them back" };
      const d = await setup(
        failing,
        failing,
        lookup("create_task", task),
        open,
        lookup("create_task", task, "Seven calls are open.")
      );
      const actor = await join("member");
      const dm = await d.agents.openDm(actor, d.agent.id);
      const routine = await d.save(actor, dm.id);
      const start = await d.chat.runRoutine({ id: actor }, routine.id);
      const failed = await d.settled(start);
      expect(failed?.text).toBe(routineFailureNote("unavailable"));
      await d.replies.retry(actor, failed?.id ?? "");
      await expect(d.settled(start)).resolves.toMatchObject({
        status: "failed",
        text: failureNote("unavailable"),
      });

      // It called for what a run isn't offered. Its words go out only once it read something.
      const note = routineRunNote({ called: ["create_task"], why: "cut" });
      await expect(d.run(actor, routine.id)).resolves.toMatchObject({
        status: "done",
        text: note,
      });
      await expect(d.run(actor, routine.id)).resolves.toMatchObject({
        status: "done",
        text: `Seven calls are open.\n\n${note}`,
      });
    }, 60_000);

    it("reads in a channel only what every reader has, as they are at each run", async () => {
      const d = await setup(files("violet"), quote, quote, quote);
      const reader = await join("member");
      const channel = await d.channel(reader);
      const folder = await d.folder("violet for the team", reader);
      const routine = await d.save(owner, channel, "channel");
      const first = await d.run(owner, routine.id);
      expect(first?.text).toContain("violet for the team");

      // One more reader, whom the folder leaves out, and then the agent without the wiki.
      const late = await join("member");
      await d.chat.setChannelPeople(
        { id: owner },
        { id: channel, people: [owner, reader, late] }
      );
      await d.run(owner, routine.id);
      expect(tools(d.sent[2])).toStrictEqual(WIKI);
      await docs.saveFolder(owner, {
        access: {
          ...noAccess(),
          agents: { [d.agent.id]: "read" },
          people: { [late]: "view", [reader]: "view" },
        },
        id: folder.id,
        name: folder.name,
        parentId: null,
        rule: "",
      });
      await d.agents.update(owner, d.agent.id, { wiki: "none" });
      await d.run(owner, routine.id);
      expect(tools(d.sent[3])).toStrictEqual(DOCS);
      expect(JSON.stringify(d.sent.slice(2))).not.toContain("for the team");
    }, 60_000);

    const losses = [
      {
        how: "is taken out of the channel",
        reads: false,
        lose: async (writer: string, channel: string, reader: string) => {
          await server?.chat.setChannelPeople(
            { id: owner },
            { id: channel, people: [owner, reader] }
          );
        },
      },
      {
        how: "is no longer an administrator",
        reads: true,
        lose: async (writer: string) => {
          await admin.setBaseRole(owner, writer, "member");
        },
      },
      {
        how: "is suspended",
        reads: false,
        lose: async (writer: string) => {
          await admin.suspendPerson(owner, writer);
        },
      },
    ];

    it.each(losses)(
      "runs for someone else without looking anything up once whoever wrote it $how",
      async ({ lose, reads }) => {
        const d = await setup(open, quote, quote);
        const [writer, reader] = [await join("admin"), await join("member")];
        const channel = await d.channel(writer, reader);
        const routine = await d.save(writer, channel, "channel");
        const first = await d.run(owner, routine.id);
        expect(first?.text).toContain(OLD);
        await says(channel, LATER);
        await lose(writer, channel, reader);
        const second = await d.run(owner, routine.id);
        expect(second).toMatchObject({ reason: null, status: "done" });
        expect(d.sent).toHaveLength(3);
        expect(tools(d.sent[2])).toStrictEqual([]);
        expect(JSON.stringify(d.sent[2])).not.toContain(OLD);
        // Nor does it get the channel's messages, once they no longer read them.
        expect(given(d.sent[2])).toStrictEqual(
          reads ? [LATER, PROMPT] : [PROMPT]
        );
      },
      60_000
    );

    it.each(losses)(
      "says nothing of what it read when whoever wrote it $how meanwhile",
      async ({ lose }) => {
        const [writer, reader] = [await join("admin"), await join("member")];
        let channel = "";
        const d = await setup(
          open,
          during(async () => {
            await lose(writer, channel, reader);
          }, quote)
        );
        channel = await d.channel(writer, reader);
        const routine = await d.save(writer, channel, "channel");
        await expect(d.run(owner, routine.id)).resolves.toMatchObject({
          reason: "revoked",
          status: "refused",
          text: null,
        });
        expect(d.sent).toHaveLength(2);
      },
      60_000
    );

    // A channel where something was said before and after its administrator came in, and the routine they wrote there.
    const cameLater = async (d: Awaited<ReturnType<typeof setup>>) => {
      const writer = await join("admin");
      const channel = await d.channel();
      await says(channel, SOONER);
      await seat(channel, writer);
      await says(channel, LATER);
      const routine = await d.save(writer, channel, "channel");
      return { channel, id: routine.id, writer };
    };

    it("takes of a channel only the messages that both whoever wrote it and whoever runs it read", async () => {
      const d = await setup(quote, quote, quote, quote);
      const { channel, id, writer } = await cameLater(d);
      await d.run(owner, id);
      expect(given(d.sent[0])).toStrictEqual([LATER, PROMPT]);
      await d.settled(await d.due(writer, id));
      expect(given(d.sent[1])).toStrictEqual([LATER, PROMPT]);

      // Whoever runs it came in later still.
      const last = await join("admin");
      await seat(channel, writer, last);
      await says(channel, "The last one");
      await d.run(last, id);
      expect(given(d.sent[2])).toStrictEqual(["The last one", PROMPT]);

      // Whoever wrote it left and came back: their last time counts.
      await seat(channel, last);
      await seat(channel, writer, last);
      await d.run(owner, id);
      expect(given(d.sent[3])).toStrictEqual([PROMPT]);
    }, 60_000);

    it("goes by when whoever wrote it came in, by the clock and in order, and by what they kept", async () => {
      const d = await setup(quote, quote, quote, quote, quote);
      const writer = await join("admin");
      const channel = await d.channel(writer);
      const { id } = await d.save(writer, channel, "channel");
      const at = Date.now();
      await says(channel, SOONER, at + 10);
      await says(channel, LATER, at + 11);
      const entry = async (since: number, after: number | null, kept = false) =>
        await pool.query(
          "UPDATE conversation_people SET joined_at = $3, joined_after_seq = $4, kept_access = $5 WHERE conversation_id = $1 AND person_id = $2",
          [channel, writer, since, after, kept]
        );
      // From before the order was kept: what was said in that same millisecond may have come first.
      await entry(at + 10, null);
      await d.run(owner, id);
      expect(given(d.sent[0])).toStrictEqual([LATER, PROMPT]);
      // Both were said after, but one by a clock that went back.
      await entry(at + 11, 0);
      await d.run(owner, id);
      expect(given(d.sent[1])).toStrictEqual([LATER, PROMPT]);
      // Or by one that was ahead: the first was said before they came in.
      const { rows } = await pool.query<{ seq: string }>(
        "SELECT seq FROM messages WHERE conversation_id = $1 AND text = $2",
        [channel, SOONER]
      );
      await entry(at, Number(rows[0]?.seq));
      await d.run(owner, id);
      expect(given(d.sent[2])).toStrictEqual([LATER, PROMPT]);
      // They read it before it closed, and still do.
      await entry(at + 100, null, true);
      await d.run(owner, id);
      expect(given(d.sent[3])).toStrictEqual([SOONER, LATER, PROMPT]);
      // Open, it has no such limit.
      await pool.query(
        "DELETE FROM conversation_people WHERE conversation_id = $1",
        [channel]
      );
      await pool.query(
        "UPDATE conversations SET closed = false WHERE id = $1",
        [channel]
      );
      await d.run(owner, id);
      expect(given(d.sent[4])).toStrictEqual([SOONER, LATER, PROMPT]);
    }, 60_000);

    const gone = { reason: "revoked", status: "refused", text: null };

    it.each([
      { step: quote, when: "while it answers" },
      { step: open, when: "while it looks something up" },
    ])(
      "says nothing of messages from before whoever saves it $when",
      async ({ step }) => {
        let change = nothing;
        const d = await setup(
          during(async () => {
            await change();
          }, step),
          during(async () => {
            await change();
          }, step)
        );
        const { channel, id, writer } = await cameLater(d);
        const last = await join("admin");
        await seat(channel, writer, last);
        change = async () => {
          await d.save(last, channel, "channel", id);
        };
        await expect(d.run(owner, id)).resolves.toMatchObject({
          ...gone,
          reason: "interrupted",
        });
        expect(d.sent).toHaveLength(1);

        // Whoever wrote it leaves and comes back meanwhile: the same.
        await says(channel, "The last one");
        change = async () => {
          await seat(channel, writer);
          await seat(channel, writer, last);
        };
        await expect(d.run(owner, id)).resolves.toMatchObject(gone);
        expect(given(d.sent[1])).toStrictEqual(["The last one", PROMPT]);
        expect(d.sent).toHaveLength(2);
      },
      60_000
    );

    it("goes on with the messages it had when whoever wrote it reads more meanwhile", async () => {
      let change = nothing;
      const d = await setup(
        // It calls for what it wasn't offered, and is asked again.
        during(async () => {
          await change();
        }, open),
        quote
      );
      const { id, writer } = await cameLater(d);
      await admin.suspendPerson(owner, writer);
      change = async () => {
        await admin.reactivatePerson(owner, writer);
      };
      await expect(d.run(owner, id)).resolves.toMatchObject({ status: "done" });
      expect(d.sent.map(given)).toStrictEqual([[PROMPT], [PROMPT]]);
    }, 60_000);

    it("goes on when whoever wrote it comes back meanwhile, if it took nothing but its request", async () => {
      let change = nothing;
      const d = await setup(
        during(async () => {
          await change();
        }, quote)
      );
      const [writer, last] = [await join("admin"), await join("admin")];
      const quiet = await d.channel(writer, last);
      const routine = await d.save(writer, quiet, "channel");
      change = async () => {
        await seat(quiet, last);
        await seat(quiet, writer, last);
      };
      await expect(d.run(owner, routine.id)).resolves.toMatchObject({
        status: "done",
      });
      expect(given(d.sent[0])).toStrictEqual([PROMPT]);
    }, 60_000);

    it("continues an answer that was cut only while whoever wrote it reads what was posted", async () => {
      const d = await setup(cut, cut);
      const { channel, id, writer } = await cameLater(d);
      const start = await d.chat.runRoutine({ id: owner }, id);
      const first = await d.settled(start);
      await d.replies.continue(owner, first?.id ?? "");
      const second = await d.settled(start);
      expect(second).toMatchObject({ status: "done", text: "The first half" });
      expect(given(d.sent[1])).toContain("The first half");

      // They left and came back: it is from before they came in.
      await seat(channel);
      await seat(channel, writer);
      await d.replies.continue(owner, second?.id ?? "");
      await expect(d.settled(start)).resolves.toMatchObject(gone);
      expect(d.sent).toHaveLength(2);
    }, 60_000);

    it("says nothing of a file once someone it leaves out comes into the channel meanwhile", async () => {
      let channel = "";
      const reader = await join("member");
      const late = await join("member");
      const d = await setup(
        files("violet"),
        during(async () => {
          await seat(channel, reader, late);
        }, quote)
      );
      channel = await d.channel(reader);
      await d.folder("violet for the team", reader);
      const routine = await d.save(owner, channel, "channel");
      await expect(d.run(owner, routine.id)).resolves.toMatchObject(gone);
      expect(JSON.stringify(d.sent[1]?.reads)).toContain("for the team");
    }, 60_000);

    it("says nothing on its schedule once its person lost the role, and is paused the next time", async () => {
      const writer = await join("admin");
      const d = await setup(
        open,
        during(async () => {
          await admin.setBaseRole(owner, writer, "member");
        }, quote)
      );
      const channel = await d.channel(writer);
      const routine = await d.save(writer, channel, "channel");
      const start = await d.due(writer, routine.id);
      await expect(d.settled(start)).resolves.toMatchObject({
        reason: "revoked",
        status: "refused",
        text: null,
      });
      await expect(d.enabled(routine.id)).resolves.toBeTruthy();
      await expect(d.due(writer, routine.id)).resolves.toBeUndefined();
      await expect(d.enabled(routine.id)).resolves.toBeFalsy();
      expect(d.sent).toHaveLength(2);
    }, 60_000);

    it.each([
      {
        // The channel is a closed one: they still read it, and see no agent.
        lose: async (person: string) => {
          await admin.setPersonAccess(owner, person, {
            ...EVERYTHING,
            mode: "picked",
          });
        },
        what: "agent",
      },
      {
        lose: async (_person: string, channel: string) => {
          await server?.chat.setChannelPeople(
            { id: owner },
            { id: channel, people: [owner] }
          );
        },
        what: "channel",
      },
    ])(
      "is paused, with nothing posted, when its person no longer has the $what",
      async ({ lose }) => {
        const d = await setup();
        const actor = await join("member");
        const channel = await d.channel(actor);
        const routine = await d.save(actor, channel);
        await lose(actor, channel);
        await expect(d.due(actor, routine.id)).resolves.toBeUndefined();
        await expect(d.enabled(routine.id)).resolves.toBeFalsy();
        const { rows } = await pool.query(
          "SELECT id FROM messages WHERE author_id = $1",
          [routine.id]
        );
        expect(rows).toStrictEqual([]);
        expect(d.sent).toStrictEqual([]);
      },
      60_000
    );
  }
);
