import { RUN_SPEC, RUN_TOOL } from "./agent-computer-tools";
// The tools an agent reaches a connected service with (docs/adr/0011), with no
// database and no network: three fixed ones for every service. A service's own
// tools have schemas some AI providers refuse and could be hundreds, so the
// model asks for them by name and sends their arguments as JSON text.
//
// service_read runs while the agent answers. service_propose never runs: it
// leaves a request for whoever asked (src/shared/tool-approvals.ts).
import { READ_TOOLS } from "./agent-knowledge-tools";
import { FILE_SPEC, FILE_TOOL } from "./agent-made-files";
import { WEB_TOOLS } from "./agent-web-tools";
import type { FunctionTool, ToolCall } from "./tool-approvals";

export const SERVICE_LIMITS = {
  // Levels of nesting in a call's arguments.
  depth: 20,
  // What a proposal may carry: it has to be read by a person.
  proposed: 8000,
  query: 200,
  // What a reading may send to a service with nobody looking.
  read: 2000,
  // Characters of what a service said that go to the model.
  said: 8000,
} as const;

const SERVICE = {
  description: "A connected service, by its name in your instructions.",
  type: "string",
} as const;
const TOOL = {
  description: "The tool's exact name, from service_tools.",
  type: "string",
} as const;
const ARGUMENTS = {
  description:
    'The tool\'s arguments: one JSON object written as text, like "{\\"id\\": 7}". Use "{}" for none.',
  type: "string",
} as const;

const tool = (
  name: ServiceTool,
  description: string,
  properties: Record<string, unknown>
): FunctionTool => ({
  description,
  name,
  parameters: {
    additionalProperties: false,
    properties,
    required: Object.keys(properties),
    type: "object",
  },
  strict: true,
  type: "function",
});

export const SERVICE_TOOL_NAMES = [
  "service_tools",
  "service_read",
  "service_propose",
] as const;
export type ServiceTool = (typeof SERVICE_TOOL_NAMES)[number];

export const SERVICE_TOOLS: Record<ServiceTool, FunctionTool> = {
  service_propose: tool(
    "service_propose",
    "Asks the person to approve one call to a tool that changes something in a connected service. Nothing runs until they approve it in the app. This ends your answer, so read what you need first and send the final arguments.",
    { arguments: ARGUMENTS, service: SERVICE, tool: TOOL }
  ),
  service_read: tool(
    "service_read",
    "Calls a tool of a connected service that only reads. Send only what the tool needs to find what was asked for.",
    { arguments: ARGUMENTS, service: SERVICE, tool: TOOL }
  ),
  service_tools: tool(
    "service_tools",
    "Lists a connected service's tools and the arguments they take.",
    {
      query: {
        description:
          "Words to find tools by, a tool's exact name for all of its arguments, or an empty string for every tool.",
        type: "string",
      },
      service: SERVICE,
    }
  ),
};

// Every tool whose result goes back to the model for another round: a file is written in the round after its call.
export const LOOKUP_TOOLS: Readonly<Record<string, FunctionTool>> = {
  ...READ_TOOLS,
  ...SERVICE_TOOLS,
  [FILE_TOOL]: FILE_SPEC,
  [RUN_TOOL]: RUN_SPEC,
  ...WEB_TOOLS,
};

export type ServiceArguments = Record<string, unknown>;
export type ServiceCall =
  | { name: "service_tools"; service: string; query: string }
  | {
      name: "service_propose" | "service_read";
      service: string;
      tool: string;
      // Unset: not one JSON object within the limits.
      arguments?: ServiceArguments;
      // Unset arguments because of a number that would not arrive as written.
      inexact?: true;
    };

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

const depthOf = (v: unknown): number =>
  typeof v === "object" && v !== null
    ? 1 + Math.max(0, ...Object.values(v).map(depthOf))
    : 0;

// Half of a character, which no JSON should hold and PostgreSQL refuses.
const BROKEN = /\p{Surrogate}/u;
const unkeepable = (v: unknown): boolean => {
  if (typeof v === "string") {
    return v.includes("\0") || BROKEN.test(v);
  }
  return (
    typeof v === "object" &&
    v !== null &&
    Object.entries(v).some(([key, held]) => unkeepable(key) || unkeepable(held))
  );
};

