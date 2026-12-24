// What went wrong with the company's identity provider, by a kind of our own:
// never in its words, which could carry what was sent to it.
import { remoteProblem } from "../remote-mcp/problem";
import { ReachError } from "../remote-mcp/reach";
import type { ReachProblem } from "../remote-mcp/reach";

// client: it doesn't take this server's id or secret. protocol: what answers
// there is no OpenID Connect provider this server can use. refused: it didn't
// take this one sign-in (a code used or too old). stranger: it says it is
// someone else. untrusted: who it says came doesn't check out.
export type OidcProblem =
  | ReachProblem
  | "client"
  | "protocol"
  | "refused"
  | "stranger"
  | "timeout"
  | "unreachable"
  | "untrusted";

export class OidcError extends Error {
  override name = "OidcError";
  readonly problem: OidcProblem;
  constructor(problem: OidcProblem) {
    super(problem);
    this.problem = problem;
  }
}

// Undefined: not the provider's doing, but a failure of this server's own.
export function oidcProblem(error: unknown): OidcProblem | undefined {
  return error instanceof OidcError ? error.problem : undefined;
}

// The `error` a provider sends the browser back with, from the lists of RFC
// 6749 and OpenID Connect. Undefined: a no to this person or this visit, or a
// word of its own. Never the word itself: whoever holds the visit can write it.
const SENT_BACK: ReadonlyMap<string, OidcProblem> = new Map([
  ["invalid_request", "client"],
  ["invalid_scope", "client"],
  ["request_not_supported", "client"],
  ["server_error", "unreachable"],
  ["temporarily_unavailable", "unreachable"],
  ["unauthorized_client", "client"],
  ["unsupported_response_type", "client"],
]);

export const sentBack = (error: string): OidcProblem | undefined =>
  SENT_BACK.get(error);

// Whatever talking to the provider threw, as one of the kinds above.
export function oidcError(error: unknown): OidcError {
  if (error instanceof OidcError) {
    return error;
  }
  if (error instanceof ReachError) {
    return new OidcError(error.problem);
  }
  const kind = remoteProblem(error);
  return new OidcError(
    kind === "timeout" || kind === "unreachable" ? kind : "protocol"
  );
}
