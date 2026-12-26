// What becomes of each call in one answer of the model (docs/postgres-agents.md): with no database and no network,
// which ones the server makes, and what the others are told. Every call gets a result with its own id, since a provider
// refuses a round where one is missing, and one that can't be made never loses the others.
import { RUN_TOOL, runCall } from "../../shared/agent-computer-tools";
import type { RunCall } from "../../shared/agent-computer-tools";
import { READ_TOOLS, readCall } from "../../shared/agent-knowledge-tools";
import type { ReadCall, ReadTool } from "../../shared/agent-knowledge-tools";
import { SERVICE_TOOLS, serviceCall } from "../../shared/agent-service-tools";
import type {
  ServiceCall,
  ServiceTool,
} from "../../shared/agent-service-tools";
import { isWebTool, webCall } from "../../shared/agent-web-tools";
import type { WebCall, WebTool } from "../../shared/agent-web-tools";
import type { ProposalRefusal } from "../../shared/proposal-refusals";
import { unreadAlone } from "../../shared/proposal-refusals";
import type { FunctionTool, ToolCall } from "../../shared/tool-approvals";
import type { ReadContinuation, ReadExchange } from "../ai/service";
import type { ReplyReceipt } from "./reply-receipts";
import type { ReceiptCall } from "./schema";

// A script to run is one of them: it goes back with what it wrote.
export type Ask = ReadCall | RunCall | ServiceCall | WebCall;

export interface Lookup {
  callId: string;
  // What to look up. Unset: not made, and `output` says why.
  ask?: Ask;
  // The same thing asked earlier in this round: looked up once, for both.
  same?: Lookup;
  output?: string;
  // Not made, though its arguments made sense: what it would have looked up.
  wanted?: Ask;
  // Nobody could tell what it would have looked up, or it wasn't offered: with which tool.
  tool?: string;
  // An action its service can't take: why, for whoever asked. `output` tells the model.
  refused?: ProposalRefusal["why"];
}

export interface Round {
  // The provider's own words, sent back as they came.
  items: unknown[];
  lookups: Lookup[];
}

export const ALONE: ReadonlySet<string> = new Set([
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
    "An answer reads one connected service, the team's own knowledge, or web pages."
  ),
  sourceOrRun: refusal(
    "one_source_per_answer",
    "An answer reads one connected service, the team's own knowledge and your computer, or web pages."
  ),
  time: refusal(
    "time_limit",
    "This answer has no time for it. Say what you could not check."
  ),
} as const;

export const asksService = (ask: Ask | undefined): ask is ServiceCall =>
  ask !== undefined && Object.hasOwn(SERVICE_TOOLS, ask.name);
export const asksRun = (ask: Ask | undefined): ask is RunCall =>
  ask?.name === RUN_TOOL;
export const asksWeb = (ask: Ask | undefined): ask is WebCall =>
  ask !== undefined && isWebTool(ask.name);
const looksUp = (name: string): boolean =>
  name === RUN_TOOL ||
  isWebTool(name) ||
  Object.hasOwn(READ_TOOLS, name) ||
  (Object.hasOwn(SERVICE_TOOLS, name) && name !== "service_propose");
const toolOf = ({ name }: ToolCall): Pick<Lookup, "tool"> =>
  looksUp(name) ? { tool: name } : {};
const isRead = (ask: Ask | undefined): ask is ReadCall =>
  ask !== undefined && Object.hasOwn(READ_TOOLS, ask.name);

// Where a lookup takes its words from. Listing a service's tools asks only
// this server, so it goes with either. A computer has no network, and only the
// files of the message: what it says goes with the team's own.
function sourceOf(ask: Ask): string | undefined {
  if (isRead(ask) || asksRun(ask)) {
    return "team";
  }
  if (asksWeb(ask)) {
    return "web";
  }
  return ask.name === "service_read"
    ? `service ${ask.service.toLowerCase()}`
    : undefined;
}

