// What an agent called for and the server didn't take (src/shared/tool-approvals.ts), with no database: why nothing came
// of it, and what the person reads for it. The agent's words may call it done, so they never go out alone: the note takes
// their place, or stands next to what it looked up. What it asks to remember goes along with its answer, which stays.
import { FILE_TOOL, fileCall } from "./agent-made-files";
import { QUESTION_TOOL } from "./agent-questions";
import { LOOKUP_TOOLS, serviceCall } from "./agent-service-tools";
import type { ServiceTool } from "./agent-service-tools";
import {
  documentRefusal,
  documentRefusalNote,
  isDocumentRefusal,
} from "./document-refusals";
import type { DocumentRefusal } from "./document-refusals";
import { L } from "./lang";
import {
  isRoutineRefusal,
  routineRefusal,
  routineRefusalNote,
} from "./routine-refusals";
import type { RoutineRefusal } from "./routine-refusals";
import { proposalOf, TOOL_NAMES } from "./tool-approvals";
import type { FunctionTool, ToolCall, ToolName } from "./tool-approvals";
import {
  isWikiRefusal,
  wikiRefusal,
  wikiRefusalNote,
  writesWiki,
} from "./wiki-refusals";
import type { WikiRefusal } from "./wiki-refusals";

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
// What the person misses when nothing comes of the call. A lookup and a question are the agent's to ask again.
const missable = (name: string): boolean => MAKES.has(name) || !exists(name);

export interface ProposalRefusal {
  // What it called for and nobody got, by name, each once: a file next to a proposal too.
  called: readonly string[];
  // cut: the answer stopped at its limit, with calls that may not be whole. together: it came with another call, or in an
  // answer that had looked something up. unavailable: it isn't offered to them, here. unclear: it makes no sense. blocked:
  // the team leaves its service out. reads: its tool changes nothing. The others are a routine's, a wiki page's or a document's.
  why:
    | "blocked"
    | "cut"
    | "reads"
    | "unavailable"
    | DocumentRefusal
    | RoutineRefusal
    | WikiRefusal;
}

// Only a memory, which goes along with what the answer says.
export const onlyMemory = ({ called }: ProposalRefusal): boolean =>
  called.every((name) => name === "remember");

const onlyRoutine = ({ called }: ProposalRefusal): boolean =>
  called.includes("create_routine") &&
  called.every((name) => name === "remember" || name === "create_routine");

// A page of the wiki it would write, whatever else it called for.
export const missesPage = ({ called }: ProposalRefusal): boolean =>
  called.some(writesWiki);

const onlyPage = (refusal: ProposalRefusal): boolean =>
  missesPage(refusal) &&
  refusal.called.every((name) => name === "remember" || writesWiki(name));

const onlyDocument = ({ called }: ProposalRefusal): boolean =>
  called.includes("create_document") &&
  called.every((name) => name === "remember" || name === "create_document");

// Only a file, or an action in a service: neither is for proposalOf to read.
const goesAlone = (calls: readonly ToolCall[]): boolean =>
  calls.length === 1 &&
  calls.every(({ name }) => MAKES.has(name) && !PROPOSES.has(name));

// Why an action in a service or a file, called for alone, comes to nothing before anyone makes it. Whether the service
// takes an action that can be read, only its own check tells (connector-use.ts). A file isn't offered when time is short,
// which is no reason to give.
export function unreadAlone(
  call: ToolCall,
  o: { services: readonly ServiceTool[]; tools: readonly FunctionTool[] }
): "unavailable" | "unclear" | undefined {
  if (call.name === "service_propose") {
    if (!o.services.includes(call.name)) {
      return "unavailable";
    }
    return serviceCall([call], o.services) ? undefined : "unclear";
  }
  return call.name === FILE_TOOL &&
    o.tools.some((t) => t.name === FILE_TOOL) &&
    fileCall([call]) === undefined
    ? "unclear"
    : undefined;
}

