// A page is downloaded before it takes its turn (src/server/document-reader.ts):
// what is slow there is the site, and nobody else waits for it. The reader here
// is a small process whose site takes as long as the address says.
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import { afterEach, beforeAll, describe, expect, it, test, vi } from "vitest";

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

const LONG = 60_000;
const BUSY = L("core.postgresWiki.linksBusy");
const file = Buffer.from("a");
let dir = "";
let entry = "";
let free = (): void => {};

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "slow-links-"));
  entry = path.join(dir, "reader.mjs");
  // Writes which process it is where the address says, says that its page came
  // after `site` ms, and opens it in `open` ms once it is told to.
  writeFileSync(
    entry,
    `import { appendFileSync } from "node:fs";
process.once("message", (asked) => {
  if (asked.name) {
    if (asked.name === "log") appendFileSync(Buffer.from(asked.data).toString(), "asked " + process.pid + "\\n");
    setTimeout(() => process.send("read " + asked.name), Number(asked.name.split("-")[1] ?? 0));
    return;
  }
  const at = new URL(asked.url).searchParams;
  const note = (what) => { if (at.get("log")) appendFileSync(at.get("log"), what + " " + process.pid + "\\n"); };
  note("asked");
  setTimeout(() => {
    process.once("message", () => { note("open"); setTimeout(() => process.send({ title: "Page", text: "opened" }), Number(at.get("open") ?? 0)); });
    process.send("fetched");
    if (at.get("dies")) setTimeout(() => process.exit(), 200);
  }, Number(at.get("site") ?? 0));
});
process.once("disconnect", () => process.exit());
`
  );
});

afterEach(() => {
  free();
});

// A server as postgres-chat.ts has it, with how many hold a turn or a place.
const server = (
  o: {
    downloads?: number;
    // Told which was given back, as it is.
    given?: (name: "downloads" | "turns") => void;
    room?: (alone: boolean) => boolean;
    waitMs?: number;
  } = {}
) => {
  const seen = { downloads: 0, most: 0, turns: 0 };
  // Whose each place to be downloaded was, in the order they came.
  const places: string[] = [];
  const counting = (all: Turns, name: "downloads" | "turns"): Turns => ({
    ...all,
    take: async (who, limitMs) => {
      const give = await all.take(who, limitMs);
      seen[name] += 1;
      if (name === "downloads") {
        seen.most = Math.max(seen.most, seen.downloads);
        places.push(who);
      }
      let given = false;
      return (unused) => {
        if (!given) {
          seen[name] -= 1;
          o.given?.(name);
        }
        given = true;
        give(unused);
      };
    },
  });
  const openings = counting(turnsOf(2), "turns");
  free = readersWaitOn(
    serverReadings(openings, {
      downloads: counting(turnsOf(o.downloads ?? 1), "downloads"),
      room: o.room ?? (() => true),
      turnMs: LONG,
      waitMs: o.waitMs ?? LONG,
    })
  );
  return { openings, places, seen };
};

const page = (o: Record<string, number | string> = {}): string =>
  `https://example.com/?${new URLSearchParams(
    Object.entries(o).map(([name, value]) => [name, String(value)])
  ).toString()}`;
const OPENED = { text: "opened", title: "Page" };
const NOBODY = { downloads: 0, turns: 0 };

// A process may take its time to start.
const until = async (is: () => boolean): Promise<void> => {
  await vi.waitUntil(is, { timeout: 20_000 });
};

// Where a reader says what it did: each step, and which process it is.
const told = () => {
  const log = path.join(mkdtempSync(path.join(dir, "log-")), "steps");
  const lines = (): string[][] =>
    existsSync(log)
      ? readFileSync(log, "utf-8")
          .trim()
          .split("\n")
          .map((line) => line.split(" "))
      : [];
  return {
    alive: (): boolean => {
      try {
        return process.kill(Number(lines()[0]?.[1]), 0);
      } catch {
        return false;
      }
    },
    log,
    steps: (): (string | undefined)[] => lines().map(([step]) => step),
  };
};

