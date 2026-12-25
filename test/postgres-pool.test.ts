// The connections to PostgreSQL when they are lost (openPool, in src/core/postgres/installation.ts), against a server
// that only takes and ends them. The same on a real one, at each step of the server's start, is in
// test/postgres-proof.test.ts.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import type { Pool, PoolClient } from "pg";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { openPool, whyLost } from "../src/core/postgres/installation";
import { fakePostgres } from "./helpers/fake-postgres";
import type { FakePostgres } from "./helpers/fake-postgres";

const LINE = "[server] lost a connection to PostgreSQL:";
const WORDS = "terminating connection of ana@example.com";

// What a query on a connection fails with, and the connection given back.
const failureOn = async (client: PoolClient): Promise<unknown> => {
  try {
    return await client.query("SELECT 1");
  } catch (error) {
    return error;
  } finally {
    client.release();
  }
};

describe("a connection to PostgreSQL that is lost", () => {
  let server: FakePostgres;
  let pool: Pool;
  let log: string[];
  let clock = 0;

  beforeEach(async () => {
    clock = 5_000_000;
    log = [];
    vi.spyOn(console, "error").mockImplementation((...said: unknown[]) => {
      log.push(said.map(String).join(" "));
    });
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    server = await fakePostgres();
    pool = openPool(server.connection);
  });

  afterEach(async () => {
    await pool.end();
    await server.close();
    vi.restoreAllMocks();
  });

  const take = async (count: number): Promise<PoolClient[]> =>
    await Promise.all(
      Array.from({ length: count }, async () => await pool.connect())
    );
  const allGone = async (): Promise<void> => {
    await expect.poll(() => server.open.length).toBe(0);
  };
  const fall = async (code: string): Promise<void> => {
    const [client] = await take(1);
    server.end(code, WORDS);
    await failureOn(client!);
    await allGone();
  };
  // A query refused for itself, on a connection that goes on.
  const refuse = async (code: string): Promise<void> => {
    const [client] = await take(1);
    const before = server.queries();
    const running = client!.query("SELEC 1");
    await expect.poll(() => server.queries()).toBe(before + 1);
    server.fail(code, WORDS);
    await expect(running).rejects.toSatisfy(
      (error) => whyLost(pool, error) === undefined
    );
    client!.release();
  };

  it("is told once, with the database's code, when all of them fall together", async () => {
    const [idle, alsoIdle, ...held] = await take(6);
    idle?.release();
    alsoIdle?.release();
    server.end("57P01", WORDS);
    await allGone();
    const failed = await Promise.all(held.map(failureOn));
    expect(log).toStrictEqual([`${LINE} 57P01`]);
    expect(failed.map((error) => whyLost(pool, error))).toStrictEqual(
      held.map(() => "57P01")
    );
    // The pool goes on with new connections.
    const [again] = await take(1);
    again?.release();
    expect(server.open).toHaveLength(1);
  });

  it("is told again after a minute, and at once when the reason is another", async () => {
    await fall("57P01");
    clock += 59_999;
    await fall("57P01");
    await fall("57P02");
    expect(log).toStrictEqual([`${LINE} 57P01`, `${LINE} 57P02`]);
    clock += 1;
    await fall("57P01");
    expect(log).toHaveLength(3);
  });

  it("is told with the code the running statement took", async () => {
    const [client] = await take(1);
    const alone = pool.query("SELECT 2");
    const running = client!.query("SELECT 1");
    await expect.poll(() => server.queries()).toBe(2);
    server.end("57P01", WORDS);
    await Promise.all([
      expect(running).rejects.toMatchObject({ code: "57P01" }),
      expect(alone).rejects.toMatchObject({ code: "57P01" }),
    ]);
    await allGone();
    client!.release();
    expect(log).toStrictEqual([`${LINE} 57P01`]);
  });

  it("is told with the code a crash gives, which comes as a notice", async () => {
    const [between, during] = await take(2);
    const running = failureOn(during!);
    await expect.poll(() => server.queries()).toBe(1);
    server.crash("57P02", WORDS);
    expect(whyLost(pool, await running)).toBe("57P02");
    await allGone();
    expect(whyLost(pool, await failureOn(between!))).toBe("57P02");
    expect(log).toStrictEqual([`${LINE} 57P02`]);
  });

  it("is told with the network's code, or that there was none", async () => {
    const [reset] = await take(1);
    server.open[0]?.resetAndDestroy();
    await expect.poll(() => log).toStrictEqual([`${LINE} ECONNRESET`]);
    expect(whyLost(pool, await failureOn(reset!))).toBe("ECONNRESET");

    const [closed] = await take(1);
    server.open[0]?.destroy();
    await expect.poll(() => log.at(-1)).toBe(`${LINE} no code given`);
    expect(whyLost(pool, await failureOn(closed!))).toBe("no code given");
  });

  it("never tells what isn't a code", async () => {
    await fall(WORDS);
    expect(log).toStrictEqual([`${LINE} no code given`]);
  });

  it("isn't the reason of what failed for another", async () => {
    // Lost while idle: whoever comes next gets a new connection, and its failure is its own.
    const [idle] = await take(1);
    idle?.release();
    server.end("57P01", WORDS);
    await allGone();
    await expect.poll(() => log).toHaveLength(1);
    expect(whyLost(pool, new Error("Migration 3 changed"))).toBeUndefined();

    // The query was wrong, and its connection is still up. Class 08 has such a code too.
    await refuse("42601");
    await refuse("08P01");
    expect(server.open).toHaveLength(1);
    const unreadable = Object.assign(new Error("denied"), { code: "EACCES" });
    expect(whyLost(pool, unreadable)).toBeUndefined();
    expect(log).toHaveLength(1);
  });
});

describe("where connections to PostgreSQL are made", () => {
  const SRC = path.join(import.meta.dirname, "..", "src");
  // Anything of the driver beyond its types, however it is brought in.
  const DRIVER =
    /(?:^|\n)\s*(?:import|export)\s+(?!type\b)(?:[^'";]*?\sfrom\s+)?["']pg(?:-pool)?["']|(?:import|require)\(\s*["']pg(?:-pool)?["']\s*\)/u;

  it("is installation.ts alone, and instance-lock.ts for the lock's own", () => {
    const files = readdirSync(SRC, { recursive: true, encoding: "utf-8" })
      .filter((file) => /\.[cm]?[jt]sx?$/u.test(file))
      .map((file) => path.join(SRC, file));
    const using = files.filter((file) =>
      DRIVER.test(readFileSync(file, "utf-8"))
    );
    expect(
      using
        .map((file) => path.relative(SRC, file).split(path.sep).join("/"))
        .toSorted()
    ).toStrictEqual([
      "core/postgres/installation.ts",
      "server/instance-lock.ts",
    ]);
    expect(
      readFileSync(path.join(SRC, "server", "instance-lock.ts"), "utf-8")
    ).not.toMatch(/new (?:pg\.)?Pool\b/u);
  });
});
