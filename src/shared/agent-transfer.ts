// The file that carries agents and their skills from one installation to another
// (docs/agent-transfer.md): how much it holds, what it may bring that stays out,
// and what a page shows of it. The server alone writes and reads one
// (src/core/postgres/agent-transfer.ts).
import type { AgentLook } from "./agents";
import type { AgentEffort } from "./effort";

// `text`: characters of the whole file, the most a call takes as text
// (rpc-shapes.ts). What is exported always fits what is imported.
export const AGENT_FILE = { agents: 40, skills: 100, text: 1_000_000 } as const;

// What a file names and an import never brings.
export const AGENT_FILE_LEFT = [
  "access",
  "models",
  "routines",
  "channels",
  "structure",
  "skills",
] as const;
export type AgentFileLeft = (typeof AGENT_FILE_LEFT)[number];

// What someone should look at before giving the file to anyone.
export const AGENT_FILE_FINDINGS = [
  "secret",
  "email",
  "number",
  "link",
  "person",
] as const;
// How many the list holds.
export const AGENT_FILE_FINDINGS_MOST = 50;
export interface AgentFileFinding {
  kind: (typeof AGENT_FILE_FINDINGS)[number];
  // A few of its characters when it looks like a secret, all of it otherwise.
  text: string;
  // The agent's or the skill's name.
  where: string;
}

export interface AgentFileExport {
  agents: string[];
  findings: AgentFileFinding[];
  // The list may not hold all there is.
  more: boolean;
  skills: string[];
  text: string;
}

// `was`: what the file calls it, when something here already has that name.
export interface AgentFilePreviewAgent {
  effort: AgentEffort;
  handle: string;
  instructions: string;
  look: AgentLook;
  name: string;
  role: string;
  // By the names they will have here.
  skills: string[];
  was?: string;
}

export interface AgentFilePreviewSkill {
  body: string;
  description: string;
  name: string;
  was?: string;
}

export interface AgentFilePreview {
  agents: AgentFilePreviewAgent[];
  left: AgentFileLeft[];
  // An import asked again with the same clientId makes nothing twice. A server
  // from before that doesn't say it, and there an app looks before it asks again.
  once: true;
  skills: AgentFilePreviewSkill[];
}

export interface AgentFileImport {
  agents: { id: string; name: string }[];
  skills: number;
}
