// Calls on PostgreSQL (docs/postgres-calls.md), through signed-in pages: who
// starts, enters, leaves and declines one, who hears of it, and what happens
// when the media server fails. The media is a stand-in here. Real PostgreSQL in
// Docker: only with POSTGRES_PROOF=1.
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

import type { CallRooms, PostgresCalls } from "../src/core/postgres/calls";
import { reconcile } from "../src/core/postgres/restore";
import { serveCalls } from "../src/server/postgres-calls";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { CALLS } from "../src/shared/calls";
import type { Call } from "../src/shared/calls";
import { L } from "../src/shared/lang";
import type { CoreEvent, Snapshot } from "../src/shared/rpc";
import type { Agent, Person } from "../src/shared/types";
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

type CallNews = CoreEvent & { type: "call" | "call_ended" };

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

async function refusal(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "ok";
}

// What this page heard of the calls of a conversation, in the order it came.
const heard = (page: Page, conversationId: string): CallNews[] =>
  page
    .events()
    .filter(
      (e): e is CallNews =>
        (e.type === "call" || e.type === "call_ended") &&
        e.conversationId === conversationId
    );

const inside = (call: Call | undefined): string[] =>
  (call?.people ?? [])
    .filter((p) => "joinedAt" in p)
    .map((p) => p.id)
    .toSorted();

const start = async (page: Page, conversationId: string): Promise<Call> =>
  await page.call<Call>("startCall", { conversationId });

// The media server: its rooms, and what it fails at.
class Rooms implements CallRooms {
  readonly made: string[] = [];
  readonly there = new Set<string>();
  // Runs while a room is being made.
  meanwhile: (() => Promise<void>) | undefined;
  down = false;

  async open(id: string): Promise<void> {
    await this.meanwhile?.();
    this.fail();
    this.made.push(id);
    this.there.add(id);
  }

  async close(id: string): Promise<void> {
    await Promise.resolve();
    this.fail();
    this.there.delete(id);
  }

