import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { CONNECTION_AUTH } from "../../shared/connections";

const time = (name: string) => bigint(name, { mode: "number" });
const between = (column: string, least: number, most: number) =>
  sql.raw(
    `((length(${column}) >= ${least}) AND (length(${column}) <= ${most}))`
  );
const oneOf = (column: string, values: readonly string[]) =>
  sql.raw(
    `(${column} = ANY (ARRAY[${values.map((v) => `'${v}'::text`).join(", ")}]))`
  );
const STATUSES = ["ready", "review", "signin"] as const;

// 0056: a service an administrator connected; its address and what signs in
// to it are sealed (sealing.ts).
export const connectors = pgTable(
  "connectors",
  {
    auth: text("auth", { enum: CONNECTION_AUTH }).notNull(),
    catalog: text("catalog"),
    checkedAt: time("checked_at").notNull(),
    createdAt: time("created_at").notNull(),
    id: text("id").primaryKey(),
    leftOut: integer("left_out").notNull().default(0),
    name: text("name").notNull(),
    origin: text("origin").notNull(),
    sealed: text("sealed").notNull(),
    // 0057: when a person last signed in to it. A renewal leaves it as it is.
    signedInAt: time("signed_in_at").notNull().default(0),
    status: text("status", { enum: STATUSES }).notNull().default("ready"),
  },
  () => [
    uniqueIndex("connectors_name_key").on(sql.raw("lower(name)")),
    check("connectors_name_check", between("name", 1, 60)),
    check(
      "connectors_catalog_check",
      sql.raw("(catalog ~ '^[a-z0-9-]{1,40}$'::text)")
    ),
    check("connectors_origin_check", between("origin", 8, 300)),
    check("connectors_auth_check", oneOf("auth", CONNECTION_AUTH)),
    check("connectors_status_check", oneOf("status", STATUSES)),
    check("connectors_sealed_check", between("sealed", 1, 131_072)),
    check("connectors_left_out_check", sql.raw("(left_out >= 0)")),
  ]
);

// 0056: what a service offered when it was last checked.
export const connectorTools = pgTable(
  "connector_tools",
  {
    connectorId: text("connector_id")
      .notNull()
      .references(() => connectors.id, { onDelete: "cascade" }),
    description: text("description").notNull(),
    inputSchema: jsonb("input_schema")
      .$type<Record<string, unknown>>()
      .notNull(),
    name: text("name").notNull(),
    reads: boolean("reads").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.connectorId, t.name] }),
    check("connector_tools_name_check", between("name", 1, 128)),
    check(
      "connector_tools_description_check",
      sql.raw("(length(description) <= 1000)")
    ),
  ]
);
