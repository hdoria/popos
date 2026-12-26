// What a page or file reading waits on besides the other readers
// (src/server/document-reader.ts): a turn of the server's heavy work and room
// in its memory, for a time, after which its person is told the readers are
// busy. The reader here is a small process that answers at once.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { ReadersBusy } from "../src/core/postgres/readers-busy";
import {
  documentReader,
  linkReader,
  readersWaitOn,
  serverReadings,
} from "../src/server/document-reader";
import { turns as turnsOf } from "../src/server/opening-turns";
import type { Turns } from "../src/server/opening-turns";
import { ANY_DESTINATION } from "../src/shared/destinations";
import { L } from "../src/shared/lang";

const BUSY = L("core.postgresDocuments.readersBusy");
const LONG = 60_000;
let entry = "";
let slow = "";
let slower = "";
let never = "";
let free = (): void => {};
// How the last turn was given back.
let unused: boolean | undefined;

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), "reader-leave-"));
  entry = path.join(dir, "reader.mjs");
  // Answers the name of what it was given, and stays until it is ended.
  writeFileSync(
    entry,
    'process.once("message", (asked) => { process.send("read " + asked.name); });\nsetInterval(() => {}, 1000);\n'
  );
  // And one that takes a second and a half.
  slower = path.join(dir, "slower.mjs");
  writeFileSync(
    slower,
    'process.once("message", (asked) => { setTimeout(() => process.send("read " + asked.name), 1500); });\nsetInterval(() => {}, 1000);\n'
  );
  // One that never answers. It writes which process it is where its file's name says.
  never = path.join(dir, "never.mjs");
  writeFileSync(
    never,
    'import { renameSync, writeFileSync } from "node:fs";\nprocess.once("message", ({ name }) => { writeFileSync(name + ".new", String(process.pid)); renameSync(name + ".new", name); });\nsetInterval(() => {}, 1000);\n'
  );
  // The same after half a second, as a reading that takes its time.
  slow = path.join(dir, "slow.mjs");
  writeFileSync(
    slow,
    'process.once("message", (asked) => { setTimeout(() => process.send("read " + asked.name), 500); });\nsetInterval(() => {}, 1000);\n'
  );
});

afterEach(() => {
  free();
});

// The server's side: whether it has room, and a turn that comes after a while.
const serverWith = (o: {
  room: () => boolean;
  turnAfterMs?: number;
  waitMs: number;
}) => {
  const turns = { given: 0, taken: 0 };
  const turn = async () => {
    await wait(o.turnAfterMs ?? 0);
    turns.taken += 1;
    let given = false;
    return (left?: boolean) => {
      turns.given += given ? 0 : 1;
      given = true;
      unused = left;
    };
  };
  // A file waits for a turn, and a page first for a place to be downloaded.
  free = readersWaitOn({
    download: turn,
    room: o.room,
    turn,
    waitMs: o.waitMs,
  });
  return turns;
};

const read = async (): Promise<string> =>
  await documentReader(entry)("a.txt", Buffer.from("a"));

