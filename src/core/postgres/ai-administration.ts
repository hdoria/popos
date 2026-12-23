// What every change to the installation's AI shares (ai-connections.ts,
// ai-accounts.ts): who may make it, the default it leaves, and its line in the
// team's history.
import type { PoolClient } from "pg";

import type { AuditKind } from "../../shared/administration";
import type { AiAudience } from "../../shared/ai-accounts";
import type { AiChoice } from "../../shared/ai-providers";
import { isAdmin } from "../policy-people";
import { actorOf, audit, refuse } from "./administration";
import { presentPerson } from "./agents";
import type { Tx } from "./drizzle";
import { aiDefault } from "./schema";

// `askedAt`: see presentPerson.
export async function administrator(
  c: PoolClient,
  actorId: string,
  askedAt?: number
): Promise<void> {
  const here = await presentPerson(c, actorId, askedAt);
  if (here === undefined || !isAdmin(await actorOf(c, actorId))) {
    refuse("not-allowed");
  }
}

export async function defaultIn(db: Tx): Promise<AiChoice | null> {
  const [row] = await db
    .select({
      account: aiDefault.account,
      model: aiDefault.model,
      provider: aiDefault.provider,
    })
    .from(aiDefault);
  if (row === undefined) {
    return null;
  }
  const { account, ...choice } = row;
  return account === null ? choice : { ...choice, account };
}

export async function putDefault(
  db: Tx,
  choice: AiChoice,
  now: number
): Promise<void> {
  const { account = null, model, provider } = choice;
  const values = { account, model, provider, updatedAt: now };
  await db
    .insert(aiDefault)
    .values(values)
    .onConflictDoUpdate({ set: values, target: aiDefault.singleton });
}

// Which provider, model or account. Never a key, its last characters or a code.
export const note = async (
  c: PoolClient,
  actor: string,
  kind: AuditKind,
  o: {
    at: number;
    provider: string;
    target?: string;
    model?: string;
    audience?: AiAudience;
    name?: string;
    was?: string;
  }
): Promise<void> => {
  const { at, target, ...detail } = o;
  await audit(c, {
    actor,
    at,
    detail,
    kind,
    target: target ?? detail.provider,
  });
};
