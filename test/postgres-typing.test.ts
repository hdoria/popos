// Who is writing, on PostgreSQL (docs/postgres-typing.md), through signed-in
// pages: who hears of it, who may ask that nobody does, and that nothing of it
// is kept. Real PostgreSQL in Docker: only with POSTGRES_PROOF=1.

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
  vi,
} from "vitest";

import { PostgresAdministration } from "../src/core/postgres/administration";
import { PostgresTyping } from "../src/core/postgres/typing";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { servePeople } from "../src/server/postgres-people";
import { serveTyping } from "../src/server/postgres-typing";
import { L } from "../src/shared/lang";
import type { CoreEvent, Snapshot } from "../src/shared/rpc";
import type { Agent, Person } from "../src/shared/types";
import { TYPING } from "../src/shared/typing";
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

type Typing = CoreEvent & { type: "typing" };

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
const PEOPLE = new Map([owner, member, third].map((p) => [p.id, p]));
const GAP = TYPING.gapMs;

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

const writes = async (
  page: Page,
  conversationId: string,
  more: object = {}
): Promise<void> => {
  await page.call("typing", { conversationId, ...more });
};

// Who this page was told is writing in this conversation, in the order it came.
const heard = (page: Page, conversationId: string): Typing[] =>
  page
    .events()
    .filter(
      (e): e is Typing =>
        e.type === "typing" && e.conversationId === conversationId
    );

