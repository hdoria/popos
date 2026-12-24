// What a new agent's empty conversation offers to ask it, by the job it was
// made for (agent-templates.ts). Each works with no document and no connector.
import type { AgentTemplateId } from "./agent-templates";
import { AGENT_TEMPLATES } from "./agent-templates";
import { inLang, L, LANGS } from "./lang";

const QUESTIONS: Record<AgentTemplateId, readonly string[]> = {
  blank: [],
  engineering: [
    "shared.starterQuestions.engineering1",
    "shared.starterQuestions.engineering2",
    "shared.starterQuestions.engineering3",
  ],
  people: [
    "shared.starterQuestions.people1",
    "shared.starterQuestions.people2",
    "shared.starterQuestions.people3",
  ],
  projects: [
    "shared.starterQuestions.projects1",
    "shared.starterQuestions.projects2",
    "shared.starterQuestions.projects3",
  ],
  sales: [
    "shared.starterQuestions.sales1",
    "shared.starterQuestions.sales2",
    "shared.starterQuestions.sales3",
  ],
  support: [
    "shared.starterQuestions.support1",
    "shared.starterQuestions.support2",
    "shared.starterQuestions.support3",
  ],
};

// An agent keeps the role its template gave it, not the template, and in the
// language of whoever made it. A role in someone's own words has no questions.
export const questionsFor = (role: string | undefined): string[] => {
  const kept = role?.trim();
  const template = AGENT_TEMPLATES.find(
    (t) =>
      "role" in t &&
      LANGS.some((code) => inLang(code, () => L(t.role)) === kept)
  );
  return template === undefined
    ? []
    : QUESTIONS[template.id].map((id) => L(id));
};
