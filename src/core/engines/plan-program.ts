// What a subscription's program does for the server (docs/adr/0012), whichever
// it is: answers one call, signs a person in, signs an account out. Where it
// runs, for whom, how many at once and when it ends are plan-accounts.ts's.
import type { SignInRefused } from "../../shared/ai-accounts";
import type { Started } from "./confined";
import type { PlanAnswer, PlanRound } from "./plan-round";

// How long a program ended while it may be renewing its sign-in has to do it.
export const RENEW_MS = 5000;

// One use of the program: the account's folder, one of its own that starts
// empty and goes with it, and how to start it held to those two. What it starts
// ends with it.
export interface Run {
  account: string;
  home: string;
  // `still` is asked last of all: with a no, it rejects and nothing started.
  launch: (
    args: readonly string[],
    env: Record<string, string>,
    still?: () => Promise<boolean>
  ) => Promise<Started>;
  // While it does this it may be renewing its sign-in, and ended half way would
  // lose it: whoever ends it waits for this first, for a moment.
  whole: <T>(child: Started, work: Promise<T>) => Promise<T>;
}

// The plan, as the program names it. Whose it is stays out.
export interface SignedIn {
  plan?: string;
}

// Why nobody could sign in, or why the one that was made can't be used here.
export interface NotSignedIn {
  failed: SignInRefused;
}

export const UNSURE: NotSignedIn = { failed: "unsure" };

// A sign-in may be recorded or not: nothing can tell until the server starts
// again.
export class UnsettledError extends Error {
  override name = "UnsettledError";
}

export const planNamed = (plan: unknown): SignedIn =>
  typeof plan === "string" && /^[a-z][a-z0-9 _-]{0,30}$/iu.test(plan)
    ? { plan }
    : {};

export interface SignInPage {
  url: string;
  // What the person types at the page. Unset: the page gives a code instead.
  userCode?: string;
}

// Reads one more line of what a program says to a call: what ends the call, if
// that does. `answering`: the model has begun, and wasn't asked again since.
export interface Reading {
  answering: () => boolean;
  next: () => Promise<PlanAnswer | undefined>;
  // The text so far, and who is told of it (PlanRound.wrote).
  said: () => string;
  wrote: ((text: string) => void) | undefined;
}

// A provider may refuse the sign-in when the model is asked, and the program
// then renews it and asks again. Codex says nothing of that, so any call the
// model has not begun to answer may be renewing: ended there, it waits as
// `whole` says.
export async function answerOf(
  run: Run,
  child: Started,
  o: Reading
): Promise<PlanAnswer> {
  let told = "";
  const until = async (answering: boolean): Promise<PlanAnswer | undefined> => {
    let found: PlanAnswer | undefined;
    while (found === undefined && o.answering() !== answering) {
      // oxlint-disable-next-line no-await-in-loop -- one line after the other
      found = await o.next();
      const text = o.said();
      if (found === undefined && text !== told) {
        told = text;
        o.wrote?.(text);
      }
    }
    return found;
  };
  let answer: PlanAnswer | undefined;
  while (answer === undefined) {
    answer =
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      (await run.whole(child, until(true))) ?? (await until(false));
  }
  return answer;
}

export interface PlanProgram {
  // Its path, or a rejection while there is none.
  bin: () => Promise<string>;
  // An account answers one call at a time.
  alone?: boolean;
  // The file it keeps a sign-in in, by its name alone.
  credential: string;
  // All that stays in its folder from one use to the next. Unset: whatever it
  // writes there.
  keeps?: readonly string[];
  answer: (round: PlanRound, run: Run) => Promise<PlanAnswer>;
  // Shows the page, and waits: for the code it gives, or for the person to be
  // done there. Undefined when nobody signed in, or nothing tells.
  signIn: (
    run: Run,
    o: { code: Promise<string>; page: (page: SignInPage) => void }
  ) => Promise<SignedIn | NotSignedIn | undefined>;
  signOut: (run: Run) => Promise<void>;
  close?: () => Promise<void>;
}
