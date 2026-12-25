// Why a box did not do what the link asked.
import type { BoxRefusal } from "./protocol.ts";

// away: nobody answers there. broken: it answered something else.
export type BoxProblem = BoxRefusal | "away" | "broken";

export class BoxError extends Error {
  override name = "BoxError";
  readonly code: BoxProblem;

  constructor(code: BoxProblem) {
    super(`The box answered: ${code}`);
    this.code = code;
  }
}
