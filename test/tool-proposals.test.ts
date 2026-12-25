// The channel, the to-do, the routine and the memory an agent proposes, without a database (src/shared/tool-approvals.ts): each tool as the
// Responses API takes it, what a structured call may say, what the card reads, and what the agent is told became of it.
import { describe, expect, it } from "vitest";

import { cleanRoutine } from "../src/core/postgres/routine-rules";
import { AGENT_MEMORY_LIMITS } from "../src/shared/agent-memories";
import { AGENT_LIMITS } from "../src/shared/agents";
import {
  routineRefusal,
  routineRefusalNote,
} from "../src/shared/routine-refusals";
import type { RoutineRefusal } from "../src/shared/routine-refusals";
import type {
  ProposalStatus,
  ToolCall,
  ToolName,
} from "../src/shared/tool-approvals";
import {
  answerWithNote,
  memoryText,
  momentOf,
  outcomeLine,
  proposalNote,
  proposalOf,
  proposalView,
  TOOL_LIMITS,
  TOOL_SPECS,
  toolSpecs,
} from "../src/shared/tool-approvals";
import { MAX_TASK_NOTES, MAX_TASK_TITLE, MAX_TIMES } from "../src/shared/types";

const read = (args: unknown): ReturnType<typeof proposalOf> =>
  proposalOf(
    [{ arguments: JSON.stringify(args), name: "create_channel" }],
    ["create_channel"]
  );
// The topic a call proposes, none being empty.
const topicOf = (args: unknown): string | undefined => {
  const proposal = read(args);
  return proposal?.tool === "create_channel"
    ? (proposal.args.topic ?? "")
    : undefined;
};
const readTask = (args: unknown): ReturnType<typeof proposalOf> =>
  proposalOf(
    [{ arguments: JSON.stringify(args), name: "create_task" }],
    ["create_channel", "create_task"]
  );
const view = (
  status: ProposalStatus,
  topic?: string
): ReturnType<typeof proposalView> =>
  proposalView(
    {
      args: { name: "launch", ...(topic === undefined ? {} : { topic }) },
      channelId: null,
      createdAt: 1,
      decidedAt: status === "pending" ? null : 5,
      expiresAt: 10,
      id: "p1",
      status,
      tool: "create_channel",
    },
    5
  );
const told = (status: ProposalStatus, channel?: string): string | undefined => {
  const proposal = view(status);
  return proposal.tool === "create_channel"
    ? outcomeLine(proposal, channel)
    : undefined;
};

