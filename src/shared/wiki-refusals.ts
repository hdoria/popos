// A wiki page an agent called to write and the server didn't take (src/shared/tool-approvals.ts), with no database: why,
// and what the person reads in place of the agent's words, which may say it is done. As for a routine
// (routine-refusals.ts).
import { L } from "./lang";
import { proposalOf, TOOL_LIMITS } from "./tool-approvals";
import type { ToolCall, ToolName } from "./tool-approvals";

const WRITES: ReadonlySet<string> = new Set([
  "create_wiki_page",
  "edit_wiki_page",
]);
export const writesWiki = (name: string): boolean => WRITES.has(name);

// access: the agent doesn't read the wiki. together: it came with another call, or in an answer that had read something
// else than the wiki. unread: it changes a page it hadn't read. unclear: its words make no page, or no change. The other
// three, only the database tells (src/core/postgres/wiki-proposals.ts). long: the paragraph it changes is more than the
// card shows. passage: what it changes isn't in the page, or is there more than once. taken: a page already has that title.
export type WikiRefusal =
  | "access"
  | "long"
  | "passage"
  | "taken"
  | "together"
  | "unclear"
  | "unread";

// Why these calls propose no page, or nothing when they do or never asked for one. wiki: whether the agent reads it.
export function wikiRefusal(
  calls: readonly ToolCall[],
  { offered, wiki }: { offered: readonly ToolName[]; wiki: boolean }
): WikiRefusal | undefined {
  const write = calls.find((call) => writesWiki(call.name));
  if (write === undefined || proposalOf(calls, offered) !== undefined) {
    return undefined;
  }
  if (!wiki) {
    return "access";
  }
  if (calls.length > 1 || !offered.includes("create_wiki_page")) {
    return "together";
  }
  return offered.some((name) => name === write.name) ? "unclear" : "unread";
}

const NOTES: Record<WikiRefusal, string> = {
  access: "shared.toolApprovals.pageNoAccess",
  long: "shared.toolApprovals.pageLong",
  passage: "shared.toolApprovals.pagePassage",
  taken: "shared.toolApprovals.pageTaken",
  together: "shared.toolApprovals.pageTogether",
  unclear: "shared.toolApprovals.pageUnclear",
  unread: "shared.toolApprovals.pageUnread",
};

export const isWikiRefusal = (why: string): why is WikiRefusal =>
  Object.hasOwn(NOTES, why);

// In the installation's language, as every fixed note of an agent.
export const wikiRefusalNote = (why: WikiRefusal): string =>
  L(NOTES[why], {
    max: why === "long" ? TOOL_LIMITS.pageLines : TOOL_LIMITS.pageCall,
  });
