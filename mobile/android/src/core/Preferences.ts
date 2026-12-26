import { clip } from "./AgentForm";
import { type JSON, deepEqual, obj } from "./Models";

interface Pick {
  // What the person wants now, and what is on its way to the server.
  wanted: JSON;
  sending: JSON;
  // What goes with each on this phone only, kept once the server takes it.
  wantedOwn: boolean | undefined;
  own: boolean | undefined;
  // The server spoke of it since: its last word is this one, or a later one.
  told: boolean;
  // A whole state read meanwhile had another value: from before this one, or from after it.
  doubted: boolean;
  // The server took it: a state read from now on has it, or a later one.
  landed: boolean;
}

/** What the end of a write leaves to do. */
export interface Ended {
  /** Accepted, and the server's word of it hasn't come: take it as said. */
  readonly keep?: JSON;
  /** Picked while the other was on its way: send this one now. */
  readonly next?: JSON;
  /** Not refused: what went with it on this phone, to be kept now. */
  readonly own?: boolean;
  /** Refused, with nothing newer: what the server had shows again. */
  readonly failed: boolean;
}

/**
 * The preferences a person changes here, each on its own: what they picked shows at once, over
 * what the server last said, and one write goes at a time, so the last pick is the one that stays.
 * (Preferences.swift)
 */
export class Picks {
  private readonly picks = new Map<string, Pick>();

  /** Picked here. True: send it now. False: one is on its way, and this one follows it. */
  pick(key: string, value: JSON, own?: boolean): boolean {
    const going = this.picks.get(key);
    if (going !== undefined) {
      going.wanted = value;
      going.wantedOwn = own;
      if (deepEqual(value, going.sending)) {
        going.own = own;
      }
      return false;
    }
    this.picks.set(key, {
      doubted: false,
      landed: false,
      own,
      sending: value,
      told: false,
      wanted: value,
      wantedOwn: own,
    });
    return true;
  }

  /** One of them is on its way. */
  going(key: string): boolean {
    return this.picks.has(key);
  }

  /** What goes with the one picked, on this phone only. */
  own(key: string): boolean | undefined {
    return this.picks.get(key)?.wantedOwn;
  }

  /** What to show, over what the server said. */
  shown(key: string, said: JSON): JSON {
    return this.picks.get(key)?.wanted ?? said;
  }

  /**
   * The server said the value of one of them. Whichever it is: a change overtaken by a later one
   * from another device may come only as the later one, and what is said last is what the server has.
   */
  heard(key: string): void {
    const going = this.picks.get(key);
    if (going !== undefined) {
      going.told = true;
      going.doubted = false;
    }
  }

  /** The whole state was read: it may be from before what is on its way, until that landed. */
  reread(key: string, said: JSON): void {
    const going = this.picks.get(key);
    if (going !== undefined) {
      going.told = going.landed || deepEqual(said, going.sending);
      going.doubted = !going.told;
    }
  }

  /** The server took what is on its way. True: only the whole state, read again, says what it has now. */
  landed(key: string): boolean {
    const going = this.picks.get(key);
    if (going === undefined) {
      return false;
    }
    going.landed = true;
    return going.doubted;
  }

  /**
   * The write on its way ended. `answered`: false when the line went before the server's word. It may
   * have taken it, so what goes with it here is kept: it only shows with a value that the server has.
   */
  ended(key: string, accepted: boolean, answered = true): Ended {
    const going = this.picks.get(key);
    if (going === undefined) {
      return { failed: false };
    }
    const keep = {
      ...(accepted && !going.told && { keep: going.sending }),
      ...((accepted || !answered) &&
        going.own !== undefined && { own: going.own }),
    };
    if (deepEqual(going.wanted, going.sending)) {
      this.picks.delete(key);
      return { ...keep, failed: !accepted };
    }
    going.sending = going.wanted;
    going.own = going.wantedOwn;
    going.told = false;
    going.doubted = false;
    going.landed = false;
    return { ...keep, failed: false, next: going.sending };
  }
}

export type Look = "system" | "light" | "dark" | "oled";

/** The account's theme as this phone draws it: `black` is the phone's own choice of dark. */
export const lookOf = (theme: string, black: boolean): Look => {
  if (theme === "dark") {
    return black ? "oled" : "dark";
  }
  return theme === "light" ? "light" : "system";
};

