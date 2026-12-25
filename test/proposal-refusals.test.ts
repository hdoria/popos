// What the person reads of a proposal the server didn't take, or that the
// answer was cut at (src/shared/proposal-refusals.ts).
import { describe, expect, it } from "vitest";

import {
  bothRefusals,
  proposalRefusal,
  proposalRefusalNote,
} from "../src/shared/proposal-refusals";
import type { ProposalRefusal } from "../src/shared/proposal-refusals";
import { routineRefusalNote } from "../src/shared/routine-refusals";
import { TOOL_NAMES } from "../src/shared/tool-approvals";
import type { ToolCall, ToolName } from "../src/shared/tool-approvals";

const NOW = new Date(2026, 11, 24, 11, 5).getTime();
const call = (name: string, args: unknown = {}): ToolCall => ({
  arguments: JSON.stringify(args),
  name,
});
const task = (due: string | null = null): ToolCall =>
  call("create_task", {
    agent_does_it: false,
    due,
    notes: null,
    title: "Call the supplier",
  });
const channel = call("create_channel", { name: "supplier", topic: null });
const routine = call("create_routine", { times: ["9h"] });

const why = (
  answer: { calls?: ToolCall[]; dropped?: string[]; text?: string },
  {
    dm = true,
    looked = false,
    offered = TOOL_NAMES,
  }: { dm?: boolean; looked?: boolean; offered?: readonly ToolName[] } = {}
): ProposalRefusal | undefined =>
  proposalRefusal({ text: "Done", ...answer }, { dm, looked, offered }, NOW);

const note = (refusal: ProposalRefusal): string =>
  proposalRefusalNote(refusal, NOW);

describe("a proposal that wasn't made", () => {
  it("is told apart from an answer that proposes, looks something up, asks or only talks", () => {
    for (const calls of [
      [],
      [task("2027-01-15")],
      [channel],
      [call("ask_question")],
      [call("wiki_search"), call("docs_read")],
      [call("make_file")],
    ]) {
      expect(why({ calls })).toBeUndefined();
    }
    expect(why({ dropped: ["wiki_search", "ask_question"] })).toBeUndefined();
    expect(why({})).toBeUndefined();
  });

  it("was cut with the answer, whatever it called for", () => {
    for (const name of [...TOOL_NAMES, "make_file", "service_propose"]) {
      expect(why({ dropped: ["wiki_search", name, name] })).toStrictEqual({
        called: [name],
        why: "cut",
      });
    }
  });

  it("makes no sense, came with something else or isn't theirs to have", () => {
    expect(why({ calls: [task("2026-02-30")] })).toStrictEqual({
      called: ["create_task"],
      why: "unclear",
    });
    for (const beside of [task(), channel, routine, call("wiki_search")]) {
      expect(why({ calls: [task(), beside] })).toMatchObject({
        why: "together",
      });
    }
    const offered: ToolName[] = ["create_task"];
    expect(why({ calls: [channel] }, { offered })).toStrictEqual({
      called: ["create_channel"],
      why: "unavailable",
    });
    // Once it looked something up, what it could propose before is offered no more.
    expect(
      why({ calls: [channel] }, { looked: true, offered: [] })
    ).toMatchObject({ why: "together" });
    // A routine keeps reasons of its own.
    expect(why({ calls: [routine] }, { dm: false, offered })).toMatchObject({
      why: "elsewhere",
    });
    expect(why({ calls: [routine] })).toMatchObject({ why: "unclear" });
  });

  it("was no proposal at all, and its words may still call it done", () => {
    const calls = [call("send_email", { to: "Caio" })];
    expect(why({ calls })).toStrictEqual({
      called: ["send_email"],
      why: "unavailable",
    });
    // With no words nothing is called done, and next to a real tool that one says it.
    expect(why({ calls, text: " " })).toBeUndefined();
    expect(why({ calls: [...calls, call("wiki_search")] })).toBeUndefined();
  });

  it("adds up over the rounds of an answer, with the last reason", () => {
    const first = why({ calls: [task(), channel] });
    const then = why({ dropped: ["create_task"] });
    expect(bothRefusals(first, undefined)).toBe(first);
    expect(bothRefusals(undefined, then)).toBe(then);
    expect(bothRefusals(first, then)).toStrictEqual({
      called: ["create_task", "create_channel"],
      why: "cut",
    });
  });

  it("is told by what wasn't made, and why", () => {
    expect(note({ called: ["create_task"], why: "cut" })).toBe(
      "Nenhuma tarefa foi criada. A resposta passou do limite de tamanho antes de eu terminar. Peça de novo, numa mensagem só para isso."
    );
    // A memory next to it goes without saying.
    expect(
      note({
        called: ["create_routine", "remember", "create_channel"],
        why: "together",
      })
    ).toMatch(
      /^Nenhuma rotina foi criada\. Nenhum canal foi criado\. Só consigo /u
    );
    expect(note({ called: ["remember"], why: "cut" })).toMatch(
      /^Nada foi guardado na minha memória\./u
    );
    // Something with no words of its own says it for all.
    for (const called of [
      ["service_propose"],
      ["create_task", "one_day_a_tool"],
    ]) {
      expect(note({ called, why: "cut" })).toMatch(
        /^Nada foi feito\. A resposta /u
      );
    }
    // What a routine says of itself stays, but for a cut, which it never told.
    for (const reason of [
      "elsewhere",
      "past",
      "together",
      "unclear",
    ] as const) {
      expect(note({ called: ["create_routine"], why: reason })).toBe(
        routineRefusalNote(reason, NOW)
      );
    }
    expect(note({ called: ["create_routine"], why: "cut" })).toMatch(
      /^Nenhuma rotina foi criada\. A resposta /u
    );
  });
});
