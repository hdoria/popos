// A person's own message, edited and deleted on PostgreSQL
// (docs/postgres-message-edits.md), through signed-in pages: who may, what every
// page hears and in what order, what the search, the summaries, the counts and
// the agents still have of it, and what a failure halfway leaves. The AI service
// is the test's own: nothing reaches the network. Real PostgreSQL in Docker:
// only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one installation is shared: its steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { ChannelSummaries } from "../src/core/postgres/channel-summaries";
import { DmSummaries } from "../src/core/postgres/dm-summaries";
import { openAiService } from "../src/core/postgres/openai-responses";
import type { AgentService } from "../src/core/postgres/openai-responses";
import { PostgresSkills } from "../src/core/postgres/skills";
import { ThreadSummaries } from "../src/core/postgres/thread-summaries";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveMessageEdits } from "../src/server/postgres-message-edits";
import { L } from "../src/shared/lang";
import type { CoreEvent, Snapshot } from "../src/shared/rpc";
import type {
  Agent,
  Inbox,
  Message,
  MessageHit,
  Person,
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
const { general } = FIXTURE;
const owner: Person = {
  about: "",
  id: FIXTURE.owner,
  name: "Ana",
  role: "owner",
};
const member: Person = {
  about: "",
  id: FIXTURE.member,
  name: "Bia",
  role: "member",
};
const PEOPLE = new Map([owner, member].map((p) => [p.id, p]));

type Output = Record<string, unknown>;

interface Call {
  aborted: () => boolean;
  answer: (said: Output) => void;
  // What the service was sent, as text.
  sent: string;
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

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

const changes = (page: Page): Message[] =>
  page
    .events()
    .flatMap((e: CoreEvent) =>
      e.type === "message_changed" ? [e.message] : []
    );

const edit = async (page: Page, messageId: string, words: string) => {
  await page.call("editMessage", { messageId, text: words });
};

const remove = async (page: Page, messageId: string) => {
  await page.call("deleteMessage", { messageId });
};

const read = async (page: Page, id: string): Promise<Message[]> => {
  const snapshot = await page.call<Snapshot>("snapshot");
  return snapshot.messages.filter((m) => m.conversationId === id);
};

const found = async (page: Page, q: string): Promise<string[]> => {
  const hits = await page.call<MessageHit[]>("searchMessages", { q });
  return hits.map((h) => h.messageId);
};
const unread = async (page: Page, id: string): Promise<number> => {
  const { conversations } = await page.call<Snapshot>("snapshot");
  return conversations.find((c) => c.id === id)?.unread ?? -1;
};

// What waits for this person's yes or no, and how many questions wait for an answer.
const waiting = async (page: Page): Promise<string[]> => {
  const inbox = await page.call<Inbox>("inbox");
  return (inbox.toolProposals ?? []).map((p) => p.proposal.id);
};
const questions = async (page: Page): Promise<number> => {
  const inbox = await page.call<Inbox>("inbox");
  return inbox.questions.length;
};

const base64 = (words: string): string => Buffer.from(words).toString("base64");

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "editing and deleting one's own messages on PostgreSQL",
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

    // A server whose AI service the test answers by hand.
    const server = async () => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const calls: Call[] = [];
      const service = openAiService(
        { TUCANO_OPENAI_API_KEY: KEY },
        async (_url, { body, signal }) => {
          const gate = new EventTarget();
          let output: Output | undefined;
          calls.push({
            aborted: () => signal.aborted,
            answer: (said) => {
              output = said;
              gate.dispatchEvent(new Event("answered"));
            },
            sent: body,
          });
          await once(gate, "answered", { signal });
          return {
            json: async () =>
              await Promise.resolve({ output: [output], status: "completed" }),
            status: 200,
          };
        }
      );
      if (service === undefined) {
        throw new Error("No such model");
      }
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        agents: { limits: { running: 1, timeoutMs: 30_000 }, service },
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveChannels(pages, pool);
      serveMessageEdits(pages, pool);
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
      const base = `http://127.0.0.1:${port}`;
      const one = { http, list: [] as Page[], pages };
      running.push(one);
      return {
        calls,
        file: async (who: Person, id: string, name: string) => {
          const r = await fetch(`${base}/artifact/${id}/${name}`, {
            headers: { "x-person": who.id },
          });
          await r.text();
          return r.status;
        },
        page: async (who: Person): Promise<Page> => {
          const page = await openPage(base, { "x-person": who.id });
          one.list.push(page);
          return page;
        },
        pages,
        pool,
        settle: async (): Promise<void> => {
          await pages.replies.idle();
          await pages.chat.idle();
        },
      };
    };
    let s: Awaited<ReturnType<typeof server>>;
    let boss: Page;
    let other: Page;

    // A channel both are in: one of its own for each test.
    const room = async (): Promise<string> => {
      const id = await boss.call<string>("createChannel", {
        name: `room-${(serial += 1)}`,
        people: [owner.id, member.id],
      });
      return id;
    };
    const send = async (
      page: Page,
      conversationId: string,
      words: string,
      more: object = {}
    ): Promise<string> => {
      await page.call("sendMessage", { conversationId, text: words, ...more });
      const { rows } = await sql.query<{ id: string }>(
        "SELECT id FROM messages WHERE conversation_id = $1 AND author_kind = 'person' ORDER BY seq DESC LIMIT 1",
        [conversationId]
      );
      return rows[0]?.id ?? "";
    };
    const row = async (id: string) => {
      const { rows } = await sql.query<{
        deleted: boolean;
        edited: boolean;
        files: number;
        text: string;
      }>(
        `SELECT text, edited_at IS NOT NULL AS edited, deleted_at IS NOT NULL AS deleted,
                (SELECT count(*)::int FROM message_attachments f WHERE f.message_id = m.id) AS files
           FROM messages m WHERE id = $1`,
        [id]
      );
      return rows[0];
    };
    // An agent and the owner's own conversation with it.
    const desk = async (more: object = {}) => {
      const agent = await boss.call<Agent>("createAgent", {
        handle: `desk-${(serial += 1)}`,
        name: `Desk ${serial}`,
        ...more,
      });
      const dm = await boss.call<string>("openDm", { agentId: agent.id });
      return { agent, dm };
    };
    const replyTo = async (requestId: string) => {
      const { rows } = await sql.query<{
        id: string;
        reason: string | null;
        status: string;
      }>("SELECT id, status, reason FROM agent_replies WHERE request_id = $1", [
        requestId,
      ]);
      return rows[0];
    };
    const approval = async (proposal: string) => {
      const { rows } = await sql.query<{ status: string }>(
        "SELECT status FROM tool_approvals WHERE id = $1",
        [proposal]
      );
      return rows[0]?.status;
    };
    const rooms = async () => {
      const { rows } = await sql.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM conversations"
      );
      return rows[0]?.n;
    };
    const called = async (times: number): Promise<Call> => {
      await waitFor(`call ${times}`, () => s.calls.length >= times);
      const call = s.calls[times - 1];
      if (call === undefined) {
        throw new Error("No such call");
      }
      return call;
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-edits-")), "proof");
      mkdirSync(root);
      await prepareProof(root);
      const [first] = loadProof(root);
      if (first === undefined) {
        throw new Error("An installation is needed");
      }
      alpha = first;
      sql = new Pool(connection(alpha, "admin"));
      sql.on("error", () => {});
    }, 300_000);

    beforeEach(async () => {
      s = await server();
      boss = await s.page(owner);
      other = await s.page(member);
    }, 60_000);

    afterEach(async () => {
      for (const one of running.splice(0)) {
        for (const page of one.list) {
          page.close();
        }
        await one.pages.stop();
        one.http.closeAllConnections();
        one.http.close();
      }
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

    it("changes the words for everyone who reads them, and nothing else of the message", async () => {
      const id = await room();
      const message = await send(other, id, "The quarry opens on Monday", {
        files: [{ data: base64("map"), name: "map.txt" }],
      });
      const [before] = await read(other, id);
      await edit(other, message, "  The vineyard opens on Tuesday  ");
      for (const page of [boss, other]) {
        await waitFor("the news", () => changes(page).length === 1);
        const [now] = changes(page);
        expect(now?.editedAt).toBeGreaterThan(before?.at ?? Infinity);
        expect(now).toStrictEqual({
          ...before,
          editedAt: now?.editedAt,
          text: "The vineyard opens on Tuesday",
        });
        await expect(read(page, id)).resolves.toStrictEqual([now]);
        await expect(found(page, "vineyard")).resolves.toStrictEqual([message]);
        await expect(found(page, "quarry")).resolves.toStrictEqual([]);
      }
      expect(before?.attachments).toHaveLength(1);
      // It was not read yet, and still counts once.
      await expect(unread(boss, id)).resolves.toBe(1);

      // The same words change nothing, and nobody hears of it.
      await edit(other, message, "The vineyard opens on Tuesday");
      await edit(other, message, "Third");
      await waitFor("the third", () => changes(boss).at(-1)?.text === "Third");
      expect(changes(boss)).toHaveLength(2);
    }, 60_000);

    it("takes a deleted message's words and files away, and keeps its place and its thread", async () => {
      const id = await room();
      const message = await send(other, id, "The password of the safe", {
        files: [{ data: base64("four numbers"), name: "safe.txt" }],
      });
      const [before] = await read(boss, id);
      const file = before?.attachments?.[0]?.id ?? "";
      const reply = await send(boss, id, "Got it", { threadId: message });
      await expect(s.file(owner, file, "safe.txt")).resolves.toBe(200);
      await expect(unread(boss, id)).resolves.toBe(1);

      await remove(other, message);
      for (const page of [boss, other]) {
        await waitFor("the news", () => changes(page).length === 1);
        const [now] = changes(page);
        expect(now?.deletedAt).toBeGreaterThan(before?.at ?? Infinity);
        expect(now).toStrictEqual({
          at: before?.at,
          author: { id: member.id, kind: "person" },
          conversationId: id,
          deletedAt: now?.deletedAt,
          id: message,
          text: "",
        });
        await expect(read(page, id)).resolves.toMatchObject([
          now,
          { id: reply, text: "Got it", threadId: message },
        ]);
        await expect(
          page.call("threadMessages", { rootId: message })
        ).resolves.toMatchObject([now, { id: reply }]);
        await expect(found(page, "password")).resolves.toStrictEqual([]);
      }
      await expect(s.file(owner, file, "safe.txt")).resolves.toBe(404);
      await expect(s.file(member, file, "safe.txt")).resolves.toBe(404);
      await expect(unread(boss, id)).resolves.toBe(0);
      const counted = boss
        .events()
        .findLast((e) => e.type === "conversation" && e.conversation.id === id);
      expect(counted).toMatchObject({ conversation: { unread: 0 } });

      // Asked again, it is done already; its words don't come back.
      await expect(refusal(remove(other, message))).resolves.toBe("ok");
      await expect(refusal(edit(other, message, "Again"))).resolves.toBe(
        L("core.messageEdits.gone")
      );
      await expect(row(message)).resolves.toStrictEqual({
        deleted: true,
        edited: false,
        files: 0,
        text: "",
      });
      expect(changes(boss)).toHaveLength(1);
    }, 60_000);

    it("is only for whoever wrote it, reads it and, to edit, may write there", async () => {
      const id = await room();
      const message = await send(other, id, "Mine alone");
      const mine = await send(boss, id, "The owner's");
      const { rows: lines } = await sql.query<{ id: string }>(
        `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
         VALUES ('agent-line', $1, 'agent', 'agent-summary', 'An answer', 1), ('routine-line', $1, 'routine', $2, 'A prompt', 1),
                ('system-line', $1, 'system', NULL, 'A note', 1) RETURNING id`,
        [id, FIXTURE.routine]
      );
      const notYours = L("core.messageEdits.notYours");
      for (const [page, target] of [
        [boss, message],
        [other, mine],
        ...lines.map((l) => [boss, l.id] as const),
      ] as const) {
        await expect(refusal(edit(page, target, "Changed"))).resolves.toBe(
          notYours
        );
        await expect(refusal(remove(page, target))).resolves.toBe(notYours);
      }
      // One that is not there, and one where the person doesn't read, look the same.
      const gone = L("core.messageEdits.gone");
      for (const target of ["missing", "", FIXTURE.secret]) {
        await expect(refusal(edit(other, target, "Changed"))).resolves.toBe(
          gone
        );
        await expect(refusal(remove(other, target))).resolves.toBe(gone);
      }

      const { rows: may } = await sql.query<{ permissions: string[] }>(
        "SELECT permissions FROM member_permissions"
      );
      await sql.query(
        "UPDATE member_permissions SET permissions = array_remove(permissions, 'post')"
      );
      const refused = refusal(edit(other, message, "Muted"));
      await expect(refused).resolves.toBe(
        L("core.postgresChannels.youCantSendMessages")
      );
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        may[0]?.permissions,
      ]);

      // Out of the channel, their own words there are not theirs to reach.
      await boss.call("setChannelPeople", { id, people: [owner.id] });
      await expect(refusal(edit(other, message, "Late"))).resolves.toBe(gone);
      await expect(refusal(remove(other, message))).resolves.toBe(gone);
      await expect(row(message)).resolves.toMatchObject({
        edited: false,
        text: "Mine alone",
      });
      expect(changes(boss)).toStrictEqual([]);
      // Nor do they hear of what changes there.
      await edit(boss, mine, "Only for who is in");
      await waitFor("the owner's news", () => changes(boss).length === 1);
      const elsewhere = await send(other, general, "Something open");
      await edit(other, elsewhere, "Something else");
      await waitFor("the next news", () => changes(other).length === 1);
      expect(changes(other)[0]?.id).toBe(elsewhere);

      // Back in, they read it and may again.
      await boss.call("setChannelPeople", {
        id,
        people: [owner.id, member.id],
      });
      await expect(refusal(remove(other, message))).resolves.toBe("ok");
    }, 60_000);

    it("refuses words that are not there, too many or of the wrong kind, and keeps the picture of a message without any", async () => {
      const id = await room();
      const plain = await send(other, id, "Words");
      const pictured = await send(other, id, "A caption", {
        files: [{ data: base64("x"), name: "x.txt" }],
      });
      const empty = L("core.messageEdits.empty");
      await expect(refusal(edit(other, plain, " \n "))).resolves.toBe(empty);
      await expect(refusal(edit(other, plain, "a\0b"))).resolves.toBe(
        L("core.postgresTasks.invalid")
      );
      await expect(
        refusal(edit(other, plain, "x".repeat(1024 * 1024 + 1)))
      ).resolves.toMatch(/text/u);
      for (const params of [
        {},
        { messageId: plain },
        { messageId: 7, text: "x" },
        { messageId: plain, text: null },
      ]) {
        await expect(
          refusal(other.call("editMessage", params))
        ).resolves.not.toBe("ok");
      }
      await expect(refusal(other.call("deleteMessage", {}))).resolves.not.toBe(
        "ok"
      );
      await expect(row(plain)).resolves.toMatchObject({
        edited: false,
        text: "Words",
      });
      await edit(other, pictured, "");
      await expect(row(pictured)).resolves.toStrictEqual({
        deleted: false,
        edited: true,
        files: 1,
        text: "",
      });
    }, 60_000);

    it("only lets go of words in a channel set aside", async () => {
      const id = await room();
      const message = await send(other, id, "Before it closed");
      await sql.query(
        "UPDATE conversations SET archived = true WHERE id = $1",
        [id]
      );
      await expect(refusal(edit(other, message, "After"))).resolves.toBe(
        L("core.index.thisGroupIsSetAsideBring")
      );
      await expect(refusal(remove(other, message))).resolves.toBe("ok");
      await expect(row(message)).resolves.toMatchObject({ deleted: true });
    }, 60_000);

    it("leaves every page with the last change, when two come at once", async () => {
      const id = await room();
      const message = await send(other, id, "First");
      const phone = await s.page(member);
      const wanted = Array.from({ length: 6 }, (_, i) => `Version ${i}`);
      await Promise.all(
        wanted.map(async (words, i) => {
          await edit(i % 2 === 0 ? other : phone, message, words);
        })
      );
      const kept = await row(message);
      expect(wanted).toContain(kept?.text);
      for (const page of [boss, other, phone]) {
        await waitFor("every version", () => changes(page).length === 6);
        expect(changes(page).at(-1)?.text).toBe(kept?.text);
      }
      // An edit and a deletion: whichever goes first, it ends deleted.
      const both = await Promise.all([
        refusal(remove(other, message)),
        refusal(edit(phone, message, "Too late")),
      ]);
      expect(both[0]).toBe("ok");
      expect(["ok", L("core.messageEdits.gone")]).toContain(both[1]);
      await expect(row(message)).resolves.toMatchObject({
        deleted: true,
        text: "",
      });
      for (const page of [boss, other, phone]) {
        await waitFor(
          "the deletion",
          () => changes(page).at(-1)?.deletedAt !== undefined
        );
      }
    }, 60_000);

    it("writes nothing when the send it already had comes again", async () => {
      const id = await room();
      const again = { clientId: `again-${(serial += 1)}` };
      const message = await send(other, id, "Once", again);
      await edit(other, message, "Changed");
      await expect(send(other, id, "Once", again)).resolves.toBe(message);
      await expect(row(message)).resolves.toMatchObject({ text: "Changed" });
      await remove(other, message);
      await expect(send(other, id, "Once", again)).resolves.toBe(message);
      await expect(row(message)).resolves.toMatchObject({ deleted: true });
      await expect(read(boss, id)).resolves.toHaveLength(1);
    }, 60_000);

    it("changes nothing and tells no one when the database fails halfway, and works when asked again", async () => {
      const id = await room();
      const message = await send(other, id, "Whole", {
        files: [{ data: base64("x"), name: "x.txt" }],
      });
      await sql.query(
        `CREATE FUNCTION no_unread() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`
      );
      await sql.query(
        "CREATE TRIGGER no_unread BEFORE DELETE ON unread FOR EACH ROW EXECUTE FUNCTION no_unread()"
      );
      try {
        await expect(refusal(remove(other, message))).resolves.not.toBe("ok");
      } finally {
        await sql.query("DROP TRIGGER no_unread ON unread");
        await sql.query("DROP FUNCTION no_unread()");
      }
      await expect(row(message)).resolves.toStrictEqual({
        deleted: false,
        edited: false,
        files: 1,
        text: "Whole",
      });
      expect(changes(boss)).toStrictEqual([]);
      await expect(refusal(remove(other, message))).resolves.toBe("ok");
      await waitFor("the news", () => changes(boss).length === 1);
    }, 60_000);

    describe("summaries", () => {
      let asked: { answer: (words: string) => void }[] = [];
      const model: AgentService = {
        model: "fake",
        reply: async () =>
          await new Promise((resolve) => {
            asked.push({
              answer: (words) => {
                resolve({ cut: false, ok: true, text: words });
              },
            });
          }),
      };
      const summed = async <T>(made: Promise<T>, words: string): Promise<T> => {
        await waitFor("the summary's call", () => asked.length === 1);
        asked.shift()?.answer(words);
        return await made;
      };
      beforeEach(() => {
        asked = [];
      });

      it("drops the one an AI service made of the message, even touched up since, and keeps the others", async () => {
        const id = await room();
        const store = new ChannelSummaries(s.pool, model);
        const before = await send(boss, id, "Coffee is over");
        const first = await summed(
          store.generate(owner.id, id, null),
          "No coffee"
        );
        const touched = await store.edit(
          owner.id,
          id,
          "No more coffee",
          first.updatedAt
        );
        expect(touched.text).toBe("No more coffee");
        // One it doesn't cover changes nothing.
        const after = await send(boss, id, "Tea is over too");
        await edit(boss, after, "Tea is fine");
        await expect(store.read(owner.id, id)).resolves.toMatchObject({
          text: "No more coffee",
        });
        const news = () =>
          other
            .events()
            .filter(
              (e) =>
                e.type === "channel_summary_changed" && e.conversationId === id
            );
        expect(news()).toStrictEqual([]);
        await edit(boss, before, "Coffee is here");
        await expect(store.read(owner.id, id)).resolves.toMatchObject({
          text: "",
          updatedAt: null,
        });
        await waitFor("the summary's news", () => news().length === 1);

        // A new one is made from the words as they are now; deleting takes it too.
        await summed(store.generate(owner.id, id, null), "All fine");
        await remove(boss, before);
        await expect(store.read(owner.id, id)).resolves.toMatchObject({
          text: "",
        });
        // One written by hand from the start is a person's.
        await store.edit(owner.id, id, "By hand", null);
        await remove(boss, after);
        await expect(store.read(owner.id, id)).resolves.toMatchObject({
          text: "By hand",
        });
      }, 60_000);

      it("drops a thread's, whether its opening or a reply changed, and shows it gone on the opening", async () => {
        const id = await room();
        const store = new ThreadSummaries(s.pool, model);
        const opening = await send(boss, id, "Which hall?");
        const reply = await send(other, id, "The blue one", {
          threadId: opening,
        });
        const summary = async () => {
          const [message] = await read(boss, id);
          return message?.threadSummary?.text;
        };
        const goneAfter = async (change: () => Promise<void>) => {
          await send(boss, id, `Noted ${(serial += 1)}`, { threadId: opening });
          await summed(store.summarize(owner.id, opening), "A hall");
          await expect(summary()).resolves.toBe("A hall");
          const heard = changes(boss).length;
          await change();
          await expect(summary()).resolves.toBeUndefined();
          await waitFor("the opening's news", () =>
            changes(boss)
              .slice(heard)
              .some((m) => m.id === opening && m.threadSummary === undefined)
          );
        };
        await goneAfter(async () => {
          await edit(other, reply, "The red one");
        });
        await goneAfter(async () => {
          await edit(boss, opening, "Which room?");
        });
        await goneAfter(async () => {
          await remove(other, reply);
        });
      }, 60_000);

      it("doesn't keep one that was being made of words that changed meanwhile", async () => {
        const id = await room();
        const channels = new ChannelSummaries(s.pool, model);
        const threads = new ThreadSummaries(s.pool, model);
        const opening = await send(boss, id, "The old address");
        await send(boss, id, "A reply", { threadId: opening });
        const channel = refusal(channels.generate(owner.id, id, null));
        await waitFor("the call", () => asked.length === 1);
        const thread = refusal(threads.summarize(owner.id, opening));
        await waitFor("both calls", () => asked.length === 2);
        await edit(boss, opening, "The new address");
        for (const one of asked) {
          one.answer("At the old address");
        }
        await expect(channel).resolves.not.toBe("ok");
        await expect(thread).resolves.not.toBe("ok");
        await expect(channels.read(owner.id, id)).resolves.toMatchObject({
          text: "",
        });
        const [message] = await read(boss, id);
        expect(message?.threadSummary).toBeUndefined();
      }, 60_000);

      it("leaves a private conversation's as it is on an edit, and drops it with a message from before it", async () => {
        const { dm } = await desk();
        const early = await send(boss, dm, "About the lease");
        const call = await called(1);
        call.answer(text("Noted"));
        await s.settle();
        const summary = async () => {
          const { conversations } = await boss.call<Snapshot>("snapshot");
          return conversations.find((c) => c.id === dm)?.summary;
        };
        const summaries = new DmSummaries(s.pool, s.pages.chat);
        await summaries.save(owner.id, dm, "The lease ends in May");
        await expect(summary()).resolves.toBe("The lease ends in May");
        await edit(boss, early, "About the contract");
        await expect(summary()).resolves.toBe("The lease ends in May");
        const late = await send(boss, dm, "Something else");
        const second = await called(2);
        second.answer(text("Noted too"));
        await s.settle();
        await remove(boss, late);
        await expect(summary()).resolves.toBe("The lease ends in May");
        await remove(boss, early);
        await expect(summary()).resolves.toBeUndefined();
        const told = boss
          .events()
          .findLast(
            (e) => e.type === "conversation" && e.conversation.id === dm
          );
        expect(told).not.toHaveProperty("conversation.summary");
      }, 60_000);
    });

    describe("agents", () => {
      it("calls none for an edit, and answers with the words it had read", async () => {
        const { agent, dm } = await desk();
        const id = await room();
        await sql.query(
          "UPDATE conversations SET agent_ids = $2 WHERE id = $1",
          [id, [agent.id]]
        );
        const quiet = await send(boss, id, "Nobody in particular");
        await edit(boss, quiet, `@${agent.handle} are you there?`);
        await s.settle();
        await expect(replyTo(quiet)).resolves.toBeUndefined();

        const request = await send(boss, dm, "Translate the first draft");
        const call = await called(1);
        expect(call.sent).toContain("Translate the first draft");
        await edit(boss, request, "Translate the second draft");
        expect(call.aborted()).toBeFalsy();
        call.answer(text("Here it is"));
        await s.settle();
        await expect(replyTo(request)).resolves.toMatchObject({
          status: "done",
        });
        expect(s.calls).toHaveLength(1);

        // The next answer reads what the message says now.
        await send(boss, dm, "And the third");
        const next = await called(2);
        expect(next.sent).toContain("Translate the second draft");
        expect(next.sent).not.toContain("first draft");
        next.answer(text("That too"));
        await s.settle();
      }, 60_000);

      it("doesn't call one whose mention an edit took out while it waited", async () => {
        const { agent, dm } = await desk();
        const id = await room();
        await sql.query(
          "UPDATE conversations SET agent_ids = $2 WHERE id = $1",
          [id, [agent.id]]
        );
        await send(boss, dm, "Takes the only turn");
        const busy = await called(1);
        const queued = await send(boss, id, `@${agent.handle} look at this`);
        await expect(replyTo(queued)).resolves.toMatchObject({
          status: "pending",
        });
        await edit(boss, queued, "Look at this");
        busy.answer(text("Done"));
        await s.settle();
        await expect(replyTo(queued)).resolves.not.toMatchObject({
          status: "done",
        });
        expect(s.calls).toHaveLength(1);
      }, 60_000);

      it("cancels the answers to a deleted request, waiting or under way", async () => {
        const { dm } = await desk();
        const under = await send(boss, dm, "Under way");
        const call = await called(1);
        const queued = await send(boss, dm, "Waiting");
        await expect(replyTo(queued)).resolves.toMatchObject({
          status: "pending",
        });
        await remove(boss, queued);
        expect(call.aborted()).toBeFalsy();
        await remove(boss, under);
        await waitFor("the call's end", () => call.aborted());
        await s.settle();
        for (const id of [under, queued]) {
          await expect(replyTo(id)).resolves.toMatchObject({
            reason: null,
            status: "cancelled",
          });
        }
        await waitFor("the replies' news", () => {
          const last = boss
            .events()
            .findLast((e) => e.type === "agent_replies");
          return (
            last?.type === "agent_replies" &&
            last.replies.every((r) => r.status === "cancelled")
          );
        });
        expect(s.calls).toHaveLength(1);

        // What was answered stays, and the next answer reads neither.
        const kept = await send(boss, dm, "Still here");
        const next = await called(2);
        expect(next.sent).not.toMatch(/Under way|Waiting/u);
        next.answer(text("And so am I"));
        await s.settle();
        await remove(boss, kept);
        await expect(replyTo(kept)).resolves.toMatchObject({ status: "done" });
        const said = await read(boss, dm);
        expect(said.map((m) => m.text)).toStrictEqual([
          "",
          "",
          "",
          "And so am I",
        ]);
      }, 60_000);

      it("leaves a deleted message out of the rest of an answer that had read it", async () => {
        const skills = new PostgresSkills(s.pool);
        await skills.save(owner.id, {
          agents: [],
          body: "Be brief.",
          description: "How to write",
          name: `style-${(serial += 1)}`,
        });
        const { dm } = await desk();
        const secret = await send(boss, dm, "The code is 7741");
        const first = await called(1);
        first.answer(text("Noted"));
        await s.settle();
        const request = await send(boss, dm, "Write the notice");
        const round = await called(2);
        expect(round.sent).toContain("7741");
        await remove(boss, secret);
        expect(round.aborted()).toBeFalsy();
        round.answer(tool("list_skills", { query: "" }));
        const rest = await called(3);
        expect(rest.sent).toContain("Write the notice");
        expect(rest.sent).not.toContain("7741");
        rest.answer(text("Here is the notice"));
        await s.settle();
        await expect(replyTo(request)).resolves.toMatchObject({
          status: "done",
        });
      }, 60_000);

      it("lets a decision taken stand, and takes back what still waited for one", async () => {
        const { dm } = await desk();
        const proposed = async (name: string) => {
          const before = s.calls.length;
          const id = await send(boss, dm, `Make ${name}`);
          const call = await called(before + 1);
          call.answer(tool("create_channel", { name }));
          await s.settle();
          const all = await s.pages.replies.replies(owner.id, dm);
          const proposal = all.find((r) => r.requestId === id)?.proposal;
          if (proposal === undefined) {
            throw new Error("Nothing was proposed");
          }
          return { id, proposal: proposal.id };
        };
        const decided = await proposed(`decided-${(serial += 1)}`);
        await boss.call("decideApproval", {
          decision: "approved",
          id: decided.proposal,
        });
        const settled = await approval(decided.proposal);
        await edit(boss, decided.id, "Make another one");
        await remove(boss, decided.id);
        await expect(approval(decided.proposal)).resolves.toBe(settled);

        const open = await proposed(`open-${(serial += 1)}`);
        await edit(boss, open.id, "Make a different one");
        await expect(waiting(boss)).resolves.toContain(open.proposal);
        await remove(boss, open.id);
        await expect(waiting(boss)).resolves.not.toContain(open.proposal);
        const channels = await rooms();
        await refusal(
          boss.call("decideApproval", {
            decision: "approved",
            id: open.proposal,
          })
        );
        await expect(rooms()).resolves.toBe(channels);
        await expect(approval(open.proposal)).resolves.not.toBe("done");
      }, 60_000);

      it("closes the question an agent asked about a deleted request", async () => {
        const { dm } = await desk();
        const request = await send(boss, dm, "Make the report");
        const call = await called(1);
        call.answer(
          tool("ask_question", {
            choices: ["March", "April"],
            question: "Which month?",
          })
        );
        await s.settle();
        await expect(questions(boss)).resolves.toBe(1);
        await edit(boss, request, "Make the monthly report");
        await expect(questions(boss)).resolves.toBe(1);
        await remove(boss, request);
        await expect(questions(boss)).resolves.toBe(0);
      }, 60_000);
    });

    it("keeps a message deleted, and the ones before it, for a page that opens later", async () => {
      const id = await room();
      const message = await send(boss, id, "Written before");
      await edit(boss, message, "Written after");
      const second = await send(boss, id, "Gone soon");
      await remove(boss, second);
      const later = await s.page(member);
      const opened = await read(later, id);
      expect(opened).toMatchObject([{ text: "Written after" }, { text: "" }]);
      expect(opened[0]?.editedAt).toBeGreaterThan(0);
      expect(opened[1]?.deletedAt).toBeGreaterThan(0);
      const page = await later.call<{ messages: Message[] }>("olderMessages", {
        before: Date.now() + 1000,
        conversationId: id,
      });
      expect(page.messages.map((m) => m.text)).toStrictEqual([
        "Written after",
        "",
      ]);
      // The general channel was never touched.
      await expect(read(later, general)).resolves.not.toHaveLength(0);
    }, 60_000);

    // Last: an invite sets where the history starts, for the whole installation.
    it("keeps out of reach what was written before the history a member reads", async () => {
      const id = await room();
      const early = await send(other, id, "From before");
      const mine = await send(boss, id, "The owner's, from before");
      await new PostgresAdministration(s.pool).createInvite(owner.id, {
        role: "member",
      });
      const late = await send(other, id, "From after");
      await expect(refusal(edit(other, early, "Changed"))).resolves.toBe(
        L("core.messageEdits.gone")
      );
      await expect(refusal(remove(other, early))).resolves.toBe(
        L("core.messageEdits.gone")
      );
      // The owner reads it all, and is the only one to hear of it.
      await edit(boss, mine, "The owner's");
      await edit(other, late, "From after, too");
      await waitFor("the owner's news", () => changes(boss).length === 2);
      await waitFor("the member's news", () => changes(other).length === 1);
      expect(changes(other)[0]?.id).toBe(late);
    }, 60_000);
  }
);
