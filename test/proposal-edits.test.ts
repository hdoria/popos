// The words of a proposal changed by whoever asked, without a database or a
// page (src/shared/proposal-edits.ts): what may change, how it is tidied, and
// that the server takes only what the card showed.
import { describe, expect, it } from "vitest";

import { SERVICE_LIMITS } from "../src/shared/agent-service-tools";
import type { ServiceArguments } from "../src/shared/agent-service-tools";
import {
  approvedWith,
  EDITABLE_TEXTS,
  editableOf,
  previewOf,
  textsOf,
  withWords,
} from "../src/shared/proposal-edits";
import type { ProposalTexts } from "../src/shared/proposal-edits";
import {
  outcomeLine,
  proposalView,
  TOOL_LIMITS,
} from "../src/shared/tool-approvals";
import type {
  ChannelProposal,
  Proposal,
  RoutineProposal,
  ServiceProposal,
  TaskProposal,
} from "../src/shared/tool-approvals";
import { MAX_TASK_NOTES, MAX_TASK_TITLE } from "../src/shared/types";

const CHANNEL: ChannelProposal = {
  args: { name: "launch", topic: "Dates" },
  tool: "create_channel",
};
const TASK: TaskProposal = {
  args: {
    byAgent: true,
    due: "2027-01-15",
    notes: "- the price",
    title: "Call the supplier",
  },
  tool: "create_task",
};
const calling = (args: ServiceArguments): ServiceProposal => ({
  args: {
    arguments: args,
    connectorId: "c1",
    fingerprint: "f1",
    grantedAt: 3,
    service: "Mail",
    signedInAt: 2,
    tool: "send",
  },
  tool: "service_propose",
});
const MAIL = calling({
  body: "Hello,\n\nIt is late.",
  "cc/~": "",
  copies: 2,
  draft: false,
  to: ["ana@example.com", { name: "Bia" }],
});

// What a page sends for these words, and the server's answer to it.
const approved = (p: Proposal, typed: ProposalTexts): Proposal | undefined => {
  const editable = editableOf(p);
  const own = editable && withWords(editable, typed);
  return own && approvedWith(p, own.texts);
};

// What its agent is told once it was approved.
const line = (
  p: ChannelProposal | TaskProposal,
  channel?: string
): string | undefined => {
  const view = proposalView(
    {
      ...p,
      channelId: "c1",
      createdAt: 1,
      decidedAt: 5,
      expiresAt: 10,
      id: "p1",
      status: "done",
    },
    5
  );
  return view.tool === "service_propose"
    ? undefined
    : outcomeLine(view, channel);
};

