// What a subscription's program does for the server (docs/adr/0012), whichever
// it is: answers one call, signs a person in, signs an account out. Where it
// runs, for whom, how many at once and when it ends are plan-accounts.ts's.
import type { SignInRefused } from "../../shared/ai-accounts";
import type { Started } from "./confined";
import type { PlanAnswer, PlanRound } from "./plan-round";

// One use of the program: the account's folder, an empty one that goes with
// it, and how to start it held to those two. What it starts ends with it.
export interface Run {
  account: string;
  home: string;
  // `still` is asked right before it starts, which it doesn't on a no: for a
  // program that doesn't wait to be told what to send.
  launch: (
    args: readonly string[],
    env: Record<string, string>,
    still?: PlanRound["still"]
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

export const planNamed = (plan: unknown): SignedIn =>
  typeof plan === "string" && /^[a-z][a-z0-9 _-]{0,30}$/iu.test(plan)
    ? { plan }
    : {};

export interface SignInPage {
  url: string;
  // What the person types at the page. Unset: the page gives a code instead.
  userCode?: string;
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