describe("the channel an agent proposes", () => {
  it("is asked for with every property required, the topic as text or null", () => {
    expect(TOOL_SPECS.create_channel).toMatchObject({
      parameters: {
        additionalProperties: false,
        properties: { topic: { type: ["string", "null"] } },
        required: ["name", "topic"],
      },
      strict: true,
    });
  });

  it("carries its topic on one line, with nothing hidden in it, and none when there is none", () => {
    expect(
      read({
        name: "Launch",
        topic: " Dates\n and\u0000 \u202Eowners\u200B\u{E0041} ",
      })
    ).toStrictEqual({
      args: { name: "launch", topic: "Dates and owners" },
      tool: "create_channel",
    });
    // A mark inside a word goes without splitting it; the ones an emoji is made of stay.
    for (const [topic, kept] of [
      ["Or\u00ADcamento\u{E0148}", "Orcamento"],
      ["Plan 👩\u200D👧", "Plan 👩\u200D👧"],
      ["Go ❤\uFE0F\u200D🔥", "Go ❤\uFE0F\u200D🔥"],
      [`Dates${"\u200C\u200D".repeat(50)} here`, "Dates\u200C here"],
    ]) {
      expect(topicOf({ name: "Launch", topic })).toBe(kept);
    }
    for (const topic of [null, "", " \n ", "\u200D", "\u3164", "null"]) {
      expect(read({ name: "Launch", topic })?.args).toStrictEqual({
        name: "launch",
      });
    }
    // Some services leave out what they have nothing to say about.
    expect(read({ name: "Launch" })?.args).toStrictEqual({ name: "launch" });
  });

  it("cuts a long topic, which the person reads before approving", () => {
    const longest = "🚀".repeat(TOOL_LIMITS.channelTopic / 2);
    expect(topicOf({ name: "Launch", topic: longest })).toBe(longest);
    expect(topicOf({ name: "Launch", topic: `${longest}x` })).toBe(
      `${"🚀".repeat(TOOL_LIMITS.channelTopic / 2 - 1)}…`
    );
  });

  it("proposes nothing when the topic makes no sense", () => {
    for (const topic of [7, ["Dates"], { text: "Dates" }]) {
      expect(read({ name: "Launch", topic })).toBeUndefined();
    }
    expect(
      read({ name: "Launch", people: ["ana"], topic: null })
    ).toBeUndefined();
  });

  it("shows the topic on the card before it is approved", () => {
    expect(view("pending", "Dates")).toMatchObject({
      channelName: "launch",
      channelTopic: "Dates",
    });
    expect(view("pending")).not.toHaveProperty("channelTopic");
  });

  it("tells the agent how each one ended, and that only an approved one was created", () => {
    expect(told("done", "launch")).toBe(
      "#launch: they approved it and the channel was created."
    );
    expect(told("done", "launch-2")).toBe(
      "#launch: they approved it and the channel was created. Its name is #launch-2."
    );
    expect(told("done")).toBe(
      "#launch: they approved it and the channel was created, but it is no longer in their list of channels."
    );
    for (const status of [
      "pending",
      "refused",
      "expired",
      "revoked",
      "failed",
    ] as const) {
      expect(told(status)).toMatch(/^#launch: .+ Nothing was created\.$/u);
    }
  });
});

const taskView = (
  status: ProposalStatus,
  more: { notes?: string; due?: string; byAgent?: true } = {}
): ReturnType<typeof proposalView> =>
  proposalView(
    {
      args: { title: 'Call "Ana"', ...more },
      channelId: null,
      createdAt: 1,
      decidedAt: status === "pending" ? null : 5,
      expiresAt: 10,
      id: "p2",
      status,
      tool: "create_task",
    },
    5
  );

const became = (status: ProposalStatus): string | undefined => {
  const proposal = taskView(status);
  return proposal.tool === "create_task" ? outcomeLine(proposal) : undefined;
};

describe("the to-do an agent proposes", () => {
  it("is asked for with every property required, and says which day it is", () => {
    expect(TOOL_SPECS.create_task).toMatchObject({
      parameters: {
        additionalProperties: false,
        required: ["title", "notes", "due", "agent_does_it"],
      },
      strict: true,
    });
    const now = new Date(2026, 11, 24, 23, 30).getTime();
    const [channel, task] = toolSpecs(["create_channel", "create_task"], now);
    expect(channel).toStrictEqual(TOOL_SPECS.create_channel);
    expect(task?.description).toContain("Today is Thursday, 2026-12-24.");
    expect(TOOL_SPECS.create_task.description).not.toContain("Today");
  });

  it("carries what the board would keep, with nothing hidden in it", () => {
    expect(
      readTask({
        agent_does_it: true,
        due: "2027-02-28",
        notes: "\r\nBring:\r\n\t- the contract\u0000\u2028- a pen\u200B \n",
        title: "  Call\n the \u202Esupplier ",
      })
    ).toStrictEqual({
      args: {
        byAgent: true,
        due: "2027-02-28",
        notes: "Bring:\n - the contract \n- a pen",
        title: "Call the supplier",
      },
      tool: "create_task",
    });
    // Nothing said, in any of the ways a service writes it.
    for (const none of [null, "", "null", undefined]) {
      expect(
        readTask({
          agent_does_it: false,
          due: none,
          notes: none,
          title: "Call",
        })
      ).toStrictEqual({ args: { title: "Call" }, tool: "create_task" });
    }
    expect(readTask({ title: "Call" })?.args).toStrictEqual({ title: "Call" });
  });

  it("leaves nothing below a page of empty lines, where the card would scroll", () => {
    const notes = `Ask about:\n\n- the price${"\n \t\r\n".repeat(300)}- the bank details`;
    expect(readTask({ notes, title: "Call" })?.args).toMatchObject({
      notes: "Ask about:\n\n- the price\n\n- the bank details",
    });
    // Nor below lines that only look empty: in a to-do, a memory or a routine.
    for (const blank of ["\u200D", "\uFE0F", "\uFFFC", "\u0378", "\uE000"]) {
      const text = `Open at 9.${`\n${blank}`.repeat(500)}\nClosed.`;
      const seen = "Open at 9.\n\nClosed.";
      expect(readTask({ notes: text, title: "Call" })?.args).toMatchObject({
        notes: seen,
      });
      expect(memoryText(text)).toBe(seen);
      expect(readRoutine({ request: text })?.args).toMatchObject({
        prompt: seen,
      });
    }
    // One of them, an emoji and its joiners stay as they are.
    const kept = "Ask 👩\u200D👧\n\uE000\n❤\uFE0F and\n\nAna";
    expect(memoryText(kept)).toBe(kept);
  });

  it("cuts what passes the limits of the board, which the person reads before approving", () => {
    const args = readTask({
      notes: "n".repeat(MAX_TASK_NOTES + 1),
      title: "t".repeat(MAX_TASK_TITLE + 1),
    })?.args;
    expect(args).toStrictEqual({
      notes: `${"n".repeat(MAX_TASK_NOTES - 1)}…`,
      title: `${"t".repeat(MAX_TASK_TITLE - 1)}…`,
    });
  });

  it("proposes nothing without a title, with a day that isn't one or with anything else in it", () => {
    for (const args of [
      {},
      { title: " \n " },
      { title: null },
      { title: 7 },
      { notes: ["a"], title: "Call" },
      { due: "2026-02-30", title: "Call" },
      { due: "2026-13-01", title: "Call" },
      { due: "tomorrow", title: "Call" },
      { due: "2026-12-24T10:00:00Z", title: "Call" },
      { due: 1_800_000_000_000, title: "Call" },
      { due: "1969-12-31", title: "Call" },
      { agent_does_it: "yes", title: "Call" },
      { owner: "ana", title: "Call" },
    ]) {
      expect(readTask(args)).toBeUndefined();
    }
    // One call only, and only of a tool that was offered.
    const call = { arguments: '{"title":"Call"}', name: "create_task" };
    expect(proposalOf([call], ["create_channel"])).toBeUndefined();
    expect(proposalOf([call, call], ["create_task"])).toBeUndefined();
  });

  it("is due on that same day from Hawaii to New Zealand", () => {
    const at = momentOf("2027-01-15");
    for (const timeZone of [
      "Pacific/Honolulu",
      "America/Sao_Paulo",
      "UTC",
      "Asia/Tokyo",
      "Pacific/Auckland",
    ]) {
      expect(new Date(at).toLocaleDateString("sv-SE", { timeZone })).toBe(
        "2027-01-15"
      );
    }
  });

  it("shows whole on the card, and names nothing of it where others read", () => {
    const more = { byAgent: true, due: "2027-01-15", notes: "a\nb" } as const;
    expect(taskView("pending", more)).toMatchObject({
      ...more,
      state: "pending",
      title: 'Call "Ana"',
      tool: "create_task",
    });
    const proposal = {
      args: { title: "Call Ana", ...more },
      tool: "create_task",
    } as const;
    expect(proposalNote(proposal, true)).toContain("Call Ana");
    expect(proposalNote(proposal, false)).not.toContain("Ana");
  });

  it("tells the agent how it ended, and that only an approved one was created", () => {
    expect(became("done")).toBe(
      String.raw`To-do "Call \"Ana\"": they approved it and it went to their board.`
    );
    expect(became("failed")).toContain("their board is full");
    for (const status of [
      "pending",
      "refused",
      "expired",
      "revoked",
      "failed",
    ] as const) {
      expect(became(status)).toMatch(/^To-do .+ Nothing was created\.$/u);
    }
  });
});

// Thursday.
const NOW = new Date(2026, 11, 24, 11, 5).getTime();
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
// A routine asked for as a service writes it, on Mondays at nine but for what is given.
const routineCall = (given: Record<string, unknown>): ToolCall => ({
  arguments: JSON.stringify({
    date: null,
    month_day: null,
    name: "Prices",
    request: "Compare the prices",
    times: ["09:00"],
    weekdays: [1],
    ...given,
  }),
  name: "create_routine",
});
const readRoutine = (
  given: Record<string, unknown>,
  now = NOW
): ReturnType<typeof proposalOf> =>
  proposalOf([routineCall(given)], ["create_task", "create_routine"], now);
const scheduleIn = (given: Record<string, unknown>): unknown => {
  const proposal = readRoutine(given);
  return proposal?.tool === "create_routine"
    ? proposal.args.schedule
    : undefined;
};
const routineView = (status: ProposalStatus): ReturnType<typeof proposalView> =>
  proposalView(
    {
      args: {
        name: 'Prices "A"',
        prompt: "Compare\nthe prices",
        schedule: { days: [1], time: "09:00" },
      },
      channelId: null,
      createdAt: 1,
      decidedAt: status === "pending" ? null : 5,
      expiresAt: 10,
      id: "p3",
      status,
      tool: "create_routine",
    },
    5
  );

describe("the routine an agent proposes", () => {
  it("is asked for with every property required, and says what time it is and where", () => {
    expect(TOOL_SPECS.create_routine).toMatchObject({
      parameters: {
        additionalProperties: false,
        required: ["name", "request", "times", "weekdays", "month_day", "date"],
      },
      strict: true,
    });
    const [spec] = toolSpecs(["create_routine"], NOW);
    const { timeZone } = Intl.DateTimeFormat().resolvedOptions();
    expect(spec?.description).toContain(
      `Today is Thursday, 2026-12-24, and it is 11:05 in ${timeZone}, where the times count.`
    );
  });

  it("asks whoever may live by another clock which one they mean, more so where nobody chose the server's", () => {
    // Ten at night in São Paulo is already Friday by the server's clock.
    const late = Date.parse("2026-12-25T01:05:00Z");
    const described = (zone: string): string | undefined =>
      toolSpecs(["create_routine"], late, zone)[0]?.description;
    expect(described("UTC")).toContain(
      "Friday, 2026-12-25, and it is 01:05 in UTC, where the times count. That is only the server's clock. Unless they said which time zone they mean, or this conversation shows it, ask them with ask_question before you propose."
    );
    expect(described("America/Sao_Paulo")).toContain(
      "Thursday, 2026-12-24, and it is 22:05 in America/Sao_Paulo, where the times count. They may be in another time zone: when anything suggests it, ask them"
    );
    for (const zone of ["UTC", "America/Sao_Paulo"]) {
      expect(described(zone)).toMatch(
        /Send the times, .+ as the server's clock reads them\.$/u
      );
    }
    // A to-do has a day and no time.
    expect(toolSpecs(["create_task"], late, "UTC")[0]?.description).toMatch(
      /Today is Friday, 2026-12-25\.$/u
    );
  });

  it("runs on days of the week, on a day of the month or once, exactly as the server keeps it", () => {
    const cases: [Record<string, unknown>, unknown][] = [
      [{}, { days: [1], time: "09:00" }],
      [
        { times: ["17:30", " 09:00 ", "17:30"], weekdays: [5, 1, 5, 0] },
        { days: [0, 1, 5], time: "09:00", times: ["09:00", "17:30"] },
      ],
      [
        { month_day: 31, weekdays: null },
        { days: EVERY_DAY, monthDay: 31, time: "09:00" },
      ],
      [
        { month_day: 1, times: ["08:00", "12:00"], weekdays: [] },
        {
          days: EVERY_DAY,
          monthDay: 1,
          time: "08:00",
          times: ["08:00", "12:00"],
        },
      ],
      [
        { date: "2026-12-24", times: ["11:06"], weekdays: null },
        { date: "2026-12-24", days: [4], once: true, time: "11:06" },
      ],
    ];
    for (const [given, schedule] of cases) {
      const proposal = readRoutine(given);
      expect(proposal).toStrictEqual({
        args: { name: "Prices", prompt: "Compare the prices", schedule },
        tool: "create_routine",
      });
      // The editor's own rule changes nothing in it.
      expect(
        cleanRoutine(
          {
            agentId: "a",
            conversationId: "dm",
            enabled: true,
            name: "Prices",
            prompt: "Compare the prices",
            // oxlint-disable-next-line no-unsafe-type-assertion -- read above
            schedule: schedule as Parameters<
              typeof cleanRoutine
            >[0]["schedule"],
          },
          NOW
        ).schedule
      ).toStrictEqual(schedule);
    }
  });

  it("carries its words cleaned and cut, which the person reads before approving", () => {
    expect(
      readRoutine({
        name: "  Weekly\n \u202Eprices ",
        request: "\r\nCompare:\r\n\t- the price\u0000\u200B \n",
      })?.args
    ).toMatchObject({
      name: "Weekly prices",
      prompt: "Compare:\n - the price",
    });
    expect(
      readRoutine({ name: "n".repeat(81), request: "r".repeat(5000) })?.args
    ).toMatchObject({
      name: `${"n".repeat(TOOL_LIMITS.routineName - 1)}…`,
      prompt: `${"r".repeat(AGENT_LIMITS.input - 1)}…`,
    });
  });

  it("proposes nothing without a name, a request or one time it will run, or with anything else in it", () => {
    const hours = Array.from(
      { length: MAX_TIMES + 1 },
      (_, n) => `${String(n).padStart(2, "0")}:00`
    );
    for (const given of [
      { name: " " },
      { name: null },
      { request: "" },
      { request: 7 },
      { times: [] },
      { times: "09:00" },
      { times: null },
      { times: ["9h"] },
      { times: ["09:00", "24:00"] },
      { times: ["09:00", 10] },
      { times: hours },
      { weekdays: null },
      { weekdays: [] },
      { weekdays: [7] },
      { weekdays: [1, "2"] },
      { weekdays: [1.5] },
      { month_day: 3 },
      { month_day: 0, weekdays: null },
      { month_day: 32, weekdays: null },
      { month_day: "3", weekdays: null },
      { date: "2027-01-15" },
      { date: "2027-02-30", weekdays: null },
      { date: "2027-01-15", times: ["09:00", "10:00"], weekdays: null },
      // Its time was a minute ago, or is now.
      { date: "2026-12-24", times: ["11:04"], weekdays: null },
      { date: "2026-12-24", times: ["11:05"], weekdays: null },
      { agent: "other" },
      { conversationId: "general" },
    ]) {
      expect({ given, read: readRoutine(given) }).toStrictEqual({
        given,
        read: undefined,
      });
    }
    expect(scheduleIn({ times: hours.slice(1) })).toMatchObject({
      time: "01:00",
    });
    const call = { arguments: "{}", name: "create_routine" };
    expect(proposalOf([call], ["create_routine"])).toBeUndefined();
  });

  it("says why it isn't one, and never that there was nothing to say", () => {
    const why = (
      given: Record<string, unknown>,
      {
        beside = [],
        dm = true,
        offered = ["create_task", "create_routine"],
      }: { beside?: ToolCall[]; dm?: boolean; offered?: ToolName[] } = {}
    ): RoutineRefusal | undefined =>
      routineRefusal([routineCall(given), ...beside], { dm, offered }, NOW);
    const once = { times: ["11:04"], weekdays: null };
    expect(why({ ...once, date: "2026-12-24" })).toBe("past");
    expect(why({ ...once, date: "2020-01-15" })).toBe("past");
    // It is still to come, or it makes no sense whatever the day.
    expect(
      why({ ...once, date: "2026-12-24", times: ["11:06"] })
    ).toBeUndefined();
    expect(why({ ...once, date: "2020-01-15", name: "" })).toBe("unclear");
    expect(why({ ...once, date: "2020-02-30" })).toBe("unclear");
    expect(why({ times: ["9h"] })).toBe("unclear");
    expect(why({ month_day: [1, 15], weekdays: null })).toBe("unclear");
    expect(why({}, { beside: [routineCall({ weekdays: [2] })] })).toBe(
      "together"
    );
    // In a channel, and in their own conversation once it looked something up.
    expect(why({}, { dm: false, offered: ["create_task"] })).toBe("elsewhere");
    expect(why({}, { offered: [] })).toBe("together");
    // Nobody asked for a routine.
    const task = { arguments: "{}", name: "create_task" };
    for (const calls of [[], [task, task]]) {
      expect(
        routineRefusal(calls, { dm: true, offered: ["create_routine"] }, NOW)
      ).toBeUndefined();
    }

    const notes = (["elsewhere", "past", "together", "unclear"] as const).map(
      (reason) => routineRefusalNote(reason, NOW)
    );
    expect(new Set(notes).size).toBe(4);
    for (const note of notes) {
      expect(note).toMatch(/^Nenhuma rotina foi criada: /u);
    }
    expect(notes[1]).toContain("11:05");
    expect(notes[1]).toContain(
      Intl.DateTimeFormat().resolvedOptions().timeZone
    );
  });

  it("shows whole on the card, and tells the agent how it ended", () => {
    expect(routineView("pending")).toMatchObject({
      name: 'Prices "A"',
      prompt: "Compare\nthe prices",
      schedule: { days: [1], time: "09:00" },
      state: "pending",
      tool: "create_routine",
    });
    expect(
      proposalNote(
        {
          args: {
            name: "Prices",
            prompt: "Compare",
            schedule: { days: [1], time: "09:00" },
          },
          tool: "create_routine",
        },
        true
      )
    ).toContain("Prices");
    const ended = (status: ProposalStatus): string | undefined => {
      const proposal = routineView(status);
      return proposal.tool === "create_routine"
        ? outcomeLine(proposal)
        : undefined;
    };
    expect(ended("done")).toBe(
      String.raw`Routine "Prices \"A\"": they approved it and it went to their routines.`
    );
    expect(ended("failed")).toContain("all the routines you may run");
    for (const status of [
      "pending",
      "refused",
      "expired",
      "revoked",
      "failed",
    ] as const) {
      expect(ended(status)).toMatch(/^Routine .+ Nothing was created\.$/u);
    }
  });
});

const readMemory = (args: unknown): ReturnType<typeof proposalOf> =>
  proposalOf(
    [{ arguments: JSON.stringify(args), name: "remember" }],
    ["create_task", "remember"]
  );
const memoryBecame = (status: ProposalStatus): string | undefined => {
  const row = proposalView(
    {
      args: { text: "Invoices leave on the 5th" },
      channelId: null,
      createdAt: 1,
      decidedAt: status === "pending" ? null : 5,
      expiresAt: 10,
      id: "p1",
      status,
      tool: "remember",
    },
    5
  );
  return row.tool === "remember" ? outcomeLine(row) : undefined;
};

describe("the memory an agent proposes", () => {
  it("is asked for as its text alone, in one strict call", () => {
    expect(TOOL_SPECS.remember).toMatchObject({
      parameters: { additionalProperties: false, required: ["text"] },
      strict: true,
    });
  });

  it("is kept as it is read on the card, with nothing hidden in it", () => {
    expect(
      readMemory({ text: " Ana decided:\r\n\t- the \u202E5th\u0000\u200B \n" })
    ).toStrictEqual({
      args: { text: "Ana decided:\n - the 5th" },
      tool: "remember",
    });
    const long = "x".repeat(AGENT_MEMORY_LIMITS.text);
    expect(memoryText(long)).toBe(long);
    expect(memoryText(`${long}y`)).toBe(`${long.slice(1)}…`);
  });

  it("proposes nothing without words or with anything else in it", () => {
    for (const args of [
      {},
      { text: " \n\u200B" },
      { text: null },
      { text: 7 },
      { text: ["Ana decided"] },
      { agent: "all", text: "Ana decided" },
    ]) {
      expect(readMemory(args)).toBeUndefined();
    }
    const call = { arguments: '{"text":"Ana decided"}', name: "remember" };
    expect(proposalOf([call], ["create_task"])).toBeUndefined();
    expect(proposalOf([call, call], ["remember"])).toBeUndefined();
  });

  it("says its words on the card alone, and leaves the answer before its note", () => {
    const proposal = {
      args: { text: "Invoices leave on the 5th" },
      tool: "remember",
    } as const;
    for (const dm of [true, false]) {
      const note = proposalNote(proposal, dm);
      expect(note).not.toContain("Invoices");
      expect(answerWithNote(" Noted. ", note, 1000)).toBe(`Noted.\n\n${note}`);
      expect(answerWithNote(" ", note, 1000)).toBe(note);
      const cut = answerWithNote("🚀".repeat(600), note, 1000);
      expect(cut.length).toBeLessThanOrEqual(1000);
      expect(cut).toContain(`🚀…\n\n${note}`);
    }
  });

  it("tells the agent how it ended without its words", () => {
    expect(memoryBecame("done")).toBe("A note to remember: they approved it.");
    for (const status of [
      "pending",
      "refused",
      "expired",
      "revoked",
      "failed",
    ] as const) {
      expect(memoryBecame(status)).toMatch(
        /^A note to remember: .*Nothing was kept/u
      );
    }
    expect(memoryBecame("refused")).toContain("do not propose it again");
  });
});