describe("what a reading waits on", () => {
  it(
    "reads at once with room and a turn, and gives the turn back",
    async () => {
      const turns = serverWith({ room: () => true, waitMs: LONG });
      await expect(read()).resolves.toBe("read a.txt");
      expect(turns).toStrictEqual({ given: 1, taken: 1 });
    },
    LONG
  );

  it(
    "starts no reader while the server has no room, and says the readers are busy after its wait",
    async () => {
      const turns = serverWith({ room: () => false, waitMs: 400 });
      const began = Date.now();
      const refused = read();
      await expect(refused).rejects.toThrow(BUSY);
      // A refusal of its own kind: an agent is told to try again (web-use.ts).
      await expect(refused).rejects.toBeInstanceOf(ReadersBusy);
      expect(Date.now() - began).toBeGreaterThanOrEqual(390);
      expect(turns.taken).toBe(0);
    },
    LONG
  );

  it(
    "reads as soon as there is room again",
    async () => {
      let room = false;
      const turns = serverWith({ room: () => room, waitMs: LONG });
      const reading = read();
      await wait(600);
      expect(turns.taken).toBe(0);
      room = true;
      await expect(reading).resolves.toBe("read a.txt");
    },
    LONG
  );

  it(
    "gives back a turn that came after the room went, and waits again",
    async () => {
      let room = true;
      const turns = serverWith({
        room: () => room,
        turnAfterMs: 300,
        waitMs: LONG,
      });
      const reading = read();
      await wait(100);
      room = false;
      await wait(900);
      expect(turns).toStrictEqual({ given: 1, taken: 1 });
      room = true;
      await expect(reading).resolves.toBe("read a.txt");
      expect(turns).toStrictEqual({ given: 2, taken: 2 });
    },
    LONG
  );

  it(
    "says the readers are busy when its turn does not come in time, and gives it back when it comes",
    async () => {
      const turns = serverWith({
        room: () => true,
        turnAfterMs: 800,
        waitMs: 200,
      });
      await expect(read()).rejects.toThrow(BUSY);
      expect(turns.taken).toBe(0);
      await wait(900);
      expect(turns).toStrictEqual({ given: 1, taken: 1 });
      // Unused: it goes to the next reading in line.
      expect(unused).toBeTruthy();
    },
    LONG
  );

  it(
    "tells whoever asked for a link the same in the links' words",
    async () => {
      serverWith({ room: () => false, waitMs: 200 });
      await expect(
        linkReader(entry)("https://example.com/", ANY_DESTINATION)
      ).rejects.toThrow(L("core.postgresWiki.linksBusy"));
    },
    LONG
  );

  it(
    "lets go of a reading whose asker left while it waited for its turn, and gives the turn back when it comes",
    async () => {
      const turns = serverWith({
        room: () => true,
        turnAfterMs: 2000,
        waitMs: LONG,
      });
      const asker = new AbortController();
      const reading = linkReader(entry)(
        "https://example.com/",
        ANY_DESTINATION,
        asker.signal
      );
      await wait(100);
      asker.abort();
      await expect(
        Promise.race([reading, wait(1000).then(() => "still waiting")])
      ).resolves.toBeUndefined();
      await wait(2200);
      expect(turns).toStrictEqual({ given: 1, taken: 1 });
    },
    LONG
  );

  it(
    "lets go of a reading whose asker left while it waited for room, and tells it nothing",
    async () => {
      const turns = serverWith({ room: () => false, waitMs: LONG });
      const asker = new AbortController();
      const reading = linkReader(entry)(
        "https://example.com/",
        ANY_DESTINATION,
        asker.signal
      );
      await wait(100);
      asker.abort();
      await expect(
        Promise.race([reading, wait(2000).then(() => "still waiting")])
      ).resolves.toBeUndefined();
      expect(turns.taken).toBe(0);
    },
    LONG
  );

  it(
    "ends the reader of a file nobody waits for any more, or takes it out of the line, and gives each turn back once",
    async () => {
      const turns = turnsOf(1);
      let given = 0;
      free = readersWaitOn({
        download: async () => await turns.take("a page", LONG),
        room: () => true,
        turn: async () => {
          const give = await turns.take("a file", LONG);
          return (left) => {
            given += 1;
            give(left);
          };
        },
        waitMs: LONG,
      });
      const stop = new AbortController();
      const reader = documentReader(never);
      const file = Buffer.from("a");
      const opened = path.join(
        mkdtempSync(path.join(tmpdir(), "opened-")),
        "a"
      );
      const opening = reader(opened, file, stop.signal);
      await vi.waitUntil(() => existsSync(opened), { timeout: 20_000 });
      const inLine = reader(`${opened}-behind`, file, stop.signal);
      stop.abort();
      await expect(
        Promise.race([
          Promise.all([opening, inLine]),
          wait(10_000).then(() => "still waiting"),
        ])
      ).resolves.toStrictEqual(["", ""]);
      expect(() =>
        process.kill(Number(readFileSync(opened, "utf-8")), 0)
      ).toThrow("ESRCH");
      expect(existsSync(`${opened}-behind`)).toBeFalsy();
      await vi.waitUntil(() => given === 2, { timeout: 20_000 });
      // The next one has its turn.
      await expect(read()).resolves.toBe("read a.txt");
      expect(given).toBe(3);
    },
    LONG
  );

  it(
    "waits only on the other readers when no server says otherwise",
    async () => {
      serverWith({ room: () => false, waitMs: LONG });
      free();
      await expect(read()).resolves.toBe("read a.txt");
    },
    LONG
  );
});

// The turns two openings at once take, and how many of them readings hold.
const counted = () => {
  const all = turnsOf(2);
  const seen = { held: 0, most: 0 };
  const openings: Turns = {
    ...all,
    take: async (who, limitMs) => {
      const give = await all.take(who, limitMs);
      seen.held += 1;
      seen.most = Math.max(seen.most, seen.held);
      return (given) => {
        seen.held -= 1;
        give(given);
      };
    },
  };
  return { openings, seen };
};

describe("the readings of a server", () => {
  const file = Buffer.from("a");

  it(
    "are read one at a time, though two turns are free",
    async () => {
      const { openings, seen } = counted();
      free = readersWaitOn(
        serverReadings(openings, {
          downloads: turnsOf(1),
          room: () => true,
          turnMs: LONG,
          waitMs: LONG,
        })
      );
      const reader = documentReader(slow);
      await expect(
        Promise.all([reader("a.txt", file), reader("b.txt", file)])
      ).resolves.toStrictEqual(["read a.txt", "read b.txt"]);
      expect(seen).toStrictEqual({ held: 0, most: 1 });
    },
    LONG
  );

  it(
    "tell a second one the readers are busy when the first takes longer than its wait, and read the next",
    async () => {
      const { openings, seen } = counted();
      free = readersWaitOn(
        serverReadings(openings, {
          downloads: turnsOf(1),
          room: () => true,
          turnMs: LONG,
          waitMs: 200,
        })
      );
      const reader = documentReader(slow);
      const first = reader("a.txt", file);
      await expect(reader("b.txt", file)).rejects.toThrow(BUSY);
      await expect(first).resolves.toBe("read a.txt");
      // The turn that came late for the second was passed on.
      await expect(reader("c.txt", file)).resolves.toBe("read c.txt");
      expect(seen).toStrictEqual({ held: 0, most: 1 });
    },
    LONG
  );

  it(
    "count a reading's wait from when it was asked for, the time behind the other readers included",
    async () => {
      const { openings } = counted();
      free = readersWaitOn(
        serverReadings(openings, {
          downloads: turnsOf(1),
          room: () => true,
          turnMs: LONG,
          waitMs: 1200,
        })
      );
      // The first reads for a second and a half. The second waits for its
      // turn. The third waits for a reader to be free, and gets one when the
      // second gives up: by then its own wait is over too.
      const first = documentReader(slower)("a.txt", file);
      const second = documentReader(slower)("b.txt", file);
      const third = documentReader(slower)("c.txt", file);
      await expect(second).rejects.toThrow(BUSY);
      await expect(third).rejects.toThrow(BUSY);
      await expect(first).resolves.toBe("read a.txt");
    },
    LONG
  );
});
