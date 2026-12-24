// What a model's reply becomes in a new agent's form (src/core/postgres/
// agent-drafts.ts). Who may ask, and what it costs: postgres-ai-audience.
import { describe, expect, it } from "vitest";

import type { ReplyOutcome } from "../src/core/ai/service";
import { draftFrom } from "../src/core/postgres/agent-drafts";
import { AGENT_LIMITS } from "../src/shared/agents";
import { L } from "../src/shared/lang";

const said = (text: string, cut = false): ReplyOutcome => ({
  cut,
  ok: true,
  text,
});
const wrote = (draft: object): ReplyOutcome => said(JSON.stringify(draft));
const DRAFT = {
  access: [{ kind: "wiki", what: "Leave rules" }],
  instructions: "Answer about leave.",
  role: "HR helper",
};

describe("a draft from what a model wrote", () => {
  it.each([
    ["alone", JSON.stringify(DRAFT)],
    ["in a code block", `\`\`\`json\n${JSON.stringify(DRAFT)}\n\`\`\``],
    ["after a sentence", `Here it is: ${JSON.stringify(DRAFT)}`],
  ])("reads the object %s", (_where, text) => {
    expect(draftFrom(said(text))).toStrictEqual(DRAFT);
  });

  it.each([
    ["no object", said("I can't help with that.")],
    ["an object cut short", said('{"role": "HR", "instructions": "Ans')],
    ["a cut reply", said(JSON.stringify(DRAFT), true)],
    ["no instructions", wrote({ ...DRAFT, instructions: " \n" })],
    ["instructions that are not text", wrote({ ...DRAFT, instructions: 1 })],
    [
      "more than an answer holds",
      wrote({ ...DRAFT, instructions: "x".repeat(AGENT_LIMITS.answer + 1) }),
    ],
  ])("refuses %s", (_what, reply) => {
    expect(() => draftFrom(reply)).toThrow(L("core.agentDrafts.failed"));
  });

  it("keeps the instructions when the rest is no good", () => {
    expect(
      draftFrom(
        wrote({
          ...DRAFT,
          access: "all of it",
          role: "x".repeat(AGENT_LIMITS.role + 1),
        })
      )
    ).toStrictEqual({ access: [], instructions: DRAFT.instructions, role: "" });
  });

  it("names a few known accesses, each on one line", () => {
    const { access } = draftFrom(
      wrote({
        ...DRAFT,
        access: [
          { kind: "root", what: "Everything" },
          { kind: "documents", what: "" },
          { kind: "documents", what: "Price\nlist" },
          { kind: "documents", what: "Price list" },
          ...Array.from({ length: 9 }, (_, n) => ({
            kind: "connectors",
            what: `CRM ${n}`,
          })),
        ],
      })
    );
    expect(access.map(({ what }) => what)).toStrictEqual([
      "Price list",
      "CRM 0",
      "CRM 1",
      "CRM 2",
    ]);
  });
});
