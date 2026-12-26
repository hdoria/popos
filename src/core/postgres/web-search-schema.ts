import { sql } from "drizzle-orm";
import { bigint, boolean, check, pgTable, text } from "drizzle-orm/pg-core";

// 0100: the installation's key at the service agents search the web with, sealed under the server's own (web-search.ts).
export const webSearch = pgTable(
  "web_search",
  {
    checkedAt: bigint("checked_at", { mode: "number" }).notNull(),
    createdAt: bigint("created_at", { mode: "number" }).notNull(),
    id: text("id").notNull(),
    last4: text("last4").notNull(),
    sealedKey: text("sealed_key").notNull(),
    singleton: boolean("singleton").primaryKey().default(true),
    status: text("status", { enum: ["ready", "review"] })
      .notNull()
      .default("ready"),
  },
  () => [
    check("web_search_singleton_check", sql.raw("singleton")),
    check(
      "web_search_sealed_key_check",
      sql.raw("((length(sealed_key) >= 1) AND (length(sealed_key) <= 1024))")
    ),
    check("web_search_last4_check", sql.raw("(length(last4) = 4)")),
    check(
      "web_search_status_check",
      sql.raw("(status = ANY (ARRAY['ready'::text, 'review'::text]))")
    ),
  ]
);
