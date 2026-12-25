// A routine an agent called for and the server didn't take (src/shared/tool-approvals.ts), with no database: why, and
// what the person reads in place of the agent's words, or under what it looked up. Alone those can't stand: they may say
// it is done, and without any it would seem there was nothing to answer.
import { L, locale } from "./lang";
import { proposalOf } from "./tool-approvals";
import type { ToolCall, ToolName } from "./tool-approvals";
import { MAX_TIMES } from "./types";

// elsewhere: it was called for outside their own conversation with the agent. together: it came with another call, or in
// an answer that had looked something up. past: its one date and time went by. unclear: anything else that isn't one.
export type RoutineRefusal = "elsewhere" | "past" | "together" | "unclear";

// Why these calls propose no routine, or nothing when they do or never asked for one.
export function routineRefusal(
  calls: readonly ToolCall[],
  { dm, offered }: { dm: boolean; offered: readonly ToolName[] },
  now = Date.now()
): RoutineRefusal | undefined {
  if (
    !calls.some((call) => call.name === "create_routine") ||
    proposalOf(calls, offered, now) !== undefined
  ) {
    return undefined;
  }
  if (!dm) {
    return "elsewhere";
  }
  if (calls.length > 1 || !offered.includes("create_routine")) {
    return "together";
  }
  // Read as if no day had gone by yet, only a time that passed makes sense.
  return proposalOf(calls, offered, 0) === undefined ? "unclear" : "past";
}

const NOTES: Record<RoutineRefusal, string> = {
  elsewhere: "shared.toolApprovals.routineElsewhere",
  past: "shared.toolApprovals.routinePast",
  together: "shared.toolApprovals.routineTogether",
  unclear: "shared.toolApprovals.routineUnclear",
};

export const isRoutineRefusal = (why: string): why is RoutineRefusal =>
  Object.hasOwn(NOTES, why);

// In the installation's language, as every fixed note of an agent.
export const routineRefusalNote = (
  why: RoutineRefusal,
  now = Date.now()
): string =>
  L(NOTES[why], {
    clock: new Date(now).toLocaleString(locale(), {
      dateStyle: "short",
      timeStyle: "short",
    }),
    max: MAX_TIMES,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  });
