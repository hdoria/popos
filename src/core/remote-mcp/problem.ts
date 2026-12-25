// What went wrong with a connector, by a kind of our own: never in the
// service's words, which could carry what was sent to it.
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";

import { ReachError } from "./reach";
import type { ReachProblem } from "./reach";

// unauthorized: it wants a sign-in or refused this one. forbidden: this
// sign-in may not. rejected: it answered that the request is wrong, so it did
// nothing. failed: it answered with an error of its own, which says nothing of
// what it did before. protocol: what answers there does not
// speak MCP. stranger: who it says signs people in says it is someone else.
// unreachable: no answer, or the connection was lost. blocked: the team does
// not let its agents reach that place, so nothing went there.
export type RemoteProblem =
  | ReachProblem
  | "blocked"
  | "failed"
  | "forbidden"
  | "protocol"
  | "rejected"
  | "stranger"
  | "timeout"
  | "unauthorized"
  | "unreachable";

export class RemoteError extends Error {
  override name = "RemoteError";
  readonly problem: RemoteProblem;
  // Where, when it is blocked (placeOf in ../../shared/destinations.ts).
  readonly place: string;
  constructor(problem: RemoteProblem, place = "") {
    super(problem);
    this.problem = problem;
    this.place = place;
  }
}

// JSON-RPC's: invalid request, no such method, invalid params.
const NOT_TAKEN = new Set([-32_600, -32_601, -32_602]);

const statusProblem = (status: number): RemoteProblem => {
  if (status === 401) {
    return "unauthorized";
  }
  if (status === 403) {
    return "forbidden";
  }
  if (status === 408 || status === 504) {
    return "timeout";
  }
  if (status === 429 || status >= 500) {
    return "unreachable";
  }
  return status >= 400 ? "rejected" : "protocol";
};

export function remoteProblem(error: unknown): RemoteProblem {
  if (error instanceof RemoteError || error instanceof ReachError) {
    return error.problem;
  }
  if (error instanceof StreamableHTTPError) {
    return statusProblem(error.code ?? 0);
  }
  if (error instanceof McpError) {
    return NOT_TAKEN.has(error.code) ? "rejected" : "failed";
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") {
      return "timeout";
    }
    // What Node says of a connection: ECONNREFUSED, ENOTFOUND, a certificate.
    if ("code" in error && typeof error.code === "string") {
      return "unreachable";
    }
  }
  return "protocol";
}