// An action in a service that came back by itself, and not for what came with it.
export const actionBack = (refusal: ProposalRefusal | undefined): boolean =>
  refusal?.called.includes("service_propose") === true &&
  refusal.why !== "together";

// The reason of a call for only a routine, a page of the wiki or a document, which have some of their own.
function ownReason(
  refusal: ProposalRefusal,
  calls: readonly ToolCall[],
  o: {
    dm: boolean;
    looked: boolean;
    offered: readonly ToolName[];
    wiki: boolean;
  },
  now: number
): ProposalRefusal["why"] | undefined {
  if (onlyRoutine(refusal)) {
    return routineRefusal(calls, o, now) ?? "unclear";
  }
  if (onlyPage(refusal)) {
    return wikiRefusal(calls, o) ?? "unclear";
  }
  return onlyDocument(refusal)
    ? (documentRefusal(calls, o) ?? "unclear")
    : undefined;
}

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
  // looked: it had looked something up, after which hardly anything is offered. wiki: whether the agent reads the wiki.
  {
    looked,
    ...o
  }: {
    dm: boolean;
    looked: boolean;
    offered: readonly ToolName[];
    services: readonly ServiceTool[];
    tools: readonly FunctionTool[];
    wiki: boolean;
  },
  now = Date.now()
): ProposalRefusal | undefined {
  const lost = dropped.filter((name) => missable(name));
  if (lost.length > 0) {
    return { called: [...new Set(lost)], why: "cut" };
  }
  const names = [...new Set(calls.map((c) => c.name))];
  const called = names.filter((name) => missable(name));
  if (called.length > 0 && !called.some(exists)) {
    // Only tools there are none of: what it says next to them, or once it has what it looked up with them, may call
    // that done too.
    return text.trim() !== "" || names.length > called.length
      ? { called, why: "unavailable" }
      : undefined;
  }
  // A file or an action in a service is made when it comes alone and can be read. Next to another call, never.
  if (goesAlone(calls)) {
    const [unread] = calls.map((call) => unreadAlone(call, o));
    return unread && { called, why: unread };
  }
  if (called.length === 0 || proposalOf(calls, o.offered, now) !== undefined) {
    return undefined;
  }
  // Alone, one of them could have been made.
  const offered = called.some(
    (name) =>
      o.offered.some((t) => t === name) ||
      (MAKES.has(name) && !PROPOSES.has(name))
  );
  const refusal: ProposalRefusal = { called, why: "unclear" };
  const own = ownReason(refusal, calls, { ...o, looked }, now);
  if (own !== undefined) {
    refusal.why = own;
  } else if (!offered) {
    refusal.why = looked ? "together" : "unavailable";
  } else if (calls.length > 1) {
    refusal.why = "together";
  }
  return refusal;
}

// Of two rounds of the same answer: all that either called for, and the last reason. A memory goes without saying, and
// so does why it wasn't kept.
export function bothRefusals(
  before: ProposalRefusal | undefined,
  now: ProposalRefusal | undefined
): ProposalRefusal | undefined {
  if (!before || !now) {
    return now ?? before;
  }
  const { why } = onlyMemory(now) ? before : now;
  return { called: [...new Set([...before.called, ...now.called])], why };
}

// What is still missed of it once the answer makes its file.
export function besidesFile({
  called,
  why,
}: ProposalRefusal): ProposalRefusal | undefined {
  const left = called.filter((name) => name !== FILE_TOOL);
  return left.length > 0 ? { called: left, why } : undefined;
}

// Whether what an answer says may be about something it called for that the note doesn't tell of. The words that go with a
// memory are the answer only when it called for nothing else.
export const untold = (
  refusal: ProposalRefusal,
  calls: readonly ToolCall[] = []
): boolean =>
  calls.some(({ name }) =>
    onlyMemory(refusal)
      ? name !== "remember"
      : missable(name) && !refusal.called.includes(name)
  );

