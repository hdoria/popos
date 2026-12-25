// What every AI provider's module here agrees on (docs/postgres-agents.md):
// what a call sends, what comes back, and the one way out of the server. Each
// call is tried once: a failure is never sent again, since the provider may
// have billed it, but for one turned away only for wanting the answer in parts
// (refusedParts). What fails comes back as a code (ReplyFailure), never the
// provider's words, the request or the key, which nothing here logs or keeps.
import type { AgentFileKind } from "../../shared/agent-files";
import { FILE_TOOL } from "../../shared/agent-made-files";
import { LOOKUP_TOOLS } from "../../shared/agent-service-tools";
import type { ReplyFailure } from "../../shared/agents";
import type { AiModel, AiProvider } from "../../shared/ai-providers";
import { EFFORT_NEEDS } from "../../shared/effort";
import type { AgentEffort } from "../../shared/effort";
import { ownValue } from "../../shared/own-value";
import type { FunctionTool, ToolCall } from "../../shared/tool-approvals";
import { eventsOf } from "./event-stream";
import type { Parts } from "./event-stream";

// A picture or PDF that goes with a turn, as the store read it: what
// attachments.ts made of its bytes.
export interface ReplyFile {
  kind: AgentFileKind;
  name: string;
  mime: string;
  data: Buffer;
}

export interface ReplyTurn {
  role: "user" | "assistant";
  text: string;
  // Only on the person's calling message, only when they chose to send them.
  files?: ReplyFile[];
}

// Calls are stateless: the next round replays the provider's own output
// (including any opaque reasoning) with a result for each of its call ids.
// Neither part is a message or a receipt. Both live only inside the run, and
// only the provider and model that wrote them ever get them back.
export interface ReadContinuation {
  // One for each call, in the order of the calls.
  callIds: string[];
  items: unknown[];
}

export interface ReadExchange {
  items: unknown[];
  // What each call came to, in the same order.
  results: { callId: string; output: string }[];
}

export interface ReplyRequest {
  instructions: string;
  input: ReplyTurn[];
  maxOutputTokens: number;
  // The tools this call may propose, if any.
  tools?: FunctionTool[];
  reads?: ReadExchange[];
  // How much it may think, already one the model takes (effort.ts). Unset: low.
  effort?: AgentEffort;
  // Whom the answer is for, by the name they have here.
  asker?: string;
  // Whether all of this may still go, by the checks it was made under. A
  // service that can't send it at once asks this last (plan-service.ts, and
  // postgres/ai-limit.ts for the others), and sends nothing without it.
  still?: () => Promise<boolean>;
  // Told by such a service when this starts to wait for its turn, and when it
  // gets it.
  waits?: (waiting: boolean) => void;
  // Told the whole text so far as it is written, by a service that says it.
  // What comes back at the end is the answer, whatever was told.
  wrote?: (text: string) => void;
}

export type ServiceFailure = Exclude<
  ReplyFailure,
  | "not-configured"
  | "interrupted"
  | "revoked"
  | "provider-unavailable"
  | "files-unsupported"
  | "page-edited"
>;

// An answer, `cut` when the provider stopped it at the token limit, with the
// function calls it sent (only where tools were offered); or why there is
// none. A failed response can also report usage. `dropped`: the tools a cut
// answer called, by name alone, since the rest of a call may be half of it, and
// an empty one where there was no name to read.
export type ReplyOutcome = { tokens?: number } & (
  | {
      ok: true;
      text: string;
      cut: boolean;
      calls?: ToolCall[];
      dropped?: string[];
      continuation?: ReadContinuation;
    }
  // `until`: when a plan's limit renews. `unsent`: nothing of the request
  // reached the model, so it used nothing. `unbilled`: the provider answered
  // with an error of its own instead of asking the model.
  | {
      ok: false;
      reason: ServiceFailure;
      until?: number;
      unsent?: true;
      unbilled?: true;
    }
);

export interface AgentService {
  // Unset only by a test's own service.
  readonly provider?: AiProvider;
  readonly model: string;
  // The subscription it answers through; unset for a provider's key.
  readonly account?: string;
  // The files its model takes. Unset: every picture and PDF a message sends.
  readonly takes?: Pick<AiModel, "images" | "pdfs" | "pictures">;
  // How much its model may be asked to think. Unset: only the little it is
  // asked for anyway.
  readonly efforts?: readonly AgentEffort[];
  // How many times one call with tools may ask the model. Unset: once.
  readonly asks?: number;
  // Settles once, whatever the provider does; never rejects. `signal` ends the
  // call: it then comes back as a timeout.
  reply: (request: ReplyRequest, signal: AbortSignal) => Promise<ReplyOutcome>;
}

