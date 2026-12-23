// The folders each subscription's program keeps its sign-ins in, as a test
// finds them, and a record of sign-ins that always takes them.
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";

import type { SignInEnds } from "../../src/core/engines/plan-accounts";

const named = (account: string, name: RegExp): string[] =>
  existsSync(account) ? readdirSync(account).filter((n) => name.test(n)) : [];

// The one in force. Before any sign-in, the empty one its program is given.
export const inForce = (account: string): string =>
  path.join(account, named(account, /^\d+$/u).toSorted().at(-1) ?? "none");

// The ones where a sign-in is being made.
export const apart = (account: string): string[] =>
  named(account, /^new-/u).map((name) => path.join(account, name));

// How many sign-ins the account's folder has, made or being made.
export const signIns = (account: string): number =>
  named(account, /(?:)/u).length;

export const taken = (ended?: SignInEnds["ended"]): SignInEnds => ({
  ...(ended === undefined ? {} : { ended }),
  keep: async (_signed, place) => {
    await place(Date.now());
  },
});