describe("a slow site", () => {
  it(
    "keeps nobody's file waiting",
    async () => {
      const { seen } = server({ waitMs: 1000 });
      const asker = new AbortController();
      const slow = linkReader(entry)(
        page({ site: LONG }),
        ANY_DESTINATION,
        asker.signal
      );
      await until(() => seen.downloads === 1);
      await expect(documentReader(entry)("a.txt", file)).resolves.toBe(
        "read a.txt"
      );
      expect(seen.downloads).toBe(1);
      asker.abort();
      await expect(slow).resolves.toBeUndefined();
    },
    LONG
  );

  it(
    "takes neither of the turns the app's openings take",
    async () => {
      const { openings, seen } = server();
      const slow = linkReader(entry)(page({ site: 1500 }), ANY_DESTINATION);
      await until(() => seen.downloads === 1);
      const began = Date.now();
      const both = await Promise.all([
        openings.take("ana", LONG),
        openings.take("bia", LONG),
      ]);
      expect(Date.now() - began).toBeLessThan(1000);
      for (const give of both) {
        give();
      }
      await expect(slow).resolves.toStrictEqual(OPENED);
      expect(seen).toMatchObject(NOBODY);
    },
    LONG
  );

  it(
    "that never answers says what it did, and the next link is read after it",
    async () => {
      const { seen } = server();
      // Its reader gives a site half a second.
      const stalled = linkReader(entry, 500);
      const order: string[] = [];
      const read = async (name: string, reading: Promise<unknown>) => {
        const said = await reading;
        order.push(name);
        return said;
      };
      await expect(
        Promise.all([
          read("first", stalled(page({ site: LONG }), ANY_DESTINATION)),
          read("second", stalled(page({ site: LONG }), ANY_DESTINATION)),
          read("quick", linkReader(entry)(page(), ANY_DESTINATION)),
        ])
      ).resolves.toStrictEqual([undefined, undefined, OPENED]);
      expect(order).toStrictEqual(["first", "second", "quick"]);
      // One was downloaded at a time.
      expect(seen).toStrictEqual({ ...NOBODY, most: 1 });
    },
    LONG
  );

  it(
    "holds up a quick one no more where two are downloaded at a time",
    async () => {
      const { seen } = server({ downloads: 2 });
      const asker = new AbortController();
      const slow = linkReader(entry)(
        page({ site: LONG }),
        ANY_DESTINATION,
        asker.signal
      );
      await expect(
        linkReader(entry)(page(), ANY_DESTINATION)
      ).resolves.toStrictEqual(OPENED);
      asker.abort();
      await expect(slow).resolves.toBeUndefined();
      expect(seen).toStrictEqual({ ...NOBODY, most: 2 });
    },
    LONG
  );
});

