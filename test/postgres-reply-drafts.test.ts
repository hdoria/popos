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
