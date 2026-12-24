// The channel, the to-do and the memory an agent proposes, without a database (src/shared/tool-approvals.ts): each tool as the
// Responses API takes it, what a structured call may say, what the card reads, and what the agent is told became of it.
import { describe, expect, it } from "vitest";

import { AGENT_MEMORY_LIMITS } from "../src/shared/agent-memories";
import type { ProposalStatus } from "../src/shared/tool-approvals";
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
import { MAX_TASK_NOTES, MAX_TASK_TITLE } from "../src/shared/types";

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
