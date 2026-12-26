// What becomes of each call when the model asks for several at once
// (src/core/postgres/reply-lookups.ts): which lookups are made, and what every
// other call is told. With no database and no network.
import { describe, expect, it } from "vitest";

import { isRecord, severalAtOnce } from "../src/core/ai/service";
import {
  askedIn,
  exchangeOf,
  madeIn,
  outOfTime,
  readsIn,
  roundOf,
} from "../src/core/postgres/reply-lookups";
import type { Round } from "../src/core/postgres/reply-lookups";
import { RUN_SPEC } from "../src/shared/agent-computer-tools";
import { READ_TOOLS, readCall } from "../src/shared/agent-knowledge-tools";
import type { ReadTool } from "../src/shared/agent-knowledge-tools";
import { FILE_SPEC, FILE_TOOL } from "../src/shared/agent-made-files";
import {
  SERVICE_TOOL_NAMES,
  SERVICE_TOOLS,
} from "../src/shared/agent-service-tools";
import { TOOL_SPECS } from "../src/shared/tool-approvals";

const READS: ReadTool[] = [
  "docs_read",
  "search_memories",
  "search_threads",
  "wiki_read",
  "wiki_search",
];

const OFFERED = [
  ...READS.map((t) => READ_TOOLS[t]),
  ...SERVICE_TOOL_NAMES.map((t) => SERVICE_TOOLS[t]),
  TOOL_SPECS.create_task,
  FILE_SPEC,
  RUN_SPEC,
];

type Call = [name: string, args: unknown];
const wiki = (query: string): Call => ["wiki_search", { query }];
const service = (name: string, id = 1): Call => [
  "service_read",
  { arguments: JSON.stringify({ id }), service: name, tool: "read_issue" },
];
const tools = (name: string): Call => [
  "service_tools",
  { query: "", service: name },
];
const PROPOSE: Call = [
  "service_propose",
  { arguments: "{}", service: "Tracker", tool: "close_issue" },
];
const run = (script: string): Call => ["run_code", { script }];
const TASK: Call = ["create_task", { title: "Call the shop" }];
const open = (url: string): Call => ["web_read", { url }];

const FILE = { format: "docx", message: "Here it is", name: "Prices" };

const roundWith = (calls: Call[], room = 12, web = false): Round | undefined =>
  roundOf(
    calls.map(([name, args]) => ({
      arguments: typeof args === "string" ? args : JSON.stringify(args),
      name,
    })),
    { callIds: calls.map((_, i) => `call_${i}`), items: ["as it came"] },
    {
      reads: READS,
      room,
      runs: true,
      services: SERVICE_TOOL_NAMES,
      tools: OFFERED,
      web: web ? ["web_read"] : [],
    }
  );

const asked = (calls: Call[], room?: number, web?: boolean): Round => {
  const round = roundWith(calls, room, web);
  if (round === undefined) {
    throw new Error("nothing goes on");
  }
  return round;
};

// For each call: "made", "same" as an earlier one, or why it wasn't.
const became = (round: Round): unknown[] =>
  round.lookups.map((l) => {
    if (l.same !== undefined) {
      return "same";
    }
    if (l.output === undefined) {
      return "made";
    }
    const said: unknown = JSON.parse(l.output);
    return isRecord(said) ? said.error : said;
  });

