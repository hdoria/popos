// A routine's run that found nothing new ends without a message
// (docs/postgres-routines.md, "A run with nothing new"). Its reply is done with
// no answer, which is what this reads back: nothing else is kept of it.
import { L } from "../../shared/lang";
import { isNoNews, noNewsPhrase } from "../../shared/routine-news";
import { asksService } from "./reply-lookups";
import type { Ask, Round } from "./reply-lookups";

// SQL over a row of `agent_replies` that answers a routine's request. A run
// that failed left its note, and one that was ended isn't done. An answer keeps
// its row, even once it left the conversation, so it is never taken for this.
export const quietRun = (reply: string): string =>
  `(${reply}.status = 'done' AND ${reply}.answer_id IS NULL)`;

// What the run is told: the phrase in the server's language, and the rest in
// English, as everything else an agent is told by it.
export const quietRule = (): string =>
  `${L("core.runs.ifTheresNothingNewToReport", { noNewsPhrase: noNewsPhrase() })}\nA lookup that failed is not nothing new: say then what you could not check.`;

// The lookups that a run asked for and never got. Each says how far it got:
// the kind, the service, its tool, what it asked that one.
export type Missed = Map<string, readonly string[]>;

// How much of a lookup was right when it was turned down for how it was asked.
const SLIPS: Readonly<Record<string, number>> = {
  invalid_arguments: 3,
  not_available: 0,
  not_read_only: 2,
  number_too_large: 3,
  unknown_service: 1,
  unknown_tool: 2,
};

function pathOf(ask: Ask | undefined): string[] {
  if (ask === undefined) {
    return [];
  }
  if (!asksService(ask)) {
    return [ask.name, JSON.stringify(ask)];
  }
  const service = ["service", ask.service.toLowerCase()];
  return ask.name === "service_tools"
    ? service
    : [...service, ask.tool, JSON.stringify(ask.arguments)];
}

// Where a lookup fell short, or nothing when it came back with what it asked.
function shortOf(ask: Ask | undefined, output: string): string[] | undefined {
  const told: unknown = output === "" ? null : JSON.parse(output);
  if (typeof told !== "object" || told === null) {
    return pathOf(ask);
  }
  if ("error" in told) {
    return pathOf(ask).slice(0, SLIPS[String(told.error)]);
  }
  // The team's own knowledge, asked for a page or a folder that isn't there.
  return "available" in told && told.available === false
    ? pathOf(ask).slice(0, 1)
    : undefined;
}

// What the agent hears of a round, before it goes on. One that worked makes up
// for the same lookup that didn't, and for a slip on the way to it. It makes up
// for nothing else, whichever of a round came back first. A list of tools reads
// nothing, so it makes up for nothing.
export function noteRound(
  missed: Missed,
  { lookups }: Round,
  outputs: readonly string[]
): void {
  const short = new Map<string, string[]>();
  const got: string[][] = [];
  for (const [i, { ask, same, wanted }] of lookups.entries()) {
    if (same === undefined) {
      const path = shortOf(ask ?? wanted, outputs[i] ?? "");
      if (path !== undefined) {
        short.set(JSON.stringify(path), path);
      } else if (ask?.name !== "service_tools") {
        got.push(pathOf(ask));
      }
    }
  }
  for (const [key, path] of missed) {
    if (got.some((g) => path.every((part, i) => g[i] === part))) {
      missed.delete(key);
    }
  }
  for (const [key, path] of short) {
    missed.set(key, path);
  }
}

// Whether this is a run that has nothing new to say. Cut, or with a lookup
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