describe("a page that came", () => {
  it(
    "waits for its turn to be opened, and leaves its place to the next as it is",
    async () => {
      const { openings, seen } = server();
      const [ana, bia] = await Promise.all([
        openings.take("ana", LONG),
        openings.take("bia", LONG),
      ]);
      const first = told();
      const reading = linkReader(entry)(
        page({ log: first.log, open: 4000 }),
        ANY_DESTINATION,
        undefined,
        undefined,
        "caio"
      );
      await until(() => first.steps().includes("asked"));
      await wait(300);
      expect(first.steps()).toStrictEqual(["asked"]);
      expect(seen.downloads).toBe(1);
      ana();
      await until(() => first.steps().includes("open"));
      expect(seen.downloads).toBe(0);
      // The next is downloaded while the first is opened, the same person's too.
      const second = told();
      const next = linkReader(entry)(
        page({ log: second.log }),
        ANY_DESTINATION,
        undefined,
        undefined,
        "caio"
      );
      await until(() => second.steps().includes("asked"));
      expect(first.alive()).toBeTruthy();
      bia();
      await expect(Promise.all([reading, next])).resolves.toStrictEqual([
        OPENED,
        OPENED,
      ]);
      expect(seen).toMatchObject(NOBODY);
    },
    LONG
  );

  it(
    "and finds no turn is told of as busy, but not as one to ask for again",
    async () => {
      const { openings, seen } = server({ waitMs: 1000 });
      const held = await Promise.all([
        openings.take("ana", LONG),
        openings.take("bia", LONG),
      ]);
      const one = told();
      const began = Date.now();
      const refused = linkReader(entry)(
        page({ log: one.log }),
        ANY_DESTINATION
      );
      await expect(refused).rejects.toThrow(BUSY);
      // The site was asked for it: an agent that asked again would reach it
      // twice (web-use.ts).
      await expect(refused).rejects.not.toBeInstanceOf(ReadersBusy);
      expect(Date.now() - began).toBeLessThan(6000);
      expect(one.steps()).toStrictEqual(["asked"]);
      expect(one.alive()).toBeFalsy();
      for (const give of held) {
        give();
      }
      // The turn it waited for comes now, and goes back.
      await wait(200);
      expect(seen).toMatchObject(NOBODY);
      await expect(
        linkReader(entry)(page(), ANY_DESTINATION)
      ).resolves.toStrictEqual(OPENED);
    },
    LONG
  );

  it(
    "is lost with its reader, and its place goes to the next at once",
    async () => {
      const { openings, seen } = server();
      const held = await Promise.all([
        openings.take("ana", LONG),
        openings.take("bia", LONG),
      ]);
      await expect(
        linkReader(entry)(page({ dies: 1 }), ANY_DESTINATION)
      ).resolves.toBeUndefined();
      expect(seen.downloads).toBe(0);
      for (const give of held) {
        give();
      }
      await expect(
        linkReader(entry)(page(), ANY_DESTINATION)
      ).resolves.toStrictEqual(OPENED);
      expect(seen).toMatchObject(NOBODY);
    },
    LONG
  );

  it(
    "has no more time to wait for its turn than what it left of its wait",
    async () => {
      const { openings } = server({ waitMs: 6000 });
      const held = await Promise.all([
        openings.take("ana", LONG),
        openings.take("bia", LONG),
      ]);
      // The first leaves its place after four seconds, with no page.
      const first = linkReader(entry, 4000)(
        page({ site: LONG }),
        ANY_DESTINATION
      );
      const began = Date.now();
      const second = linkReader(entry)(page(), ANY_DESTINATION);
      await expect(second).rejects.toThrow(BUSY);
      // A wait of its own for the turn would take it past 10 s.
      expect(Date.now() - began).toBeLessThan(9900);
      await expect(first).resolves.toBeUndefined();
      for (const give of held) {
        give();
      }
    },
    LONG
  );

  it(
    "is given up when opening it takes too long",
    async () => {
      const { seen } = server();
      const one = told();
      await expect(
        linkReader(entry, 6000)(
          page({ log: one.log, open: LONG }),
          ANY_DESTINATION
        )
      ).resolves.toBeUndefined();
      expect(one.steps()).toStrictEqual(["asked", "open"]);
      expect(one.alive()).toBeFalsy();
      expect(seen).toMatchObject(NOBODY);
    },
    LONG
  );

  it(
    "is opened in no more than what is left of the time for all of it",
    async () => {
      const { seen } = server({ waitMs: 500 });
      const one = told();
      // Each part has eight seconds, and all of it eight and a half. The site
      // took five of them, and opening it takes five more.
      await expect(
        linkReader(entry, 8000)(
          page({ log: one.log, open: 5000, site: 5000 }),
          ANY_DESTINATION
        )
      ).resolves.toBeUndefined();
      expect(one.steps()).toStrictEqual(["asked", "open"]);
      expect(seen).toMatchObject(NOBODY);
    },
    LONG
  );

  it(
    "is not opened when it may no longer be read",
    async () => {
      const { seen } = server();
      const one = told();
      const said = [true, false];
      await expect(
        linkReader(entry)(
          page({ log: one.log }),
          ANY_DESTINATION,
          undefined,
          async () => await Promise.resolve(said.shift() ?? true)
        )
      ).resolves.toBeUndefined();
      expect(said).toStrictEqual([]);
      expect(one.steps()).toStrictEqual(["asked"]);
      expect(one.alive()).toBeFalsy();
      expect(seen).toMatchObject(NOBODY);
    },
    LONG
  );
});

