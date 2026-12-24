// Reactions to a message on PostgreSQL (docs/postgres-message-reactions.md),
// through signed-in pages: who may put one or take it back, what every page
// hears and reads, and that none of it is a message. The AI service is the
// test's own: nothing reaches the network. Real PostgreSQL in Docker: only with
// POSTGRES_PROOF=1.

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
import { openAiService } from "../src/core/postgres/openai-responses";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { serveMessageEdits } from "../src/server/postgres-message-edits";
import { serveMessageReactions } from "../src/server/postgres-message-reactions";
import { L } from "../src/shared/lang";
import { REACTIONS } from "../src/shared/reactions";
import type { MessageReaction } from "../src/shared/reactions";
import type { CoreEvent, Snapshot } from "../src/shared/rpc";
import type { Agent, Inbox, Message, Person } from "../src/shared/types";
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
const third: Person = {
  about: "",
  id: "person-caio",
  name: "Caio",
  role: "member",
};
// Whoever leaves in the test of that, and does nothing else.
const passing: Person = {
  about: "",
  id: "person-davi",
  name: "Davi",
  role: "member",
};
const PEOPLE = new Map([owner, member, third, passing].map((p) => [p.id, p]));

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

const react = async (
  page: Page,
  messageId: string,
  emoji: string,
  on = true
) => {
  await page.call("react", { emoji, messageId, on });
};

// The reactions each piece of news left on this message, in the order it came.
const heard = (page: Page, messageId: string): MessageReaction[][] =>
  page
    .events()
    .flatMap((e: CoreEvent) =>
      e.type === "message_reactions" && e.messageId === messageId
        ? [e.reactions]
        : []
    );

// The message as each change to it left it.
const left = (page: Page): Message[] =>
  page
    .events()
    .flatMap((e: CoreEvent) =>
      e.type === "message_changed" ? [e.message] : []
    );

const read = async (page: Page, id: string): Promise<Message[]> => {
  const snapshot = await page.call<Snapshot>("snapshot");
  return snapshot.messages.filter((m) => m.conversationId === id);
};

const showing = async (
  page: Page,
  id: string,
  messageId: string
): Promise<MessageReaction[] | undefined> => {
  const messages = await read(page, id);
  return messages.find((m) => m.id === messageId)?.reactions;
};

