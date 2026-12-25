// Calls on PostgreSQL (docs/postgres-calls.md), through signed-in pages: who
// starts, enters, leaves and declines one, who hears of it, who is taken out
// when their access changes, and what happens when the media server fails. The
// media is a stand-in here. Real PostgreSQL in
// Docker: only with POSTGRES_PROOF=1.
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Pool } from "pg";
import type { PoolClient } from "pg";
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

import { lockAdministration } from "../src/core/postgres/administration";
import type { CallRooms, PostgresCalls } from "../src/core/postgres/calls";
import { deviceIdFromHash } from "../src/core/postgres/devices";
import { reconcile } from "../src/core/postgres/restore";
import { serveCalls } from "../src/server/postgres-calls";
import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { servePeople } from "../src/server/postgres-people";
import { CALLS } from "../src/shared/calls";
import type { Call, EnteredCall } from "../src/shared/calls";
import { L } from "../src/shared/lang";
import type { CoreEvent, Snapshot } from "../src/shared/rpc";
import type { Agent, Person } from "../src/shared/types";
import { Gate } from "./helpers/gate";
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

const start = async (
  page: Page,
  conversationId: string
): Promise<EnteredCall> =>
  await page.call<EnteredCall>("startCall", { conversationId });
const join = async (page: Page, { id }: Call): Promise<EnteredCall> =>
  await page.call<EnteredCall>("joinCall", { callId: id });
// With what this page was given when it came in.
const leave = async (
  page: Page,
  { entry, id }: EnteredCall
): Promise<unknown> => await page.call("leaveCall", { callId: id, entry });
const at = ({ entry, id }: EnteredCall) => ({ callId: id, entry });
// The call as everyone hears of it.
const known = ({ entry: _entry, ...call }: EnteredCall): Call => call;

