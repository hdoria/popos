// The jobs a new agent can start from (src/renderer/src/components/NewAgent.tsx):
// a role and instructions to edit, in the reader's language. They grant nothing.
import { L } from "./lang";

interface AgentTemplate {
  id: string;
  label: string;
  role?: string;
  instructions?: string;
}

export const AGENT_TEMPLATES = [
  { id: "blank", label: "shared.agentTemplates.blank" },
  {
    id: "support",
    instructions: "shared.agentTemplates.supportInstructions",
    label: "shared.agentTemplates.support",
    role: "shared.agentTemplates.support",
  },
  {
    id: "sales",
    instructions: "shared.agentTemplates.salesInstructions",
    label: "shared.agentTemplates.sales",
    role: "shared.agentTemplates.sales",
  },
  {
    id: "people",
    instructions: "shared.agentTemplates.peopleInstructions",
    label: "shared.agentTemplates.people",
    role: "shared.agentTemplates.people",
  },
  {
    id: "projects",
    instructions: "shared.agentTemplates.projectsInstructions",
    label: "shared.agentTemplates.projects",
    role: "shared.agentTemplates.projects",
  },
  {
    id: "engineering",
    instructions: "shared.agentTemplates.engineeringInstructions",
    label: "shared.agentTemplates.engineering",
    role: "shared.agentTemplates.engineering",
  },
] as const satisfies readonly AgentTemplate[];

export type AgentTemplateId = (typeof AGENT_TEMPLATES)[number]["id"];

export interface AgentJob {
  instructions: string;
  role: string;
}

export const jobFrom = (id: AgentTemplateId): AgentJob => {
  const template: AgentTemplate | undefined = AGENT_TEMPLATES.find(
    (t) => t.id === id
  );
  return {
    instructions:
      template?.instructions === undefined ? "" : L(template.instructions),
    role: template?.role === undefined ? "" : L(template.role),
  };
};
