// A routine's run that finds nothing new (docs/postgres-routines.md, "A run with nothing new"), on a real queue and
// PostgreSQL: it ends without a message, whoever reads its request sees there that it ran, and nothing else ends so.
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { Client } from "pg";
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
import { PostgresChannels } from "../src/core/postgres/channels";
import type { ChatDelivery } from "../src/core/postgres/chat";
import { openingFor } from "../src/core/postgres/opening";
import { PostgresReports } from "../src/core/postgres/operations-reports";
import { PostgresPeople } from "../src/core/postgres/people";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { PostgresWiki } from "../src/core/postgres/wiki";
import { routineFailureNote } from "../src/shared/agents";
import { noNewsPhrase } from "../src/shared/routine-news";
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
const QUIET = "Nothing new.";
const say =
  (text: string, cut = false): Step =>
  () => ({ cut, ok: true, text, tokens: 7 });
const quiet = say(QUIET);
const failing =
  (reason: "timeout" | "unavailable"): Step =>
  () => ({ ok: false, reason });
let asked = 0;
const openPage =
  (page: string): Step =>
  () => ({
    calls: [{ arguments: JSON.stringify({ page }), name: "wiki_read" }],
    continuation: { callIds: [`call_${(asked += 1)}`], items: [] },
    cut: false,
    ok: true,
    text: "",
    tokens: 10,
  });
