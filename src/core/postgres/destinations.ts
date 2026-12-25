// The addresses agents may reach (src/shared/destinations.ts, docs/postgres-destinations.md, migration 0083).
//
// The server decides, never the model: whatever goes out for an agent asks blockedPlace first, before the name is
// looked up, and a call to a service's tool asks again in the transaction that hands it to the connection. A change
// takes the administration's lock alone and that transaction holds it shared, so once a change is saved no call it
// refuses is handed over, an action approved before it included.
//
// If the rule can't be read, that is a failure and nothing goes: no answer is never a yes.
import { randomUUID } from "node:crypto";

import type { PoolClient } from "pg";

import type { AuditKind } from "../../shared/administration";
import {
  ANY_DESTINATION,
  DESTINATION_LIMITS,
  destinationOf,
  mayReach,
  placeOf,
} from "../../shared/destinations";
import type { DestinationRules } from "../../shared/destinations";
import { L } from "../../shared/lang";
import { audit, refuse } from "./administration";
import { drizzleOn } from "./drizzle";
import type { Tx } from "./drizzle";
import { SaidRefusal } from "./said-refusal";
import { activity, allowedDestinations } from "./schema";

// Of what someone typed, in a refusal.
const SHOWN = 80;
// Of the domains one change added or took out, in the history.
const NAMED = 20;

export async function destinationRules(db: Tx): Promise<DestinationRules> {
  const [row] = await db
    .select({
      domains: allowedDestinations.domains,
      restricted: allowedDestinations.restricted,
      revision: allowedDestinations.revision,
    })
    .from(allowedDestinations);
  return row ?? ANY_DESTINATION;
}

// Where `url` is, when agents may not reach it. Undefined: they may.
export async function blockedPlace(
  c: PoolClient,
  url: string | URL
): Promise<string | undefined> {
  const at = new URL(url);
  const rules = await destinationRules(drizzleOn(c));
  return mayReach(rules, at) ? undefined : placeOf(at);
}

export const blockedRefusal = (place: string): SaidRefusal =>
  new SaidRefusal(() => L("core.destinations.blocked", { place }));

// A refusal, in the team's history: who asked, where it would have gone and for what. Never the path, what was to be
// sent or the conversation it came from.
export async function tellBlocked(
  db: Tx,
  e: {
    actor: string;
    // Whose reach it was. Unset: the person's own, connecting a service or importing a page.
    agent?: string;
    at: number;
    name?: string;
    place: string;
    // The agent was in a routine's run, which nobody asked for.
    routine?: "yes";
    target: string;
  }
): Promise<void> {
  const kind: AuditKind = "destination.refused";
  const detail = {
    agent: e.agent,
    destination: e.place,
    name: e.name,
    routine: e.routine,
  };
  await db.insert(activity).values({
    at: e.at,
    detail: JSON.stringify(detail),
    id: randomUUID(),
    kind,
    personId: e.actor,
    target: e.target,
  });
}

function domainsIn(typed: unknown): string[] {
  if (!Array.isArray(typed)) {
    return refuse("invalid");
  }
  const domains = new Set<string>();
  for (const one of typed as unknown[]) {
    const text = typeof one === "string" ? one : "";
    const domain = destinationOf(text);
    if (domain === undefined) {
      throw new SaidRefusal(() =>
        L("shared.destinations.invalid", { typed: text.trim().slice(0, SHOWN) })
      );
    }
    domains.add(domain);
  }
  if (domains.size > DESTINATION_LIMITS.domains) {
    throw new SaidRefusal(() =>
      L("shared.destinations.tooMany", { max: DESTINATION_LIMITS.domains })
    );
  }
  return [...domains];
}

function notIn(some: readonly string[], others: readonly string[]): string {
  const found = some.filter((d) => !others.includes(d));
  const rest = found.length - NAMED;
  return found.slice(0, NAMED).join(", ") + (rest > 0 ? ` +${rest}` : "");
}

// Saves the rule, inside a transaction that holds the administration's lock alone and has checked who asks
// (PostgresConnectors.change).
export async function saveDestinations(
  c: PoolClient,
  actor: string,
  p: { domains?: unknown; restricted?: unknown; revision?: unknown },
  now: number
): Promise<DestinationRules> {
  const domains = domainsIn(p.domains);
  const restricted =
    typeof p.restricted === "boolean" ? p.restricted : refuse("invalid");
  const db = drizzleOn(c);
  const before = await destinationRules(db);
  if (before.revision !== p.revision) {
    throw new SaidRefusal(() => L("core.destinations.changed"));
  }
  const added = notIn(domains, before.domains);
  const removed = notIn(before.domains, domains);
  if (before.restricted === restricted && added === "" && removed === "") {
    return before;
  }
  const after = { domains, restricted, revision: before.revision + 1 };
  await db
    .insert(allowedDestinations)
    .values(after)
    .onConflictDoUpdate({ set: after, target: allowedDestinations.singleton });
  await audit(c, {
    actor,
    at: now,
    detail: {
      mode: restricted ? "listed" : "any",
      ...(added === "" ? {} : { added }),
      ...(removed === "" ? {} : { removed }),
    },
    kind: "destination.changed",
    target: "destinations",
  });
  return after;
}