describe("the words a person changes in a proposal", () => {
  it("are its texts and nothing else in it", () => {
    expect(
      textsOf(CHANNEL).map((t) => [t.at, t.text, t.optional])
    ).toStrictEqual([
      ["name", "launch", false],
      ["topic", "Dates", true],
    ]);
    expect(textsOf(TASK).map((t) => [t.at, t.text, t.lines])).toStrictEqual([
      ["title", "Call the supplier", false],
      ["notes", "- the price", true],
    ]);
    // Not the number, nor the yes or no: they stay as the agent sent them.
    expect(textsOf(MAIL).map((t) => [t.at, t.label, t.text])).toStrictEqual([
      ["/body", "body", "Hello,\n\nIt is late."],
      ["/cc~1~0", "cc/~", ""],
      ["/to/0", "to › 0", "ana@example.com"],
      ["/to/1/name", "to › 1 › name", "Bia"],
    ]);
  });

  it("run as written, with everything else as the agent proposed it", () => {
    expect(approved(TASK, { title: "Call Ana" })).toStrictEqual({
      args: { ...TASK.args, edited: true, title: "Call Ana" },
      tool: "create_task",
    });
    expect(
      approved(CHANNEL, { name: "Lançamento 2027", topic: "" })
    ).toStrictEqual({
      args: { edited: true, name: "lancamento-2027" },
      tool: "create_channel",
    });
    expect(
      approved(MAIL, { "/body": "Hi,\r\n\tit is here.", "/to/1/name": "Bea" })
    ).toStrictEqual({
      args: {
        ...MAIL.args,
        arguments: {
          body: "Hi,\n\tit is here.",
          "cc/~": "",
          copies: 2,
          draft: false,
          to: ["ana@example.com", { name: "Bea" }],
        },
        edited: true,
      },
      tool: "service_propose",
    });
  });

  it("leave the agent's own proposal when nothing changed", () => {
    for (const p of [CHANNEL, TASK, MAIL]) {
      const same = Object.fromEntries(textsOf(p).map((t) => [t.at, t.text]));
      expect(withWords(p, same)?.texts).toStrictEqual({});
      expect(approvedWith(p, same)).toBe(p);
      expect(approvedWith(p, {})).toBe(p);
    }
  });

  it("lose what nobody would see in them, on the card before anything runs", () => {
    const hidden = "Pay\u202E now\u200B\u0007";
    const typed: [Proposal, ProposalTexts][] = [
      [TASK, { title: hidden }],
      [MAIL, { "/body": hidden }],
    ];
    for (const [p, words] of typed) {
      const editable = editableOf(p);
      const own = editable && withWords(editable, words);
      expect(Object.values(own?.texts ?? {})).toStrictEqual(["Pay now"]);
      // Sent straight to the server, without the card having shown it so.
      expect(approvedWith(p, words)).toBeUndefined();
      expect(approvedWith(p, own?.texts)).toBeDefined();
    }
  });

  it("are the same however many times they are tidied", () => {
    const odd = [
      `${"a ".repeat(60)}b`,
      "É  isso\u2028aí",
      "x\u200D\u200D\u200Dy",
      "👩‍👩‍👧 ❤️",
      `${"\n \n".repeat(9)}end`,
    ];
    for (const text of odd) {
      for (const [p, at] of [
        [CHANNEL, "topic"],
        [TASK, "notes"],
        [MAIL, "/body"],
      ] as const) {
        const own = withWords(p, { [at]: text });
        expect(own).toBeDefined();
        const kept = own?.texts ?? {};
        expect(withWords(p, kept)?.texts).toStrictEqual(kept);
        expect(approvedWith(p, kept)).toBeDefined();
      }
    }
  });

  it("are refused where there is no such text", () => {
    const wrong: [Proposal, unknown][] = [
      [CHANNEL, { title: "x" }],
      [TASK, { due: "2027-02-01" }],
      [TASK, { byAgent: "false" }],
      [TASK, { edited: "x" }],
      [MAIL, { "/copies": "9" }],
      [MAIL, { "/to/2": "eve@example.com" }],
      [MAIL, { "/bcc": "eve@example.com" }],
      [MAIL, { tool: "delete" }],
      [MAIL, { "": "{}" }],
      [MAIL, { "/to": "eve@example.com" }],
      [MAIL, JSON.parse('{"__proto__":"x"}')],
      [MAIL, { "/constructor": "x" }],
      [MAIL, { "/body": 7 }],
      [MAIL, { "/body": null }],
      [MAIL, { "/body": ["Hello"] }],
      [MAIL, ["Hello"]],
      [MAIL, "Hello"],
      [MAIL, null],
    ];
    const taken = wrong.filter(([p, sent]) => approvedWith(p, sent));
    expect(taken).toStrictEqual([]);
  });

  it("are refused empty where something has to be said, or too long", () => {
    const wrong: [Proposal, ProposalTexts][] = [
      [CHANNEL, { name: "" }],
      [CHANNEL, { name: "!!!" }],
      [CHANNEL, { topic: "t".repeat(TOOL_LIMITS.channelTopic + 1) }],
      [TASK, { title: " \n" }],
      [TASK, { title: "\u200B" }],
      [TASK, { title: "t".repeat(MAX_TASK_TITLE + 1) }],
      [TASK, { notes: "n".repeat(MAX_TASK_NOTES + 1) }],
      [MAIL, { "/body": "" }],
      [MAIL, { "/to/0": "\u202E" }],
      [MAIL, { "/body": "b".repeat(SERVICE_LIMITS.proposed) }],
    ];
    const taken = wrong.filter(
      ([p, sent]) => approved(p, sent) ?? approvedWith(p, sent)
    );
    expect(taken).toStrictEqual([]);
    // What was already empty may stay so, and take a text.
    expect(approved(MAIL, { "/cc~1~0": "cia@example.com" })).toMatchObject({
      args: { arguments: { "cc/~": "cia@example.com" } },
    });
  });

  it("aren't offered in a call with none, or with more than anyone would read", () => {
    const many = (n: number): ServiceProposal =>
      calling({ rows: Array.from({ length: n }, (_, i) => `row ${i}`) });
    const none = calling({ copies: 2, deep: { on: true } });
    expect(editableOf(none)).toBeUndefined();
    expect(textsOf(many(EDITABLE_TEXTS))).toHaveLength(EDITABLE_TEXTS);
    expect(editableOf(many(EDITABLE_TEXTS + 1))).toBeUndefined();
    expect(
      approvedWith(many(EDITABLE_TEXTS + 1), { "/rows/0": "x" })
    ).toBeUndefined();
  });

  it("aren't offered in a routine, and none is taken for one", () => {
    const routine: RoutineProposal = {
      args: {
        name: "Prices",
        prompt: "Compare the prices",
        schedule: { days: [1], time: "09:00" },
      },
      tool: "create_routine",
    };
    expect(editableOf(routine)).toBeUndefined();
    expect(approvedWith(routine, { name: "Costs" })).toBeUndefined();
  });

  it("aren't offered in a memory, and none is taken for one", () => {
    const memory = {
      args: { text: "Ana decides the prices" },
      tool: "remember",
    } as const;
    expect(editableOf(memory)).toBeUndefined();
    expect(approvedWith(memory, { text: "Bea decides" })).toBeUndefined();
  });

  it("show on the card as they run", () => {
    for (const [p, words] of [
      [CHANNEL, { name: "Q3 plan", topic: "" }],
      [TASK, { notes: "", title: "Call\u200B Ana" }],
      [MAIL, { "/body": "New", "/to/0": "bea@example.com" }],
    ] as const) {
      const row = {
        channelId: null,
        createdAt: 1,
        decidedAt: null,
        expiresAt: 10,
        id: "p1",
        status: "pending",
      } as const;
      const own = withWords(p, words);
      const ran = own && approvedWith(p, own.texts);
      if (own === undefined || ran === undefined) {
        throw new Error("Not taken");
      }
      const { edited, ...shown } = proposalView({ ...row, ...ran }, 5);
      expect(edited).toBeTruthy();
      const card = previewOf(proposalView({ ...row, ...p }, 5), own.proposal);
      const said = Object.entries(card).filter(([, v]) => v !== undefined);
      expect(Object.fromEntries(said)).toStrictEqual(shown);
    }
  });

  it("are never told to the agent, only that they changed", () => {
    const task = approved(TASK, { title: "Private words" });
    const channel = approved(CHANNEL, { name: "private" });
    if (task?.tool !== "create_task" || channel?.tool !== "create_channel") {
      throw new Error("Not taken");
    }
    expect(line(task)).toBe(
      "The to-do proposed here, in other words of theirs: they approved it and it went to their board."
    );
    // Nor the name of the channel, while they read it or once it is gone.
    expect(line(channel, "private")).toBe(
      "The channel proposed here, in other words of theirs: they approved it and the channel was created."
    );
    expect(line(channel)).not.toContain("private");
    expect(line(TASK)).toContain("Call the supplier");
  });
});
