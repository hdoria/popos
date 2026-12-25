// The tool an agent opens a web page or a PDF with while it answers (docs/adr/0018-paginas-da-web.md), with no database
// and no network. The address is the model's to repeat and never to make: the server compares it with what the person
// wrote before anything leaves (src/core/postgres/web-use.ts).
import type { FunctionTool, ToolCall } from "./tool-approvals";

export const WEB_TOOL = "web_read";

export const WEB_LIMITS = {
  // Characters of an address: as many as a message to an agent has.
  address: 4000,
  // Addresses of a message that open, the first ones: which of many are asked for, and in what order, would spell
  // things out to whoever has the sites.
  addresses: 5,
  // Characters of a page that go to the model, and of its title.
  said: 12_000,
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

export interface WebCall {
  name: typeof WEB_TOOL;
  url: string;
}

const argumentsIn = (text: string): unknown => {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
};

// The one call of an answer to web_read, or nothing.
export function webCall(calls: readonly ToolCall[]): WebCall | undefined {
  const [call] = calls;
  // Every character of an address may come as \uXXXX.
  const most = WEB_LIMITS.address * 6 + 1024;
  if (
    call?.name !== WEB_TOOL ||
    calls.length !== 1 ||
    call.arguments.length > most
  ) {
    return undefined;
  }
  const args = argumentsIn(call.arguments);
  if (typeof args !== "object" || args === null || !("url" in args)) {
    return undefined;
  }
  const { url } = args;
  if (typeof url !== "string" || Object.keys(args).length !== 1) {
    return undefined;
  }
  const address = url.trim();
  return address !== "" && address.length <= WEB_LIMITS.address
    ? { name: WEB_TOOL, url: address }
    : undefined;
}
