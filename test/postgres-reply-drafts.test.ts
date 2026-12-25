// The words of an answer while it is written (docs/postgres-agents.md, "An answer while it is written"), on a real
// queue and PostgreSQL. The service is local to each test, and says its words when the test does.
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

import type { ReplyOutcome, ReplyRequest } from "../src/core/ai/service";
import { agentChat } from "../src/core/postgres/agent-chat";
import { AgentMemories } from "../src/core/postgres/agent-memories";
import { PostgresChannels } from "../src/core/postgres/channels";
import type { ChatDelivery } from "../src/core/postgres/chat";
import { PostgresRoutines } from "../src/core/postgres/routines";
import { PostgresWiki } from "../src/core/postgres/wiki";
import type { AgentReplyView } from "../src/shared/agents";
import { L } from "../src/shared/lang";
import type { ToolCall } from "../src/shared/tool-approvals";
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

const { closed, general, member, owner } = FIXTURE;
const EVERY = 20;
// Long enough for words to have shown, had they been going to.
const quiet = async (): Promise<void> => {
  await new Promise((resolve) => {
    setTimeout(resolve, EVERY * 10);
  });
};

interface Call {
  answer: (outcome: ReplyOutcome) => void;
  request: ReplyRequest;
  signal: AbortSignal;
}

const says = (text: string): ReplyOutcome => ({ cut: false, ok: true, text });

// It stopped at its limit, with calls to these in it.
const cut = (text: string, ...dropped: string[]): ReplyOutcome => ({
  cut: true,
  dropped,
  ok: true,
  text,
});

const WIKI: ToolCall = {
  arguments: JSON.stringify({ query: "amethyst" }),
  name: "wiki_search",
};
const FILE: ToolCall = {
  arguments: JSON.stringify({
    format: "docx",
    message: "Here are the prices, and you get them every day",
    name: "Prices",
  }),
  name: "make_file",
};

// What the person reads of what wasn't made.
const notMade = (...keys: string[]): string =>
  keys.map((key) => L(`shared.toolApprovals.${key}`)).join(" ");

// Words, with a to-do that can't be taken.
const withTask = (text: string): ReplyOutcome => ({
  calls: [{ arguments: "{}", name: "create_task" }],
  cut: false,
  ok: true,
  text,
});