const NOTHING: Readonly<Record<string, string>> = {
  [FILE_TOOL]: "shared.toolApprovals.noFile",
  create_channel: "shared.toolApprovals.noChannel",
  create_document: "shared.toolApprovals.noDocument",
  create_routine: "shared.toolApprovals.noRoutine",
  create_task: "shared.toolApprovals.noTask",
  create_wiki_page: "shared.toolApprovals.noPage",
  edit_wiki_page: "shared.toolApprovals.noPage",
  service_propose: "shared.toolApprovals.noServiceAction",
};
const WHY: Record<ProposalRefusal["why"], string> = {
  access: "shared.toolApprovals.notMadeHere",
  blocked: "shared.toolApprovals.notMadeBlocked",
  cut: "shared.toolApprovals.notMadeCut",
  elsewhere: "shared.toolApprovals.notMadeHere",
  folder: "shared.toolApprovals.notMadeUnclear",
  long: "shared.toolApprovals.notMadeUnclear",
  passage: "shared.toolApprovals.notMadeUnclear",
  past: "shared.toolApprovals.notMadeUnclear",
  reads: "shared.toolApprovals.notMadeUnclear",
  taken: "shared.toolApprovals.notMadeUnclear",
  together: "shared.toolApprovals.notMadeTogether",
  unavailable: "shared.toolApprovals.notMadeHere",
  unclear: "shared.toolApprovals.notMadeUnclear",
  unread: "shared.toolApprovals.notMadeUnclear",
};

// A tool with no words here says that nothing was done, or not all of it, over all the others.
const notMade = (told: readonly string[], some: boolean): string[] => {
  const rest = some
    ? "shared.toolApprovals.partNotDone"
    : "shared.toolApprovals.nothingDone";
  // By its own words only: the model may call for a name that every object has.
  const missed = told.map(
    (name) => (Object.hasOwn(NOTHING, name) ? NOTHING[name] : undefined) ?? rest
  );
  return missed.includes(rest) ? [rest] : missed;
};

// What a routine's run says instead of the note below: whatever kept it from being made, a run is offered nothing that
// someone would approve, and nobody is there to ask for it again. `some` as below.
export const routineRunNote = (
  { called }: ProposalRefusal,
  some = false
): string => {
  const told = called.filter((name) => name !== "remember");
  const said =
    told.length > 0
      ? notMade(told, some)
      : ["shared.toolApprovals.nothingKept"];
  return [...new Set(said), "shared.toolApprovals.notMadeInRoutine"]
    .map((key) => L(key))
    .join(" ");
};

// In the installation's language, as every fixed note of an agent: what wasn't made, and why. Next to any of them, a
// memory goes without saying.
export function proposalRefusalNote(
  refusal: ProposalRefusal,
  now = Date.now(),
  // The answer looked something up or makes a file: something was done, whatever else wasn't.
  some = false
): string {
  const told = refusal.called.filter((name) => name !== "remember");
  // Asking on its own for a tool there is none of brings nothing either.
  const why =
    refusal.why === "together" && !told.some(exists)
      ? "unavailable"
      : refusal.why;
  if (onlyMemory(refusal)) {
    return L("shared.toolApprovals.noMemory");
  }
  if (onlyPage(refusal) && isWikiRefusal(why)) {
    return wikiRefusalNote(why);
  }
  if (onlyDocument(refusal) && isDocumentRefusal(why)) {
    return documentRefusalNote(why);
  }
  if (onlyRoutine(refusal) && isRoutineRefusal(why)) {
    return routineRefusalNote(why, now);
  }
  const said = notMade(told, some);
  // Asked again as it was, a page too long is only cut again.
  const reason =
    why === "cut" && onlyPage(refusal)
      ? "shared.toolApprovals.notMadeCutPage"
      : WHY[why];
  // A page it would create and one it would change are told of once.
  return [...new Set([...said, reason])].map((key) => L(key)).join(" ");
}
