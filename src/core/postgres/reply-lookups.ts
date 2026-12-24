// What becomes of each call in one answer of the model (docs/postgres-agents.md): with no database and no network,
// which ones the server makes, and what the others are told. Every call gets a result with its own id, since a provider
// refuses a round where one is missing, and one that can't be made never loses the others.
import { READ_TOOLS, readCall } from "../../shared/agent-knowledge-tools";
import type { ReadCall, ReadTool } from "../../shared/agent-knowledge-tools";
import { SERVICE_TOOLS, serviceCall } from "../../shared/agent-service-tools";
import type {
  ServiceCall,
  ServiceTool,
} from "../../shared/agent-service-tools";
import type { ToolCall } from "../../shared/tool-approvals";
import type { ReadContinuation, ReadExchange } from "../ai/service";

export interface Lookup {
  callId: string;
  // What to look up. Unset: not made, and `output` says why.
  ask?: ReadCall | ServiceCall;
  // The same thing asked earlier in this round: looked up once, for both.
  same?: Lookup;
  output?: string;
}

export interface Round {
  // The provider's own words, sent back as they came.
  items: unknown[];
  lookups: Lookup[];
}

const ALONE: ReadonlySet<string> = new Set([
  "read_thread",
  "search_memories",
  "search_threads",
]);

const refusal = (error: string, fix: string): string =>
  JSON.stringify({ error, fix });
const NOT_MADE = {
  alone: refusal(
    "one_at_a_time",
    "This lookup goes alone, in an answer that looks nothing else up."
  ),
  invalid: refusal(
    "not_available",
    "The tool isn't offered, or its arguments are wrong."
  ),
  limit: refusal(
    "lookup_limit",
    "This answer used all of its lookups. Say what you could not check."
  ),
  one: refusal(
    "one_at_a_time",
    "Nothing was proposed or asked. An answer takes one: send the one that matters most, alone."
  ),
  propose: refusal(
    "not_with_lookups",
    "Nothing was proposed or asked: it goes alone. If the tool is still offered, send it again once you know what you need. If not, tell the person what you would do, so they can ask for it."
  ),
  source: refusal(
    "one_source_per_answer",
    "An answer reads one connected service, or the team's own knowledge."
  ),
  time: refusal(
    "time_limit",
    "This answer has no time for it. Say what you could not check."
  ),
} as const;

export const asksService = (
  ask: ReadCall | ServiceCall | undefined
): ask is ServiceCall =>
  ask !== undefined && Object.hasOwn(SERVICE_TOOLS, ask.name);
const isRead = (ask: ReadCall | ServiceCall | undefined): ask is ReadCall =>
  ask !== undefined && Object.hasOwn(READ_TOOLS, ask.name);

// Where a lookup takes its words from. Listing a service's tools asks only
// this server, so it goes with either.
function sourceOf(ask: ReadCall | ServiceCall): string | undefined {
  if (isRead(ask)) {
    return "team";
  }
  return ask.name === "service_read"
    ? `service ${ask.service.toLowerCase()}`
    : undefined;
}

// What the server may do with the calls of one answer, or nothing: a single
// call that looks nothing up is a proposal, a question or a mistake. An answer
// has one source (docs/adr/0011), and nothing here knows the results yet, so
// the first lookup of the round says which.
export function roundOf(
  calls: readonly ToolCall[],
  { callIds, items }: ReadContinuation,
  offered: {
    reads: readonly ReadTool[];
    // How many more lookups the answer may make.
    room: number;
    services: readonly ServiceTool[];
  }
): Round | undefined {
  const asks = calls.map(
    (call) =>
      readCall([call], offered.reads) ?? serviceCall([call], offered.services)
  );
  if (calls.length === 1) {
    const [ask] = asks;
    const [callId] = callIds;
    return ask === undefined || callId === undefined
      ? undefined
      : { items, lookups: [{ ask, callId }] };
  }
  const looksUp = asks.some(
    (ask) => ask !== undefined && ask.name !== "service_propose"
  );
  const made: Lookup[] = [];
  let source: string | undefined;
  // Why it isn't made, if it isn't.
  const against = (
    call: ToolCall,
    ask: ReadCall | ServiceCall | undefined
  ): string | undefined => {
    const lookup =
      Object.hasOwn(READ_TOOLS, call.name) ||
      (Object.hasOwn(SERVICE_TOOLS, call.name) &&
        call.name !== "service_propose");
    if (!lookup) {
      return looksUp ? NOT_MADE.propose : NOT_MADE.one;
    }
    if (ask === undefined) {
      return NOT_MADE.invalid;
    }
    const [first] = made;
    if (
      first?.ask !== undefined &&
      (ALONE.has(first.ask.name) || ALONE.has(ask.name))
    ) {
      return NOT_MADE.alone;
    }
    const from = sourceOf(ask);
    if (from !== undefined && source !== undefined && from !== source) {
      return NOT_MADE.source;
    }
    return made.length >= offered.room ? NOT_MADE.limit : undefined;
  };
  const lookups = calls.map((call, i): Lookup => {
    const ask = asks[i];
    const callId = callIds[i] ?? "";
    const key = JSON.stringify(ask);
    const same =
      ask && made.find((earlier) => JSON.stringify(earlier.ask) === key);
    if (same !== undefined) {
      return { callId, same };
    }
    const output = against(call, ask);
    if (output !== undefined || ask === undefined) {
      return { callId, output: output ?? NOT_MADE.invalid };
    }
    source ??= sourceOf(ask);
    const lookup = { ask, callId };
    made.push(lookup);
    return lookup;
  });
  return { items, lookups };
}

export const madeIn = ({ lookups }: Round): Lookup[] =>
  lookups.filter((l) => l.ask !== undefined);

// The ones read under the locks of the round that follows, in their order.
export const readsIn = ({ lookups }: Round): ReadCall[] =>
  lookups.map((l) => l.ask).filter(isRead);

// It was to be made, and there is no time left for it and for the answer.
export function outOfTime(lookup: Lookup): void {
  delete lookup.ask;
  lookup.output = NOT_MADE.time;
}

// The round as the next one replays it, once `reads` says what those reads
// came to: a result for each call, and each lookup made with what came back.
export function exchangeOf(
  round: Round,
  reads: readonly string[]
): { exchange: ReadExchange; looked: string[] } {
  let at = 0;
  const outputs = new Map<Lookup, string>();
  for (const lookup of round.lookups) {
    if (isRead(lookup.ask)) {
      outputs.set(lookup, reads[at] ?? "");
      at += 1;
    } else {
      outputs.set(lookup, lookup.output ?? "");
    }
  }
  return {
    exchange: {
      items: round.items,
      results: round.lookups.map((l) => ({
        callId: l.callId,
        output: outputs.get(l.same ?? l) ?? "",
      })),
    },
    looked: madeIn(round).map((l) => JSON.stringify([l.ask, outputs.get(l)])),
  };
}
