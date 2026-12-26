// A routine's run that found nothing new ends without a message
// (docs/postgres-routines.md, "A run with nothing new"). Its reply is done with
// no answer, which is what this reads back: nothing else is kept of it.
import { SERVICE_TOOLS } from "../../shared/agent-service-tools";
import { L } from "../../shared/lang";
import { isNoNews, noNewsPhrase } from "../../shared/routine-news";
import { asksService } from "./reply-lookups";
import type { Ask, Lookup, Round } from "./reply-lookups";
import type { OutOfReach } from "./routine-reach";

// SQL over a row of `agent_replies` that answers a routine's request. A run
// that failed left its note, and one that was ended isn't done. An answer keeps
// its row, even once it left the conversation, so it is never taken for this.
export const quietRun = (reply: string): string =>
  `(${reply}.status = 'done' AND ${reply}.answer_id IS NULL)`;

// What the run is told: the phrase in the server's language, and the rest in
// English, as everything else an agent is told by it.
export const quietRule = (): string =>
  `${L("core.runs.ifTheresNothingNewToReport", { noNewsPhrase: noNewsPhrase() })}\nA lookup that failed is not nothing new: say then what you could not check.`;

// And in a round where something it was given is out of its reach. Never which:
// not everyone who reads the answer may know what the agent was given.
export const reachRule = (out: OutOfReach): string =>
  `\nDon't answer only "${noNewsPhrase()}" this time. ${
    out === "all"
      ? "This run can look nothing up until someone who manages the routine reviews and saves it. If the request needs a source, say that it could not be checked, and that the routine needs a review."
      : "One of the sources you were given can't be checked in this run. Whatever else you find, say that a source could not be checked."
  } Don't name it, even if your instructions do.`;

// The lookups that a run asked for and never got. Each says how far it got:
// the kind, the service, its tool, what it asked that one.
export type Missed = Map<string, readonly string[]>;

// What it was given and never offered counts as one that nothing makes up for,
// also when it comes back before the run ends.
export function noteReach(missed: Missed, out: OutOfReach): void {
  missed.set(out, ["out of reach"]);
}

// How much of a lookup was right when it was turned down for how it was asked.
const SLIPS: Readonly<Record<string, number>> = {
  invalid_arguments: 3,
  not_available: 1,
  not_read_only: 2,
  number_too_large: 3,
  unknown_service: 1,
  unknown_tool: 2,
};

type Sought = Pick<Lookup, "ask" | "tool" | "wanted">;

const kindOf = (tool: string): string =>
  Object.hasOwn(SERVICE_TOOLS, tool) ? "service" : tool;

function pathOf({ ask: made, tool, wanted }: Sought): string[] {
  const ask: Ask | undefined = made ?? wanted;
  if (ask === undefined) {
    return tool === undefined ? [] : [kindOf(tool)];
  }
  if (!asksService(ask)) {
    return [ask.name, JSON.stringify(ask)];
  }
  const service = [kindOf(ask.name), ask.service.toLowerCase()];
  return ask.name === "service_tools"
    ? service
    : [...service, ask.tool, JSON.stringify(ask.arguments)];
}

// Where a lookup fell short, or nothing when it came back with what it asked.
function shortOf(sought: Sought, output: string): string[] | undefined {
  const told: unknown = output === "" ? null : JSON.parse(output);
  if (typeof told !== "object" || told === null) {
    return pathOf(sought);
  }
  if ("error" in told) {
    return pathOf(sought).slice(0, SLIPS[String(told.error)]);
  }
  // The team's own knowledge, asked for a page or a folder that isn't there.
  return "available" in told && told.available === false
    ? pathOf(sought).slice(0, 1)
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
  for (const [i, lookup] of lookups.entries()) {
    if (lookup.same === undefined) {
      const path = shortOf(lookup, outputs[i] ?? "");
      if (path !== undefined) {
        short.set(JSON.stringify(path), path);
      } else if (lookup.ask?.name !== "service_tools") {
        got.push(pathOf(lookup));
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

// Whether this is a run that has nothing new to say. Cut, with a lookup missing
// or with something out of its reach, it goes out as any answer does.
export const isQuiet = (
  run: { by_routine: boolean },
  said: { cut?: boolean; text: string },
  missed: Missed
): boolean =>
  run.by_routine &&
  said.cut !== true &&
  missed.size === 0 &&
  isNoNews(said.text);