const hidden = async (page: Page): Promise<boolean | undefined> => {
  const { settings } = await page.call<Snapshot>("snapshot");
  return settings.typingHidden;
};

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "who is writing on PostgreSQL",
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

    const server = async () => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        installation: { name: "Pomar" },
        log: () => {},
      });
      serveChannels(pages, pool);
      serveTyping(pages, pool);
      servePeople(pages, pool);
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
    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-typing-")), "proof");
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
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, 'member', 1)",
        [third.id, third.name]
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

    // Whatever was on its way to these pages arrived: a message said after it did.
    const after = async (
      from: Page,
      conversationId: string,
      ...to: Page[]
    ): Promise<void> => {
      const words = `after ${(serial += 1)}`;
      await send(from, conversationId, words);
      for (const page of to) {
        await waitFor("the message after", () =>
          page
            .events()
            .some((e) => e.type === "message" && e.message.text === words)
        );
      }
    };

    it("tells the others who read the channel, and nobody else, and keeps nothing", async () => {
      const id = await room();
      const outside = await s.page(third);
      const second = await s.page(owner);
      const before = Date.now();
      await writes(boss, id);
      await waitFor("the news", () => heard(other, id).length === 1);
      const [news] = heard(other, id);
      expect(news).toStrictEqual({
        at: news?.at,
        conversationId: id,
        personId: owner.id,
        type: "typing",
      });
      expect(news?.at).toBeGreaterThanOrEqual(before);
      expect(news?.at).toBeLessThanOrEqual(Date.now());

      const { conversations, messages } =
        await other.call<Snapshot>("snapshot");
      expect(messages.filter((m) => m.conversationId === id)).toStrictEqual([]);
      expect(conversations.find((c) => c.id === id)?.unread).toBe(0);

      // Neither whoever writes, in any window, nor who isn't in the channel.
      await after(boss, id, boss, second);
      await after(boss, FIXTURE.general, outside);
      for (const page of [boss, second, outside]) {
        expect(heard(page, id)).toStrictEqual([]);
      }
      // One everybody reads is for everybody.
      await writes(outside, FIXTURE.general);
      for (const page of [boss, other]) {
        await waitFor(
          "the open news",
          () => heard(page, FIXTURE.general).length === 1
        );
        expect(heard(page, FIXTURE.general)).toMatchObject([
          { personId: third.id },
        ]);
      }
    }, 60_000);

    it("says in which thread, only of one that starts there", async () => {
      const id = await room();
      const elsewhere = await room();
      const opening = await send(boss, id, "The harvest");
      const reply = await send(other, id, "On Monday", { threadId: opening });
      const foreign = await send(boss, elsewhere, "Something else");
      await writes(other, id, { threadId: opening });
      await waitFor("the news", () => heard(boss, id).length === 1);
      expect(heard(boss, id)).toMatchObject([
        { personId: member.id, threadId: opening },
      ]);
      for (const threadId of [reply, foreign, "missing", ""]) {
        await writes(other, id, { threadId });
      }
      await after(other, id, boss);
      expect(heard(boss, id)).toHaveLength(1);
      expect(heard(boss, elsewhere)).toStrictEqual([]);
    }, 60_000);

    it("tells nobody of a conversation only opened, set aside, or that they may not write in", async () => {
      const id = await room();
      await writes(boss, id, { opened: true });
      await after(boss, id, other);
      expect(heard(other, id)).toStrictEqual([]);

      const { rows: may } = await sql.query<{ permissions: string[] }>(
        "SELECT permissions FROM member_permissions"
      );
      await sql.query(
        "UPDATE member_permissions SET permissions = array_remove(permissions, 'post')"
      );
      await writes(other, id);
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        may[0]?.permissions,
      ]);
      await after(other, id, boss);
      expect(heard(boss, id)).toStrictEqual([]);

      const aside = await room();
      await sql.query(
        "UPDATE conversations SET archived = true WHERE id = $1",
        [aside]
      );
      await writes(boss, aside);
      await after(boss, id, other);
      expect(heard(other, aside)).toStrictEqual([]);
    }, 60_000);

    it("tells nobody of a private conversation with an agent", async () => {
      const agent = await boss.call<Agent>("createAgent", {
        handle: `desk-${(serial += 1)}`,
        name: "Desk",
      });
      const dm = await boss.call<string>("openDm", { agentId: agent.id });
      const second = await s.page(owner);
      const turns = vi.spyOn(s.pages.chat, "changeChannel");
      await writes(boss, dm);
      // Nor does it hold up what the agent answers there.
      expect(turns).not.toHaveBeenCalled();
      turns.mockRestore();
      await after(boss, FIXTURE.general, second, other);
      for (const page of [boss, second, other]) {
        expect(heard(page, dm)).toStrictEqual([]);
      }
    }, 60_000);

    it("refuses whoever doesn't read it, and what isn't one", async () => {
      const id = await room();
      const outside = await s.page(third);
      await expect(refusal(writes(outside, id))).resolves.toBe(
        L("core.people.thatConversationBelongsTo")
      );
      await expect(refusal(writes(outside, "missing"))).resolves.toBe(
        L("core.people.thatConversationNoLonger")
      );
      for (const more of [
        { conversationId: 7 },
        { threadId: 7 },
        { opened: "yes" },
        { conversationId: "a".repeat(201) },
        { threadId: "a".repeat(201) },
      ]) {
        const said = await refusal(writes(boss, id, more));
        expect(said).not.toBe("ok");
        expect(said).not.toBe(L("server.postgresChat.couldntAnswerTryAgain"));
      }
      await after(boss, id, other);
      expect(heard(other, id)).toStrictEqual([]);
    }, 60_000);

    it("tells nobody of whoever asked for that, until they take it back", async () => {
      const id = await room();
      const second = await s.page(member);
      await expect(hidden(other)).resolves.toBeUndefined();
      await expect(
        refusal(other.call("setMyTyping", { hidden: "yes" }))
      ).resolves.not.toBe("ok");
      await other.call("setMyTyping", { hidden: true });
      await waitFor("my other window's settings", () =>
        second
          .events()
          .some(
            (e) => e.type === "settings" && e.settings.typingHidden === true
          )
      );
      await expect(hidden(other)).resolves.toBeTruthy();
      // It is each one's own, and hides nobody else from them.
      await expect(hidden(boss)).resolves.toBeUndefined();
      await writes(boss, id);
      await waitFor("the owner's news", () => heard(other, id).length === 1);

      await writes(other, id);
      await after(other, id, boss);
      expect(heard(boss, id)).toStrictEqual([]);

      await other.call("setMyTyping", { hidden: false });
      await expect(hidden(other)).resolves.toBeUndefined();
      const thread = await send(boss, id, "Somewhere they were not heard yet");
      await writes(other, id, { threadId: thread });
      await waitFor("the news", () => heard(boss, id).length === 1);
    }, 60_000);

    it("tells the same thing once in a while, however often a page says it", async () => {
      const id = await room();
      const elsewhere = await room();
      const typing = new PostgresTyping(s.pool, s.pages.chat);
      const start = Date.now();
      const at = async (now: number, who: Person, conversationId = id) => {
        await typing.typing(who.id, { conversationId }, now);
      };
      await at(start, owner);
      await at(start, owner, elsewhere);
      await at(start + 1, owner);
      await at(start + GAP - 1, owner);
      await at(start + GAP - 1, member);
      await at(start + GAP, owner);
      await at(start + GAP + 1, owner);
      await at(start + GAP + 1, owner, elsewhere);
      // The server's clock was set back.
      await at(start - 60_000, owner);
      await after(boss, id, other);
      await after(boss, elsewhere, other);
      expect(heard(other, id).map((e) => e.at - start)).toStrictEqual([
        0,
        GAP,
        -60_000,
      ]);
      expect(heard(other, elsewhere).map((e) => e.at - start)).toStrictEqual([
        0,
        GAP + 1,
      ]);
      expect(heard(boss, id).map((e) => e.at - start)).toStrictEqual([GAP - 1]);
    }, 60_000);

    it("takes few turns for one person, whatever threads their page makes up", async () => {
      const id = await room();
      const typing = new PostgresTyping(s.pool, s.pages.chat);
      const turns = vi.spyOn(s.pages.chat, "changeChannel");
      const start = Date.now();
      // How many turns forty calls took. Someone outside the channel is refused in each.
      const flood = async (who: Person, now: number): Promise<number> => {
        turns.mockClear();
        await Promise.all(
          Array.from({ length: 40 }, async (_, n) => {
            const p = { conversationId: id, threadId: `made-up-${now}-${n}` };
            await refusal(typing.typing(who.id, p, now));
          })
        );
        return turns.mock.calls.length;
      };
      await expect(flood(owner, start)).resolves.toBeLessThan(10);
      await expect(flood(third, start)).resolves.toBeLessThan(10);
      // It holds back nobody else, and them only for a while.
      await typing.typing(member.id, { conversationId: id }, start);
      await typing.typing(owner.id, { conversationId: id }, start + 1);
      await typing.typing(owner.id, { conversationId: id }, start + GAP);
      turns.mockRestore();
      await waitFor("the member's news", () => heard(boss, id).length === 1);
      await after(boss, id, other);
      expect(heard(other, id).map((e) => e.at - start)).toStrictEqual([GAP]);
    }, 60_000);

    it("says nothing late to a page still opening, nor to who has left", async () => {
      const id = await room();
      const opening = await s.page(member, true);
      await writes(boss, id);
      await waitFor("the news", () => heard(other, id).length === 1);
      await opening.call("snapshot");
      await after(boss, id, opening);
      expect(heard(opening, id)).toStrictEqual([]);

      for (let round = 0; round < 5; round += 1) {
        const place = await room();
        await Promise.all([
          boss.call("setChannelPeople", { id: place, people: [owner.id] }),
          writes(boss, place),
        ]);
        await after(boss, FIXTURE.general, other);
        const all = other.events();
        const left = all.findIndex(
          (e) => e.type === "conversation_removed" && e.id === place
        );
        expect(left).toBeGreaterThan(-1);
        expect(
          all
            .slice(left)
            .some((e) => e.type === "typing" && e.conversationId === place)
        ).toBeFalsy();
      }
    }, 60_000);

    it("tells nobody late, when the conversation's turn took long to come", async () => {
      const id = await room();
      const { chat } = s.pages;
      const typing = new PostgresTyping(s.pool, chat);
      // Whole, so what is added to it comes back exact.
      const now = Math.round(performance.now());
      let late = 0;
      const clock = vi
        .spyOn(performance, "now")
        .mockImplementation(() => now + late);
      const turn = chat.changeChannel.bind(chat);
      const queue = vi.spyOn(chat, "changeChannel");
      // The turn comes this long after it was asked for.
      const said = async (who: Person, waited: number) => {
        late = 0;
        queue.mockImplementationOnce(async (conversationId, change) => {
          late = waited;
          await turn(conversationId, change);
        });
        await typing.typing(who.id, { conversationId: id }, Date.now());
      };
      await said(owner, TYPING.shownMs);
      await said(member, TYPING.shownMs - 1);
      queue.mockRestore();
      clock.mockRestore();
      await waitFor("the member's news", () => heard(boss, id).length === 1);
      await after(boss, id, other);
      expect(heard(other, id)).toStrictEqual([]);
    }, 60_000);

    it("tells no one when the database fails, and works when said again", async () => {
      const id = await room();
      const broken = vi
        .spyOn(s.pool, "query")
        .mockRejectedValueOnce(new Error("disk full"));
      const failed = await refusal(writes(boss, id));
      broken.mockRestore();
      expect(failed).toBe(L("server.postgresChat.couldntAnswerTryAgain"));
      expect(heard(other, id)).toStrictEqual([]);
      await waitFor("the news", async () => {
        await writes(boss, id);
        return heard(other, id).length > 0;
      });
      expect(heard(other, id)).toHaveLength(1);
    }, 60_000);

    // Last: an invite sets where the history starts, for the whole installation.
    it("says nothing of a thread from before the history a member reads", async () => {
      const id = await room();
      const early = await send(boss, id, "From before");
      await new PostgresAdministration(s.pool).createInvite(owner.id, {
        role: "member",
      });
      const late = await send(boss, id, "From after");
      await writes(boss, id, { threadId: early });
      await writes(other, id, { threadId: early });
      await writes(boss, id, { threadId: late });
      await waitFor("the member's news", () => heard(other, id).length === 1);
      expect(heard(other, id)).toMatchObject([{ threadId: late }]);
      await after(other, id, boss);
      expect(heard(boss, id)).toStrictEqual([]);
    }, 60_000);
  }
);
