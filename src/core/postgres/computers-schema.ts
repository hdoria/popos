// The runners of 0087_agent_computers.sql (computers.ts). As in schema.ts,
// checks use PostgreSQL's spelling so the catalog test compares them exactly.
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  pgTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const int8 = (name: string) => bigint(name, { mode: "number" });

export const runners = pgTable(
  "runners",
  {
    createdAt: int8("created_at").notNull(),
    id: text("id").primaryKey(),
    keyHash: text("key_hash").notNull(),
    name: text("name").notNull(),
  },
  (t) => [
    unique("runners_key_hash_key").on(t.keyHash),
    check(
      "runners_name_check",
      sql.raw("((length(name) >= 1) AND (length(name) <= 40))")
    ),
    uniqueIndex("runners_by_name").on(sql.raw("lower(name)")),
  ]
);
