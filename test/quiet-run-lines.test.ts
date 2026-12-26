// A routine's runs that found nothing new, on PostgreSQL (docs/postgres-routines.md): they end without a reply, and the
// request itself says so (`Message.noNews`). In a row they are one line, as the ones with a reply are
// (test/routine-runs.test.ts), and it is the same line while it has any of its runs.
import { describe, expect, it } from "vitest";

import { keepLines, linesHeld } from "../src/renderer/src/routine-lines";
import {
  idsOf,
  lineRun,
  shownMessages,
} from "../src/renderer/src/routine-runs";
import type { Shown } from "../src/renderer/src/routine-runs";
import { noNewsPhrase } from "../src/shared/routine-news";
import type { Message } from "../src/shared/types";

type Line = Extract<Shown, { kind: "no-news" }>;

const DAY = new Date(2027, 2, 10).getTime();
const HOUR = 3_600_000;
const ROUTINES = [
  { agentId: "cedar", id: "seeds" },
  { agentId: "cedar", id: "mail" },
];

const request = (id: string, hour: number, routine = "seeds"): Message => ({
  at: DAY + hour * HOUR,
  author: { id: routine, kind: "routine" },
  conversationId: "garden",
  id,
  routine: {
    late: false,
    name: routine === "seeds" ? "Seeds" : "Mail",
    scheduledAt: DAY + hour * HOUR,
  },
  text: "Say which seeds came in.",
});
const quiet = (id: string, hour: number, routine = "seeds"): Message => ({
  ...request(id, hour, routine),
  noNews: true,
});
const answer = (
  id: string,
  hour: number,
  extra: Partial<Message> = {}
): Message => ({
  at: DAY + hour * HOUR + 1000,
  author: { id: "cedar", kind: "agent" },
  conversationId: "garden",
  id,
  text: "Two came in.",
  ...extra,
});
const person = (id: string, hour: number, threadId?: string): Message => ({
  at: DAY + hour * HOUR + 2000,
  author: { id: "raven", kind: "person" },
  conversationId: "garden",
  id,
  text: "Thanks",
  ...(threadId === undefined ? {} : { threadId }),
});

// Each row in short: a line by the requests in it, a message by its id.
const inShort = (rows: Shown[]): string[] =>
  rows.map((row) => {
    if (row.kind === "no-news") {
      return `[${row.runs.map((run) => run.ask.id).join(" ")}]`;
    }
    return row.kind === "message" ? row.message.id : row.kind;
  });
const shown = (messages: Message[], threads: string[] = []): string[] =>
  inShort(shownMessages(messages, ROUTINES, (id) => threads.includes(id)));
const lines = (rows: Shown[]): Line[] =>
  rows.filter((row) => row.kind === "no-news");
const keysOf = (rows: Line[]): string[] => rows.map((row) => row.key);
const counts = (rows: Line[]): number[] => rows.map((row) => row.runs.length);