// A lookup, and a routine that goes alone, in one answer.
const LOOKS_AND_ROUTINE: ReplyOutcome = {
  calls: [WIKI, { arguments: "{}", name: "create_routine" }],
  continuation: { callIds: ["call_1", "call_2"], items: [] },
  cut: false,
  ok: true,
  text: "",
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "an answer while it is written on PostgreSQL",
  () => {
    let root = "";
    let alpha: ProofInstallation;
    let pool: Pool;
    let site: ReturnType<typeof agentChat>;
    let calls: Call[] = [];
    let told: string[] = [];
    let sent: ChatDelivery[] = [];

    beforeAll(async () => {
      root = mkdtempSync(path.join(tmpdir(), "pg-reply-drafts-"));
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
    }, 300_000);

    afterEach(async () => {
      await site?.replies.stop();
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

    const start = async (): Promise<void> => {
      calls = [];
      told = [];
      sent = [];
      site = agentChat(pool, {
        changed: (personId) => {
          told.push(personId);
        },
        deliver: (out) => {
          sent.push(...out);
        },
        limits: { draftMs: EVERY },
        revocations: revocationsOf(alpha),
        service: {
          model: "fake",
          reply: async (request, signal) =>
            await new Promise<ReplyOutcome>((resolve) => {
              signal.addEventListener("abort", () => {
                resolve({ ok: false, reason: "timeout" });
              });
              calls.push({ answer: resolve, request, signal });
            }),
        },
      });
      await site.replies.start();
    };
    const call = async (n = 1): Promise<Call> =>
      await vi.waitFor(() => {
        const at = calls[n - 1];
        if (at === undefined) {
          throw new Error("Not called yet");
        }
        return at;
      });
    // An answer that only calls tools, with ids no other round of the test has.
    const calling = (...asked: ToolCall[]): ReplyOutcome => ({
      calls: asked,
      continuation: {
        callIds: asked.map((_, at) => `call_${calls.length}_${at}`),
        items: [],
      },
      cut: false,
      ok: true,
      text: "",
    });
    const settle = async (): Promise<void> => {
      await site.replies.idle();
      await site.chat.idle();
    };
    const view = async (
      who: string,
      id: string
    ): Promise<AgentReplyView | undefined> => {
      const [latest] = await site.replies.replies(who, id);
      return latest;
    };
    const shows = async (
      who: string,
      id: string,
      draft: string
    ): Promise<void> => {
      await vi.waitFor(async () => {
        await expect(view(who, id)).resolves.toMatchObject({
          draft,
          status: "running",
        });
      });
    };
    // The words each person's pages heard, in order with the messages.
    const heard = (): string[] =>
      sent.flatMap(({ event, to }) => {
        if (event.type === "agent_draft") {
          return [`${to}: ${event.draft}`];
        }
        return event.type === "message" && event.message.author.kind === "agent"
          ? [`message: ${event.message.text}`]
          : [];
      });
    const said = async (id: string): Promise<string[]> => {
      const { rows } = await pool.query<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'agent' ORDER BY seq",
        [id]
      );
      return rows.map((r) => r.text);
    };
    const dmWith = async (handle: string): Promise<string> => {
      const agent = await site.agents.create(owner, {
        handle,
        name: handle,
        wiki: "read",
      });
      const dm = await site.agents.openDm(member, agent.id);
      return dm.id;
    };
    const send = async (
      conversationId: string,
      text = "Good morning",
      id: string = member
    ): Promise<void> => {
      await site.chat.sendMessage({ id }, { conversationId, text });
    };

    it("shows whoever asked the words so far, each time their page reads them, and then the answer once", async () => {
      await start();
      const dm = await dmWith("draft-dm");
      await send(dm);
      const first = await call();
      const before = told.length;
      first.request.wrote?.("Good");
      await shows(member, dm, "Good");
      // Reading again, as a page that reopened does, gives the same words and publishes nothing.
      await shows(member, dm, "Good");
      await expect(said(dm)).resolves.toStrictEqual([]);
      first.request.wrote?.("Good morning, all");
      await shows(member, dm, "Good morning, all");
      // The words alone, not everything they ever asked there again.
      expect(told).toHaveLength(before);
      first.answer(says("Good morning, all of you"));
      await settle();
      const ended = await view(member, dm);
      expect(ended).toMatchObject({ status: "done" });
      expect(ended).not.toHaveProperty("draft");
      await expect(said(dm)).resolves.toStrictEqual([
        "Good morning, all of you",
      ]);
      expect(new Set(heard())).toStrictEqual(
        new Set([
          `${member}: Good`,
          `${member}: Good morning, all`,
          "message: Good morning, all of you",
        ])
      );
      expect(heard().at(-1)).toBe("message: Good morning, all of you");
    }, 60_000);

    it("keeps the words from everyone else in a channel", async () => {
      await start();
      await site.agents.create(owner, { handle: "draft-room", name: "Room" });
      await send(general, "@draft-room hello");
      const first = await call();
      first.request.wrote?.("Only for one");
      await shows(member, general, "Only for one");
      expect(
        JSON.stringify([
          await site.replies.replies(owner, general),
          await site.chat.snapshot({ id: owner }),
        ])
      ).not.toContain("Only for one");
      expect(told).not.toContain(owner);
      expect(heard()).toStrictEqual([`${member}: Only for one`]);
      first.answer(says("For all"));
      await settle();
      await expect(said(general)).resolves.toContain("For all");
    }, 60_000);

    it("throws away what wasn't published when it is stopped", async () => {
      await start();
      const dm = await dmWith("draft-stopped");
      await send(dm);
      const first = await call();
      first.request.wrote?.("Half of");
      await shows(member, dm, "Half of");
      const running = await view(member, dm);
      await site.replies.cancel(member, running?.id ?? "");
      first.request.wrote?.("Half of it, late");
      await settle();
      await quiet();
      const ended = await view(member, dm);
      expect(ended).toMatchObject({ status: "cancelled" });
      expect(ended).not.toHaveProperty("draft");
      expect(first.signal.aborted).toBeTruthy();
      await expect(said(dm)).resolves.toStrictEqual([]);
      const { rows } = await pool.query(
        "SELECT 1 FROM agent_replies r WHERE r::text LIKE '%Half of%'"
      );
      expect(rows).toStrictEqual([]);
    }, 60_000);

    it("ends the call at once when whoever asked loses the conversation", async () => {
      await start();
      const agent = await site.agents.create(owner, {
        handle: "draft-lost",
        name: "Lost",
      });
      await site.chat.setChannelPeople(
        { id: owner },
        { id: closed, people: [owner, member] }
      );
      await send(closed, "@draft-lost hello");
      const first = await call();
      first.request.wrote?.("Room");
      await shows(member, closed, "Room");
      await site.chat.setChannelPeople(
        { id: owner },
        { id: closed, people: [owner] }
      );
      await expect(site.replies.replies(member, closed)).rejects.toMatchObject({
        code: "not-found",
      });
      first.request.wrote?.("Room secrets");
      // Nobody answers it: the server ends it when it finds out, far sooner than its time would.
      await vi.waitFor(() => {
        expect(first.signal.aborted).toBeTruthy();
      });
      await settle();
      const { rows } = await pool.query(
        "SELECT status, reason FROM agent_replies WHERE agent_id = $1",
        [agent.id]
      );
      expect(rows).toStrictEqual([{ reason: "revoked", status: "refused" }]);
      expect(heard()).toStrictEqual([`${member}: Room`]);
      await expect(said(closed)).resolves.toStrictEqual([]);
    }, 60_000);

    it("ends the call at once when a note it was built with goes, and not for another one", async () => {
      await start();
      const agent = await site.agents.create(owner, {
        handle: "draft-note",
        name: "Note",
      });
      const dm = await site.agents.openDm(member, agent.id);
      await send(dm.id, "Invoices leave on the 5th");
      const taught = await call();
      taught.answer(says("Noted"));
      await settle();
      const keep = async (id: string, text: string): Promise<void> => {
        await pool.query(
          `INSERT INTO agent_memories (id, agent_id, conversation_id, message_id, body, read_at, read_seq, kept_by, kept_at)
           SELECT $1, $2, m.conversation_id, m.id, $4, m.at, m.seq, $5, m.at
             FROM messages m WHERE m.conversation_id = $3 AND m.author_kind = 'person' ORDER BY m.seq DESC LIMIT 1`,
          [id, agent.id, dm.id, text, member]
        );
      };
      await keep("note-used", "Invoices leave on the 5th, says Bia");
      await send(dm.id, "When do they leave?");
      const asked = await call(2);
      expect(JSON.stringify(asked.request.input)).toContain("says Bia");
      asked.request.wrote?.("On");
      await shows(member, dm.id, "On");

      const memories = new AgentMemories(pool);
      // One that didn't go with it: its words go on.
      await keep("note-late", "Kept in the meantime");
      await memories.remove(member, "note-late");
      asked.request.wrote?.("On the");
      await shows(member, dm.id, "On the");

      await memories.remove(member, "note-used");
      // A page that reads it before anything else is written gets no words either.
      const reading = await view(member, dm.id);
      expect(reading).toMatchObject({ status: "running" });
      expect(reading).not.toHaveProperty("draft");
      asked.request.wrote?.("On the 5th");
      // Nobody answers it: the server ends it when it finds out.
      await vi.waitFor(() => {
        expect(asked.signal.aborted).toBeTruthy();
      });
      await settle();
      const ended = await view(member, dm.id);
      expect(ended).toMatchObject({ reason: "revoked", status: "refused" });
      expect(ended).not.toHaveProperty("draft");
      expect(heard()).toStrictEqual([
        "message: Noted",
        `${member}: On`,
        `${member}: On the`,
      ]);
      await expect(said(dm.id)).resolves.toStrictEqual(["Noted"]);
    }, 60_000);

    it("throws away what wasn't published when the server stops", async () => {
      await start();
      const dm = await dmWith("draft-restarted");
      await send(dm);
      const first = await call();
      first.request.wrote?.("Half of");
      await shows(member, dm, "Half of");
      await site.replies.stop();
      await start();
      await settle();
      const ended = await view(member, dm);
      expect(ended).toMatchObject({ reason: "interrupted", status: "failed" });
      expect(ended).not.toHaveProperty("draft");
      expect(JSON.stringify(await said(dm))).not.toContain("Half of");
    }, 60_000);

    it("takes the words back when it goes to look something up, and shows none after", async () => {
      await start();
      const dm = await dmWith("draft-reader");
      await send(dm, "Where do we meet?");
      const first = await call();
      first.request.wrote?.("Let me look");
      await shows(member, dm, "Let me look");
      first.answer({
        calls: [
          {
            arguments: JSON.stringify({ query: "amethyst" }),
            name: "wiki_search",
          },
        ],
        continuation: { callIds: ["call_1"], items: [] },
        cut: false,
        ok: true,
        text: "Let me look",
      });
      const second = await call(2);
      const looking = await view(member, dm);
      expect(looking).toMatchObject({
        status: "running",
        step: { kind: "wiki" },
      });
      expect(looking).not.toHaveProperty("draft");
      expect(heard()).toStrictEqual([`${member}: Let me look`, `${member}: `]);
      // What it says now came from the wiki, whose access is checked again before the answer goes out.
      expect(second.request.wrote).toBeUndefined();
      second.answer(says("In the usual room"));
      await settle();
      await expect(said(dm)).resolves.toStrictEqual(["In the usual room"]);
    }, 60_000);

    it("shows no words once two routines were turned back, since they may call them done", async () => {
      await start();
      const dm = await dmWith("draft-routine");
      const note = L("shared.toolApprovals.routineTogether");
      const routine = { arguments: "{}", name: "create_routine" };
      const turnedBack = async (n: number, end: ReplyOutcome) => {
        await send(dm, "Send me the prices on the 1st and on the 15th");
        const first = await call(n);
        first.answer({
          calls: [routine, routine],
          continuation: { callIds: ["call_1", "call_2"], items: [] },
          cut: false,
          ok: true,
          text: "",
        });
        const second = await call(n + 1);
        expect(second.request.wrote).toBeUndefined();
        second.answer(end);
        await settle();
      };
      await turnedBack(1, says("Done, twice a month"));
      await turnedBack(3, { ok: false, reason: "empty" });
      await expect(said(dm)).resolves.toStrictEqual([note, note]);
      expect(heard()).toStrictEqual([`message: ${note}`, `message: ${note}`]);
    }, 60_000);

    it("says next to what it looked up that the routine it called for with it wasn't made", async () => {
      await start();
      const dm = await dmWith("draft-both");
      const note = L("shared.toolApprovals.routineTogether");
      await send(dm, "Tell me every day where we meet");
      const first = await call();
      first.answer(LOOKS_AND_ROUTINE);
      const second = await call(2);
      second.answer(says("In the amethyst room. Done, every day at nine."));
      await settle();
      // One that was cut ends in its own words, where it may go on from.
      await send(dm, "And how to get there, every day");
      const third = await call(3);
      third.answer(LOOKS_AND_ROUTINE);
      const fourth = await call(4);
      fourth.answer({ cut: true, ok: true, text: "Up the stairs, then" });
      await settle();
      await expect(said(dm)).resolves.toStrictEqual([
        `In the amethyst room. Done, every day at nine.\n\n${note}`,
        `${note}\n\nUp the stairs, then`,
      ]);
      await expect(view(member, dm)).resolves.toMatchObject({
        status: "done",
        truncated: true,
      });
    }, 60_000);

    it("says that nothing was created when the answer was cut at a proposal, and keeps only what stands without it", async () => {
      await start();
      const dm = await dmWith("draft-cut");
      const note = `${L("shared.toolApprovals.noTask")} ${L("shared.toolApprovals.notMadeCut")}`;
      const kept = L("shared.toolApprovals.noMemory");
      await send(dm, "Note that I have to call the supplier");
      const first = await call();
      first.request.wrote?.("Done, it is on");
      await shows(member, dm, "Done, it is on");
      first.answer(cut("Done, it is on your list", "create_task"));
      await settle();
      await expect(view(member, dm)).resolves.not.toHaveProperty("truncated");
      // What it looked up stays, and so does the answer a memory goes with: both can go on.
      await send(dm, "Where do we meet? Note it");
      const second = await call(2);
      second.answer(
        calling({
          arguments: JSON.stringify({ query: "amethyst" }),
          name: "wiki_search",
        })
      );
      const third = await call(3);
      third.answer(cut("In the amethyst room, and", "create_task"));
      await settle();
      await expect(view(member, dm)).resolves.toMatchObject({
        truncated: true,
      });
      await send(dm, "Always write to me in Portuguese");
      const fourth = await call(4);
      fourth.answer(cut("From now on, all of it", "remember"));
      await settle();
      await expect(view(member, dm)).resolves.toMatchObject({
        truncated: true,
      });
      // Cut at a lookup, it is as any other.
      await send(dm, "And where is it?");
      const fifth = await call(5);
      fifth.answer(cut("Let me see", "wiki_search"));
      await settle();
      await expect(said(dm)).resolves.toStrictEqual([
        note,
        `${note}\n\nIn the amethyst room, and`,
        `${kept}\n\nFrom now on, all of it`,
        "Let me see",
      ]);
      expect(heard().slice(0, 3)).toStrictEqual([
        `${member}: Done, it is on`,
        `${member}: `,
        `message: ${note}`,
      ]);
    }, 60_000);

    it("still sends the file it was asked for, or the memory it proposes, with the routine that wasn't made", async () => {
      await start();
      const dm = await dmWith("draft-file");
      const note = L("shared.toolApprovals.routineTogether");
      const routine = { arguments: "{}", name: "create_routine" };
      const memory = {
        arguments: JSON.stringify({ text: "Prices go in Word" }),
        name: "remember",
      };
      await send(dm, "Make me a file with the prices, every day");
      const first = await call();
      first.answer(calling(FILE, routine));
      const second = await call(2);
      second.answer(calling(FILE));
      const third = await call(3);
      third.answer(says("# Prices"));
      await settle();
      await send(dm, "Keep that in mind, and send it every day");
      const fourth = await call(4);
      fourth.answer(calling(memory, routine));
      const fifth = await call(5);
      fifth.answer({
        calls: [memory],
        cut: false,
        ok: true,
        text: "Done, every day at nine",
      });
      await settle();
      await expect(said(dm)).resolves.toStrictEqual([
        `Here are the prices, and you get them every day\n\n${note}`,
        `Done, every day at nine\n\n${note}\n\n${L("shared.toolApprovals.memoryProposed")}`,
      ]);
      const made = sent.flatMap(({ event }) =>
        event.type === "message" && event.message.author.kind === "agent"
          ? (event.message.attachments ?? []).map(({ name }) => name)
          : []
      );
      expect(new Set(made)).toStrictEqual(new Set(["Prices.docx"]));
      await expect(view(member, dm)).resolves.toMatchObject({
        proposal: { state: "pending", tool: "remember" },
        status: "done",
      });
    }, 60_000);

    it.each([
      {
        call: { arguments: '{"to":"Caio"}', name: "send_email" },
        note: ["partNotDone", "notMadeHere"],
        what: "a tool that doesn't exist",
      },
      { call: FILE, note: ["noFile", "notMadeTogether"], what: "a file" },
    ])(
      "says next to what it looked up that $what it called for with it came to nothing",
      async ({ call: beside, note }) => {
        await start();
        const dm = await dmWith(`draft-${beside.name.replace("_", "-")}`);
        await send(dm, "Where do we meet? Send it to Caio");
        const first = await call();
        first.answer(calling(WIKI, beside));
        const second = await call(2);
        second.answer(says("In the amethyst room. Done, he has it."));
        await settle();
        await expect(said(dm)).resolves.toStrictEqual([
          `In the amethyst room. Done, he has it.\n\n${notMade(...note)}`,
        ]);
      },
      60_000
    );

    it("says next to the file that a tool that doesn't exist, called for before it, did its part of nothing", async () => {
      await start();
      const dm = await dmWith("draft-file-and-email");
      await send(dm, "Make me a file with the prices and send it to Caio");
      const first = await call();
      first.answer(calling(WIKI, { arguments: "{}", name: "send_email" }));
      const second = await call(2);
      second.answer(calling(FILE));
      const third = await call(3);
      third.answer(says("# Prices"));
      await settle();
      await expect(said(dm)).resolves.toStrictEqual([
        `Here are the prices, and you get them every day\n\n${notMade("partNotDone", "notMadeHere")}`,
      ]);
    }, 60_000);

    it("says that it can't do what a tool that doesn't exist would, once the file it came with is made", async () => {
      await start();
      const dm = await dmWith("draft-file-with-email");
      const email = { arguments: "{}", name: "send_email" };
      await send(dm, "Make me a file with the prices and send it to Caio");
      const first = await call();
      first.answer(calling(email, FILE));
      const second = await call(2);
      second.answer(calling(FILE));
      const third = await call(3);
      third.answer(says("# Prices"));
      await settle();
      // With nothing more to say, it had looked something up all the same.
      await send(dm, "Where do we meet? Send it to Caio");
      const fourth = await call(4);
      fourth.answer(calling(WIKI, email));
      const fifth = await call(5);
      fifth.answer({ ok: false, reason: "empty" });
      await settle();
      const note = notMade("partNotDone", "notMadeHere");
      await expect(said(dm)).resolves.toStrictEqual([
        `Here are the prices, and you get them every day\n\n${note}`,
        note,
      ]);
    }, 60_000);

    it("says that no file was made of two asked for at once, and not that they are done", async () => {
      await start();
      const dm = await dmWith("draft-two-files");
      await send(dm, "Make me a file with the prices and one with the dates");
      const first = await call();
      first.answer(calling(FILE, FILE));
      const second = await call(2);
      expect(second.request.wrote).toBeUndefined();
      second.answer(says("Done, here are both."));
      await settle();
      await expect(said(dm)).resolves.toStrictEqual([
        notMade("noFile", "notMadeTogether"),
      ]);
    }, 60_000);

    it("lets a channel's lead answer what it looked up, or stay quiet, whatever it called for", async () => {
      await start();
      const channels = new PostgresChannels(pool, site.chat);
      const agent = await site.agents.create(owner, {
        handle: "draft-lead-reader",
        name: "Lead reader",
        wiki: "read",
      });
      const room = await channels.createChannel(
        { id: owner },
        { agentIds: [agent.id], name: "draft-led-reader" }
      );
      await channels.setChannelAnswers(
        { id: owner },
        { agentId: agent.id, answers: "lead", id: room }
      );
      const routine = { arguments: "{}", name: "create_routine" };
      const looksUp = async (
        n: number,
        end: ReplyOutcome,
        begins: ReplyOutcome = LOOKS_AND_ROUTINE
      ) => {
        await send(room, "Where do we meet?", owner);
        const first = await call(n);
        first.answer(begins);
        const second = await call(n + 1);
        second.answer(end);
        await settle();
      };
      // What it says goes out as before, and now with the note: it may call the routine done.
      await looksUp(1, says("In the amethyst room"));
      await looksUp(3, says("NOTHING_TO_ADD"));
      // Calling for the routine once more, next to its answer, doesn't cost it the answer.
      await looksUp(5, {
        calls: [routine],
        cut: false,
        ok: true,
        text: "The amethyst one",
      });
      // With nothing looked up, all it says is that it made one: that goes to nobody.
      await send(room, "Remind us every day", owner);
      const alone = await call(7);
      alone.answer({
        calls: [routine],
        cut: false,
        ok: true,
        text: "Done, every day at nine",
      });
      await settle();
      // Nor does a to-do it was cut at, whatever it says of it.
      await send(room, "Someone has to call the supplier", owner);
      const half = await call(8);
      half.answer(cut("Done, it is on your list", "create_task"));
      await settle();
      // It stays quiet all the same when it says so.
      await send(room, "Thanks, everyone", owner);
      const silent = await call(9);
      silent.answer({
        calls: [{ arguments: "{}", name: "create_task" }],
        cut: false,
        ok: true,
        text: "NOTHING_TO_ADD",
      });
      await settle();
      // Nor does a file it was cut at, though it looked something up; cut with no such call, what it found does.
      await looksUp(10, cut("Done, here is the file", "make_file"));
      await looksUp(12, cut("In the amethyst room, and"));
      // A to-do it calls for once it looked something up, in the words that call it done.
      const claim = "Done, the to-do is on your list";
      await looksUp(14, withTask(claim), calling(WIKI));
      // The note never makes it speak: neither when it has nothing to add, nor when it says nothing.
      await looksUp(16, withTask("NOTHING_TO_ADD"), calling(WIKI));
      await looksUp(18, withTask(""), calling(WIKI));
      // Nor over two files, which were all it had to say.
      await looksUp(20, says("Done, here are both"), calling(FILE, FILE));
      // Nor over what it says while it still calls for more than one thing, and was told before that it can't.
      const both = [FILE, { arguments: "{}", name: "create_task" }];
      await send(room, "A file with where we meet, and a to-do", owner);
      const turned = await call(22);
      turned.answer(calling(...both));
      const looks = await call(23);
      looks.answer(calling(WIKI));
      const again = await call(24);
      again.answer({
        calls: both,
        continuation: { callIds: ["file_again", "task_again"], items: [] },
        cut: false,
        ok: true,
        text: "Done, both of them",
      });
      await settle();
      // Cut only at what it would remember: what it found still goes out, with the note of the routine.
      await looksUp(25, cut("The one upstairs", "remember"));
      const elsewhere = notMade("routineElsewhere");
      await expect(said(room)).resolves.toStrictEqual([
        `In the amethyst room\n\n${elsewhere}`,
        `The amethyst one\n\n${elsewhere}`,
        `${elsewhere}\n\nIn the amethyst room, and`,
        `${claim}\n\n${notMade("noTask", "notMadeTogether")}`,
        `${elsewhere}\n\nThe one upstairs`,
      ]);
      const { rows } = await pool.query(
        "SELECT status, reason FROM agent_replies WHERE agent_id = $1 ORDER BY finished_at",
        [agent.id]
      );
      expect(rows).toStrictEqual([
        { reason: null, status: "done" },
        { reason: null, status: "done" },
        { reason: null, status: "done" },
        { reason: "incomplete", status: "failed" },
        { reason: "incomplete", status: "failed" },
        { reason: null, status: "done" },
        { reason: "incomplete", status: "failed" },
        { reason: null, status: "done" },
        { reason: null, status: "done" },
        { reason: null, status: "done" },
        { reason: "incomplete", status: "failed" },
        { reason: "incomplete", status: "failed" },
        { reason: "incomplete", status: "failed" },
        { reason: null, status: "done" },
      ]);
    }, 90_000);

    it("sends the file of a channel's lead with the to-do that wasn't made", async () => {
      await start();
      const channels = new PostgresChannels(pool, site.chat);
      const agent = await site.agents.create(owner, {
        handle: "draft-lead-files",
        name: "Lead with files",
      });
      const room = await channels.createChannel(
        { id: owner },
        { agentIds: [agent.id], name: "draft-led-files" }
      );
      await channels.setChannelAnswers(
        { id: owner },
        { agentId: agent.id, answers: "lead", id: room }
      );
      await send(room, "A file with the prices, and a to-do to check", owner);
      const first = await call();
      first.answer(calling(FILE, { arguments: "{}", name: "create_task" }));
      const second = await call(2);
      second.answer(calling(FILE));
      const third = await call(3);
      third.answer(says("# Prices"));
      await settle();
      await expect(said(room)).resolves.toStrictEqual([
        `Here are the prices, and you get them every day\n\n${notMade("noTask", "notMadeTogether")}`,
      ]);
    }, 60_000);

    it("takes the words back before a note that comes in their place", async () => {
      await start();
      const dm = await dmWith("draft-failing");
      await send(dm);
      const first = await call();
      first.request.wrote?.("Half of");
      await shows(member, dm, "Half of");
      first.answer({ ok: false, reason: "unavailable" });
      await settle();
      const [note] = await said(dm);
      expect(heard()).toStrictEqual([
        `${member}: Half of`,
        `${member}: `,
        `message: ${note}`,
      ]);
    }, 60_000);

    it("shows no words of a channel's lead that may stay quiet, nor of a routine", async () => {
      await start();
      const channels = new PostgresChannels(pool, site.chat);
      const agent = await site.agents.create(owner, {
        handle: "draft-lead",
        name: "Lead",
      });
      const room = await channels.createChannel(
        { id: owner },
        { agentIds: [agent.id], name: "draft-led" }
      );
      await channels.setChannelAnswers(
        { id: owner },
        { agentId: agent.id, answers: "lead", id: room }
      );
      await send(room, "Who has the key?", owner);
      const lead = await call();
      expect(lead.request.wrote).toBeUndefined();
      lead.answer(says("It is at the desk"));
      await settle();

      const routine = await new PostgresRoutines(pool).save(owner, {
        agentId: agent.id,
        conversationId: room,
        enabled: true,
        name: "Digest",
        prompt: "Sum it up",
        schedule: { days: [1], time: "09:00" },
        scope: "channel",
      });
      await site.chat.runRoutine({ id: owner }, routine.id);
      const run = await call(2);
      expect(run.request.wrote).toBeUndefined();
      run.answer(says("Summed up"));
      await settle();
      await expect(said(room)).resolves.toStrictEqual([
        "It is at the desk",
        "Summed up",
      ]);
    }, 60_000);
  }
);