describe("someone with several slow links", () => {
  it(
    "holds up another person's by one of them, not by all",
    async () => {
      const { places, seen } = server();
      // An agent's pages and the wiki's links are read by readers of their own.
      const slow = [linkReader(entry, 1500), linkReader(entry, 1500)];
      const theirs = [...slow, ...slow].map(
        async (read) =>
          await read(
            page({ site: LONG }),
            ANY_DESTINATION,
            undefined,
            undefined,
            "ana"
          )
      );
      await until(() => seen.downloads === 1);
      await expect(
        linkReader(entry)(page(), ANY_DESTINATION, undefined, undefined, "bia")
      ).resolves.toStrictEqual(OPENED);
      await expect(Promise.all(theirs)).resolves.toStrictEqual(
        Array.from({ length: theirs.length })
      );
      expect(places).toStrictEqual(["ana", "bia", "ana", "ana", "ana"]);
      expect(seen).toStrictEqual({ ...NOBODY, most: 1 });
    },
    LONG
  );

  it(
    "is told that the readers are busy at the third, and nobody else is",
    async () => {
      server();
      const read = linkReader(entry);
      const asker = new AbortController();
      const link = async (who: string, site = 0, signal?: AbortSignal) =>
        await read(page({ site }), ANY_DESTINATION, signal, undefined, who);
      const theirs = [
        link("ana", LONG, asker.signal),
        link("ana", LONG, asker.signal),
      ];
      await expect(link("ana")).rejects.toBeInstanceOf(ReadersBusy);
      const other = link("bia");
      asker.abort();
      await expect(other).resolves.toStrictEqual(OPENED);
      await expect(Promise.all(theirs)).resolves.toStrictEqual([
        undefined,
        undefined,
      ]);
      // And may ask again once theirs ended.
      await expect(link("ana")).resolves.toStrictEqual(OPENED);
    },
    LONG
  );
});

// Its memory is free before anyone else takes what it had.
test.each([
  { had: "turns", reads: "a page that was opened" },
  { had: "downloads", reads: "a page that never came" },
  { had: "turns", reads: "a file" },
])(
  "$reads gives back its place among the $had only once its reader ended",
  async ({ had, reads }) => {
    const one = told();
    const alive: boolean[] = [];
    server({
      given: (name) => {
        if (name === had) {
          alive.push(one.alive());
        }
      },
    });
    if (reads === "a file") {
      await documentReader(entry)("log", Buffer.from(one.log));
    } else {
      const site = had === "downloads" ? LONG : 0;
      await linkReader(entry, 5000)(
        page({ log: one.log, site }),
        ANY_DESTINATION
      );
    }
    expect(one.steps()[0]).toBe("asked");
    expect(alive).toStrictEqual([false]);
  },
  LONG
);

test(
  "no site is asked for a page that may not be read when its place comes",
  async () => {
    const { seen } = server();
    const one = told();
    await expect(
      linkReader(entry)(
        page({ log: one.log }),
        ANY_DESTINATION,
        undefined,
        async () => await Promise.resolve(false)
      )
    ).resolves.toBeUndefined();
    expect(one.steps()).toStrictEqual([]);
    expect(seen).toMatchObject(NOBODY);
  },
  LONG
);

test(
  "nothing is asked of a site while the server has no room",
  async () => {
    const { seen } = server({ room: () => false, waitMs: 400 });
    const one = told();
    const refused = linkReader(entry)(page({ log: one.log }), ANY_DESTINATION);
    await expect(refused).rejects.toBeInstanceOf(ReadersBusy);
    expect(one.steps()).toStrictEqual([]);
    expect(seen).toMatchObject(NOBODY);
  },
  LONG
);

// Room for one reader's process only.
const alone = (is: boolean): boolean => is;

describe("a server with room for one reader's process only", () => {
  it(
    "reads no file beside a page that is downloaded, and reads it once that ended",
    async () => {
      const { seen } = server({ room: alone, waitMs: 700 });
      const asker = new AbortController();
      const slow = linkReader(entry)(
        page({ site: LONG }),
        ANY_DESTINATION,
        asker.signal
      );
      await until(() => seen.downloads === 1);
      const reader = documentReader(entry);
      await expect(reader("a.txt", file)).rejects.toBeInstanceOf(ReadersBusy);
      asker.abort();
      await expect(slow).resolves.toBeUndefined();
      await expect(reader("b.txt", file)).resolves.toBe("read b.txt");
      expect(seen).toMatchObject(NOBODY);
    },
    LONG
  );

  it(
    "asks no site beside a file that is read",
    async () => {
      const { seen } = server({ room: alone, waitMs: 700 });
      const one = told();
      const reading = documentReader(entry)("a-2500", file);
      await until(() => seen.turns === 1);
      await expect(
        linkReader(entry)(page({ log: one.log }), ANY_DESTINATION)
      ).rejects.toBeInstanceOf(ReadersBusy);
      expect(one.steps()).toStrictEqual([]);
      await expect(reading).resolves.toBe("read a-2500");
    },
    LONG
  );

  it(
    "downloads a page and opens it, which is one process",
    async () => {
      const { seen } = server({ room: alone, waitMs: 700 });
      const link = linkReader(entry);
      await expect(link(page(), ANY_DESTINATION)).resolves.toStrictEqual(
        OPENED
      );
      await expect(link(page(), ANY_DESTINATION)).resolves.toStrictEqual(
        OPENED
      );
      expect(seen).toMatchObject(NOBODY);
    },
    LONG
  );

  it(
    "lets in one of two that ask at the same moment, and the other after it",
    async () => {
      server({ room: alone });
      const one = told();
      const reading = documentReader(entry)("a-600", file);
      const link = linkReader(entry)(page({ log: one.log }), ANY_DESTINATION);
      await expect(reading).resolves.toBe("read a-600");
      // Its site is asked at once when it is let in: by now it would have been.
      expect(one.steps()).toStrictEqual([]);
      await expect(link).resolves.toStrictEqual(OPENED);
    },
    LONG
  );
});

