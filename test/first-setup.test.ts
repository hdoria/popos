// Who is taken through the first setup, and from where
// (src/shared/first-setup.ts), and what a new conversation offers to ask
// (src/shared/starter-questions.ts).
import { afterEach, describe, expect, it } from "vitest";

import { AGENT_TEMPLATES, jobFrom } from "../src/shared/agent-templates";
import { firstSetupOf } from "../src/shared/first-setup";
import type { FirstSetupFacts } from "../src/shared/first-setup";
import { L, lang, setLang } from "../src/shared/lang";
import { questionsFor } from "../src/shared/starter-questions";

const fresh: FirstSetupFacts = {
  hadAgent: false,
  hadAi: false,
  mark: undefined,
  owner: true,
};
const made = { agentId: "lia", hadAgent: true } as const;

describe("the first setup", () => {
  it("opens for the owner of an installation with no agent and no AI", () => {
    expect(firstSetupOf(fresh)).toStrictEqual({ later: false });
  });

  it.each([
    ["someone else", { owner: false }],
    ["an installation with agents", made],
    ["an installation with an AI", { hadAi: true }],
    ["an installation with both", { ...made, hadAi: true }],
    ["one whose agents were all set aside", { hadAgent: true }],
    ["one with a preference it doesn't know", { ...made, mark: "done" }],
  ])("never opens for %s", (_, facts) => {
    expect(firstSetupOf({ ...fresh, ...facts })).toBeNull();
  });

  it("goes on with the agent once it was made", () => {
    expect(firstSetupOf({ ...fresh, ...made, mark: "started" })).toStrictEqual({
      agentId: "lia",
      later: false,
    });
  });

  it("keeps saying what is missing to whoever put it off", () => {
    expect(firstSetupOf({ ...fresh, mark: "later" })).toStrictEqual({
      later: true,
    });
    expect(firstSetupOf({ ...fresh, ...made, mark: "later" })).toStrictEqual({
      agentId: "lia",
      later: true,
    });
    // The AI came first, from its own screen.
    expect(
      firstSetupOf({ ...fresh, hadAi: true, mark: "later" })
    ).toStrictEqual({ later: true });
  });

  it.each(["started", "later"])("ends with an agent and an AI (%s)", (mark) => {
    expect(firstSetupOf({ ...fresh, ...made, hadAi: true, mark })).toBeNull();
    // And doesn't come back when the agent goes.
    expect(
      firstSetupOf({ ...fresh, hadAgent: true, hadAi: true, mark })
    ).toBeNull();
  });
});

describe("the questions a new conversation offers", () => {
  const before = lang();
  afterEach(() => {
    setLang(before);
  });

  it.each(["pt", "en", "tr"] as const)(
    "has three different ones for each job, in %s",
    (language) => {
      setLang(language);
      const jobs = AGENT_TEMPLATES.filter((t) => t.id !== "blank");
      const all = jobs.flatMap((t) => questionsFor(jobFrom(t.id).role));
      expect(all).toHaveLength(jobs.length * 3);
      expect(new Set(all).size).toBe(all.length);
      expect(all.filter((q) => q.startsWith("shared."))).toStrictEqual([]);
    }
  );

  it("knows a job whose role was kept in another language, and asks in this one", () => {
    setLang("pt");
    const { role } = jobFrom("support");
    setLang("en");
    const inEnglish = questionsFor(jobFrom("support").role);
    expect(inEnglish).toHaveLength(3);
    expect(questionsFor(role)).toStrictEqual(inEnglish);
    expect(lang()).toBe("en");
  });

  it("offers none for a role in someone's own words", () => {
    expect(questionsFor("Cuida das compras")).toStrictEqual([]);
    expect(questionsFor("")).toStrictEqual([]);
    expect(questionsFor(undefined)).toStrictEqual([]);
    expect(questionsFor(L("shared.agentTemplates.blank"))).toStrictEqual([]);
  });
});
