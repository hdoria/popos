// Who has an agent's browser (docs/adr/0017): nobody, the agent working for one
// person, or that person. Each change of hands raises the turn, by which the
// browser itself refuses what was asked before it (src/runner/browser). Pure:
// who may use the session at all is asked elsewhere (postgres/browser-sessions).
import type { BrowserHands } from "../shared/browser-sessions";

export interface Hold {
  by: BrowserHands;
  personId: string;
  // Past this it is nobody's, unless it was kept before.
  until: number;
}

export interface Control {
  hold?: Hold;
  turn: number;
}

// busy: someone else has it. person: whoever asked has it, so the agent waits.
// turn: it changed hands since.
export type ControlRefusal = "busy" | "person" | "turn";

// The agent keeps it from step to step. The longest a page's request waits for
// an answer (src/runner/browser/write-gate.ts), and what the model takes after.
export const AGENT_MS = 12 * 60_000;
// The person, for as long as their page asks for pictures.
export const PERSON_MS = 2 * 60_000;

const KEEP_STEP_MS = 5000;
// What is asked at the same moment may come in another order.
const CLOCK_SLACK_MS = 60_000;

const lasts: Record<BrowserHands, number> = {
  agent: AGENT_MS,
  person: PERSON_MS,
};

// One that ends later than any given now could was given while the clock was
// ahead. It is nobody's, or it would stay for as long as the clock was wrong.
export const holdNow = ({ hold }: Control, now: number): Hold | undefined =>
  hold &&
  hold.until > now &&
  hold.until <= now + lasts[hold.by] + CLOCK_SLACK_MS
    ? hold
    : undefined;

export const freed = ({ turn }: Control): Control => ({ turn: turn + 1 });

// One whose time ended with nobody saying so is freed first, in a turn of its
// own. Only what goes from hand to hand comes in the turn right after, and by
// that the browser knows that it is still the same person's (src/runner/browser).
const given = (
  control: Control,
  by: BrowserHands,
  personId: string,
  now: number
): Control => {
  const ended = control.hold !== undefined && !holdNow(control, now);
  const { turn } = ended ? freed(control) : control;
  return { hold: { by, personId, until: now + lasts[by] }, turn: turn + 1 };
};

// The agent begins to work for someone. Again, for the same person, it is
// another turn: the answer that began last is the one that has it.
export function begin(
  control: Control,
  personId: string,
  now: number
): Control | ControlRefusal {
  const hold = holdNow(control, now);
  if (hold && hold.personId !== personId) {
    return "busy";
  }
  return hold?.by === "person"
    ? "person"
    : given(control, "agent", personId, now);
}

// Whoever it works for takes it, or whoever finds it free. Taken twice, by a
// second click or another page of theirs, it is the same turn.
export function take(
  control: Control,
  personId: string,
  now: number
): Control | ControlRefusal {
  const hold = holdNow(control, now);
  if (hold && hold.personId !== personId) {
    return "busy";
  }
  return hold?.by === "person"
    ? { hold: { ...hold, until: now + PERSON_MS }, turn: control.turn }
    : given(control, "person", personId, now);
}

export interface InTurn {
  by: BrowserHands;
  personId: string;
  turn: number;
}

// Whether that turn is still going on.
export function going(
  control: Control,
  { by, personId, turn }: InTurn,
  now: number
): boolean {
  const hold = holdNow(control, now);
  return hold?.by === by && hold.personId === personId && control.turn === turn;
}

// To the agent. While agents are paused it is freed from it at once.
export function handBack(
  control: Control,
  asked: { paused?: boolean; personId: string; turn: number },
  now: number
): Control | ControlRefusal {
  if (!going(control, { ...asked, by: "person" }, now)) {
    return "turn";
  }
  const back = given(control, "agent", asked.personId, now);
  return asked.paused === true ? freed(back) : back;
}

// Until when it lasts now that it was used again. Undefined: it was written so
// recently that it isn't worth writing at every picture.
export const keptUntil = (
  { by, until }: Hold,
  now: number
): number | undefined => {
  const next = now + lasts[by];
  return next - until > KEEP_STEP_MS ? next : undefined;
};
