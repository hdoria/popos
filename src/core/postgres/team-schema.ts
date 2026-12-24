// The table of teams (0053), apart from teams-schema.ts: what points to a team
// needs nothing else of it, nor of schema.ts.
import { sql } from "drizzle-orm";
import { bigint, check, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";

import { people } from "./people-schema";

const int8 = (name: string) => bigint(name, { mode: "number" });

export const teams = pgTable(
  "teams",
  {
    createdAt: int8("created_at").notNull(),
    createdBy: text("created_by").references(() => people.id),
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    updatedAt: int8("updated_at").notNull(),
  },
  () => [
    check(
      "teams_name_check",
      sql.raw("((length(name) >= 1) AND (length(name) <= 60))")
    ),
    uniqueIndex("teams_by_name").on(sql.raw("lower(name)")),
  ]
);