const unread = async (page: Page, id: string): Promise<number> => {
  const { conversations } = await page.call<Snapshot>("snapshot");
  return conversations.find((c) => c.id === id)?.unread ?? -1;
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "reacting to messages on PostgreSQL",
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

    // A server whose AI service says the same thing every time, and keeps what it was sent.
    const server = async () => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const sent: string[] = [];
      const service = openAiService(
        { TUCANO_OPENAI_API_KEY: KEY },
        async (_url, { body }) => {
          sent.push(body);
          return await Promise.resolve({
            json: async () =>
              await Promise.resolve({
                output: [
                  {
                    content: [{ text: "On it", type: "output_text" }],
                    type: "message",
                  },
                ],
                status: "completed",
              }),
            status: 200,
          });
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
      serveMessageReactions(pages, pool);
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
        // `late`: its opening not asked for yet.
        page: async (who: Person, late = false): Promise<Page> => {
          const page = await openPage(base, { "x-person": who.id }, late);
          one.list.push(page);
          return page;
        },
        pages,
        pool,
        sent,
        settle: async (): Promise<void> => {
          await pages.replies.idle();
          await pages.chat.idle();
        },
      };
    };
    let s: Awaited<ReturnType<typeof server>>;
    let boss: Page;
    let other: Page;

    // A channel these people are in: one of its own for each test.
    const room = async (people = [owner.id, member.id]): Promise<string> => {
      const id = await boss.call<string>("createChannel", {
        name: `room-${(serial += 1)}`,
        people,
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
    const stored = async (messageId: string): Promise<string[]> => {
      const { rows } = await sql.query<{ kept: string }>(
        "SELECT emoji || ' ' || person_id AS kept FROM message_reactions WHERE message_id = $1 ORDER BY at, person_id, emoji",
        [messageId]
      );
      return rows.map((r) => r.kept);
    };

    beforeAll(async () => {
      root = path.join(
        mkdtempSync(path.join(tmpdir(), "pg-reactions-")),
        "proof"
      );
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
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, 'member', 1), ($3, $4, 'member', 1)",
        [third.id, third.name, passing.id, passing.name]
      );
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

    it("puts one and takes it back, and everyone who reads the message sees who did", async () => {
      const id = await room();
      const message = await send(boss, id, "The harvest starts on Monday");
      await expect(showing(other, id, message)).resolves.toBeUndefined();

      await react(other, message, "👍");
      await react(boss, message, "👍");
      await react(boss, message, "👀");
      const all = [
        { emoji: "👍", people: [member.id, owner.id] },
        { emoji: "👀", people: [owner.id] },
      ];
      const steps = [
        [{ emoji: "👍", people: [member.id] }],
        [{ emoji: "👍", people: [member.id, owner.id] }],
        all,
      ];
      for (const page of [boss, other]) {
        await waitFor("the news", () => heard(page, message).length === 3);
        expect(heard(page, message)).toStrictEqual(steps);
        await expect(showing(page, id, message)).resolves.toStrictEqual(all);
      }

      // Asked again, it is there already, and nobody hears of it. Nor of one taken back twice.
      await react(other, message, "👍");
      await react(other, message, "👍", false);
      await react(other, message, "👍", false);
      await react(boss, message, "👀", false);
      await react(boss, message, "👍", false);
      for (const page of [boss, other]) {
        await waitFor("the end", () => heard(page, message).length === 6);
        expect(heard(page, message).slice(3)).toStrictEqual([
          [
            { emoji: "👍", people: [owner.id] },
            { emoji: "👀", people: [owner.id] },
          ],
          [{ emoji: "👍", people: [owner.id] }],
          [],
        ]);
        await expect(showing(page, id, message)).resolves.toBeUndefined();
      }
      await expect(stored(message)).resolves.toStrictEqual([]);
    }, 60_000);

    it("comes with the message wherever it is read, in the list's own order", async () => {
      const id = await room();
      const opening = await send(boss, id, "Shall we plant?");
      const reply = await send(other, id, "Yes", { threadId: opening });
      for (const emoji of REACTIONS.toReversed()) {
        await react(boss, opening, emoji);
      }
      await react(boss, reply, "🎉");
      // The first to put it goes first.
      await react(other, opening, "🙏");
      const whole = REACTIONS.map((emoji) => ({
        emoji,
        people: emoji === "🙏" ? [owner.id, member.id] : [owner.id],
      }));
      const party = [{ emoji: "🎉", people: [owner.id] }];

      const later = await s.page(member);
      await expect(showing(later, id, opening)).resolves.toStrictEqual(whole);
      const { messages } = await later.call<{ messages: Message[] }>(
        "olderMessages",
        { before: Date.now() + 1000, conversationId: id }
      );
      expect(messages.find((m) => m.id === opening)?.reactions).toStrictEqual(
        whole
      );
      const thread = await later.call<Message[]>("threadMessages", {
        rootId: opening,
      });
      expect(thread.map((m) => m.reactions)).toStrictEqual([whole, party]);
    }, 60_000);

    it("brings them back with a send that comes again", async () => {
      const id = await room();
      const note = {
        clientId: `again-${(serial += 1)}`,
        conversationId: id,
        text: "Once",
      };
      const first = await s.pages.chat.sendMessage(member, note, Date.now());
      const message = first?.id ?? "";
      await react(boss, message, "🙏");
      await expect(
        s.pages.chat.sendMessage(member, note, Date.now())
      ).resolves.toStrictEqual({
        ...first,
        reactions: [{ emoji: "🙏", people: [owner.id] }],
      });
      await expect(read(other, id)).resolves.toHaveLength(1);
    }, 60_000);

    it("looks the same as a message that isn't there, for whoever doesn't read it", async () => {
      const id = await room();
      const message = await send(boss, id, "Between us");
      await react(other, message, "👍");
      const closed = await room([owner.id]);
      const secret = await send(boss, closed, "Only mine");
      const gone = L("core.messageReactions.gone");
      const outside = await s.page(third);
      for (const [page, target] of [
        [outside, message],
        [other, secret],
        [other, FIXTURE.secret],
        [other, "missing"],
        [other, ""],
      ] as const) {
        for (const put of [true, false]) {
          await expect(refusal(react(page, target, "👍", put))).resolves.toBe(
            gone
          );
        }
      }
      // Nor do they hear of any there.
      await react(boss, secret, "✅");
      await waitFor("the owner's news", () => heard(boss, secret).length === 1);
      const open = await send(outside, FIXTURE.general, "Open");
      await react(outside, open, "✅");
      await waitFor("the open news", () => heard(other, open).length === 1);
      expect(heard(other, secret)).toStrictEqual([]);
      expect(heard(outside, message)).toStrictEqual([]);

      // Out of the channel, theirs there is out of their reach, and stays.
      await boss.call("setChannelPeople", { id, people: [owner.id] });
      await expect(refusal(react(other, message, "👍", false))).resolves.toBe(
        gone
      );
      await expect(stored(message)).resolves.toStrictEqual([`👍 ${member.id}`]);
    }, 60_000);

    it("tells a page still opening nothing of a channel its person left meanwhile", async () => {
      const id = await room();
      const message = await send(boss, id, "Between us");
      const open = await send(boss, FIXTURE.general, "For everyone");
      const opening = await s.page(member, true);
      await react(boss, message, "👀");
      await react(boss, open, "👀");
      await waitFor("the news", () => heard(other, open).length === 1);
      expect(heard(other, message)).toHaveLength(1);

      await boss.call("setChannelPeople", { id, people: [owner.id] });
      await opening.call("snapshot");
      await waitFor("what waited", () => heard(opening, open).length === 1);
      expect(heard(opening, message)).toStrictEqual([]);
    }, 60_000);

    it("takes only one of the list, whole, and refuses what is no reaction at all", async () => {
      const id = await room();
      const message = await send(boss, id, "Words");
      const unknown = L("core.messageReactions.unknown");
      for (const emoji of ["🦜", "", "ok", "👍👍", "<b>"]) {
        await expect(refusal(react(other, message, emoji))).resolves.toBe(
          unknown
        );
      }
      await expect(
        refusal(react(other, message, "👍".repeat(100)))
      ).resolves.not.toBe("ok");
      for (const params of [
        {},
        { emoji: "👍", messageId: message },
        { emoji: 1, messageId: message, on: true },
        { emoji: "👍", messageId: message, on: "yes" },
        { emoji: "👍", messageId: null, on: true },
      ]) {
        await expect(refusal(other.call("react", params))).resolves.not.toBe(
          "ok"
        );
      }
      await expect(stored(message)).resolves.toStrictEqual([]);

      // One that left the list since comes last, and may still be taken back.
      await sql.query(
        "INSERT INTO message_reactions (message_id, person_id, emoji, at) VALUES ($1, $2, '🦜', 1)",
        [message, member.id]
      );
      await react(boss, message, "🙏");
      await expect(showing(boss, id, message)).resolves.toStrictEqual([
        { emoji: "🙏", people: [owner.id] },
        { emoji: "🦜", people: [member.id] },
      ]);
      await react(other, message, "🦜", false);
      await expect(showing(boss, id, message)).resolves.toStrictEqual([
        { emoji: "🙏", people: [owner.id] },
      ]);
    }, 60_000);

    it("has none in a private conversation with an agent, nor on what nobody said", async () => {
      const id = await room();
      await sql.query(
        `INSERT INTO messages (id, conversation_id, author_kind, author_id, text, at)
         VALUES ('line-system', $1, 'system', NULL, 'A note', $2), ('line-routine', $1, 'routine', 'every-monday', 'An order', $2),
                ('line-agent', $1, 'agent', 'agent-summary', 'An answer', $2)`,
        [id, Date.now()]
      );
      const agent = await boss.call<Agent>("createAgent", {
        handle: `desk-${(serial += 1)}`,
        name: "Desk",
      });
      const dm = await boss.call<string>("openDm", { agentId: agent.id });
      const mine = await send(boss, dm, "Only for the agent");
      await s.settle();
      for (const target of ["line-system", "line-routine", mine]) {
        await expect(refusal(react(boss, target, "👍"))).resolves.toBe(
          L("core.messageReactions.notHere")
        );
      }
      // An agent's answer in a channel is for everyone there.
      await react(other, "line-agent", "🎉");
      await expect(showing(boss, id, "line-agent")).resolves.toStrictEqual([
        { emoji: "🎉", people: [member.id] },
      ]);
    }, 60_000);

    it("puts nothing without leave to write, or in a channel set aside, and still takes back", async () => {
      const id = await room();
      const message = await send(boss, id, "Before");
      await react(other, message, "👍");
      await react(other, message, "👀");

      const { rows: may } = await sql.query<{ permissions: string[] }>(
        "SELECT permissions FROM member_permissions"
      );
      await sql.query(
        "UPDATE member_permissions SET permissions = array_remove(permissions, 'post')"
      );
      const refused = await refusal(react(other, message, "✅"));
      await react(other, message, "👍", false);
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        may[0]?.permissions,
      ]);
      expect(refused).toBe(L("core.postgresChannels.youCantSendMessages"));
      await expect(stored(message)).resolves.toStrictEqual([`👀 ${member.id}`]);

      await sql.query(
        "UPDATE conversations SET archived = true WHERE id = $1",
        [id]
      );
      await expect(refusal(react(other, message, "✅"))).resolves.toBe(
        L("core.index.thisGroupIsSetAsideBring")
      );
      await react(other, message, "👀", false);
      await expect(stored(message)).resolves.toStrictEqual([]);
    }, 60_000);

    it("leaves nothing unread, calls no agent, and no agent reads it", async () => {
      const handle = `field-${(serial += 1)}`;
      const agent = await boss.call<Agent>("createAgent", {
        handle,
        name: "Field",
      });
      const id = await room();
      await boss.call("setChannelMembers", {
        agentIds: [agent.id],
        id,
      });
      const asked = await send(boss, id, `@${handle} what now?`);
      await s.settle();
      expect(s.sent).toHaveLength(1);
      const before = await unread(other, id);
      const inbox = await other.call<Inbox>("inbox");

      await react(boss, asked, "👀");
      await react(boss, asked, "✅");
      await waitFor("the news", () => heard(other, asked).length === 2);
      await s.settle();
      expect(s.sent).toHaveLength(1);
      await expect(unread(other, id)).resolves.toBe(before);
      await expect(other.call<Inbox>("inbox")).resolves.toStrictEqual(inbox);
      const written = await read(other, id);
      expect(written.map((m) => m.text)).toStrictEqual([
        `@${handle} what now?`,
        "On it",
      ]);

      // The next answer reads the conversation, and nothing of them.
      await send(boss, id, `@${handle} and now?`);
      await s.settle();
      expect(s.sent).toHaveLength(2);
      expect(s.sent[1]).toContain("what now?");
      expect(s.sent[1]).not.toMatch(/👀|✅|eaction/u);
    }, 60_000);

    it("leaves every page with all of them, when many come at once", async () => {
      const id = await room();
      const message = await send(boss, id, "All at once");
      const phone = await s.page(member);
      await Promise.all(
        REACTIONS.flatMap((emoji) =>
          [boss, other, phone].map(async (page) => {
            await react(page, message, emoji);
          })
        )
      );
      await expect(stored(message)).resolves.toHaveLength(REACTIONS.length * 2);
      const kept = await showing(boss, id, message);
      expect(kept?.map((r) => r.people.length)).toStrictEqual(
        REACTIONS.map(() => 2)
      );
      for (const page of [boss, other, phone]) {
        // The two pages of one person asked for the same: once each is told.
        await waitFor(
          "every one",
          () => heard(page, message).length === REACTIONS.length * 2
        );
        expect(heard(page, message).at(-1)).toStrictEqual(kept);
      }

      // One put and taken back at the same moment ends as whichever came last, on every page alike.
      await Promise.all([
        react(other, message, "👍", false),
        react(phone, message, "👍"),
      ]);
      const end = await showing(boss, id, message);
      for (const page of [boss, other, phone]) {
        await waitFor(
          "the end",
          () =>
            JSON.stringify(heard(page, message).at(-1)) === JSON.stringify(end)
        );
      }
      expect(end?.length).toBe(REACTIONS.length);
    }, 60_000);

    it("changes nothing and tells no one when the database fails, and works when asked again", async () => {
      const id = await room();
      const message = await send(boss, id, "Whole");
      await sql.query(
        `CREATE FUNCTION no_reactions() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'disk full'; END $$`
      );
      await sql.query(
        "CREATE TRIGGER no_reactions AFTER INSERT ON message_reactions FOR EACH ROW EXECUTE FUNCTION no_reactions()"
      );
      const failed = await refusal(react(other, message, "👍"));
      await sql.query("DROP TRIGGER no_reactions ON message_reactions");
      await sql.query("DROP FUNCTION no_reactions()");
      expect(failed).not.toBe("ok");
      // What the database said stays in it.
      expect(failed).not.toContain("disk full");
      await expect(stored(message)).resolves.toStrictEqual([]);
      await react(other, message, "👍");
      await waitFor("the news", () => heard(boss, message).length > 0);
      expect(heard(boss, message)).toStrictEqual([
        [{ emoji: "👍", people: [member.id] }],
      ]);
    }, 60_000);

    it("goes with the message", async () => {
      const id = await room();
      const message = await send(boss, id, "Soon gone");
      await react(other, message, "👍");
      await sql.query("DELETE FROM conversations WHERE id = $1", [id]);
      await expect(stored(message)).resolves.toStrictEqual([]);
    }, 60_000);

    it("stays on a message its author edits, and goes with one they delete, which takes no more", async () => {
      const id = await room();
      const message = await send(boss, id, "Plant on Monday");
      await react(other, message, "👍");
      const thumb = [{ emoji: "👍", people: [member.id] }];

      await boss.call("editMessage", {
        messageId: message,
        text: "Plant on Tuesday",
      });
      for (const page of [boss, other]) {
        await waitFor("the edit", () => left(page).length === 1);
        expect(left(page)[0]?.reactions).toStrictEqual(thumb);
        await expect(showing(page, id, message)).resolves.toStrictEqual(thumb);
      }

      // Someone else's reaction doesn't hold the message there.
      await boss.call("deleteMessage", { messageId: message });
      await expect(stored(message)).resolves.toStrictEqual([]);
      for (const page of [boss, other]) {
        await waitFor("the deletion", () => left(page).length === 2);
        expect(left(page)[1]?.deletedAt).toBeDefined();
        expect(left(page)[1]).not.toHaveProperty("reactions");
        await expect(showing(page, id, message)).resolves.toBeUndefined();
      }
      await expect(refusal(react(other, message, "👍"))).resolves.toBe(
        L("core.messageReactions.gone")
      );
      await expect(stored(message)).resolves.toStrictEqual([]);
    }, 60_000);

    it("leaves none behind when it comes at the same time as the deletion", async () => {
      const id = await room();
      for (let turn = 0; turn < 5; turn += 1) {
        const message = await send(boss, id, `Turn ${turn}`);
        const [, put] = await Promise.all([
          boss.call("deleteMessage", { messageId: message }),
          refusal(react(other, message, "👍")),
        ]);
        expect(["ok", L("core.messageReactions.gone")]).toContain(put);
        await expect(stored(message)).resolves.toStrictEqual([]);
        await expect(showing(other, id, message)).resolves.toBeUndefined();
      }
    }, 60_000);

    it("keeps those of who left, by name even when that is all they did there", async () => {
      const id = await room([owner.id, passing.id]);
      const message = await send(boss, id, "Before they left");
      const leaving = await s.page(passing);
      await react(leaving, message, "🎉");
      await new PostgresAdministration(s.pool).removePerson(
        owner.id,
        passing.id,
        Date.now()
      );
      const later = await s.page(owner);
      await expect(showing(later, id, message)).resolves.toStrictEqual([
        { emoji: "🎉", people: [passing.id] },
      ]);
      const mine = await later.call<Snapshot>("snapshot");
      expect(mine.former).toContainEqual({
        id: passing.id,
        name: passing.name,
      });
      // Whoever reads nothing of theirs is told of no one.
      const theirs = await other.call<Snapshot>("snapshot");
      expect((theirs.former ?? []).map((p) => p.id)).not.toContain(passing.id);
    }, 60_000);

    // Last: an invite sets where the history starts, for the whole installation.
    it("keeps out of reach what was written before the history a member reads", async () => {
      const id = await room();
      const early = await send(boss, id, "From before");
      await react(other, early, "👍");
      await waitFor("the news", () => heard(other, early).length === 1);
      await new PostgresAdministration(s.pool).createInvite(owner.id, {
        role: "member",
      });
      const late = await send(boss, id, "From after");
      for (const put of [true, false]) {
        await expect(refusal(react(other, early, "👍", put))).resolves.toBe(
          L("core.messageReactions.gone")
        );
      }
      // The owner reads it all, and is the only one to hear of it.
      await react(boss, early, "👀");
      await react(boss, late, "👀");
      await waitFor("the member's news", () => heard(other, late).length === 1);
      expect(heard(other, early)).toHaveLength(1);
      expect(heard(boss, early).at(-1)).toStrictEqual([
        { emoji: "👍", people: [member.id] },
        { emoji: "👀", people: [owner.id] },
      ]);
    }, 60_000);
  }
);
