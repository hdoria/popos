// Everyone who is or was here. schema.ts gives it out with the rest.
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

const time = (name: string) => bigint(name, { mode: "number" });

export const people = pgTable(
  "people",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    role: text("role", { enum: ["owner", "admin", "member"] }).notNull(),
    about: text("about").notNull().default(""),
    picture: text("picture"),
    prefs: jsonb("prefs")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    access: jsonb("access"),
    createdAt: time("created_at").notNull(),
    removedAt: time("removed_at"),
    purgedAt: time("purged_at"),
    suspendedAt: time("suspended_at"),
    reactivatedAt: time("reactivated_at"),
    // Neither removed nor suspended: what every check of who may do something reads (0054).
    active: boolean("active")
      .notNull()
      .generatedAlwaysAs(
        sql.raw("((removed_at IS NULL) AND (suspended_at IS NULL))")
      ),
  },
  (t) => [
    check(
      "people_owner_never_suspended",
      sql.raw(`((suspended_at IS NULL) OR (role <> 'owner'::text))`)
    ),
    check(
      "people_suspended_or_removed",
      sql.raw("((suspended_at IS NULL) OR (removed_at IS NULL))")
    ),
    check(
      "people_picture_check",
      sql.raw("((length(picture) >= 1) AND (length(picture) <= 40000))")
    ),
    check(
      "people_purge_requires_removal",
      sql.raw("((purged_at IS NULL) OR (removed_at IS NOT NULL))")
    ),
    check(
      "people_role_check",
      sql.raw(
        `(role = ANY (ARRAY['owner'::text, 'admin'::text, 'member'::text]))`
      )
    ),
    uniqueIndex("people_one_owner")
      .on(t.role)
      .where(sql.raw(`(role = 'owner'::text)`)),
  ]
);