// The server kept the call to itself, so there was none to tell of. One that
// tried to reach its provider and could not was a call; so is one that a
// subscription had no room for (docs/postgres-reports.md).
export const keptHere = (
  { account }: AgentService,
  outcome: ReplyOutcome
): boolean =>
  !outcome.ok &&
  (outcome.reason === "spending-limit" ||
    (account === undefined &&
      outcome.unsent === true &&
      outcome.reason !== "network"));

export interface HttpAnswer {
  status: number;
  // Its body, or a rejection: not JSON, or longer than any answer here.
  json: () => Promise<unknown>;
  // Its events, when it comes in parts: read instead of `json`.
  events?: () => AsyncIterable<unknown>;
  // Lets go of a body nobody will read; never rejects.
  drop?: () => Promise<void>;
}

interface Sent {
  headers: Record<string, string>;
  signal: AbortSignal;
}

// How a request leaves the server: fetch, unless a test gives its own.
export type Transport = (
  url: string,
  init: Sent & { method: "POST"; body: string }
) => Promise<HttpAnswer>;

// The same for the check of a key.
export type Probe = (
  url: string,
  init: Sent & { method: "GET" | "POST"; body?: string }
) => Promise<HttpAnswer>;

// Far above the longest answer asked for, its thinking included.
const MAX_BODY = 4 * 1024 * 1024;

// Leaving the loop early closes the connection.
async function jsonOf(res: Response): Promise<unknown> {
  const pieces: Uint8Array[] = [];
  let size = 0;
  for await (const piece of res.body ?? []) {
    size += piece.length;
    if (size > MAX_BODY) {
      throw new Error("the answer is too long");
    }
    pieces.push(piece);
  }
  return JSON.parse(Buffer.concat(pieces).toString("utf-8")) as unknown;
}

const IN_PARTS = /^text\/event-stream\b/iu;

export const fetchTransport = async (
  url: string,
  init: Parameters<Probe>[1]
): Promise<HttpAnswer> => {
  const res = await fetch(url, { ...init, redirect: "error" });
  const { body } = res;
  return {
    drop: async () => {
      try {
        await body?.cancel();
      } catch {
        // The connection is gone already.
      }
    },
    json: async () => await jsonOf(res),
    status: res.status,
    ...(body !== null && IN_PARTS.test(res.headers.get("content-type") ?? "")
      ? { events: () => eventsOf(body) }
      : {}),
  };
};

// The output limit of a model that thinks: the answer's own, and room above it.
export const roomyLimit = (request: ReplyRequest): number =>
  request.maxOutputTokens + EFFORT_NEEDS[request.effort ?? "low"].room;

const MAX_TOKENS = 2_147_483_647;
const MAX_REPLAY = 256_000;

const isTokens = (v: unknown): v is number =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MAX_TOKENS;

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// What a table says of a provider's own word. Never what every object has,
// such as "constructor".
export const wordIn = <T>(
  table: Readonly<Record<string, T>>,
  word: unknown
): T | undefined => ownValue(table, String(word));

export const records = (v: unknown): Record<string, unknown>[] =>
  Array.isArray(v) ? v.filter(isRecord) : [];

// The sum of what a provider counted apart, or undefined when the parts it
// always reports are missing.
export function tokenSum(
  needed: readonly unknown[],
  extra: readonly unknown[] = []
): number | undefined {
  if (!needed.every(isTokens)) {
    return undefined;
  }
  return [...needed, ...extra.filter(isTokens)].reduce((n, v) => n + v, 0);
}

export interface Exchange {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  // How to ask for the answer in parts and put them together, for whoever
  // reads it as it is written. Unset: it only comes whole.
  parts?: {
    asks: Record<string, unknown>;
    start: () => Parts;
    wrote: ((text: string) => void) | undefined;
  };
}

function failureOf(status: number): ServiceFailure | undefined {
  if (status === 429) {
    return "rate-limited";
  }
  if (status === 408 || status >= 500) {
    return "unavailable";
  }
  return status < 200 || status >= 300 ? "rejected" : undefined;
}

