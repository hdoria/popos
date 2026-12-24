// What an AI service makes of an agent's job, described by whoever makes the
// agent (src/core/postgres/agent-drafts.ts). It fills in the form and nothing
// else: the person edits it and saves the agent themselves.
export const DRAFT_JOB = { max: 2000, min: 10 } as const;

export const DRAFT_ACCESS = ["documents", "wiki", "connectors"] as const;

// Something the job seems to need. Naming it grants nothing.
export interface DraftAccess {
  kind: (typeof DRAFT_ACCESS)[number];
  what: string;
}

export interface AgentDraft {
  access: DraftAccess[];
  instructions: string;
  role: string;
}