  private fail(): void {
    if (this.down) {
      throw new Error("connect ECONNREFUSED 10.0.0.7:7900");
    }
  }
}

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "calls on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    let serial = 0;
    let ahead = 0;
    let rooms: Rooms;
    const pools: Pool[] = [];
    const running: {
      calls: PostgresCalls;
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
      const failed = vi.fn<(error: unknown) => void>();
      const calls = serveCalls(pages, pool, rooms, {
        failed,
        now: () => Date.now() + ahead,
        // Each test says when.
        sweepMs: 3_600_000,
      });
      await pages.start();
      await calls.start();
      // The server's sign-in, in short: whom the headers name, and their device.
      const http = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const who = PEOPLE.get(String(req.headers["x-person"]));
        if (who === undefined || !pages.handles(url.pathname)) {
          res.writeHead(401).end();
          return;
        }
        pages.handle(req, res, url, who, String(req.headers["x-device"]));
      });
      http.listen(0, "127.0.0.1");
      await once(http, "listening");
      // oxlint-disable-next-line no-unsafe-type-assertion -- it listens on a port, never on a pipe
      const { port } = http.address() as AddressInfo;
      const base = `http://127.0.0.1:${port}`;
      const one = { calls, http, list: [] as Page[], pages };
      running.push(one);
      return {
        calls,
        failed,
        page: async (
          who: Person,
          { device = `${who.id}-laptop`, late = false } = {}
        ): Promise<Page> => {
          const headers = { "x-device": device, "x-person": who.id };
          const page = await openPage(base, headers, late);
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
    let outside: Page;

    const stopAll = async (): Promise<void> => {
      await Promise.all(
        running.splice(0).map(async (one) => {
          for (const page of one.list) {
            page.close();
          }
          await one.pages.stop();
          await one.calls.stop();
          one.http.closeAllConnections();
          one.http.close();
        })
      );
    };

    // A closed channel of its own for each test, which the third person isn't in.
    const room = async (people = [owner.id, member.id]): Promise<string> =>
      await boss.call<string>("createChannel", {
        name: `room-${(serial += 1)}`,
        people,
      });
    const pair = async (): Promise<string> =>
      await boss.call<string>("openPair", { personId: member.id });
    const left = async (): Promise<{ id: string; state: string }[]> => {
      const { rows } = await sql.query<{ id: string; state: string }>(
        "SELECT id, state FROM calls"
      );
      return rows;
    };
    const allGone = async (): Promise<void> => {
      await waitFor("the rooms to go", async () => {
        const rows = await left();
        return rows.length === 0 && rooms.there.size === 0;
      });
    };
    const lines = async (conversationId: string): Promise<string[]> => {
      const { rows } = await sql.query<{ text: string }>(
        "SELECT text FROM messages WHERE conversation_id = $1 AND author_kind = 'system' ORDER BY seq",
        [conversationId]
      );
      return rows.map((r) => r.text);
    };
    // Whatever was on its way to these pages arrived: a message said after it did.
    const after = async (from: Page, ...to: Page[]): Promise<void> => {
      const text = `after ${(serial += 1)}`;
      await from.call("sendMessage", { conversationId: FIXTURE.general, text });
      await Promise.all(
        to.map(async (page) => {
          await waitFor("the message after", () =>
            page
              .events()
              .some((e) => e.type === "message" && e.message.text === text)
          );
        })
      );
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-calls-")), "proof");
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
      ahead = 0;
      rooms = new Rooms();
      s = await server();
      boss = await s.page(owner);
      other = await s.page(member);
      outside = await s.page(third);
    }, 60_000);

    afterEach(async () => {
      await stopAll();
      await sql.query("DELETE FROM calls");
      await sql.query("DELETE FROM messages WHERE author_kind = 'system'");
    }, 60_000);

    afterAll(async () => {
      await Promise.all(
        [...pools, sql].map(async (pool) => {
          await pool.end();
        })
      );
      if (existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      discardRevocations(defaultRevocations(root));
    }, 120_000);

    it("starts in a channel without calling anyone, and lasts while someone is in it", async () => {
      const id = await room();
      const call = await start(boss, id);
      expect(call).toMatchObject({ conversationId: id, startedBy: owner.id });
      expect(call.people).toStrictEqual([
        { id: owner.id, joinedAt: call.startedAt },
      ]);
      expect(rooms.made).toStrictEqual([call.id]);
      await waitFor("the news", () => heard(other, id).length === 1);
      expect(heard(other, id)).toStrictEqual([
        { call, conversationId: id, type: "call" },
      ]);

      const joined = await other.call<Call>("joinCall", { callId: call.id });
      expect(inside(joined)).toStrictEqual([member.id, owner.id].toSorted());
      await boss.call("leaveCall", { callId: call.id });
      // Whoever starts one now enters the one there is.
      const again = await start(boss, id);
      expect(again.id).toBe(call.id);
      await boss.call("leaveCall", { callId: call.id });
      await other.call("leaveCall", { callId: call.id });
      await waitFor("the end", () =>
        heard(boss, id).some((e) => e.type === "call_ended")
      );
      expect(heard(boss, id).at(-1)).toStrictEqual({
        callId: call.id,
        conversationId: id,
        type: "call_ended",
        why: "over",
      });
      await allGone();
      await expect(lines(id)).resolves.toStrictEqual([]);

      const next = await start(other, id);
      expect(next.id).not.toBe(call.id);
    }, 60_000);

    it("shows nothing to whoever doesn't read the conversation, the owner included", async () => {
      const id = await other.call<string>("createChannel", {
        name: `room-${(serial += 1)}`,
        people: [member.id, third.id],
      });
      const call = await start(other, id);
      await waitFor("the news", () => heard(outside, id).length === 1);
      await after(other, boss);
      expect(heard(boss, id)).toStrictEqual([]);
      const opening = await boss.call<Snapshot>("snapshot");
      expect(opening.calls).toBeUndefined();
      const theirs = await outside.call<Snapshot>("snapshot");
      expect(theirs.calls).toStrictEqual([call]);

      // The same answer as for a call that never was.
      await expect(
        refusal(boss.call("joinCall", { callId: call.id }))
      ).resolves.toBe(L("core.calls.gone"));
      await expect(
        refusal(boss.call("joinCall", { callId: "missing" }))
      ).resolves.toBe(L("core.calls.gone"));
      await expect(refusal(start(boss, id))).resolves.toBe(
        L("core.people.thatConversationBelongsTo")
      );
      await boss.call("leaveCall", { callId: call.id });
      await boss.call("declineCall", { callId: call.id });
      const still = await outside.call<Snapshot>("snapshot");
      expect(still.calls).toStrictEqual([call]);
    }, 60_000);

    it("makes one call when two people start at once", async () => {
      const id = await room();
      const [mine, theirs] = await Promise.all([
        start(boss, id),
        start(other, id),
      ]);
      expect(mine.id).toBe(theirs.id);
      expect(rooms.made).toStrictEqual([mine.id]);
      const { calls } = await boss.call<Snapshot>("snapshot");
      expect(inside(calls?.[0])).toStrictEqual(
        [member.id, owner.id].toSorted()
      );
    }, 60_000);

    it("calls the other person of a pair, until they answer, and ends when one leaves", async () => {
      const id = await pair();
      const call = await start(boss, id);
      expect(call.people).toStrictEqual([
        { id: owner.id, joinedAt: call.startedAt },
        { id: member.id, ringsUntil: call.startedAt + CALLS.ringMs },
      ]);
      const joined = await other.call<Call>("joinCall", { callId: call.id });
      expect(inside(joined)).toHaveLength(2);
      // Answered: the time to answer passing changes nothing.
      ahead = CALLS.ringMs + 1;
      await s.calls.sweep();
      const { calls } = await boss.call<Snapshot>("snapshot");
      expect(calls).toStrictEqual([joined]);

      await other.call("leaveCall", { callId: call.id });
      await waitFor("the end", () =>
        heard(boss, id).some((e) => e.type === "call_ended" && e.why === "over")
      );
      await allGone();
      await expect(lines(id)).resolves.toStrictEqual([]);
    }, 60_000);

    it("ends when the other person declines, and leaves no missed call", async () => {
      const id = await pair();
      const call = await start(boss, id);
      // Only whoever is being called declines.
      await boss.call("declineCall", { callId: call.id });
      await other.call("declineCall", { callId: call.id });
      await waitFor("the end", () =>
        heard(boss, id).some((e) => e.type === "call_ended")
      );
      expect(heard(boss, id).at(-1)).toMatchObject({ why: "declined" });
      await expect(
        refusal(other.call("joinCall", { callId: call.id }))
      ).resolves.toBe(L("core.calls.gone"));
      await allGone();
      await expect(lines(id)).resolves.toStrictEqual([]);
    }, 60_000);

    it("leaves a missed call when nobody answers, or whoever called gives up", async () => {
      const id = await pair();
      const { people } = await boss.call<Snapshot>("snapshot");
      const { name = "" } = people.find((p) => p.id === owner.id) ?? {};
      expect(name).not.toBe("");
      const text = L("core.calls.missed", { name });
      const unread = async (page: Page): Promise<number | undefined> => {
        const { conversations } = await page.call<Snapshot>("snapshot");
        return conversations.find((c) => c.id === id)?.unread;
      };
      await start(boss, id);
      ahead = CALLS.ringMs - 1000;
      await s.calls.sweep();
      await after(boss, other);
      expect(heard(other, id).at(-1)?.type).toBe("call");
      ahead = CALLS.ringMs + 1000;
      await s.calls.sweep();
      await waitFor("the line", () =>
        other
          .events()
          .some((e) => e.type === "message" && e.message.text === text)
      );
      expect(heard(other, id).at(-1)).toMatchObject({ why: "missed" });
      await expect(lines(id)).resolves.toStrictEqual([text]);
      await expect(unread(other)).resolves.toBe(1);
      await expect(unread(boss)).resolves.toBe(0);
      await allGone();

      const second = await start(boss, id);
      await boss.call("leaveCall", { callId: second.id });
      await waitFor("the second line", async () => {
        const said = await lines(id);
        return said.length === 2;
      });
      await expect(unread(other)).resolves.toBe(2);
      await allGone();
    }, 60_000);

    it("keeps one device of each person in it, the last they entered with", async () => {
      const id = await room();
      const phone = await s.page(owner, { device: "owner-phone" });
      const call = await start(boss, id);
      const moved = await phone.call<Call>("joinCall", { callId: call.id });
      expect(moved.people).toStrictEqual(call.people);
      await boss.call("leaveCall", { callId: call.id });
      const { calls } = await boss.call<Snapshot>("snapshot");
      expect(inside(calls?.[0])).toStrictEqual([owner.id]);
      // The page is never told with which device anyone is.
      expect(JSON.stringify(calls)).not.toContain("owner-phone");
      await phone.call("leaveCall", { callId: call.id });
      await allGone();
    }, 60_000);

    it("refuses whoever may not speak there, a private conversation with an agent and a channel set aside", async () => {
      const id = await room();
      const call = await start(boss, id);
      const { rows: may } = await sql.query<{ permissions: string[] }>(
        "SELECT permissions FROM member_permissions"
      );
      await sql.query(
        "UPDATE member_permissions SET permissions = array_remove(permissions, 'post')"
      );
      const said = await Promise.all([
        refusal(start(other, id)),
        refusal(other.call("joinCall", { callId: call.id })),
      ]);
      await sql.query("UPDATE member_permissions SET permissions = $1", [
        may[0]?.permissions,
      ]);
      expect(said).toStrictEqual([
        L("core.calls.notAllowed"),
        L("core.calls.notAllowed"),
      ]);

      const agent = await boss.call<Agent>("createAgent", {
        handle: `desk-${(serial += 1)}`,
        name: "Desk",
      });
      const dm = await boss.call<string>("openDm", { agentId: agent.id });
      await expect(refusal(start(boss, dm))).resolves.toBe(
        L("core.calls.notHere")
      );

      const aside = await room();
      await sql.query(
        "UPDATE conversations SET archived = true WHERE id = $1",
        [aside]
      );
      await expect(refusal(start(boss, aside))).resolves.toBe(
        L("core.index.thisGroupIsSetAsideBring")
      );
      expect(rooms.made).toStrictEqual([call.id]);
    }, 60_000);

    it("refuses to call someone who no longer has access, and what isn't a call", async () => {
      const id = await pair();
      await sql.query("UPDATE people SET suspended_at = 1 WHERE id = $1", [
        member.id,
      ]);
      const said = await refusal(start(boss, id));
      await sql.query(
        "UPDATE people SET suspended_at = NULL, reactivated_at = 2 WHERE id = $1",
        [member.id]
      );
      expect(said).toBe(L("core.calls.nobody"));
      const wrong = await Promise.all(
        [
          boss.call("startCall", { conversationId: 7 }),
          boss.call("startCall", { conversationId: "a".repeat(201) }),
          boss.call("joinCall", {}),
          boss.call("leaveCall", { callId: ["x"] }),
          boss.call("declineCall", { callId: "a".repeat(201) }),
        ].map(refusal)
      );
      for (const text of wrong) {
        expect(text).not.toBe("ok");
        expect(text).not.toBe(L("server.postgresChat.couldntAnswerTryAgain"));
      }
      expect(rooms.made).toStrictEqual([]);
    }, 60_000);

    it("tells nobody of a call whose room couldn't be made, and messages go on", async () => {
      const id = await pair();
      rooms.down = true;
      await expect(refusal(start(boss, id))).resolves.toBe(
        L("core.calls.couldntStart")
      );
      expect(s.failed).toHaveBeenCalledWith(expect.any(Error));
      await after(boss, other);
      expect(heard(other, id)).toStrictEqual([]);
      await expect(lines(id)).resolves.toStrictEqual([]);
      // The media server may have made it all the same.
      await expect(refusal(start(boss, id))).resolves.toBe(
        L("core.calls.ending")
      );
      rooms.down = false;
      await s.calls.sweep();
      await expect(start(boss, id)).resolves.toMatchObject({
        conversationId: id,
      });
    }, 60_000);

    it("opens no other call until the last room is gone, even after a restart", async () => {
      const id = await room();
      const call = await start(boss, id);
      rooms.down = true;
      await boss.call("leaveCall", { callId: call.id });
      await waitFor("the end", () =>
        heard(other, id).some((e) => e.type === "call_ended")
      );
      const { calls } = await other.call<Snapshot>("snapshot");
      expect(calls).toBeUndefined();
      await expect(refusal(start(other, id))).resolves.toBe(
        L("core.calls.ending")
      );
      await stopAll();
      await expect(left()).resolves.toStrictEqual([
        { id: call.id, state: "ending" },
      ]);
      rooms.down = false;
      s = await server();
      await allGone();
      boss = await s.page(owner);
      await expect(start(boss, id)).resolves.toMatchObject({
        conversationId: id,
      });
    }, 60_000);

    it("gives up a call a stopped server was still making", async () => {
      const id = await room();
      await stopAll();
      await sql.query(
        "INSERT INTO calls (id, conversation_id, state, started_by, started_at) VALUES ('half-made', $1, 'opening', $2, 1)",
        [id, owner.id]
      );
      rooms.there.add("half-made");
      s = await server();
      await allGone();
      boss = await s.page(owner);
      await expect(start(boss, id)).resolves.toMatchObject({
        conversationId: id,
      });
    }, 60_000);

    it("starts nothing for someone taken out while the room was being made", async () => {
      const id = await room();
      rooms.meanwhile = async () => {
        await boss.call("setChannelPeople", { id, people: [owner.id] });
      };
      await expect(refusal(start(other, id))).resolves.toBe(
        L("core.people.thatConversationBelongsTo")
      );
      await after(boss, other);
      expect(heard(boss, id)).toStrictEqual([]);
      await allGone();
    }, 60_000);

    it("closes the room of a deleted channel", async () => {
      const id = await room();
      const call = await start(boss, id);
      rooms.down = true;
      await boss.call("deleteConversation", { id });
      await expect(left()).resolves.toStrictEqual([
        { id: call.id, state: "ending" },
      ]);
      await expect(
        refusal(other.call("joinCall", { callId: call.id }))
      ).resolves.toBe(L("core.calls.gone"));
      rooms.down = false;
      await s.calls.sweep();
      await allGone();
    }, 60_000);

    it("keeps track of a room still being made in a channel that is deleted", async () => {
      const id = await room();
      let slow = true;
      rooms.meanwhile = async () => {
        await waitFor("the media server", () => !slow);
      };
      const starting = refusal(start(boss, id));
      await waitFor("the call to be made", async () => {
        const rows = await left();
        return rows.length === 1;
      });
      await boss.call("deleteConversation", { id });
      await s.calls.sweep();
      await expect(left()).resolves.toMatchObject([{ state: "ending" }]);
      slow = false;
      await expect(starting).resolves.toBe(
        L("core.people.thatConversationNoLonger")
      );
      await allGone();
      expect(rooms.made).toHaveLength(1);
    }, 60_000);

    it("holds up no message while a room is being made", async () => {
      const id = await room();
      let slow = true;
      rooms.meanwhile = async () => {
        await waitFor("the media server", () => !slow);
      };
      const starting = start(boss, id);
      await waitFor("the call to be made", async () => {
        const rows = await left();
        return rows.length === 1;
      });
      await other.call("sendMessage", {
        conversationId: id,
        text: "Meanwhile",
      });
      const { calls } = await other.call<Snapshot>("snapshot");
      expect(calls).toBeUndefined();
      slow = false;
      await expect(starting).resolves.toMatchObject({ conversationId: id });
    }, 60_000);

    it("says only to try again when the database fails, and leaves nothing behind", async () => {
      const id = await room();
      const broken = vi
        .spyOn(s.pages.chat, "changeChannel")
        .mockRejectedValueOnce(new Error("disk full"));
      await expect(refusal(start(boss, id))).resolves.toBe(
        L("server.postgresChat.couldntAnswerTryAgain")
      );
      broken.mockRestore();
      await expect(left()).resolves.toStrictEqual([]);
      expect(heard(other, id)).toStrictEqual([]);
    }, 60_000);

    // Last: it does to this installation what a restored copy goes through.
    it("leaves nobody in the calls of a restored copy, and closes their rooms", async () => {
      const id = await room();
      const call = await start(boss, id);
      await stopAll();
      await reconcile(sql, revocationsOf(alpha), Date.now());
      await expect(left()).resolves.toStrictEqual([
        { id: call.id, state: "ending" },
      ]);
      const { rows } = await sql.query("SELECT 1 FROM call_people");
      expect(rows).toStrictEqual([]);
      s = await server();
      await allGone();
    }, 60_000);
  }
);
