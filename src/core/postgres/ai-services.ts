// Which AI service answers a request (docs/postgres-agents.md): the agent's own
// choice, or the installation's default. Read again for every call, in the
// transaction that checks who may have it, so a key replaced or a provider
// removed counts from the next call on.
import type { AgentServiceState } from "../../shared/agents";
import type { AiChoice } from "../../shared/ai-providers";
import { L } from "../../shared/lang";
import type { AgentService } from "../ai/service";
import type { Tx } from "./drizzle";
import { Refusal } from "./refusal";

// not-configured: nothing answers by default. provider-unavailable: what was
// chosen is not connected, waits for a check, or has a key this server can't
// read. signed-out: the subscription chosen has to be signed in to again.
// Never another provider in its place.
export type Unanswered =
  | "not-configured"
  | "provider-unavailable"
  | "signed-out";

const REFUSALS: Record<Unanswered, string> = {
  "not-configured": "core.postgresTasks.offline",
  "provider-unavailable": "core.ai.providerUnavailable",
  "signed-out": "core.ai.accountSignedOut",
};

export interface AiServices {
  // Whether any AI service is set up here, without asking the database.
  state: () => AgentServiceState;
  resolve: (
    db: Tx,
    choice: AiChoice | null
  ) => Promise<AgentService | Unanswered>;
  // Whether an agent may be given this choice: its provider is connected.
  offers: (db: Tx, choice: AiChoice) => Promise<boolean>;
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
    state: () => (source === undefined ? "unavailable" : "available"),
  };
}

// For what a person asks of the AI outside a conversation's reply: the
// service, or a refusal their page shows.
export async function serviceOrRefuse(
  services: AiServices,
  db: Tx,
  choice: AiChoice | null = null
): Promise<AgentService> {
  const service = await services.resolve(db, choice);
  if (typeof service !== "string") {
    return service;
  }
  throw new Refusal(L(REFUSALS[service]));
}