// No connection was made, so the provider never had the request. Any other
// failure on the way, such as one cut in the middle, says no such thing.
const NOT_REACHED: ReadonlySet<unknown> = new Set(["connect", "getaddrinfo"]);
const NO_CONNECTION: ReadonlySet<unknown> = new Set([
  "CERT_HAS_EXPIRED",
  "CERT_NOT_YET_VALID",
  "DEPTH_ZERO_SELF_SIGNED_CERT",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "UND_ERR_CONNECT_TIMEOUT",
]);
function neverArrived(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  // One for each address of the name.
  const causes: unknown[] =
    cause instanceof AggregateError ? cause.errors : [cause];
  return causes.every(
    (c) =>
      isRecord(c) && (NOT_REACHED.has(c.syscall) || NO_CONNECTION.has(c.code))
  );
}

// The body of an answer, its text told as it comes when it comes in parts, or
// the status it failed with after a 200.
async function bodyOf(
  answer: HttpAnswer,
  { start, wrote }: NonNullable<Exchange["parts"]>
): Promise<{ body: unknown } | { status: number }> {
  if (answer.events === undefined) {
    return { body: await answer.json() };
  }
  const parts = start();
  let told = "";
  for await (const event of answer.events()) {
    const heard = isRecord(event) ? parts.hear(event) : "more";
    if (typeof heard === "number") {
      return { status: heard };
    }
    const text = parts.said();
    if (text !== told) {
      told = text;
      wrote?.(text);
    }
    if (heard === "last") {
      break;
    }
  }
  return { body: parts.whole() };
}

// The provider's own word that it failed, before any answer. A 408, or what a
// gateway says when it loses the server behind it (502, 504, 524), can come
// after the model began: those are no such word.
const FAILED_OUTRIGHT: ReadonlySet<number> = new Set([500, 503, 529]);

const failed = (reason: ServiceFailure, status: number): ReplyOutcome => ({
  ok: false,
  reason,
  ...(FAILED_OUTRIGHT.has(status) ? { unbilled: true } : {}),
});

// A 400 for asking for parts, which OpenAI does to an organization it
// hasn't verified, on some models. Nothing ran.
async function refusedParts(answer: HttpAnswer): Promise<boolean> {
  try {
    const body = await answer.json();
    return (
      isRecord(body) && isRecord(body.error) && body.error.param === "stream"
    );
  } catch {
    return false;
  }
}

// One request and its answer as an outcome, asked for once more only when it
// was turned away for wanting parts. `read` reads a 2xx body; a body that is
// not JSON is the provider failing.
export async function exchange(
  transport: Transport,
  { url, headers, body, parts }: Exchange,
  signal: AbortSignal,
  read: (body: unknown) => { outcome: ReplyOutcome; tokens: unknown }
): Promise<ReplyOutcome> {
  const inParts = parts?.wrote === undefined ? undefined : parts;
  let answer: HttpAnswer;
  try {
    answer = await transport(url, {
      body: JSON.stringify({ ...body, ...inParts?.asks }),
      headers: { ...headers, "content-type": "application/json" },
      method: "POST",
      signal,
    });
  } catch (error) {
    return {
      ok: false,
      reason: signal.aborted ? "timeout" : "network",
      ...(neverArrived(error) ? { unsent: true } : {}),
    };
  }
  if (inParts !== undefined && answer.status === 400) {
    const refused = await refusedParts(answer);
    if (signal.aborted) {
      return { ok: false, reason: "timeout", unsent: true };
    }
    if (refused) {
      return await exchange(transport, { body, headers, url }, signal, read);
    }
  }
  const failure = failureOf(answer.status);
  if (failure !== undefined) {
    await answer.drop?.();
    return failed(failure, answer.status);
  }
  try {
    const came =
      inParts === undefined
        ? { body: await answer.json() }
        : await bodyOf(answer, inParts);
    if ("status" in came) {
      return failed(failureOf(came.status) ?? "unavailable", came.status);
    }
    const { outcome, tokens } = read(came.body);
    // Missing usage stays unknown.
    return isTokens(tokens) ? { ...outcome, tokens } : outcome;
  } catch {
    return { ok: false, reason: signal.aborted ? "timeout" : "unavailable" };
  }
}

// An answer in a provider's own words, brought to common ones.
export interface Answer {
  // completed: the model finished. cut: stopped at a limit. refused: declined,
  // whatever text came before. failed: anything else.
  end: "completed" | "cut" | "refused" | "failed";
  text: string;
  calls: { id: unknown; name: unknown; arguments: unknown }[];
  // What the next round replays.
  items: unknown[];
}

