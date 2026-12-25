// A document an agent called to save and the server didn't take (src/shared/tool-approvals.ts), with no database: why,
// and what the person reads in place of the agent's words, which may say it is done. As for a wiki page
// (wiki-refusals.ts).
import { L } from "./lang";
import { proposalOf, TOOL_LIMITS } from "./tool-approvals";
import type { ToolCall, ToolName } from "./tool-approvals";

// access: there is no folder here that the agent reads and whoever asked may change. together: it came with another call,
// or in an answer that had looked something up. unclear: its name or its words make no text file. folder: none of those
// folders goes by that path, or more than one does. Only the database tells (src/core/postgres/document-proposals.ts),
// and never which: one they don't see reads as one that isn't there.
export type DocumentRefusal = "access" | "folder" | "together" | "unclear";

// Why these calls propose no document, or nothing when they do or never asked for one.
export function documentRefusal(
  calls: readonly ToolCall[],
  { looked, offered }: { looked: boolean; offered: readonly ToolName[] }
): DocumentRefusal | undefined {
  if (
    !calls.some(({ name }) => name === "create_document") ||
    proposalOf(calls, offered) !== undefined
  ) {
    return undefined;
  }
  if (calls.length > 1 || looked) {
    return "together";
  }
  return offered.includes("create_document") ? "unclear" : "access";
}

const NOTES: Record<DocumentRefusal, string> = {
  access: "shared.toolApprovals.documentNoAccess",
  folder: "shared.toolApprovals.documentFolder",
  together: "shared.toolApprovals.documentTogether",
  unclear: "shared.toolApprovals.documentUnclear",
};

export const isDocumentRefusal = (why: string): why is DocumentRefusal =>
  Object.hasOwn(NOTES, why);

// In the installation's language, as every fixed note of an agent.
export const documentRefusalNote = (why: DocumentRefusal): string =>
  L(NOTES[why], { max: TOOL_LIMITS.pageCall });