// A whole number past what JavaScript holds was already rounded to another by
// the time it is read, and one past every limit would be sent as null.
const inexact = (v: unknown): boolean => {
  if (typeof v === "number") {
    return (
      !Number.isFinite(v) || (Number.isInteger(v) && !Number.isSafeInteger(v))
    );
  }
  return typeof v === "object" && v !== null && Object.values(v).some(inexact);
};

// Some models send the object itself, which providers' readers turn to text.
export function argumentsOf(
  v: unknown,
  limit: number
): ServiceArguments | undefined {
  const text = isObject(v) ? JSON.stringify(v) : v;
  if (typeof text !== "string" || text.length > limit) {
    return undefined;
  }
  const args = parsed(text.trim() === "" ? "{}" : text);
  return isObject(args) &&
    JSON.stringify(args).length <= limit &&
    depthOf(args) <= SERVICE_LIMITS.depth &&
    !unkeepable(args)
    ? args
    : undefined;
}

// The one call of an answer to a tool offered in it, or nothing.
export function serviceCall(
  calls: readonly ToolCall[],
  offered: readonly ServiceTool[]
): ServiceCall | undefined {
  const [call] = calls;
  const name = offered.find((n) => n === call?.name);
  if (call === undefined || calls.length !== 1 || name === undefined) {
    return undefined;
  }
  const args = parsed(call.arguments);
  if (!isObject(args) || typeof args.service !== "string") {
    return undefined;
  }
  const service = args.service.trim();
  if (name === "service_tools") {
    const { query = "" } = args;
    return typeof query === "string" && query.length <= SERVICE_LIMITS.query
      ? { name, query: query.trim(), service }
      : undefined;
  }
  if (typeof args.tool !== "string") {
    return undefined;
  }
  const sent = argumentsOf(
    args.arguments ?? {},
    name === "service_read" ? SERVICE_LIMITS.read : SERVICE_LIMITS.proposed
  );
  if (inexact(sent)) {
    return { inexact: true, name, service, tool: args.tool.trim() };
  }
  return {
    name,
    service,
    tool: args.tool.trim(),
    ...(sent === undefined ? {} : { arguments: sent }),
  };
}

// A call waiting for its person: what runs is exactly this, or the same with
// words of theirs in place of the agent's (proposal-edits.ts).
export interface ServiceAction {
  connectorId: string;
  // When the agent was let in: taking its access away and giving it back
  // leaves nothing of what it asked before.
  grantedAt: number;
  // The connector's name when it was asked.
  service: string;
  tool: string;
  // When someone last signed in to it: another sign-in may be another account.
  signedInAt: number;
  // The tool as offered then. Offered any other way, it does not run.
  fingerprint: string;
  arguments: ServiceArguments;
  // Whoever asked changed its words before approving.
  edited?: true;
  // The answer that asked for it ran code, or another of the conversation asked to.
  // Code may read the files sent, and what is in one shape the arguments.
  ranCode?: true;
  // The answer that asked for it was sent a picture or a PDF, or read a document
  // or a connected service. Or another of the conversation was sent one or asked
  // to read any of these, to open a web page or to search the web. What is
  // written there may shape the arguments just the same, with no code.
  readOutside?: true;
}

const HIDDEN =
  /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/gu;
const EMOJI = /\p{Extended_Pictographic}$/u;

// The one invisible character people do write: right after an emoji, once, it
// asks for its picture.
const plain = (c: string, at: number, whole: string): boolean =>
  c === "\n" ||
  (c === "\uFE0F" && EMOJI.test(whole.slice(Math.max(0, at - 2), at)));

// A text as a person reads it. A character that would hide, or turn the text
// around, shows as its code.
export const shownText = (text: string): string =>
  text.replaceAll(HIDDEN, (c, at: number, whole: string) =>
    plain(c, at, whole)
      ? c
      : `\\u{${(c.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`
  );

// The arguments as the person reads them before approving.
export const shownArguments = (args: ServiceArguments): string =>
  shownText(JSON.stringify(args, null, 2));
