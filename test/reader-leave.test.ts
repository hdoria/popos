// What a page or file reading waits on besides the other readers
// (src/server/document-reader.ts): a turn of the server's heavy work and room
// in its memory, for a time, after which its person is told the readers are
// busy. The reader here is a small process that answers at once.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  documentReader,
  linkReader,
  readersWaitOn,
} from "../src/server/document-reader";
import { ANY_DESTINATION } from "../src/shared/destinations";
import { L } from "../src/shared/lang";

const BUSY = L("core.postgresDocuments.readersBusy");
const LONG = 60_000;
let entry = "";
let free = (): void => {};

beforeAll(() => {
  const dir = mkdtempSync(path.join(tmpdir(), "reader-leave-"));
  entry = path.join(dir, "reader.mjs");
  // Answers the name of what it was given, and stays until it is ended.
  writeFileSync(
    entry,
    'process.once("message", (asked) => { process.send("read " + asked.name); });\nsetInterval(() => {}, 1000);\n'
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
  free = readersWaitOn({
    room: o.room,
    turn: async () => {
      await wait(o.turnAfterMs ?? 0);
      turns.taken += 1;
      return () => {
        turns.given += 1;
      };
    },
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
      await expect(read()).rejects.toThrow(BUSY);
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
    "waits only on the other readers when no server says otherwise",
    async () => {
      serverWith({ room: () => false, waitMs: LONG });
      free();
      await expect(read()).resolves.toBe("read a.txt");
    },
    LONG
  );
});
