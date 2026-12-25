// A routine's run that found nothing new ends without a message
// (docs/postgres-routines.md, "A run with nothing new"). Its reply is done with
// no answer, which is what this reads back: nothing else is kept of it.
import type { ServiceCall } from "../../shared/agent-service-tools";
import { L } from "../../shared/lang";
import { isNoNews, noNewsPhrase } from "../../shared/routine-news";

// SQL over a row of `agent_replies` that answers a routine's request. A run
// that failed left its note, and one that was ended isn't done. An answer keeps
// its row, even once it left the conversation, so it is never taken for this.
export const quietRun = (reply: string): string =>
  `(${reply}.parent_reply_id IS NULL AND ${reply}.status = 'done' AND ${reply}.answer_id IS NULL)`;

// What the run is told. The phrase is the server's, and the rest is English as
// everything else an agent is told by it.
export const quietRule = (): string =>
  `${L("core.runs.ifTheresNothingNewToReport", { noNewsPhrase: noNewsPhrase() })}\nA lookup that failed is not nothing new: say then what you could not check.`;

// The readings of connected services that a run asked for and never got, by
// service and tool. One that worked later is no longer missing.
export type Missed = Set<string>;

export function noteReading(
  missed: Missed,
  ask: ServiceCall,
  output?: string
): void {
  if (ask.name !== "service_read") {
    return;
  }
  const reading = JSON.stringify([ask.service, ask.tool]);
  const told: unknown = output === undefined ? null : JSON.parse(output);
  if (typeof told !== "object" || told === null || "error" in told) {
    missed.add(reading);
  } else {
    missed.delete(reading);
  }
}

// Whether this is a run that has nothing new to say. Cut, or with a reading
// missing, it goes out as any answer does.
export const isQuiet = (
  run: { by_routine: boolean },
  said: { cut?: boolean; text: string },
  missed: Missed
): boolean =>
  run.by_routine &&
  said.cut !== true &&
  missed.size === 0 &&
  isNoNews(said.text);
