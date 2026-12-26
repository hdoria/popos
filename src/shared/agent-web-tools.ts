// The tools an agent uses the web with while it answers (docs/adr/0018-paginas-da-web.md), with no database and no
// network. The address of a page is the model's to repeat and never to make: the server compares it with what the person
// wrote before anything leaves (src/core/postgres/web-use.ts). What a search found is asked for by its number, and read
// from what came with the search. What it searches for is the model's own words, so it is short, is read whole by
// whoever asked, and has no address in it.
import type { FunctionTool, ToolCall } from "./tool-approvals";

export const WEB_TOOL = "web_read";
export const SEARCH_TOOL = "web_search";
export const RESULT_TOOL = "web_open";
export type WebTool = typeof WEB_TOOL | typeof SEARCH_TOOL | typeof RESULT_TOOL;

export const WEB_LIMITS = {
  // Characters of an address: as many as a message to an agent has.
  address: 4000,
  // Addresses of a message that open, the first ones: which of many are asked for, and in what order, would spell
  // things out to whoever has the sites.
  addresses: 5,
  // Results of its searches that an answer reads whole: what fits with the rest of it.
  opened: 5,
  // Characters of a search: what a person reads at a glance under the answer.
  query: 200,
  // Results of one search, and characters of each that go to the model.
  results: 5,
  excerpt: 700,
  // Characters of a page that go to the model, and of its title.
  said: 12_000,
  // Searches of an answer.
  searches: 3,
  title: 200,
} as const;

export const WEB_SPEC: FunctionTool = {
  description:
    "Opens a public web page or PDF and returns its text. It takes only an address the person wrote in the message you are answering.",
  name: WEB_TOOL,
  parameters: {
    additionalProperties: false,
    properties: {
      url: {
        description:
          "The address, exactly as the person wrote it, without what the sentence puts after it.",
        type: "string",
      },
    },
    required: ["url"],
    type: "object",
  },
  strict: true,
  type: "function",
};

const SEARCH_SPEC: FunctionTool = {
  description: `Searches the public web and returns up to ${WEB_LIMITS.results} numbered results with a short excerpt of each. The text of the search goes to an outside company and is shown to everyone who reads your answer. Send at most ${WEB_LIMITS.searches}, all in the same turn.`,
  name: SEARCH_TOOL,
  parameters: {
    additionalProperties: false,
    properties: {
      query: {
        description: `What to search for, in up to ${WEB_LIMITS.query} characters, as anyone could read it. No names, numbers or facts that came only from this conversation, unless the person asked to search for them. No web address.`,
        type: "string",
      },
    },
    required: ["query"],
    type: "object",
  },
  strict: true,
  type: "function",
};

const RESULT_SPEC: FunctionTool = {
  description:
    "Returns the text of one result of your searches in this answer, as the search service kept it.",
  name: RESULT_TOOL,
  parameters: {
    additionalProperties: false,
    properties: {
      result: {
        description: "The number of the result, as the search gave it.",
        type: "integer",
      },
    },
    required: ["result"],
    type: "object",
  },
  strict: true,
  type: "function",
};

export const WEB_TOOLS: Record<WebTool, FunctionTool> = {
  web_open: RESULT_SPEC,
  web_read: WEB_SPEC,
  web_search: SEARCH_SPEC,
};

export interface AddressCall {
  name: typeof WEB_TOOL;
  url: string;
}
export interface SearchCall {
  name: typeof SEARCH_TOOL;
  query: string;
}
export interface ResultCall {
  name: typeof RESULT_TOOL;
  result: number;
}
export type WebCall = AddressCall | ResultCall | SearchCall;

const argumentsIn = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

// What is drawn as nothing, or as any space. Unicode has no class for the ones by number: it counts them as letters, marks
// or symbols, and they are blank (U+2800, U+13441, U+13442, U+1D159, and U+FFFC in some fonts) or only tell how to draw
// the ones beside them (U+2D7F, U+1107F, U+16FE4).
const UNSEEN =
  /[\p{C}\u2D7F\u{1107F}\u{16FE4}\p{Default_Ignorable_Code_Point}\u2800\uFFFC\u{13441}\u{13442}\u{1D159}\p{Z}\s]+/gu;
const ADDRESS = /:\/\/|\bwww\./iu;

// A line with a space where any of that was: whoever reads it reads all there is.
export const seenIn = (text: string): string =>
  text.replaceAll(UNSEEN, " ").trim();

// A search as it goes out and as it is shown. Undefined: it is not one, or it has an address in it.
export function searchText(typed: string): string | undefined {
  const text = seenIn(typed);
  return text !== "" && text.length <= WEB_LIMITS.query && !ADDRESS.test(text)
    ? text
    : undefined;
}

// The one argument a tool of the web takes, if it is all there is.
function argumentOf(call: ToolCall, name: string): unknown {
  // Every character of an address may come as \uXXXX.
  const most = WEB_LIMITS.address * 6 + 1024;
  const args =
    call.arguments.length > most ? undefined : argumentsIn(call.arguments);
  if (typeof args !== "object" || args === null) {
    return undefined;
  }
  const entries = Object.entries(args);
  const [first] = entries;
  return entries.length === 1 && first?.[0] === name ? first[1] : undefined;
}

function readOf(call: ToolCall): AddressCall | undefined {
  const url = argumentOf(call, "url");
  const address = typeof url === "string" ? url.trim() : "";
  return address !== "" && address.length <= WEB_LIMITS.address
    ? { name: WEB_TOOL, url: address }
    : undefined;
}

function searchOf(call: ToolCall): SearchCall | undefined {
  const typed = argumentOf(call, "query");
  const query = typeof typed === "string" ? searchText(typed) : undefined;
  return query === undefined ? undefined : { name: SEARCH_TOOL, query };
}

function resultOf(call: ToolCall): ResultCall | undefined {
  const result = argumentOf(call, "result");
  return typeof result === "number" && Number.isSafeInteger(result)
    ? { name: RESULT_TOOL, result }
    : undefined;
}

const CALLS: Record<WebTool, (call: ToolCall) => WebCall | undefined> = {
  web_open: resultOf,
  web_read: readOf,
  web_search: searchOf,
};

export const isWebTool = (name: string): name is WebTool =>
  Object.hasOwn(WEB_TOOLS, name);

// The one call of an answer to a tool of the web it was offered, or nothing.
export function webCall(
  calls: readonly ToolCall[],
  offered: readonly WebTool[]
): WebCall | undefined {
  const [call] = calls;
  return call !== undefined &&
    calls.length === 1 &&
    isWebTool(call.name) &&
    offered.includes(call.name)
    ? CALLS[call.name](call)
    : undefined;
}