describe("requests whose run found nothing new", () => {
  it("are one line when they come in a row, by the routine's name, each with its hour", () => {
    const messages = [
      person("hi", 8),
      quiet("a", 9),
      quiet("b", 10),
      quiet("c", 11),
      request("d", 12),
      answer("news", 12),
    ];
    expect(shown(messages)).toStrictEqual(["hi", "[a b c]", "d", "news"]);
    const [line] = lines(shownMessages(messages, ROUTINES));
    expect(line).toMatchObject({ name: "Seeds", routineId: "seeds" });
    expect(line?.runs.map((run) => run.ask.at)).toStrictEqual([
      DAY + 9 * HOUR,
      DAY + 10 * HOUR,
      DAY + 11 * HOUR,
    ]);
    // No reply is made up for them.
    expect(line?.runs.every((run) => run.reply === undefined)).toBeTruthy();
  });

  it("break at anything else said, at another routine and at another day", () => {
    expect(
      shown([
        quiet("old", -2),
        quiet("a", 9),
        person("hi", 9),
        quiet("b", 10),
        quiet("m", 10.5, "mail"),
        quiet("c", 11),
      ])
    ).toStrictEqual(["[old]", "[a]", "hi", "[b]", "[m]", "[c]"]);
  });

  it("leave whole a run that answered, failed, or is still under way", () => {
    expect(
      shown([
        quiet("a", 9),
        request("b", 10),
        answer("news", 10),
        quiet("c", 11),
        request("d", 12),
        answer("note", 12, { failed: true, text: "It didn't work." }),
        quiet("e", 13),
        request("f", 14),
      ])
    ).toStrictEqual(["[a]", "b", "news", "[c]", "d", "note", "[e]", "f"]);
  });

  it("never take in one that could not check a source, even when it answered only the phrase", () => {
    const messages = [
      quiet("a", 9),
      request("b", 10),
      answer("said", 10, { text: noNewsPhrase() }),
      quiet("c", 11),
    ];
    expect(shown(messages)).toStrictEqual(["[a]", "b", "said", "[c]"]);
  });

  it("leave whole one people talked about in its thread, in a channel and where threads read in order", () => {
    const messages = [quiet("a", 9), quiet("b", 10), quiet("c", 11)];
    expect(shown(messages, ["b"])).toStrictEqual(["[a]", "b", "[c]"]);
    // A conversation with one agent, and Leve: the thread's messages are in the list itself.
    expect(shown([...messages, person("re", 12, "b")])).toStrictEqual([
      "[a]",
      "b",
      "[c]",
      "re",
    ]);
  });

  it("never take for theirs what the agent says next", () => {
    const next = answer("next", 9, {
      run: { endedAt: DAY + 9 * HOUR + 1000, status: "done", steps: [] },
    });
    expect(shown([quiet("a", 9), next])).toStrictEqual(["[a]", "next"]);
  });

  it("are found by their request, so the routines' page and Usage and limits open on them", () => {
    const [line] = lines(
      shownMessages([quiet("a", 9), quiet("b", 10)], ROUTINES)
    );
    expect(line && idsOf(line)).toStrictEqual(["a", "b"]);
  });

  it("are all still there: joining them takes no message away, nor marks any", () => {
    const messages = [
      quiet("a", 9),
      quiet("b", 10),
      person("hi", 10),
      quiet("c", 11),
    ];
    const before = structuredClone(messages);
    const rows = shownMessages(messages, ROUTINES);
    expect(rows.flatMap(idsOf)).toStrictEqual(messages.map((m) => m.id));
    expect(messages).toStrictEqual(before);
  });
});

describe("a line as its runs come and go", () => {
  // The screen as it was, then as it is with these messages.
  let held: ReadonlyMap<string, string> = new Map();
  const draw = (messages: Message[], threads: string[] = []): Line[] => {
    const rows = keepLines(
      shownMessages(messages, ROUTINES, (id) => threads.includes(id)),
      held
    );
    held = linesHeld(rows, held);
    return lines(rows);
  };
  const [b, c, d, e] = [
    quiet("b", 10),
    quiet("c", 11),
    quiet("d", 12),
    quiet("e", 13),
  ];

  it("is the same with one more, with the page before, and with one less", () => {
    held = new Map();
    const [was] = draw([c, d]);
    expect(was?.runs).toHaveLength(2);
    // Drawn again with nothing else, it says the same.
    expect(linesHeld(was ? [was] : [], held)).toBe(held);
    const steps: [Message[], number][] = [
      [[c, d, e], 3],
      [[quiet("a", 9), b, c, d, e], 5],
      [[quiet("a", 9), b, d, e], 4],
      [[b, d, e], 3],
    ];
    for (const [messages, count] of steps) {
      const now = draw(messages);
      expect(counts(now)).toStrictEqual([count]);
      expect(keysOf(now)).toStrictEqual([was?.key]);
    }
  });

  it("goes on with the part that has its first run when one in the middle gets a thread", () => {
    held = new Map();
    const [was] = draw([c, d, e]);
    draw([b, c, d, e]);
    const now = draw([b, c, d, e], ["b"]);
    expect(keysOf(now)).toStrictEqual([was?.key]);
    const split = draw([quiet("a", 9), b, c, d, e], ["b"]);
    expect(counts(split)).toStrictEqual([1, 3]);
    expect(split.at(1)?.key).toBe(was?.key);
  });

  it("never gives two lines the same key", () => {
    held = new Map();
    draw([c, d]);
    draw([b, c, d, e]);
    // The run the line was named by leaves it, with one on each side.
    expect(new Set(keysOf(draw([b, c, d, e], ["c"]))).size).toBe(2);
    expect(new Set(keysOf(draw([b, c, d, e], ["d"]))).size).toBe(2);
    expect(new Set(keysOf(draw([b, c, d, e], ["b", "d"]))).size).toBe(2);
  });

  it("is found again by the place kept for the next visit, whatever came before it meanwhile", () => {
    held = new Map();
    const [was] = draw([c, d]);
    const place = was?.key ?? "";
    expect(lineRun(place)).toBe("c");
    expect(lineRun("hi")).toBe("hi");
    const [again] = lines(
      keepLines(
        shownMessages([b, c, d], ROUTINES),
        new Map([[lineRun(place), place]])
      )
    );
    expect(again?.key).toBe(place);
  });
});
