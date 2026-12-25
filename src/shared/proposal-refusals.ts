// What an agent called for and the server didn't take (src/shared/tool-approvals.ts), with no database: why nothing came
// of it, and what the person reads for it. The agent's words may call it done, so they never go out alone: the note takes
// their place, or stands next to what it looked up. What it asks to remember goes along with its answer, which stays.
import { FILE_TOOL } from "./agent-made-files";
import { QUESTION_TOOL } from "./agent-questions";
import { LOOKUP_TOOLS } from "./agent-service-tools";
import { L } from "./lang";
import { routineRefusal, routineRefusalNote } from "./routine-refusals";
import type { RoutineRefusal } from "./routine-refusals";
import { proposalOf, TOOL_NAMES } from "./tool-approvals";
import type { ToolCall, ToolName } from "./tool-approvals";

const PROPOSES: ReadonlySet<string> = new Set(TOOL_NAMES);
// Nor does a cut answer make its file, or its call to a service, and it never hears so.
const MAKES: ReadonlySet<string> = new Set([
  ...TOOL_NAMES,
  FILE_TOOL,
  "service_propose",
]);
const exists = (name: string): boolean =>
  MAKES.has(name) ||
  name === QUESTION_TOOL ||
  Object.hasOwn(LOOKUP_TOOLS, name);

export interface ProposalRefusal {
  // The tools it called, by name, each once.
  called: readonly string[];
  // cut: the answer stopped at its limit, with calls that may not be whole. together: it came with another call, or in an
  // answer that had looked something up. unavailable: it isn't offered to them, here. unclear: it makes no sense. The
  // other two are a routine's.
  why: "cut" | "unavailable" | RoutineRefusal;
}

// Only a memory, which goes along with what the answer says.
export const onlyMemory = ({ called }: ProposalRefusal): boolean =>
  called.every((name) => name === "remember");

const onlyRoutine = ({ called }: ProposalRefusal): boolean =>
  called.includes("create_routine") &&
  called.every((name) => name === "remember" || name === "create_routine");

// Why nothing came of what this answer called for, or nothing when it proposes, or never tried to.
export function proposalRefusal(
  {
    calls = [],
    dropped = [],
    text,
  }: {
    calls?: readonly ToolCall[];
    dropped?: readonly string[];
    text: string;
  },
  // looked: it had looked something up, after which hardly anything is offered.
  {
    looked,
    ...o
  }: { dm: boolean; looked: boolean; offered: readonly ToolName[] },
  now = Date.now()
): ProposalRefusal | undefined {
  const lost = dropped.filter((name) => MAKES.has(name));
  if (lost.length > 0) {
    return { called: [...new Set(lost)], why: "cut" };
  }
  const names = [...new Set(calls.map((c) => c.name))];
  if (text.trim() !== "" && names.length > 0 && !names.some(exists)) {
    // Only tools there are none of: what it says next to them may call that done too.
    return { called: names, why: "unavailable" };
  }
  const called = names.filter((name) => PROPOSES.has(name));
  if (called.length === 0 || proposalOf(calls, o.offered, now) !== undefined) {
    return undefined;
  }
  const offered = called.some((name) => o.offered.some((t) => t === name));
  const refusal: ProposalRefusal = { called, why: "unclear" };
  if (onlyRoutine(refusal)) {
    refusal.why = routineRefusal(calls, o, now) ?? "unclear";
  } else if (!offered) {
    refusal.why = looked ? "together" : "unavailable";
  } else if (calls.length > 1) {
    refusal.why = "together";
  }
  return refusal;
}

// Of two rounds of the same answer: all that either called for, and the last reason.
export function bothRefusals(
  before: ProposalRefusal | undefined,
  now: ProposalRefusal | undefined
): ProposalRefusal | undefined {
  return before && now
    ? { called: [...new Set([...before.called, ...now.called])], why: now.why }
    : (now ?? before);
}

const NOTHING: Readonly<Record<string, string>> = {
  create_channel: "shared.toolApprovals.noChannel",
  create_routine: "shared.toolApprovals.noRoutine",
  create_task: "shared.toolApprovals.noTask",
};
const WHY: Record<ProposalRefusal["why"], string> = {
  cut: "shared.toolApprovals.notMadeCut",
  elsewhere: "shared.toolApprovals.notMadeHere",
  past: "shared.toolApprovals.notMadeUnclear",
  together: "shared.toolApprovals.notMadeTogether",
  unavailable: "shared.toolApprovals.notMadeHere",
  unclear: "shared.toolApprovals.notMadeUnclear",
};

// In the installation's language, as every fixed note of an agent: what wasn't made, and why. A tool with no words here
// says that nothing was done, over all the others. Next to any of them, a memory goes without saying.
export function proposalRefusalNote(
  refusal: ProposalRefusal,
  now = Date.now()
): string {
  const { called, why } = refusal;
  if (onlyMemory(refusal)) {
    return L("shared.toolApprovals.noMemory");
  }
  if (onlyRoutine(refusal) && why !== "cut" && why !== "unavailable") {
    return routineRefusalNote(why, now);
  }
  const missed = called
    .filter((name) => name !== "remember")
    .map((name) => NOTHING[name] ?? "shared.toolApprovals.nothingDone");
  const said = missed.includes("shared.toolApprovals.nothingDone")
    ? ["shared.toolApprovals.nothingDone"]
    : missed;
  return [...said, WHY[why]].map((key) => L(key)).join(" ");
}