interface Moment {
  // How many turns others have meanwhile.
  held: number;
  steps: string[];
  url: Record<string, number>;
  when: string;
}

// Each moment of a reading: what it is doing when whoever asked leaves, and
// what its reader did by then.
test.each<Moment>([
  { held: 0, steps: ["asked"], url: { site: LONG }, when: "is downloaded" },
  { held: 2, steps: ["asked"], url: {}, when: "waits for its turn" },
  { held: 0, steps: ["asked", "open"], url: { open: LONG }, when: "is opened" },
])(
  "a page nobody waits for any more lets go of all it had while it $when",
  async ({ held, steps, url }) => {
    const { openings, seen } = server();
    const others = await Promise.all(
      ["ana", "bia"]
        .slice(0, held)
        .map(async (who) => await openings.take(who, LONG))
    );
    const one = told();
    const asker = new AbortController();
    const reading = linkReader(entry)(
      page({ ...url, log: one.log }),
      ANY_DESTINATION,
      asker.signal
    );
    await until(() => one.steps().length === steps.length);
    await wait(300);
    expect(one.steps()).toStrictEqual(steps);
    asker.abort();
    await expect(
      Promise.race([reading, wait(2000).then(() => "still there")])
    ).resolves.toBeUndefined();
    expect(one.alive()).toBeFalsy();
    for (const give of others) {
      give();
    }
    // One it waited for comes now, and goes back.
    await wait(200);
    expect(seen).toMatchObject(NOBODY);
    // And the next one has all it needs.
    await expect(
      linkReader(entry)(page(), ANY_DESTINATION)
    ).resolves.toStrictEqual(OPENED);
  },
  LONG
);

test(
  "a page nobody waits for any more leaves the line of those to download",
  async () => {
    const { seen } = server();
    const slow = linkReader(entry)(page({ site: 1500 }), ANY_DESTINATION);
    const one = told();
    const asker = new AbortController();
    const reading = linkReader(entry)(
      page({ log: one.log }),
      ANY_DESTINATION,
      asker.signal
    );
    await wait(200);
    asker.abort();
    await expect(
      Promise.race([reading, slow.then(() => "the slow one")])
    ).resolves.toBeUndefined();
    await expect(slow).resolves.toStrictEqual(OPENED);
    expect(one.steps()).toStrictEqual([]);
    expect(seen).toStrictEqual({ ...NOBODY, most: 1 });
  },
  LONG
);

test(
  "with no server, a page is downloaded and opened in one of the two readings",
  async () => {
    const one = told();
    const read = linkReader(entry);
    await expect(
      Promise.all([
        read(page({ log: one.log, site: 300 }), ANY_DESTINATION),
        read(page({ log: one.log, site: 300 }), ANY_DESTINATION),
        linkReader(entry)(page({ log: one.log }), ANY_DESTINATION),
      ])
    ).resolves.toStrictEqual([OPENED, OPENED, OPENED]);
    // The third began once one of the first two had ended.
    expect(one.steps().indexOf("open")).toBeLessThan(
      one.steps().lastIndexOf("asked")
    );
    // Both parts share the one time a reading has.
    const began = Date.now();
    await expect(
      linkReader(entry, 3000)(page({ open: LONG, site: 2000 }), ANY_DESTINATION)
    ).resolves.toBeUndefined();
    expect(Date.now() - began).toBeLessThan(4900);
  },
  LONG
);
