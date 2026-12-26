import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  index,
  integer,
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
// 0063: xai, through a subscription alone.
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
      // 0063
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

// 0065, 0074, 0090: what each call outside an agent's answer spent (ai-usage.ts).
const USAGE_PURPOSES = [
  "channel-summary",
  "dm-summary",
  "thread-summary",
  "wiki",
  "document-question",
  "document-catalogue",
  "agent-draft",
  "agent-choice",
  "call-reply",
] as const;
export type UsagePurpose = (typeof USAGE_PURPOSES)[number];
export const aiUsage = pgTable(
  "ai_usage",
  {
    at: time("at").notNull(),
    id: time("id").primaryKey().generatedAlwaysAsIdentity(),
    model: text("model").notNull(),
    ms: time("ms").notNull(),
    personId: text("person_id").references(() => people.id),
    provider: text("provider", { enum: AI_PROVIDERS }),
    purpose: text("purpose", { enum: USAGE_PURPOSES }).notNull(),
    status: text("status", { enum: ["ok", "failed"] }).notNull(),
    tokens: integer("tokens"),
  },
  (t) => [
    index("ai_usage_at").on(t.at),
    check(
      "ai_usage_purpose_check",
      sql.raw(
        `(purpose = ANY (ARRAY[${USAGE_PURPOSES.map((p) => `'${p}'::text`).join(", ")}]))`
      )
    ),
    check("ai_usage_provider_check", oneOfProviders("provider")),
    check("ai_usage_model_check", sql.raw(`(model ~ ${AI_MODEL_CHECK})`)),
    check("ai_usage_tokens_check", sql.raw("(tokens >= 0)")),
    check("ai_usage_ms_check", sql.raw("(ms >= 0)")),
    check(
      "ai_usage_status_check",
      sql.raw("(status = ANY (ARRAY['ok'::text, 'failed'::text]))")
    ),
  ]
);

// 0070: the month's limit in tokens, and what was used in each month
// (ai-limit.ts). No row in the first: no limit.
export const aiLimit = pgTable(
  "ai_limit",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    tokens: bigint("tokens", { mode: "number" }).notNull(),
  },
  () => [
    check("ai_limit_singleton_check", sql.raw("singleton")),
    check("ai_limit_tokens_check", sql.raw("(tokens >= 0)")),
  ]
);
export const aiMonths = pgTable(
  "ai_months",
  {
    month: text("month").primaryKey(),
    tokens: bigint("tokens", { mode: "number" }).notNull(),
    held: bigint("held", { mode: "number" }).notNull().default(0),
  },
  () => [
    check(
      "ai_months_month_check",
      sql.raw("(month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'::text)")
    ),
    check("ai_months_tokens_check", sql.raw("(tokens >= 0)")),
    check("ai_months_held_check", sql.raw("(held >= 0)")),
  ]
);
