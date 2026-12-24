// Which AI service answers a request (docs/postgres-agents.md): the agent's own
// choice, or the installation's default. Read again for every call, in the
// transaction that checks who may have it, and once more by a call that had to
// wait: a key replaced or a provider removed counts for every call not yet sent.
import type { AgentServiceState } from "../../shared/agents";
import type { AiChoice } from "../../shared/ai-providers";
import { L } from "../../shared/lang";
import type { AgentService, ReplyOutcome } from "../ai/service";
import { measured } from "./ai-usage";
import type { AiUse } from "./ai-usage";
import type { Tx } from "./drizzle";
import { Refusal } from "./refusal";

// not-configured: nothing answers by default. provider-unavailable: what was
// chosen is not connected, waits for a check, or has a key this server can't
// read. signed-out: the subscription chosen has to be signed in to again.
// account-private: that subscription doesn't answer whoever asked.
// Never another provider in its place.
export type Unanswered =
  | "not-configured"
  | "provider-unavailable"
  | "signed-out"
  | "account-private";

// Everyone a request comes from: whoever asked for the answer and, for a
// routine, also whoever wrote what it asks. A subscription that answers one
// person answers only when they are all that person.
export type AskedBy = readonly [string, ...(string | null)[]];

const REFUSALS: Record<Unanswered, string> = {
  "account-private": "core.ai.accountPrivate",
  "not-configured": "core.postgresTasks.offline",
  "provider-unavailable": "core.ai.providerUnavailable",
  "signed-out": "core.ai.accountSignedOut",
};

export interface AiServices {
  // Whether any AI service is set up here, without asking the database.
  state: () => AgentServiceState;
  resolve: (
    db: Tx,
    choice: AiChoice | null,
    askedBy: AskedBy
  ) => Promise<AgentService | Unanswered>;
  // Whether an agent may be given this choice: its provider is connected.
  offers: (db: Tx, choice: AiChoice) => Promise<boolean>;
  // Keeps what a call outside an agent's answer spent. Never rejects: a missing
  // measurement must not discard an answer.
  spent: (use: AiUse) => Promise<void>;
}

// One service for everyone (the server's own, or a test's), or a resolver.
export type AiSource = AgentService | AiServices | undefined;

export function aiServices(source: AiSource): AiServices {
  if (source !== undefined && "resolve" in source) {
    return source;
  }
  const service = Promise.resolve<AgentService | Unanswered>(
    source ?? "not-configured"
  );
  return {
    offers: async () => await Promise.resolve(false),
    resolve: async () => await service,
    spent: async () => {
      await Promise.resolve();
    },
    state: () => (source === undefined ? "unavailable" : "available"),
  };
}

// For what a person asks of the AI outside a conversation's reply: the
// service, whose calls count for them and that purpose, or why none answers.
export async function measuredService(
  services: AiServices,
  db: Tx,
  what: Pick<AiUse, "personId" | "purpose">,
  choice: AiChoice | null = null
): Promise<AgentService | Unanswered> {
  const service = await services.resolve(db, choice, [what.personId]);
  return typeof service === "string"
    ? service
    : measured(service, what, async (use) => {
        await services.spent(use);
      });
}

// The same, or a refusal their page shows.
export async function serviceOrRefuse(
  services: AiServices,
  db: Tx,
  what: Pick<AiUse, "personId" | "purpose">,
  choice: AiChoice | null = null
): Promise<AgentService> {
  const service = await measuredService(services, db, what, choice);
  if (typeof service !== "string") {
    return service;
  }
  throw new Refusal(L(REFUSALS[service]));
}

// The same refusal when the subscription changed while the request waited, or
// when the month's limit had no room for it.
export function refuseUnanswered(outcome: ReplyOutcome | undefined): void {
  if (outcome?.ok !== false) {
    return;
  }
  const { reason } = outcome;
  if (reason === "account-private" || reason === "signed-out") {
    throw new Refusal(L(REFUSALS[reason]));
  }
  if (reason === "spending-limit") {
    throw new Refusal(L("core.ai.spendingLimit"));
  }
}