describe("the calls of one answer", () => {
  it("are all made when they only read the team's own", () => {
    const round = asked([wiki("a"), ["wiki_read", { page: "B" }], wiki("c")]);
    expect(became(round)).toStrictEqual(["made", "made", "made"]);
    expect(readsIn(round)).toHaveLength(3);
  });

  it("don't lose the good ones to one that makes no sense", () => {
    expect(
      became(
        asked([
          wiki("a"),
          ["wiki_search", "{not json"],
          ["wiki_read", {}],
          ["list_skills", { query: "" }],
          wiki("b"),
        ])
      )
    ).toStrictEqual([
      "made",
      "not_available",
      "not_available",
      "not_available",
      "made",
    ]);
  });

  it("look the same thing up once, with the same answer for each", () => {
    const round = asked([wiki("a"), wiki("b"), wiki("a"), wiki(" a ")]);
    expect(became(round)).toStrictEqual(["made", "made", "same", "same"]);
    const { exchange, looked } = exchangeOf(round, ["on a", "on b"]);
    expect(exchange).toStrictEqual({
      items: ["as it came"],
      results: [
        { callId: "call_0", output: "on a" },
        { callId: "call_1", output: "on b" },
        { callId: "call_2", output: "on a" },
        { callId: "call_3", output: "on a" },
      ],
    });
    // Twice in one round is not going around in circles.
    expect(looked).toHaveLength(2);
    expect(new Set(looked).size).toBe(2);
  });

  it("stop at what is left of the answer's lookups", () => {
    const calls = [wiki("a"), wiki("b"), wiki("a"), wiki("c")];
    expect(became(asked(calls, 2))).toStrictEqual([
      "made",
      "made",
      "same",
      "lookup_limit",
    ]);
  });

  it("read one source, the first one asked for", () => {
    const team = [wiki("a"), service("Tracker"), tools("Tracker")];
    expect(became(asked(team))).toStrictEqual([
      "made",
      "one_source_per_answer",
      "made",
    ]);
    const services = [
      tools("Mail"),
      service("Tracker"),
      wiki("a"),
      service("Mail"),
      service("tRACKER", 2),
    ];
    expect(became(asked(services))).toStrictEqual([
      "made",
      "made",
      "one_source_per_answer",
      "one_source_per_answer",
      "made",
    ]);
  });

  it("run code next to the team's own, and never next to a service", () => {
    const ls = run("ls /work");
    expect(
      became(asked([wiki("a"), ls, ls, run("wc -l a.csv")]))
    ).toStrictEqual(["made", "made", "same", "made"]);
    expect(
      became(asked([ls, service("Tracker"), tools("Tracker")]))
    ).toStrictEqual(["made", "one_source_per_answer", "made"]);
    // Whichever came first.
    expect(became(asked([service("Tracker"), ls]))).toStrictEqual([
      "made",
      "one_source_per_answer",
    ]);
    // Nothing is proposed from what it found.
    expect(became(asked([PROPOSE, ls, TASK]))).toStrictEqual([
      "not_with_lookups",
      "made",
      "not_with_lookups",
    ]);
  });

  it("run code only while it is offered, and only a script that makes sense", () => {
    expect(became(asked([run("")]))).toStrictEqual(["not_available"]);
    const { arguments: args, name } = {
      arguments: '{"script":"ls"}',
      name: "run_code",
    };
    const round = roundOf(
      [
        { arguments: args, name },
        { arguments: '{"query":"a"}', name: "wiki_search" },
      ],
      { callIds: ["call_0", "call_1"], items: [] },
      {
        reads: READS,
        room: 12,
        runs: false,
        services: [],
        tools: OFFERED.filter((t) => t !== RUN_SPEC),
        web: [],
      }
    );
    expect(round && became(round)).toStrictEqual(["not_available", "made"]);
  });

  it("read the web alone: with no other source next to it, whichever comes first", () => {
    const plans = open("https://example.com/plans");
    expect(
      became(
        asked(
          [
            plans,
            wiki("a"),
            open("https://example.com/prices"),
            service("Mail"),
            run("ls /work"),
            plans,
          ],
          12,
          true
        )
      )
    ).toStrictEqual([
      "made",
      "one_source_per_answer",
      "made",
      "one_source_per_answer",
      "one_source_per_answer",
      "same",
    ]);
    expect(became(asked([wiki("a"), plans, TASK], 12, true))).toStrictEqual([
      "made",
      "one_source_per_answer",
      "not_with_lookups",
    ]);
    // Nobody offered it: there is no such tool.
    expect(became(asked([plans]))).toStrictEqual(["not_available"]);
    expect(became(asked([open("")], 12, true))).toStrictEqual([
      "not_available",
    ]);
  });

  it("look up notes or earlier threads only alone", () => {
    const notes: Call = ["search_memories", { query: "shop" }];
    const threads: Call = ["search_threads", { query: "shop" }];
    const first = [notes, wiki("a"), threads, tools("Mail")];
    expect(became(asked(first))).toStrictEqual([
      "made",
      "one_at_a_time",
      "one_at_a_time",
      "one_at_a_time",
    ]);
    const later = [tools("Mail"), notes, wiki("a")];
    expect(became(asked(later))).toStrictEqual([
      "made",
      "one_at_a_time",
      "made",
    ]);
  });

  it("propose nothing next to a lookup, whichever comes first", () => {
    expect(became(asked([PROPOSE, wiki("a"), TASK]))).toStrictEqual([
      "not_with_lookups",
      "made",
      "not_with_lookups",
    ]);
  });

  it("make no file next to a lookup or another file, which is no lookup itself", () => {
    const file: Call = [
      FILE_TOOL,
      { format: "pdf", message: "Here it is.", name: "Prices" },
    ];
    expect(became(asked([file, wiki("a")]))).toStrictEqual([
      "not_with_lookups",
      "made",
    ]);
    expect(became(asked([file, file]))).toStrictEqual([
      "one_at_a_time",
      "one_at_a_time",
    ]);
    // Alone, it is the reply that makes it.
    expect(roundWith([file])).toBeUndefined();
    expect(severalAtOnce([{ name: FILE_TOOL }])).toBeFalsy();
    expect(
      severalAtOnce([{ name: FILE_TOOL }, { name: "wiki_search" }])
    ).toBeTruthy();
  });

  it("propose nothing when there is more than one to propose", () => {
    for (const calls of [
      [TASK, TASK],
      [PROPOSE, PROPOSE],
      [TASK, PROPOSE],
    ]) {
      const round = asked(calls);
      expect(became(round)).toStrictEqual(["one_at_a_time", "one_at_a_time"]);
      expect(madeIn(round)).toStrictEqual([]);
    }
  });

  it("propose nothing next to a tool that doesn't exist, and say which is which", () => {
    expect(became(asked([TASK, ["plant_everything", {}]]))).toStrictEqual([
      "one_at_a_time",
      "not_available",
    ]);
  });

  it("leave a single call to what reads it", () => {
    expect(became(asked([wiki("a")]))).toStrictEqual(["made"]);
    expect(became(asked([PROPOSE]))).toStrictEqual(["made"]);
    expect(roundWith([TASK])).toBeUndefined();
  });

  it("tell a lookup that makes no sense why, alone or next to another", () => {
    const odd: Call = ["wiki_search", "{not json"];
    for (const calls of [[odd], [odd, odd], [["service_read", {}] as Call]]) {
      const round = asked(calls);
      expect(became(round)).toStrictEqual(calls.map(() => "not_available"));
      expect(madeIn(round)).toStrictEqual([]);
    }
  });

  it("tell an action or a file that can't be read why, and leave a file that can to what makes it", () => {
    const issue = { arguments: "{}", tool: "close_issue" };
    for (const call of [
      ["service_propose", {}],
      ["service_propose", issue],
      ["service_propose", { arguments: "{}", service: "Tracker" }],
      ["service_propose", "{not json"],
      ["service_propose", "[]"],
      [FILE_TOOL, "{not json"],
      [FILE_TOOL, { ...FILE, format: "exe" }],
    ] satisfies Call[]) {
      const round = asked([call]);
      expect(became(round)).toStrictEqual(["not_available"]);
      expect(madeIn(round)).toStrictEqual([]);
      // Nothing of the call comes back in what the model is told.
      expect(round.lookups[0]?.output).toBe(
        asked([["wiki_search", "{not json"]]).lookups[0]?.output
      );
    }
    expect(roundWith([[FILE_TOOL, FILE]])).toBeUndefined();
  });

  it("leave an action or a file that isn't offered to what reads it", () => {
    for (const [name, args] of [PROPOSE, [FILE_TOOL, {}] as Call]) {
      const round = roundOf(
        [{ arguments: JSON.stringify(args), name }],
        { callIds: ["call_0"], items: [] },
        {
          reads: READS,
          room: 12,
          runs: false,
          services: ["service_read"],
          tools: [SERVICE_TOOLS.service_read],
          web: [],
        }
      );
      expect(round).toBeUndefined();
    }
  });

  it("say so when time ran out before one of them", () => {
    const round = asked([service("Mail"), service("Mail", 2)]);
    const [first, second] = round.lookups;
    if (first === undefined || second === undefined) {
      throw new Error("two calls are needed");
    }
    first.output = "found";
    outOfTime(second);
    const { exchange, looked } = exchangeOf(round, []);
    expect(exchange.results[0]).toStrictEqual({
      callId: "call_0",
      output: "found",
    });
    expect(exchange.results[1]?.callId).toBe("call_1");
    expect(exchange.results[1]?.output).toContain("time_limit");
    // Not made: it counts as no lookup.
    expect(looked).toHaveLength(1);
  });
});

