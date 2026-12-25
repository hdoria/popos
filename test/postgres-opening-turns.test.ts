// Many pages opening together on PostgreSQL: their openings are read a few at
// a time, in the order they were asked for, through signed-in pages. Real
// PostgreSQL in Docker: only with POSTGRES_PROOF=1.

/* oxlint-disable no-await-in-loop -- one scenario's steps go in order */
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { serveChannels } from "../src/server/postgres-channels";
import { PostgresChatPages } from "../src/server/postgres-chat";
import { L } from "../src/shared/lang";
import type { Snapshot } from "../src/shared/rpc";
import type { Person } from "../src/shared/types";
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

// Backends that wait for the table every opening reads last: the openings
// being read right now.
const WAITING = `FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
  WHERE c.relname = 'message_reactions' AND NOT l.granted`;

describe.skipIf(process.env.POSTGRES_PROOF !== "1")(
  "openings read a few at a time on PostgreSQL",
  () => {
    let alpha: ProofInstallation;
    let root = "";
    let sql: Pool;
    const pools: Pool[] = [];
    const running: {
      http: Server;
      list: Page[];
      pages: PostgresChatPages;
    }[] = [];
    const letGo: (() => Promise<void>)[] = [];

    const server = async (atOnce: number, turnMs?: number) => {
      const pool = await startInstallation(alpha);
      pools.push(pool);
      const pages = new PostgresChatPages(pool, revocationsOf(alpha), {
        installation: { name: "Pomar" },
        log: () => {},
        openings: { atOnce, ...(turnMs === undefined ? {} : { turnMs }) },
      });
      serveChannels(pages, pool);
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
        // Asks for a page's opening and returns once the server took the
        // request, without waiting for the opening.
        ask: async (page: Page, who: Person): Promise<void> => {
          const taken = await fetch(
            `${base}/rpc?c=${encodeURIComponent(page.id)}`,
            {
              body: JSON.stringify({ id: 1, method: "snapshot", params: {} }),
              headers: {
                "content-type": "application/json",
                origin: base,
                "x-person": who.id,
              },
              method: "POST",
            }
          );
          expect(taken.status).toBe(204);
        },
        // `late`: its opening not asked for yet.
        page: async (who: Person, late = false): Promise<Page> => {
          const page = await openPage(base, { "x-person": who.id }, late);
          one.list.push(page);
          return page;
        },
      };
    };

    // Every opening stops where it reads the reactions, until what this
    // returns is called.
    const hold = async (): Promise<() => Promise<void>> => {
      const client = await sql.connect();
      await client.query(
        "BEGIN; LOCK TABLE message_reactions IN ACCESS EXCLUSIVE MODE"
      );
      let held = true;
      const open = async (): Promise<void> => {
        if (!held) {
          return;
        }
        held = false;
        await client.query("COMMIT");
        client.release();
      };
      letGo.push(open);
      return open;
    };
    const reading = async (): Promise<number> => {
      const { rows } = await sql.query<{ n: number }>(
        `SELECT count(*)::int AS n ${WAITING}`
      );
      return rows[0]?.n ?? 0;
    };
    const reads = async (n: number): Promise<void> => {
      await waitFor(`${n} openings being read`, async () => {
        const now = await reading();
        return now === n;
      });
    };
    // The most being read at once over a while: long enough for one that was
    // let in by mistake to reach the database.
    const mostRead = async (): Promise<number> => {
      let most = 0;
      for (let i = 0; i < 12; i += 1) {
        most = Math.max(most, await reading());
        await wait(40);
      }
      return most;
    };

    beforeAll(async () => {
      root = path.join(mkdtempSync(path.join(tmpdir(), "pg-turns-")), "proof");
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

    afterEach(async () => {
      for (const open of letGo.splice(0)) {
        await open();
      }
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
      await Promise.all(
        pools.map(async (pool) => {
          await pool.end();
        })
      );
      await sql?.end();
      if (root && existsSync(path.join(root, "proof.json"))) {
        await cleanProof(root);
      }
      if (root) {
        discardRevocations(defaultRevocations(root));
      }
    }, 120_000);

    it("reads no more openings at once than it was told, and all of them in the end", async () => {
      const s = await server(2);
      const open = await hold();
      const people = [owner, member, owner, member, owner];
      const pages: Page[] = [];
      for (const who of people) {
        pages.push(await s.page(who, true));
      }
      const asked = pages.map(
        async (page) => await page.call<Snapshot>("snapshot", {})
      );
      await reads(2);
      await expect(mostRead()).resolves.toBe(2);

      await open();
      const openings = await Promise.all(asked);
      expect(openings.map((o) => o.you)).toStrictEqual(people.map((p) => p.id));
    }, 60_000);

    it("reads nothing for a page that left while its opening waited", async () => {
      const s = await server(1);
      await hold();
      const first = await s.page(owner, true);
      const asked = first.call<Snapshot>("snapshot", {});
      await reads(1);
      const gone = await s.page(member, true);
      await s.ask(gone, member);
      await expect(mostRead()).resolves.toBe(1);
      gone.close();
      await waitFor("the line's end", () => gone.ended());
      await wait(200);

      // The first one fails: the turn passes to a line that is no longer there.
      await sql.query(`SELECT pg_cancel_backend(l.pid) ${WAITING}`);
      await expect(asked).rejects.toThrow(
        L("server.postgresChat.couldntAnswerTryAgain")
      );
      await expect(mostRead()).resolves.toBe(0);
    }, 60_000);

    it("gives the turn to the next page when an opening fails", async () => {
      const s = await server(1);
      const open = await hold();
      const first = await s.page(owner, true);
      const failed = first.call<Snapshot>("snapshot", {});
      await reads(1);
      const next = await s.page(member, true);
      const asked = next.call<Snapshot>("snapshot", {});
      await expect(mostRead()).resolves.toBe(1);

      await sql.query(`SELECT pg_cancel_backend(l.pid) ${WAITING}`);
      await expect(failed).rejects.toThrow(
        L("server.postgresChat.couldntAnswerTryAgain")
      );
      await reads(1);
      await open();
      const opening = await asked;
      expect(opening.you).toBe(member.id);
    }, 60_000);

    it("lets the next page in when an opening keeps its turn too long", async () => {
      const s = await server(1, 300);
      const open = await hold();
      const stuck = await s.page(owner, true);
      const slow = stuck.call<Snapshot>("snapshot", {});
      await reads(1);
      const next = await s.page(member, true);
      const asked = next.call<Snapshot>("snapshot", {});
      // The first is still being read: the second joins it once the limit passed.
      await reads(2);

      await open();
      const openings = await Promise.all([slow, asked]);
      expect(openings.map((o) => o.you)).toStrictEqual([owner.id, member.id]);
    }, 60_000);

    it("never shows a channel its person was taken out of while the opening waited", async () => {
      const s = await server(1);
      const boss = await s.page(owner);
      const words = "only for whoever is in the room";
      const room = await boss.call<string>("createChannel", {
        name: "room",
        people: [owner.id, member.id],
      });
      await boss.call("sendMessage", { conversationId: room, text: words });
      const before = await s.page(member);
      const seen = await before.call<Snapshot>("snapshot", {});
      expect(seen.conversations.map((c) => c.id)).toContain(room);

      const open = await hold();
      const first = await s.page(owner, true);
      const ahead = first.call<Snapshot>("snapshot", {});
      await reads(1);
      const late = await s.page(member, true);
      const asked = late.call<Snapshot>("snapshot", {});
      // In line, not in the database: what it reads, it reads after the change below.
      await expect(mostRead()).resolves.toBe(1);
      await boss.call("setChannelPeople", { id: room, people: [owner.id] });

      await open();
      await ahead;
      const opening = await asked;
      expect(opening.you).toBe(member.id);
      expect(opening.conversations.map((c) => c.id)).not.toContain(room);
      expect(JSON.stringify(opening)).not.toContain(words);
    }, 60_000);
  }
);
