// The subscriptions agents may answer through (docs/adr/0012): accounts a
// person signs in to on the provider's own page, for the provider's own
// program on the server. Nothing here is a credential.
import type { AiProvider } from "./ai-providers";
import type { Quota } from "./types";

// The providers whose program runs on the server, by the name people know the
// subscription by.
export const PLAN_PROVIDERS = [
  "anthropic",
  "openai",
] as const satisfies readonly AiProvider[];
export type PlanProvider = (typeof PLAN_PROVIDERS)[number];

export const PLANS: Record<PlanProvider, { name: string; program: string }> = {
  anthropic: { name: "Claude", program: "Claude Code" },
  openai: { name: "ChatGPT", program: "Codex" },
};

export const isPlanProvider = (v: unknown): v is PlanProvider =>
  (PLAN_PROVIDERS as readonly unknown[]).includes(v);

export const ACCOUNT_NAME = { max: 40 } as const;
export const SIGN_IN_CODE = { max: 2048 } as const;

// signed-out: it answers again once someone signs in. limited: the plan's own
// limit, until it renews.
export type AiAccountState = "ready" | "limited" | "signed-out";

export interface AiAccount {
  id: string;
  provider: PlanProvider;
  name: string;
  state: AiAccountState;
  // Someone is signing in to it now.
  signingIn: boolean;
  // When a limited one renews, if the program said.
  until?: number;
  // As the program names it: "max", "pro"...
  plan?: string;
  // What was left at its last answer.
  usage?: Quota;
  signedInAt?: number;
  // Active agents that chose this account themselves.
  agents: number;
}

// An account of a company, by its plan alone: whoever runs its workspace may
// set how Claude Code runs, here too (docs/adr/0012). Whether they did is not
// asked. The page says so and nothing depends on it.
const COMPANY_PLANS: ReadonlySet<unknown> = new Set(["team", "enterprise"]);
export const ofCompany = (a: Pick<AiAccount, "plan" | "provider">): boolean =>
  a.provider === "anthropic" && COMPANY_PLANS.has(a.plan);

// What whoever manages agents picks from.
export type AiAccountOption = Pick<
  AiAccount,
  "id" | "name" | "provider" | "state"
>;

// preparing: the program is on its way, starting, or checking a code. waiting:
// for the code its page gives or, with a `userCode`, for the person to type
// that one there. done: signed in at the page. missing: it can't run on this
// server. managed: the account's workspace sets how it runs, so it can't be
// used here. declined: the provider gave no page to sign in at. unsure: nothing
// tells whether anyone signed in.
export type SignInRefused = "managed" | "declined" | "unsure";
export type SignInFailure = "missing" | "refused" | "expired" | SignInRefused;
export type SignInState =
  | { state: "preparing" }
  | { state: "waiting"; url: string; userCode?: string }
  | { state: "done" }
  | { state: "failed"; reason: SignInFailure };

export type AiSignIn = { attempt: string } & SignInState;