/** What the account keeps of a look, and what only this phone does: how dark, when it is dark. */
export const partsOf = (
  look: Look
): { readonly theme: string; readonly black?: boolean } =>
  look === "dark" || look === "oled"
    ? { black: look === "oled", theme: "dark" }
    : { theme: look };

/** The account's language, when the app has its words. Null: the phone's. */
export const appLanguage = (language: JSON | undefined): "en" | "pt" | null =>
  language === "en" || language === "pt" ? language : null;

const text = (value: JSON | undefined): string | null =>
  typeof value === "string" && value.length > 0 ? value : null;

/**
 * What a field with a limit takes. A text saved when more fitted stays whole until the person changes
 * it, and only gets shorter: what doesn't fit is what they add. (Preferences.swift)
 */
export const limited = (
  before: string,
  now: string,
  { max, saved }: { readonly max: number; readonly saved: string }
): string => {
  if (now === saved || now.length <= Math.max(max, before.length)) {
    return now;
  }
  return before.length < max ? clip(now, max) : before;
};

/** What a new installation still lacks, for its owner (src/shared/first-setup.ts). */
export interface FirstSetup {
  readonly agentId: string | null;
  readonly later: boolean;
}

export const firstSetupOf = (postgres: JSON | undefined): FirstSetup | null => {
  const setup = obj(obj(postgres)?.firstSetup);
  return typeof setup?.later === "boolean"
    ? { agentId: text(setup.agentId), later: setup.later }
    : null;
};

/** The first agent of all is still to be made, and it is this person who makes it. */
export const lacksFirstAgent = (
  setup: FirstSetup | null,
  /** The ones here now: one may have been made on another device since the server said it. */
  agents: readonly unknown[]
): boolean => setup !== null && setup.agentId === null && agents.length === 0;

/** What receives someone an invite brought (src/shared/arrival.ts): who answers them, and who invited them. */
export interface Arrival {
  readonly agentIds: readonly string[];
  readonly byId: string | null;
}

export const arrivalOf = (postgres: JSON | undefined): Arrival | null => {
  const arrival = obj(obj(postgres)?.arrival);
  const agentIds = arrival?.agentIds;
  return Array.isArray(agentIds)
    ? {
        agentIds: agentIds.filter((id) => typeof id === "string"),
        byId: text(arrival?.byId),
      }
    : null;
};

/**
 * Who invited them, while still here, and whom to ask when no agent answers: a member who invited
 * them can't do anything about it. `people` are the ones here now.
 */
export const arrivalPeople = <
  P extends { readonly id: string; readonly role: string },
>(
  arrival: Arrival | null,
  people: readonly P[]
): { by: P | null; helps: P | null } => {
  const by = people.find((person) => person.id === arrival?.byId) ?? null;
  return {
    by,
    helps:
      by !== null && by.role !== "member"
        ? by
        : (people.find((person) => person.role === "owner") ?? null),
  };
};

export type OpeningStep = "found" | "deal" | "you" | "firstAgent" | "team";

/** The first minutes on an installation, by what the server says is missing. */
export const openingSteps = (of: {
  /** Came by an invite, and isn't an admin: the invite was their first step. */
  readonly joined: boolean;
  readonly named: boolean;
  readonly setup: FirstSetup | null;
  readonly agents: readonly unknown[];
  readonly arrival: Arrival | null;
}): OpeningStep[] => {
  const steps: OpeningStep[] = of.joined ? ["deal"] : ["found", "deal"];
  if (!of.named) {
    steps.push("you");
  }
  if (lacksFirstAgent(of.setup, of.agents) && of.setup?.later === false) {
    steps.push("firstAgent");
  }
  if (of.arrival !== null) {
    steps.push("team");
  }
  return steps;
};

/** Where the opening goes from here, past an agent that is no longer missing. Null: out of its steps. */
export const openingGoes = (
  steps: readonly OpeningStep[],
  from: number,
  by: 1 | -1,
  lacksAgent: boolean
): number | null => {
  let to = from + by;
  while (steps[to] === "firstAgent" && !lacksAgent) {
    to += by;
  }
  return to in steps ? to : null;
};

/** What the server has to know of a step left: `later` is the first agent's "Depois". */
export const openingLeaves = (
  step: OpeningStep,
  of: { readonly later: boolean; readonly lacksAgent: boolean }
): "endArrival" | "putOffFirstSetup" | null => {
  if (step === "team") {
    return "endArrival";
  }
  return step === "firstAgent" && of.later && of.lacksAgent
    ? "putOffFirstSetup"
    : null;
};