const argumentsOf = (v: unknown): string | undefined => {
  if (typeof v === "string") {
    return v;
  }
  return isRecord(v) ? JSON.stringify(v) : undefined;
};

const readsOnly = (name: string): boolean =>
  name !== "service_propose" &&
  name !== FILE_TOOL &&
  Object.hasOwn(LOOKUP_TOOLS, name);

// Whether the model may call several tools in one answer: only where some of
// them just read. Whatever proposes or asks goes alone.
export const severalAtOnce = (
  tools: readonly { name: string }[] = []
): boolean => tools.some((t) => readsOnly(t.name));

// An answer goes on when it calls a tool with a result to give back, or a tool
// it was offered next to any other, which the server turns back
// (postgres/reply-lookups.ts). Each call needs an id of its own: a result can't
// be tied to a call without one.
export function continuationOf(
  {
    calls,
    ids,
    items,
  }: { calls: ToolCall[]; ids: unknown[]; items: unknown[] },
  tools: readonly FunctionTool[],
  idShape = /^[\u0021-\u007E]{1,256}$/u
): ReadContinuation | undefined {
  const callIds = ids.filter(
    (id): id is string => typeof id === "string" && idShape.test(id)
  );
  const offered = calls.filter((c) => tools.some((t) => t.name === c.name));
  return ((offered.length > 0 && calls.length > 1) ||
    offered.some((c) => Object.hasOwn(LOOKUP_TOOLS, c.name))) &&
    callIds.length === calls.length &&
    new Set(callIds).size === calls.length &&
    JSON.stringify(items).length <= MAX_REPLAY
    ? { callIds, items }
    : undefined;
}

// What is left of an answer that stopped at the token limit: its words, and the
// names of what it called, empty where one can't be read: it was called for all
// the same.
export function cutShort(
  text: string,
  names: readonly unknown[]
): ReplyOutcome {
  if (!text) {
    return { ok: false, reason: "incomplete" };
  }
  const dropped = names.map((name) => (typeof name === "string" ? name : ""));
  return {
    cut: true,
    ok: true,
    text,
    ...(dropped.length > 0 ? { dropped } : {}),
  };
}

// The rules of the Responses reader (openai-responses.ts) for the other
// providers: calls count only when tools were offered and the answer is whole,
// and a malformed call never turns a multi-call answer into one valid proposal.
export function settle(answer: Answer, tools: FunctionTool[]): ReplyOutcome {
  const text = answer.text.trim();
  if (answer.end === "refused") {
    return { ok: false, reason: "refusal" };
  }
  if (answer.end === "failed") {
    return { ok: false, reason: "unavailable" };
  }
  if (answer.end === "cut") {
    return cutShort(
      text,
      tools.length > 0 ? answer.calls.map((c) => c.name) : []
    );
  }
  const calls: ToolCall[] = [];
  for (const call of tools.length > 0 ? answer.calls : []) {
    const args = argumentsOf(call.arguments);
    if (typeof call.name !== "string" || args === undefined) {
      return { ok: false, reason: "incomplete" };
    }
    calls.push({ arguments: args, name: call.name });
  }
  if (calls.length === 0) {
    return text
      ? { cut: false, ok: true, text }
      : { ok: false, reason: "empty" };
  }
  const continuation = continuationOf(
    { calls, ids: answer.calls.map((c) => c.id), items: answer.items },
    tools
  );
  return {
    calls,
    cut: false,
    ok: true,
    text,
    ...(continuation === undefined ? {} : { continuation }),
  };
}

// The conversation as every provider takes it: no empty turn, and a person
// first, since a page of history can start at the agent's own message.
export function turnsOf(request: ReplyRequest): ReplyTurn[] {
  const turns = request.input.filter(
    (t) => t.text.trim() !== "" || (t.files?.length ?? 0) > 0
  );
  if (turns[0]?.role === "assistant") {
    turns.unshift({ role: "user", text: "(Earlier messages are not shown.)" });
  }
  if (turns.at(-1)?.role === "assistant") {
    turns.push({
      role: "user",
      text: "(The conversation ends here. Follow your instructions.)",
    });
  }
  return turns;
}

// A round that may call nothing more still has to define the tools whose calls
// it replays.
export function replayedTools(names: readonly unknown[]): FunctionTool[] {
  return Object.values(LOOKUP_TOOLS).filter((t) => names.includes(t.name));
}
