// One call to a model through a subscription's own program, as the server asks
// it (src/core/ai/plan-service.ts): everything the model may know goes in, and
// the first whole answer comes out, words or the tools it asks for. The
// program keeps nothing between calls and runs no tool: the server does, with
// the checks it makes for every provider.
import type { AgentFileKind } from "../../shared/agent-files";
import type { Quota } from "../../shared/types";

export interface PlanTurn {
  role: "user" | "assistant";
  text: string;
  files?: { data: Buffer; kind: AgentFileKind; mime: string; name: string }[];
}

export interface PlanTool {
  description: string;
  name: string;
  parameters: unknown;
}

// A tool this same answer already used, with what the server gave back.
export interface PlanLookup {
  tool: string;
  arguments: string;
  result: string;
}

export interface PlanRound {
  model: string;
  system: string;
  turns: readonly PlanTurn[];
  lookups: readonly PlanLookup[];
  tools: readonly PlanTool[];
  maxOutputTokens: number;
  // Whom the answer is for, by name.
  asker?: string;
  // Asked once the program is ready and waits for its input, which is only
  // given on a yes: the round may have waited long for its turn.
  still: () => Promise<boolean>;
}

// signed-out: the account has to be signed in to again. limit: the plan's own
// limit. missing: the program can't run here.
export type PlanFailure =
  | "signed-out"
  | "limit"
  | "rejected"
  | "unavailable"
  | "missing";

export type PlanAnswer = { tokens?: number; usage?: Quota } & (
  | {
      ok: true;
      end: "completed" | "cut" | "refused";
      text: string;
      calls: { id: string; name: string; arguments: string }[];
    }
  | { ok: false; reason: PlanFailure; until?: number }
);