// The media server: its rooms, and what it fails at.
class Rooms implements CallRooms {
  readonly made: string[] = [];
  readonly there = new Set<string>();
  // Who the media server has in each room, and who it was told to take out.
  readonly inside = new Map<string, Set<string>>();
  readonly out: string[] = [];
  // Whose line fell. Everyone else is taken to have one.
  readonly away = new Set<string>();
  // It answers, and takes nobody out.
  stuck = false;
  // It takes its time with everything but making a room.
  slow: Gate | undefined;
  // The rooms it was asked about, each time.
  readonly asked: string[] = [];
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
    await this.slow?.passed();
    this.fail();
    if (this.stuck) {
      throw new Error("The room is still there");
    }
    this.there.delete(id);
  }

  connected(_id: string): string[] {
    return [...PEOPLE.keys()].filter((id) => !this.away.has(id));
  }

  async people(id: string): Promise<string[] | undefined> {
    this.asked.push(id);
    await this.slow?.passed();
    this.fail();
    return this.there.has(id) ? [...(this.inside.get(id) ?? [])] : undefined;
  }

  async putOut(id: string, personId: string): Promise<void> {
    this.out.push(personId);
    await this.slow?.passed();
    this.fail();
    if (this.stuck) {
      throw new Error("They are still there");
    }
    this.inside.get(id)?.delete(personId);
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
      servePeople(pages, pool, () => {
        throw new Error("Nobody signs in with a link here");
      });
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
        const device = deviceIdFromHash(String(req.headers["x-device"]));
        pages.handle(req, res, url, who, device);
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
          await sql.query(
            "INSERT INTO person_keys (hash, person_id, created_at) VALUES ($1, $2, 1) ON CONFLICT DO NOTHING",
            [device, who.id]
          );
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
    // Someone new, in this test alone.
    const guest = async (): Promise<Person> => {
      serial += 1;
      const n = serial;
      const person: Person = {
        about: "",
        id: `person-guest-${n}`,
        name: `Guest ${n}`,
        role: "member",
      };
      await sql.query(
        "INSERT INTO people (id, name, role, created_at) VALUES ($1, $2, 'member', 1)",
        [person.id, person.name]
      );
      PEOPLE.set(person.id, person);
      return person;
    };
    // A call in a closed channel with the owner, the member and someone new, all
    // of them in its room.
    const busy = async () => {
      const who = await guest();
      const id = await room([owner.id, member.id, who.id]);
      const page = await s.page(who);
      const call = await start(boss, id);
      await join(other, call);
      const mine = await join(page, call);
      const all = new Set([owner.id, member.id, who.id]);
      rooms.inside.set(call.id, all);
      return { all, call, id, mine, page, who };
    };
    const now = async (id: string): Promise<string[]> => {
      const { calls } = await boss.call<Snapshot>("snapshot");
      return inside(calls?.find((call) => call.conversationId === id));
    };
    // This many connections of the installation wait for a lock.
    const waiting = async (many: number): Promise<void> => {
      await waitFor(`${many} to wait`, async () => {
        const { rowCount } = await sql.query(
          "SELECT DISTINCT pid FROM pg_locks WHERE NOT granted"
        );
        return rowCount === many;
      });
    };
    // A whole look at the rooms, from here on: a sweep doesn't wait for them. The
    // second one starts only once the first is over, and asks only about a call
    // that is still open.
    const looked = async ({ id }: Call): Promise<void> => {
      const rounds = () => rooms.asked.filter((one) => one === id).length;
      const before = rounds();
      await waitFor("a second look at this open call", async () => {
        await s.calls.sweep();
        return rounds() > before + 1;
      });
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
      // A test that failed with the media server held would hold the end too.
      rooms.slow?.open();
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
        { call: known(call), conversationId: id, type: "call" },
      ]);

      const joined = await join(other, call);
      expect(inside(joined)).toStrictEqual([member.id, owner.id].toSorted());
      await leave(boss, call);
      // Whoever starts one now enters the one there is.
      const again = await start(boss, id);
      expect(again.id).toBe(call.id);
      await leave(boss, again);
      await leave(other, joined);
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
      expect(theirs.calls).toStrictEqual([known(call)]);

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
      await leave(boss, call);
      await boss.call("declineCall", { callId: call.id });
      const still = await outside.call<Snapshot>("snapshot");
      expect(still.calls).toStrictEqual([known(call)]);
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
      const joined = await join(other, call);
      expect(inside(joined)).toHaveLength(2);
      // Answered: the time to answer passing changes nothing.
      ahead = CALLS.ringMs + 1;
      await s.calls.sweep();
      const { calls } = await boss.call<Snapshot>("snapshot");
      expect(calls).toStrictEqual([known(joined)]);

      await leave(other, joined);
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
      // What the open page shows, without opening again.
      const shown = (page: Page): number | undefined =>
        page
          .events()
          .flatMap((e) =>
            e.type === "conversation" && e.conversation.id === id
              ? [e.conversation.unread]
              : []
          )
          .at(-1);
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
      await waitFor("the count on the open page", () => shown(other) === 1);
      await expect(unread(boss)).resolves.toBe(0);
      await allGone();

      const second = await start(boss, id);
      await leave(boss, second);
      await waitFor("the second line", async () => {
        const said = await lines(id);
        return said.length === 2;
      });
      await expect(unread(other)).resolves.toBe(2);
      await waitFor("the second count", () => shown(other) === 2);
      await allGone();
    }, 60_000);

    it("keeps one device of each person in it, the last they entered with", async () => {
      const id = await room();
      const phone = await s.page(owner, { device: "owner-phone" });
      const call = await start(boss, id);
      const moved = await join(phone, call);
      expect(moved.people).toStrictEqual(call.people);
      await leave(boss, call);
      const { calls } = await boss.call<Snapshot>("snapshot");
      expect(inside(calls?.[0])).toStrictEqual([owner.id]);
      // The page is never told with which device anyone is.
      expect(JSON.stringify(calls)).not.toContain("owner-phone");
      expect(JSON.stringify(calls)).not.toContain(moved.entry);
      await leave(phone, moved);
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
          boss.call("leaveCall", { callId: ["x"], entry: "x" }),
          boss.call("leaveCall", { callId: "x" }),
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
      await allGone();
      await expect(start(boss, id)).resolves.toMatchObject({
        conversationId: id,
      });
    }, 60_000);

    it("opens no other call until the last room is gone, even after a restart", async () => {
      const id = await room();
      const call = await start(boss, id);
      rooms.down = true;
      await leave(boss, call);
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
      // The rooms are asked about only for a call that is open, as this one is.
      const going = await start(boss, await room());
      const id = await room();
      let slow = true;
      rooms.meanwhile = async () => {
        await waitFor("the media server", () => !slow);
      };
      const starting = refusal(start(boss, id));
      await waitFor("the call to be made", async () => {
        const rows = await left();
        return rows.length === 2;
      });
      await boss.call("deleteConversation", { id });
      await looked(going);
      const kept = await left();
      expect(kept.filter((one) => one.id !== going.id)).toMatchObject([
        { state: "ending" },
      ]);
      slow = false;
      await expect(starting).resolves.toBe(
        L("core.people.thatConversationNoLonger")
      );
      await leave(boss, going);
      await allGone();
      expect(rooms.made).toHaveLength(2);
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

    it.each<
      [string, (w: Awaited<ReturnType<typeof busy>>) => Promise<unknown>]
    >([
      [
        "is taken out of the channel",
        async ({ id }) =>
          await boss.call("setChannelPeople", {
            id,
            people: [owner.id, member.id],
          }),
      ],
      [
        "leaves the channel",
        async ({ id, page }) => await page.call("leaveChannel", { id }),
      ],
      [
        "is suspended",
        async ({ who }) => await boss.call("suspendPerson", { id: who.id }),
      ],
      [
        "is removed",
        async ({ who }) => await boss.call("removePerson", { id: who.id }),
      ],
      [
        "disconnects that device",
        async ({ who }) => {
          const phone = await s.page(who, { device: `${who.id}-phone` });
          const id = deviceIdFromHash(`${who.id}-laptop`);
          await phone.call("removeDevice", { id });
        },
      ],
    ])(
      "takes out at once someone who %s, and the others go on",
      async (_how, lose) => {
        const w = await busy();
        await lose(w);
        const rest = [member.id, owner.id].toSorted();
        await waitFor("them to be out", async () => {
          const people = await now(w.id);
          return people.length === 2 && w.all.size === 2;
        });
        await expect(now(w.id)).resolves.toStrictEqual(rest);
        expect([...w.all].toSorted()).toStrictEqual(rest);
        expect(rooms.out).toStrictEqual([w.who.id]);
        await expect(
          s.calls.admit(
            {
              device: deviceIdFromHash(`${w.who.id}-laptop`),
              personId: w.who.id,
            },
            at(w.mine)
          )
        ).resolves.toBeUndefined();
      },
      60_000
    );

    it("keeps someone who still reads the channel through another team, until they lose that one too", async () => {
      const who = await guest();
      const id = await boss.call<string>("createChannel", {
        name: `open-${(serial += 1)}`,
      });
      const teams = await Promise.all(
        ["one", "two"].map(async (name) => {
          const team = await boss.call<{ id: string }>("saveTeam", {
            name: `${name} ${who.id}`,
          });
          await boss.call("setTeamGrants", {
            addAgents: [],
            addChannels: [id],
            id: team.id,
            removeAgents: [],
            removeChannels: [],
          });
          await boss.call("setTeamPeople", {
            add: [who.id],
            id: team.id,
            remove: [],
          });
          return team.id;
        })
      );
      await boss.call("setPersonAccess", {
        access: { agents: [], channels: [], mode: "picked", sectors: [] },
        id: who.id,
        wasAccess: { agents: [], channels: [], mode: "all", sectors: [] },
      });
      const page = await s.page(who);
      const call = await start(boss, id);
      await page.call("joinCall", { callId: call.id });
      const [first = "", second = ""] = teams;
      const both = [owner.id, who.id].toSorted();
      await boss.call("setTeamPeople", {
        add: [],
        id: first,
        remove: [who.id],
      });
      await s.calls.sweep();
      await expect(now(id)).resolves.toStrictEqual(both);
      expect(rooms.out).toStrictEqual([]);
      await boss.call("setTeamGrants", {
        addAgents: [],
        addChannels: [],
        id: second,
        removeAgents: [],
        removeChannels: [id],
      });
      await waitFor("them to be out", () => rooms.out.length === 1);
      expect(rooms.out).toStrictEqual([who.id]);
      await expect(now(id)).resolves.toStrictEqual([owner.id]);
    }, 60_000);

    it("takes out whoever may no longer speak, and everyone when the channel is set aside", async () => {
      const { all, id } = await busy();
      await boss.call("setMemberPermissions", { add: [], remove: ["post"] });
      await waitFor("the members to be out", () => all.size === 1);
      await boss.call("setMemberPermissions", { add: ["post"], remove: [] });
      await expect(now(id)).resolves.toStrictEqual([owner.id]);
      await sql.query(
        "UPDATE conversations SET archived = true WHERE id = $1",
        [id]
      );
      await s.calls.sweep();
      await allGone();
    }, 60_000);

    it("closes the room of a deleted channel without waiting for the next look", async () => {
      const { id } = await busy();
      await boss.call("deleteConversation", { id });
      await allGone();
      expect(rooms.there.size).toBe(0);
    }, 60_000);

    it("ends a call between two people when one of them loses access", async () => {
      const who = await guest();
      const page = await s.page(who);
      const id = await boss.call<string>("openPair", { personId: who.id });
      const call = await start(boss, id);
      await page.call("joinCall", { callId: call.id });
      await boss.call("suspendPerson", { id: who.id });
      await waitFor("the end", () =>
        heard(boss, id).some((e) => e.type === "call_ended")
      );
      expect(heard(boss, id).at(-1)).toMatchObject({ why: "over" });
      await allGone();
    }, 60_000);

    it("ends the call for everyone when the room can't confirm that someone is out", async () => {
      const { call, id, who } = await busy();
      rooms.stuck = true;
      await boss.call("setChannelPeople", {
        id,
        people: [owner.id, member.id],
      });
      await waitFor("the end", () =>
        heard(other, id).some((e) => e.type === "call_ended")
      );
      expect(rooms.out).toContain(who.id);
      expect(s.failed).toHaveBeenCalledWith(expect.any(Error));
      // The room is still there, so the conversation opens no other.
      await expect(refusal(start(boss, id))).resolves.toBe(
        L("core.calls.ending")
      );
      await stopAll();
      s = await server();
      await expect(left()).resolves.toStrictEqual([
        { id: call.id, state: "ending" },
      ]);
      rooms.stuck = false;
      await s.calls.sweep();
      await allGone();
    }, 60_000);

    it("takes out, at the start, whoever lost access while no server ran", async () => {
      const { all, call, id, who } = await busy();
      await stopAll();
      await sql.query(
        "DELETE FROM conversation_people WHERE conversation_id = $1 AND person_id = $2",
        [id, who.id]
      );
      // Someone the room has and the call never had.
      all.add("person-nobody");
      s = await server();
      await waitFor("them to be out", () => all.size === 2);
      expect(rooms.out.toSorted()).toStrictEqual(
        ["person-nobody", who.id].toSorted()
      );
      boss = await s.page(owner);
      await expect(now(id)).resolves.toHaveLength(2);
      await expect(left()).resolves.toStrictEqual([
        { id: call.id, state: "open" },
      ]);
    }, 60_000);

    it("finds out, at the start, who was leaving or changing devices when the server stopped", async () => {
      const { all, call, id, mine, who } = await busy();
      await stopAll();
      // Both changes committed, and the room heard of neither.
      await sql.query(
        "DELETE FROM call_people WHERE call_id = $1 AND person_id = $2",
        [call.id, member.id]
      );
      const phone = `${who.id}-phone`;
      await sql.query(
        "INSERT INTO person_keys (hash, person_id, created_at) VALUES ($1, $2, 1)",
        [phone, who.id]
      );
      await sql.query(
        "UPDATE call_people SET device = $3 WHERE call_id = $1 AND person_id = $2",
        [call.id, who.id, deviceIdFromHash(phone)]
      );
      rooms.away.add(who.id);
      s = await server();
      await waitFor("the one who left to be out", () => !all.has(member.id));
      // Their old device gets no line, and the new one never came.
      await expect(
        s.calls.admit(
          {
            device: deviceIdFromHash(`${who.id}-laptop`),
            personId: who.id,
          },
          at(mine)
        )
      ).resolves.toBeUndefined();
      ahead = 21_000;
      await s.calls.sweep();
      await waitFor("the old device to be out", () => !all.has(who.id));
      boss = await s.page(owner);
      await expect(now(id)).resolves.toStrictEqual([owner.id]);
    }, 60_000);

    it("never takes out whoever comes in while it asks a room who is there", async () => {
      const { all, call, id, mine, page, who } = await busy();
      await leave(page, mine);
      await waitFor("them to be out", () => !all.has(who.id));
      const told = rooms.out.length;
      const slow = new Gate();
      rooms.slow = slow;
      const rounds = () => rooms.asked.filter((one) => one === call.id).length;
      const before = rounds();
      await s.calls.sweep();
      await waitFor("the room to be asked", () => rounds() > before);
      await join(page, call);
      all.add(who.id);
      slow.open();
      // A second round starts only once the first one is over.
      await waitFor("another round", async () => {
        await s.calls.sweep();
        return rounds() > before + 1;
      });
      expect(rooms.out.slice(told)).toStrictEqual([]);
      await expect(now(id)).resolves.toHaveLength(3);
    }, 60_000);

    it("doesn't wait for a slow room to start, nor to take people out or miss a call", async () => {
      const closing = await start(boss, await room());
      const { id, who } = await busy();
      rooms.stuck = true;
      await leave(boss, closing);
      await stopAll();
      rooms.stuck = false;
      const slow = new Gate();
      rooms.slow = slow;
      s = await server();
      boss = await s.page(owner);
      other = await s.page(member);
      const ring = await pair();
      await start(boss, ring);
      ahead = CALLS.ringMs + 1000;
      await s.calls.sweep();
      await waitFor("the missed call", () =>
        heard(other, ring).some((e) => e.type === "call_ended")
      );
      await boss.call("setChannelPeople", {
        id,
        people: [owner.id, member.id],
      });
      await waitFor("them to be out", async () => {
        const people = await now(id);
        return !people.includes(who.id);
      });
      // All of it with that first room still there.
      expect(rooms.there).toContain(closing.id);
      slow.open();
    }, 60_000);

    it("counts someone as gone only after a while without a line", async () => {
      const { id, who } = await busy();
      rooms.away.add(who.id);
      await s.calls.sweep();
      ahead = 19_000;
      await s.calls.sweep();
      await expect(now(id)).resolves.toHaveLength(3);
      // Back in time: the wait starts over.
      rooms.away.clear();
      await s.calls.sweep();
      rooms.away.add(who.id);
      ahead = 30_000;
      await s.calls.sweep();
      await expect(now(id)).resolves.toHaveLength(3);
      ahead = 51_000;
      await s.calls.sweep();
      await expect(now(id)).resolves.toStrictEqual(
        [member.id, owner.id].toSorted()
      );
    }, 60_000);

    it("ends a call whose room is gone, and none because the media server doesn't answer", async () => {
      const { call, id } = await busy();
      rooms.down = true;
      await looked(call);
      await expect(now(id)).resolves.toHaveLength(3);
      rooms.down = false;
      rooms.there.delete(call.id);
      // The look under way may have asked before that.
      await waitFor("the end", async () => {
        await s.calls.sweep();
        return heard(other, id).some((e) => e.type === "call_ended");
      });
      await allGone();
    }, 60_000);

    it("lets into the room only the page each person last came in from, with its device", async () => {
      const { mine, page, who } = await busy();
      const laptop = {
        device: deviceIdFromHash(`${who.id}-laptop`),
        personId: who.id,
      };
      const phone = { ...laptop, device: deviceIdFromHash(`${who.id}-phone`) };
      const admit = async (
        one: typeof laptop,
        entered: EnteredCall
      ): Promise<string | undefined> => await s.calls.admit(one, at(entered));
      await expect(admit(laptop, mine)).resolves.toBe(who.name);
      await expect(admit(phone, mine)).resolves.toBeUndefined();

      // Another tab of the same browser: the first one is out, and stays out.
      const tab = await join(page, mine);
      await waitFor("the first tab to be out", () => rooms.out.length === 1);
      await expect(admit(laptop, mine)).resolves.toBeUndefined();
      await expect(admit(laptop, tab)).resolves.toBe(who.name);
      await leave(page, mine);
      await expect(admit(laptop, tab)).resolves.toBe(who.name);

      // Whoever loses their place is out, whatever the room says of it.
      const second = await s.page(who, { device: `${who.id}-phone` });
      rooms.stuck = true;
      const moved = await join(second, mine);
      await waitFor("the second tab to be out", () => rooms.out.length === 2);
      rooms.stuck = false;
      await expect(admit(laptop, tab)).resolves.toBeUndefined();
      await expect(admit(laptop, moved)).resolves.toBeUndefined();
      await expect(admit(phone, moved)).resolves.toBe(who.name);
      await leave(second, moved);
      await expect(admit(phone, moved)).resolves.toBeUndefined();
      await expect(
        s.calls.admit(phone, { callId: "missing", entry: moved.entry })
      ).resolves.toBeUndefined();
    }, 60_000);

    it("keeps whoever is let in again by the time they would be taken out, and gives them the whole time again", async () => {
      const { id, mine, who } = await busy();
      rooms.away.add(who.id);
      await s.calls.sweep();
      ahead = 21_000;
      // Right after the sweep looked, the door is letting them in: it has the
      // conversation, and waits for their devices. Taking them out has to wait
      // for it, and nobody has said yet that they have a line.
      const device = deviceIdFromHash(`${who.id}-laptop`);
      const takeOut = s.calls.leaveCall.bind(s.calls);
      let back: string | undefined;
      vi.spyOn(s.calls, "leaveCall").mockImplementationOnce(async (...args) => {
        const c = await sql.connect();
        try {
          await c.query("BEGIN");
          await c.query("LOCK TABLE person_keys IN ACCESS EXCLUSIVE MODE");
          const admitted = s.calls.admit(
            { device, personId: who.id },
            at(mine)
          );
          await waiting(1);
          const out = takeOut(...args);
          await waiting(2);
          await c.query("COMMIT");
          [back] = await Promise.all([admitted, out]);
        } finally {
          c.release(true);
        }
      });
      await s.calls.sweep();
      expect(back).toBe(who.name);
      await expect(now(id)).resolves.toHaveLength(3);
      expect(rooms.out).toStrictEqual([]);
      // Their line falls before the next look.
      ahead = 26_000;
      await s.calls.sweep();
      ahead = 45_000;
      await s.calls.sweep();
      await expect(now(id)).resolves.toHaveLength(3);
      ahead = 47_000;
      await s.calls.sweep();
      await expect(now(id)).resolves.toHaveLength(2);
    }, 60_000);

    it("takes out for being away a page that only asks whether it may come in", async () => {
      const { id, mine, who } = await busy();
      const device = deviceIdFromHash(`${who.id}-laptop`);
      const may = async (entered: EnteredCall): Promise<boolean> =>
        await s.calls.mayEnter({ device, personId: who.id }, at(entered));
      rooms.away.add(who.id);
      await s.calls.sweep();
      ahead = 19_000;
      await expect(may(mine)).resolves.toBeTruthy();
      ahead = 21_000;
      await s.calls.sweep();
      await expect(now(id)).resolves.toHaveLength(2);
      await expect(may(mine)).resolves.toBeFalsy();
    }, 60_000);

    it("gives whoever comes in again the whole time to connect", async () => {
      const { id, page, mine, who } = await busy();
      rooms.away.add(who.id);
      await s.calls.sweep();
      ahead = 19_000;
      await s.calls.sweep();
      await join(page, mine);
      ahead = 25_000;
      await s.calls.sweep();
      await expect(now(id)).resolves.toHaveLength(3);
      ahead = 46_000;
      await s.calls.sweep();
      await expect(now(id)).resolves.toHaveLength(2);
    }, 60_000);

    it("tells whoever comes to a channel of the call going on there", async () => {
      const id = await room();
      const call = await start(boss, id);
      await boss.call("setChannelPeople", {
        id,
        people: [owner.id, member.id, third.id],
      });
      await waitFor("the news", () => heard(outside, id).length === 1);
      expect(heard(outside, id)).toStrictEqual([
        { call: known(call), conversationId: id, type: "call" },
      ]);
      await outside.call("joinCall", { callId: call.id });
      await expect(now(id)).resolves.toStrictEqual(
        [owner.id, third.id].toSorted()
      );
    }, 60_000);

    it.each<[string, (c: PoolClient, id: string) => Promise<unknown>]>([
      [
        "a removal from the channel",
        async (c, id) => {
          await c.query(
            "SELECT 1 FROM conversations WHERE id = $1 FOR NO KEY UPDATE",
            [id]
          );
          await c.query(
            "DELETE FROM conversation_people WHERE conversation_id = $1 AND person_id = $2",
            [id, member.id]
          );
        },
      ],
      [
        "a change of what members may do",
        async (c) => {
          await lockAdministration(c);
          await c.query("UPDATE member_permissions SET permissions = '{}'");
        },
      ],
    ])(
      "waits for %s under way before letting anyone in",
      async (_what, change) => {
        const id = await room();
        const call = await start(boss, id);
        const c = await sql.connect();
        try {
          await c.query("BEGIN");
          await change(c, id);
          const asked = refusal(other.call("joinCall", { callId: call.id }));
          await waitFor("the question to wait", async () => {
            const { rowCount } = await sql.query(
              "SELECT 1 FROM pg_locks WHERE NOT granted"
            );
            return rowCount !== 0;
          });
          await c.query("COMMIT");
          await expect(asked).resolves.not.toBe("ok");
        } finally {
          c.release(true);
          await sql.query(
            "UPDATE member_permissions SET permissions = '{post,talk_to_agents,dm_agents,create_channels}'"
          );
        }
        await expect(now(id)).resolves.toStrictEqual([owner.id]);
      },
      60_000
    );

    // The member's answer to a call: "ok", or why not.
    const enter = async (call: Call): Promise<string> =>
      await refusal(other.call("joinCall", { callId: call.id }));

    it("lets someone in or not, and never halfway, when the ringing ends, they decline or are taken out at that moment", async () => {
      const phone = await s.page(member, { device: "member-phone" });
      const ring = await pair();
      const settled = async (
        call: EnteredCall,
        entered: string
      ): Promise<void> => {
        expect(["ok", L("core.calls.gone")]).toContain(entered);
        await expect(now(ring)).resolves.toStrictEqual(
          entered === "ok" ? [owner.id, member.id].toSorted() : []
        );
        await leave(boss, call);
        await allGone();
      };
      for (let round = 0; round < 6; round += 1) {
        /* oxlint-disable no-await-in-loop -- one race after another, on the same conversation */
        ahead = 0;
        const late = await start(boss, ring);
        ahead = CALLS.ringMs + 1000;
        const answers = await Promise.all(
          round % 2 === 0
            ? [enter(late), s.calls.sweep()]
            : [s.calls.sweep(), enter(late)]
        );
        await settled(late, String(answers[round % 2]));

        const declined = await start(boss, ring);
        const [entered] = await Promise.all([
          enter(declined),
          phone.call("declineCall", { callId: declined.id }),
        ]);
        await settled(declined, entered);

        const id = await room();
        const call = await start(boss, id);
        await Promise.all([
          enter(call),
          boss.call("setChannelPeople", { id, people: [owner.id] }),
        ]);
        await waitFor("only the owner", async () => {
          const people = await now(id);
          return people.length === 1;
        });
        await leave(boss, call);
        await allGone();
        /* oxlint-enable no-await-in-loop */
      }
    }, 120_000);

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
