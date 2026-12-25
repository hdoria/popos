// A provider's answer in parts, as server-sent events. Only `data` counts
// here: every provider says in it which event it is.

// Far above the longest answer asked for: each few letters come in an event of
// some hundreds of bytes, thinking included.
export const MAX_STREAM = 32 * 1024 * 1024;
// One event may bring the whole answer: as long as one that comes whole.
export const MAX_EVENT = 4 * 1024 * 1024;

const LINE = /\r\n|\n|\r(?!$)/u;

// The JSON of each event, until the provider says it is done or stops sending.
// What isn't JSON, or is too long, ends it as a failure. Leaving the loop early
// closes the connection.
export async function* eventsOf(
  body: AsyncIterable<Uint8Array>
): AsyncGenerator {
  const decoder = new TextDecoder();
  let size = 0;
  let rest = "";
  let data = "";
  for await (const piece of body) {
    size += piece.length;
    if (size > MAX_STREAM) {
      throw new Error("the answer is too long");
    }
    const lines = (rest + decoder.decode(piece, { stream: true })).split(LINE);
    rest = lines.pop() ?? "";
    for (const line of lines) {
      if (line.startsWith("data:")) {
        data += `${line.slice(5)}\n`;
      } else if (line === "" && data !== "") {
        const event = data.trim();
        data = "";
        if (event === "[DONE]") {
          return;
        }
        if (event !== "") {
          yield JSON.parse(event) as unknown;
        }
      }
    }
    if (rest.length + data.length > MAX_EVENT) {
      throw new Error("an event is too long");
    }
  }
}

// What an event says of the answer: that more comes after it, that nothing
// does or, before anything of it came, the HTTP status it failed with.
export type Heard = "more" | "last" | number;

// The status each provider documents for what it says once a 200 is out.
// OpenRouter says the status itself.
const STATUSES: ReadonlyMap<unknown, number> = new Map([
  ["api_error", 500],
  ["authentication", 401],
  ["authentication_error", 401],
  ["billing_error", 402],
  ["failed_precondition", 400],
  ["insufficient_quota", 429],
  ["internal_server_error", 500],
  ["invalid_request", 400],
  ["invalid_request_error", 400],
  ["model_not_found", 404],
  ["not_found", 404],
  ["not_found_error", 404],
  ["overloaded_error", 529],
  ["parameter_unknown", 400],
  ["payment_required", 402],
  ["permission_denied", 403],
  ["permission_error", 403],
  ["quota_exceeded", 429],
  ["rate_limit_error", 429],
  ["rate_limit_exceeded", 429],
  ["request_too_large", 413],
  ["server_error", 500],
  ["service_unavailable", 503],
  ["too_many_requests", 429],
]);

export const failedWith = (code: unknown, begun: boolean): Heard =>
  begun
    ? "last"
    : (STATUSES.get(code) ?? (typeof code === "number" ? code : "last"));

// What an answer in parts comes to, in the words its provider would have used
// had it come whole, so that both are read by the same rules.
export interface Parts {
  hear: (event: Record<string, unknown>) => Heard;
  // The text so far.
  said: () => string;
  whole: () => unknown;
}

// A piece of text, or none.
export const piece = (v: unknown): string => (typeof v === "string" ? v : "");

// Arguments that came in pieces: whole JSON, or none.
export const piecedArguments = (pieces: string): unknown => {
  try {
    return JSON.parse(pieces) as unknown;
  } catch {
    return undefined;
  }
};