// Only the empty arguments make no sense.
const receiptOf = (calls: Call[]) =>
  askedIn(
    calls.map(([name, args]) => ({ arguments: JSON.stringify(args), name })),
    {
      offered: OFFERED,
      read: (call) =>
        call.arguments === "{}"
          ? undefined
          : (readCall([call], READS) ?? call.arguments),
    }
  );
const page = (title: string): Call => ["wiki_read", { page: title }];

describe("what the receipt of a round says it asked for", () => {
  const read = { status: "ok", tool: "wiki_read" };

  it("is the one tool, or nothing", () => {
    expect(receiptOf([page("A")])).toStrictEqual(read);
    expect(receiptOf([["wiki_read", {}]])).toStrictEqual({
      ...read,
      status: "failed",
    });
    expect(receiptOf([TASK])).toStrictEqual({
      status: "ok",
      tool: "create_task",
    });
    // Never the name of what wasn't offered.
    expect(receiptOf([["my_own_words", {}]])).toStrictEqual({});
    expect(receiptOf([page("A"), ["my_own_words", {}]])).toStrictEqual(read);
    expect(receiptOf([])).toStrictEqual({});
  });

  it("is each of several, made or not, and the same one twice only once", () => {
    const five = ["A", "B", "C", "D", "E"].map(page);
    expect(receiptOf(five)).toStrictEqual({ calls: five.map(() => read) });
    expect(
      receiptOf([page("A"), wiki("a"), page("A"), ["wiki_read", {}], TASK])
    ).toStrictEqual({
      calls: [
        read,
        { status: "ok", tool: "wiki_search" },
        { status: "failed", tool: "wiki_read" },
        { status: "ok", tool: "create_task" },
      ],
    });
    expect(receiptOf([page("A"), page(" A ")])).toStrictEqual(read);
    // What only makes sense alone is counted each time.
    expect(receiptOf([TASK, TASK])).toStrictEqual({
      calls: [TASK, TASK].map(([tool]) => ({ status: "ok", tool })),
    });
  });
});
