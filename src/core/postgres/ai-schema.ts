import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  jsonb,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { AI_AUDIENCES, PLAN_PROVIDERS } from "../../shared/ai-accounts";
import { AI_PROVIDERS, KEY_PROVIDERS } from "../../shared/ai-providers";
import type { Quota } from "../../shared/types";
import { people } from "./people-schema";

const time = (name: string) => bigint(name, { mode: "number" });

export const AI_MODEL_CHECK = `'^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$'::text`;
// 0061: xai, through a subscription alone.
export const oneOfProviders = (
  column: string,
  providers: readonly string[] = AI_PROVIDERS
) =>
  sql.raw(
    `(${column} = ANY (ARRAY[${providers.map((p) => `'${p}'::text`).join(", ")}]))`
  );

// 0055: a provider's key, sealed under the server's own (ai-keys.ts).
export const aiConnections = pgTable(
  "ai_connections",
  {
    checkedAt: time("checked_at").notNull(),
    createdAt: time("created_at").notNull(),
    id: text("id").primaryKey(),
    last4: text("last4").notNull(),
    provider: text("provider", { enum: KEY_PROVIDERS }).notNull(),
    sealedKey: text("sealed_key").notNull(),
    status: text("status", { enum: ["ready", "review"] })
      .notNull()
      .default("ready"),
  },
  (t) => [
    unique("ai_connections_provider_key").on(t.provider),
    check(
      "ai_connections_provider_check",
      oneOfProviders("provider", KEY_PROVIDERS)
    ),
    check(
      "ai_connections_sealed_key_check",
      sql.raw("((length(sealed_key) >= 1) AND (length(sealed_key) <= 1024))")
    ),
    check("ai_connections_last4_check", sql.raw("(length(last4) = 4)")),
    check(
      "ai_connections_status_check",
      sql.raw("(status = ANY (ARRAY['ready'::text, 'review'::text]))")
    ),
  ]
);

// 0058: a subscription someone signed in to (docs/adr/0012). Its sign-in is in
// the program's own folder, never here.
export const aiAccounts = pgTable(
  "ai_accounts",
  {
    // 0060: whom it answers, and whose it is: the person who signed in to it.
    audience: text("audience", { enum: AI_AUDIENCES })
      .notNull()
      .default("owner"),
    createdAt: time("created_at").notNull(),
    id: text("id").primaryKey(),
    limitedUntil: time("limited_until"),
    name: text("name").notNull(),
    owner: text("owner")
      .notNull()
      .references(() => people.id),
    plan: text("plan"),
    provider: text("provider", { enum: PLAN_PROVIDERS }).notNull(),
    // Unset until its first sign-in is finished.
    signedInAt: time("signed_in_at"),
    status: text("status", { enum: ["ready", "limited", "signed-out"] })
      .notNull()
      .default("signed-out"),
    usage: jsonb("usage").$type<Quota>(),
  },
  () => [
    uniqueIndex("ai_accounts_name").on(sql.raw("lower(name)")),
    check(
      "ai_accounts_provider_check",
      // 0061
      oneOfProviders("provider", PLAN_PROVIDERS)
    ),
    check(
      "ai_accounts_audience_check",
      sql.raw("(audience = ANY (ARRAY['owner'::text, 'everyone'::text]))")
    ),
    check(
      "ai_accounts_name_check",
      sql.raw("((length(name) >= 1) AND (length(name) <= 40))")
    ),
    check(
      "ai_accounts_status_check",
      sql.raw(
        "(status = ANY (ARRAY['ready'::text, 'limited'::text, 'signed-out'::text]))"
      )
    ),
    check(
      "ai_accounts_signed_in_check",
      sql.raw("((status = 'signed-out'::text) OR (signed_in_at IS NOT NULL))")
    ),
  ]
);

// 0055: what answers for whoever has no choice of their own.
export const aiDefault = pgTable(
  "ai_default",
  {
    // 0058
    account: text("account"),
    model: text("model").notNull(),
    provider: text("provider", { enum: AI_PROVIDERS }).notNull(),
    singleton: boolean("singleton").primaryKey().default(true),
    updatedAt: time("updated_at").notNull(),
  },
  () => [
    check("ai_default_singleton_check", sql.raw("singleton")),
    check("ai_default_provider_check", oneOfProviders("provider")),
    check("ai_default_model_check", sql.raw(`(model ~ ${AI_MODEL_CHECK})`)),
  ]
);
