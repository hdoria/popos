// The channel an agent proposes, without a database (src/shared/tool-approvals.ts): the tool as the Responses API takes
// it, what a structured call may say about the channel, what the card reads, and what the agent is told became of it.
import { describe, expect, it } from "vitest";

import type { ProposalStatus } from "../src/shared/tool-approvals";
import {
  outcomeLine,
  proposalOf,
  proposalView,
  TOOL_LIMITS,
  TOOL_SPECS,
} from "../src/shared/tool-approvals";

const read = (args: unknown): ReturnType<typeof proposalOf> =>
  proposalOf(
    [{ arguments: JSON.stringify(args), name: "create_channel" }],
    ["create_channel"]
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
      expect(read({ name: "Launch", topic })?.args.topic).toBe(kept);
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
    expect(read({ name: "Launch", topic: longest })?.args.topic).toBe(longest);
    expect(read({ name: "Launch", topic: `${longest}x` })?.args.topic).toBe(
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