// What the server may do with the calls of one answer, or nothing: a single
// call that looks nothing up is a proposal, a question or a mistake. A single
// lookup that makes no sense is told why, as it is next to another, and so is
// an action in a service or a file it was offered. An answer has one source
// (docs/adr/0011), and nothing here knows the results yet, so the first lookup
// of the round says which.
export function roundOf(
  calls: readonly ToolCall[],
  { callIds, items }: ReadContinuation,
  offered: {
    reads: readonly ReadTool[];
    // How many more lookups the answer may make.
    room: number;
    // Whether it may run a script.
    runs: boolean;
    services: readonly ServiceTool[];
    // All it was offered, by name.
    tools: readonly FunctionTool[];
    // What it may do with the web.
    web: readonly WebTool[];
  }
): Round | undefined {
  const asks = calls.map(
    (call) =>
      readCall([call], offered.reads) ??
      serviceCall([call], offered.services) ??
      (offered.runs ? runCall([call]) : undefined) ??
      webCall([call], offered.web)
  );
  if (calls.length === 1) {
    const [ask] = asks;
    const [call] = calls;
    const [callId] = callIds;
    if (call === undefined || callId === undefined) {
      return undefined;
    }
    if (ask === undefined) {
      return looksUp(call.name) || unreadAlone(call, offered) === "unclear"
        ? {
            items,
            lookups: [{ callId, output: NOT_MADE.invalid, ...toolOf(call) }],
          }
        : undefined;
    }
    return { items, lookups: [{ ask, callId }] };
  }
  const reading = asks.some(
    (ask) => ask !== undefined && ask.name !== "service_propose"
  );
  const made: Lookup[] = [];
  let source: string | undefined;
  // Why it isn't made, if it isn't.
  const against = (
    call: ToolCall,
    ask: Ask | undefined
  ): string | undefined => {
    if (!looksUp(call.name)) {
      if (reading) {
        return NOT_MADE.propose;
      }
      return offered.tools.some((t) => t.name === call.name)
        ? NOT_MADE.one
        : NOT_MADE.invalid;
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
      return offered.runs ? NOT_MADE.sourceOrRun : NOT_MADE.source;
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
      return {
        callId,
        output: output ?? NOT_MADE.invalid,
        ...(ask === undefined ? toolOf(call) : { wanted: ask }),
      };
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

// Whether a round calls the tool that `earlier`, alone, asked for a change with: to read, or for a change again.
export function callsAgain(round: Round, earlier: Round): boolean {
  const [action] = madeIn(earlier).map((l) => l.ask);
  return (
    action?.name === "service_propose" &&
    madeIn(round).some(
      ({ ask }) =>
        (ask?.name === "service_read" || ask?.name === "service_propose") &&
        ask.tool === action.tool &&
        ask.service.toLowerCase() === action.service.toLowerCase()
    )
  );
}

// The ones read under the locks of the round that follows, in their order.
export const readsIn = ({ lookups }: Round): ReadCall[] =>
  lookups.map((l) => l.ask).filter(isRead);

// What the receipt of a round says of the tools it asked for
// (docs/postgres-reports.md): each one that was offered, and whether its
// arguments made sense, whatever the server then did with it. The same lookup
// asked twice at once is one, also where the answer goes on with none of them.
export function askedIn(
  calls: readonly ToolCall[],
  o: {
    offered: readonly FunctionTool[];
    // What a call asks for. Undefined: its arguments make no sense.
    read: (call: ToolCall) => unknown;
  }
): Pick<ReplyReceipt, "calls" | "tool"> &
  Partial<Pick<ReplyReceipt, "status">> {
  const before = new Set<string>();
  const asked = calls.flatMap((call): ReceiptCall[] => {
    const tool = o.offered.find((t) => t.name === call.name)?.name;
    if (tool === undefined) {
      return [];
    }
    const ask = o.read(call);
    if (ask === undefined) {
      return [{ status: "failed", tool }];
    }
    const key = JSON.stringify([tool, ask]);
    if (looksUp(tool) && before.has(key)) {
      return [];
    }
    before.add(key);
    return [{ status: "ok", tool }];
  });
  const [first, second] = asked;
  return second === undefined ? { ...first } : { calls: asked };
}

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