const open = openPage(PAGE);
// An answer with what the last lookup came to, word for word.
const quote: Step = ({ reads }) => ({
  cut: false,
  ok: true,
  text: `It says ${reads?.at(-1)?.results[0]?.output ?? "nothing"}`,
  tokens: 1,
});
// What a query came back with.
const rowsOf = (answer: unknown): unknown[] =>
  typeof answer === "object" &&
  answer !== null &&
  "rows" in answer &&
  Array.isArray(answer.rows)
    ? answer.rows
    : [];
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

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "a routine's run with nothing new, on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let admin: PostgresAdministration;
    let routines: PostgresRoutines;
    let wiki: PostgresWiki;
    let server: ReturnType<typeof agentChat> | undefined;
    let made = 0;

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-routine-quiet-"));
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      pool = await startInstallation(alpha);
      admin = new PostgresAdministration(pool);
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

    // The message as this person's page opens with it.
    const opened = async (person: string, id = ""): Promise<Message | null> => {
      const { messages } = await openingFor(pool, { id: person });
      return messages.find((m) => m.id === id) ?? null;
    };

    // An agent that reads the wiki, every request the provider got, what each page heard, who was told that a reply of
    // theirs changed and after how much of that, and how a routine of that agent runs to its end.
    const setup = async (...steps: Step[]) => {
      const sent: ReplyRequest[] = [];
      const heard: ChatDelivery[] = [];
      const told: { after: number; conversation: string; person: string }[] =
        [];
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
      server = agentChat(pool, {
        changed: (person, conversation) => {
          told.push({ after: heard.length, conversation, person });
        },
        deliver: (out) => {
          heard.push(...out);
        },
        revocations: revocationsOf(alpha),
        service,
      });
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
          ...(id === undefined ? {} : { id }),
          agentId: agent.id,
          conversationId,
          enabled: true,
          name: "Calls",
          prompt: "Say which calls opened since the last time",
          schedule: { days: [1], time: "09:00" },
          scope,
        });
      // The last attempt at this request once it ended, and what the agent said there.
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
      const run = async (person: string, id: string) => {
        const start = await chat.runRoutine({ id: person }, id);
        const end = await settled(start);
        return { end, id: start?.id ?? "", start };
      };
      // A conversation of someone who joined with this agent, and a routine of theirs there.
      const personal = async () => {
        const person = await join("member");
        const { id } = await agents.openDm(person, agent.id);
        const routine = await save(person, id);
        return { dm: id, person, routine: routine.id };
      };
      const channel = async (...people: string[]): Promise<string> =>
        await new PostgresChannels(pool, chat).createChannel(
          { id: owner },
          { agentIds: [agent.id], name: `calls-${(made += 1)}`, people }
        );
      // Who heard that this message changed, and as what.
      const changed = (id: string): [string, Message][] =>
        heard.flatMap(({ event, to }): [string, Message][] =>
          event.type === "message_changed" && event.message.id === id
            ? [[to, event.message]]
            : []
        );
      return {
        agent,
        agents,
        changed,
        channel,
        chat,
        heard,
        personal,
        replies,
        run,
        save,
        sent,
        settled,
        told,
      };
    };

    it("ends without a message or a notice, and whoever reads the request sees that it ran, live and later", async () => {
      const d = await setup(quiet, say("Two calls opened"));
      const reader = await join("member");
      const outsider = await join("member");
      const channel = await d.channel(reader);
      const routine = await d.save(owner, channel, "channel");
      await routines.watch(reader, routine.id, true);

      const { end, id, start } = await d.run(owner, routine.id);
      expect(end).toMatchObject({ reason: null, status: "done", text: null });
      const { rows } = await pool.query<{ author_kind: string }>(
        "SELECT author_kind FROM messages WHERE conversation_id = $1",
        [channel]
      );
      expect(rows).toStrictEqual([{ author_kind: "routine" }]);
      const waiting = await pool.query(
        `SELECT message_id FROM unread WHERE message_id = $1
          UNION ALL SELECT message_id FROM message_notices WHERE message_id = $1`,
        [id]
      );
      expect(waiting.rows).toStrictEqual([]);
      expect(
        d.heard.filter(({ event }) => event.type === "inbox")
      ).toStrictEqual([]);

      // Live: each reader once, with the whole request and only that said of the run.
      expect(start?.noNews).toBeUndefined();
      const live = d.changed(id);
      expect(live.map(([to]) => to).toSorted()).toStrictEqual(
        [owner, reader].toSorted()
      );
      for (const [, message] of live) {
        expect(message).toStrictEqual({ ...start, noNews: true });
      }
      // And later: on opening, further back and in its thread.
      await expect(opened(owner, id)).resolves.toHaveProperty("noNews", true);
      await expect(opened(reader, id)).resolves.toStrictEqual({
        ...start,
        noNews: true,
      });
      await expect(opened(outsider, id)).resolves.toBeNull();
      const older = await d.chat.olderMessages(
        { id: reader },
        { before: Date.now() + 1000, conversationId: channel }
      );
      expect(older.messages).toMatchObject([{ id, noNews: true }]);
      await expect(
        d.chat.threadMessages({ id: reader }, { rootId: id })
      ).resolves.toMatchObject([{ id, noNews: true }]);

      // The next one finds something, and is an answer as any other.
      const next = await d.run(owner, routine.id);
      expect(next.end?.text).toBe("Two calls opened");
      expect(d.changed(next.id)).toStrictEqual([]);
      await expect(opened(reader, next.id)).resolves.not.toHaveProperty(
        "noNews"
      );
      await expect(opened(reader, id)).resolves.toHaveProperty("noNews", true);
      const news = await pool.query<{ person_id: string }>(
        "SELECT u.person_id FROM unread u JOIN messages m ON m.id = u.message_id WHERE m.thread_id = $1",
        [next.id]
      );
      expect(news.rows).toStrictEqual([{ person_id: reader }]);
    }, 60_000);

    it("tells whoever it ran for that it ended, once it did", async () => {
      const d = await setup(quiet);
      const reader = await join("member");
      const channel = await d.channel(reader);
      const routine = await d.save(owner, channel, "channel");
      const { id } = await d.run(owner, routine.id);
      expect(d.heard.at(-1)?.event).toMatchObject({
        message: { id, noNews: true },
        type: "message_changed",
      });
      expect(d.told.at(-1)).toStrictEqual({
        after: d.heard.length,
        conversation: channel,
        person: owner,
      });
    }, 60_000);

    it("says so when it could look nothing up, since whoever wrote it lost their access", async () => {
      const d = await setup(quiet, quiet, quiet);
      const writer = await join("admin");
      const channel = await d.channel(writer);
      const routine = await d.save(writer, channel, "channel");
      const before = await d.run(owner, routine.id);
      expect(before.end).toMatchObject({ status: "done", text: null });
      await admin.setBaseRole(owner, writer, "member");
      const { end, id } = await d.run(owner, routine.id);
      expect(end).toMatchObject({ reason: null, status: "done", text: QUIET });
      expect(d.changed(id)).toStrictEqual([]);
      await expect(opened(owner, id)).resolves.not.toHaveProperty("noNews");
      // Reviewed and saved by who may run it, it goes back to saying nothing.
      await d.save(owner, channel, "channel", routine.id);
      const after = await d.run(owner, routine.id);
      expect(after.end).toMatchObject({ status: "done", text: null });
      const review = "the routine needs a review";
      expect(
        d.sent.map(({ instructions, tools }) => [
          instructions.includes(review),
          (tools ?? []).length > 0,
        ])
      ).toStrictEqual([
        [false, true],
        [true, false],
        [false, true],
      ]);
    }, 60_000);

    it("marks only a routine's request, not a message its channel's lead had nothing to add to", async () => {
      const d = await setup(say("NOTHING_TO_ADD"));
      const reader = await join("member");
      const channel = await d.channel(reader);
      await new PostgresChannels(pool, d.chat).setChannelAnswers(
        { id: owner },
        { agentId: d.agent.id, answers: "lead", id: channel }
      );
      const start = await d.chat.sendMessage(
        { id: reader },
        { conversationId: channel, text: "Good morning" }
      );
      await expect(d.settled(start)).resolves.toMatchObject({
        reason: null,
        status: "done",
        text: null,
      });
      expect(start?.author.kind).toBe("person");
      await expect(opened(reader, start?.id)).resolves.toStrictEqual(start);
    }, 60_000);

    it("tells the run the phrase, and takes it in any of the languages, however it is written", async () => {
      const phrases = [
        QUIET,
        "Sem novidade.",
        "**sem novidades!**",
        "Yeni bir şey yok.",
        "“YENİ BİR ŞEY YOK”",
      ];
      const d = await setup(...phrases.map((text) => say(text)));
      const { person, routine } = await d.personal();
      for (const text of phrases) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one run after the other
        const { end, id } = await d.run(person, routine);
        expect([text, end?.status, end?.text]).toStrictEqual([
          text,
          "done",
          null,
        ]);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one run after the other
        await expect(opened(person, id)).resolves.toHaveProperty(
          "noNews",
          true
        );
      }
      expect(d.sent[0]?.instructions).toContain(`"${noNewsPhrase()}"`);
    }, 60_000);

    it("says anything more than the phrase, and what was cut at it", async () => {
      const more = "Nothing new on the calls, but one is a week old.";
      const d = await setup(say(more), say(QUIET, true));
      const { person, routine } = await d.personal();
      for (const text of [more, QUIET]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one run after the other
        const { end, id } = await d.run(person, routine);
        expect(end).toMatchObject({ status: "done", text });
        // oxlint-disable-next-line eslint/no-await-in-loop -- one run after the other
        await expect(opened(person, id)).resolves.not.toHaveProperty("noNews");
      }
    }, 60_000);

    it("still says that a run failed, ran out of time or came back empty", async () => {
      const d = await setup(
        failing("unavailable"),
        failing("timeout"),
        say("  ")
      );
      const { person, routine } = await d.personal();
      for (const reason of ["unavailable", "timeout", "empty"] as const) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one run after the other
        const { end, id } = await d.run(person, routine);
        expect(end).toMatchObject({
          reason,
          status: "failed",
          text: routineFailureNote(reason),
        });
        expect(d.changed(id)).toStrictEqual([]);
        // oxlint-disable-next-line eslint/no-await-in-loop -- one run after the other
        await expect(opened(person, id)).resolves.not.toHaveProperty("noNews");
      }
    }, 60_000);

    it("answers whoever tries again, continues or writes to the agent, even with the phrase", async () => {
      const d = await setup(
        failing("unavailable"),
        quiet,
        say("The first half", true),
        quiet,
        quiet
      );
      const { dm, person, routine } = await d.personal();
      const failed = await d.run(person, routine);
      expect(failed.end?.text).toBe(routineFailureNote("unavailable"));
      await d.replies.retry(person, failed.end?.id ?? "");
      await expect(d.settled(failed.start)).resolves.toMatchObject({
        status: "done",
        text: QUIET,
      });
      const half = await d.run(person, routine);
      await d.replies.continue(person, half.end?.id ?? "");
      await expect(d.settled(half.start)).resolves.toMatchObject({
        status: "done",
        text: QUIET,
      });
      const start = await d.chat.sendMessage(
        { id: person },
        {
          conversationId: dm,
          text: "Did any call open?",
        }
      );
      await expect(d.settled(start)).resolves.toMatchObject({
        status: "done",
        text: QUIET,
      });
      expect(
        d.sent.map(({ instructions }) => instructions.includes(noNewsPhrase()))
      ).toStrictEqual([true, false, true, false, false]);
      await expect(opened(person, failed.id)).resolves.not.toHaveProperty(
        "noNews"
      );
      await expect(opened(person, half.id)).resolves.not.toHaveProperty(
        "noNews"
      );
    }, 60_000);

    it("says not even that once the run may no longer answer", async () => {
      let leave = nothing;
      const d = await setup(
        during(async () => {
          await leave();
        }, quiet)
      );
      const reader = await join("member");
      const channel = await d.channel(reader);
      const routine = await d.save(owner, channel, "channel");
      leave = async () => {
        await new PostgresChannels(pool, d.chat).setChannelMembers(
          { id: owner },
          { agentIds: [], id: channel }
        );
      };
      const { end, id } = await d.run(owner, routine.id);
      expect(end).toMatchObject({
        reason: "revoked",
        status: "refused",
        text: null,
      });
      expect(d.changed(id)).toStrictEqual([]);
      await expect(opened(reader, id)).resolves.not.toHaveProperty("noNews");
    }, 60_000);

    it("says so when the page it asked for isn't there, unless it found the one it was after", async () => {
      const gone = openPage("Calls of last year");
      const d = await setup(gone, quiet, gone, open, quiet);
      const { person, routine } = await d.personal();
      for (const text of [QUIET, null]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one run after the other
        const { end } = await d.run(person, routine);
        expect(end).toMatchObject({ status: "done", text });
      }
    }, 60_000);

    it("brings no later answer to the page as if it were the run's", async () => {
      const d = await setup(quiet, say("Two calls wait"), say("Seven wait"));
      const { dm, person, routine } = await d.personal();
      const { id } = await d.run(person, routine);
      for (const text of ["How many calls wait?", "And now?"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one message after the other
        await d.settled(
          // oxlint-disable-next-line eslint/no-await-in-loop -- one message after the other
          await d.chat.sendMessage({ id: person }, { conversationId: dm, text })
        );
      }
      // A page with room for the newest message alone still shows that the run went by.
      const { messages } = await openingFor(pool, { id: person }, 1);
      expect(
        messages
          .filter((m) => m.conversationId === dm)
          .map((m) => [m.id === id ? "the run" : m.text, m.noNews])
      ).toStrictEqual([
        ["the run", true],
        ["Seven wait", undefined],
      ]);
    }, 60_000);

    it("reads a page edited meanwhile again before it says there is nothing new", async () => {
      const d = await setup(
        open,
        during(async () => {
          await edit(NEW);
        }, quiet),
        open,
        quote
      );
      const { person, routine } = await d.personal();
      const { end, id } = await d.run(person, routine);
      expect(end?.status).toBe("done");
      expect(end?.text).toContain(NEW);
      expect(d.changed(id)).toStrictEqual([]);
      await expect(opened(person, id)).resolves.not.toHaveProperty("noNews");
    }, 60_000);

    it("doesn't take an answer that left the conversation later for one with nothing new", async () => {
      const d = await setup(say("Two calls opened"));
      const { person, routine } = await d.personal();
      const { id } = await d.run(person, routine);
      await pool.query(
        "UPDATE messages SET text = '', deleted_at = $2 WHERE thread_id = $1",
        [id, Date.now()]
      );
      await expect(opened(person, id)).resolves.not.toHaveProperty("noNews");
    }, 60_000);

    it("counts in what the agent used and in the team's report as any other run", async () => {
      const d = await setup(quiet, quiet);
      const reader = await join("admin");
      const outsider = await join("admin");
      const channel = await d.channel(reader);
      const routine = await d.save(owner, channel, "channel");
      const { end, id } = await d.run(owner, routine.id);
      const { rows } = await pool.query<{ status: string; tokens: number }>(
        "SELECT status, tokens::int AS tokens FROM reply_receipts WHERE reply_id = $1",
        [end?.id]
      );
      expect(rows).toStrictEqual([{ status: "ok", tokens: 7 }]);
      // Whoever reads the request finds the run in the report, also when another person asked for it.
      const reports = new PostgresReports(pool);
      const query = { agentId: d.agent.id, days: 7 };
      const listed = {
        ask: id,
        id: end?.id,
        noWork: true,
        preview: noNewsPhrase(),
        routine: true,
        status: "done",
        tokens: 7,
      };
      for (const person of [owner, reader]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one reader after the other
        const page = await reports.executions(person, query);
        expect(page.rows).toMatchObject([listed]);
      }
      const page = await reports.executions(outsider, query);
      expect(page.rows).toStrictEqual([]);
      // One in someone's own conversation with the agent is theirs alone.
      const { person, routine: own } = await d.personal();
      await expect(d.run(person, own)).resolves.toMatchObject({
        end: { status: "done", text: null },
      });
      for (const admins of [owner, reader]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one reader after the other
        const seen = await reports.executions(admins, query);
        expect(seen.rows.map((r) => r.id)).toStrictEqual([end?.id]);
      }
    }, 60_000);

    it("leaves the mark out with the rest of a request from before the history a member reads", async () => {
      const d = await setup(quiet);
      const reader = await join("member");
      const channel = await d.channel(reader);
      const routine = await d.save(owner, channel, "channel");
      const { id } = await d.run(owner, routine.id);
      await expect(opened(reader, id)).resolves.toHaveProperty("noNews", true);

      await pool.query("UPDATE invites SET created_at = $1", [Date.now() + 1]);
      // The database already keeps it back: the page would leave the row out all the same.
      const asks = vi.spyOn(Client.prototype, "query");
      const { messages } = await openingFor(pool, { id: reader });
      const answers = await Promise.all(
        asks.mock.results.map(({ value }): unknown => value)
      );
      asks.mockRestore();
      const rows = answers.flatMap(rowsOf);
      expect(rows).toContainEqual(
        expect.objectContaining({
          conversation_id: channel,
          hidden: true,
          id: "",
          no_news: false,
          text: "",
        })
      );
      expect(rows).not.toContainEqual(
        expect.objectContaining({ hidden: true, no_news: true })
      );
      expect(messages.filter((m) => m.noNews)).toStrictEqual([]);
      await expect(opened(owner, id)).resolves.toHaveProperty("noNews", true);
    }, 60_000);
  }
);
