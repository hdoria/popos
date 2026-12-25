// The tables in 0078_team_board.sql and 0084_team_card_comments.sql
// (team-board.ts). As in schema.ts, checks use PostgreSQL's spelling so the
// catalog test compares them exactly.
import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  pgTable,
  text,
  unique,
} from "drizzle-orm/pg-core";

import { STARTING_COLUMNS } from "../../shared/team-board";
import { people } from "./people-schema";
import { teams } from "./team-schema";

const int8 = (name: string) => bigint(name, { mode: "number" });

export const teamColumns = pgTable(
  "team_columns",
  {
    id: text("id").primaryKey(),
    name: text("name"),
    position: integer("position").notNull(),
    starting: text("starting", { enum: STARTING_COLUMNS }),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
  },
  (t) => [
    unique().on(t.teamId, t.id),
    check(
      "team_columns_name_check",
      sql.raw("((length(name) >= 1) AND (length(name) <= 40))")
    ),
    check(
      "team_columns_named",
      sql.raw("((name IS NOT NULL) OR (starting IS NOT NULL))")
    ),
    check(
      "team_columns_starting_check",
      sql.raw(
        "(starting = ANY (ARRAY['todo'::text, 'doing'::text, 'done'::text]))"
      )
    ),
  ]
);

export const teamCards = pgTable(
  "team_cards",
  {
    columnId: text("column_id").notNull(),
    createdAt: int8("created_at").notNull(),
    createdBy: text("created_by").references(() => people.id),
    dueAt: int8("due_at"),
    id: text("id").primaryKey(),
    notes: text("notes"),
    personId: text("person_id").references(() => people.id),
    position: integer("position").notNull(),
    teamId: text("team_id")
      .notNull()
      .references(() => teams.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.teamId, t.columnId],
      foreignColumns: [teamColumns.teamId, teamColumns.id],
    }),
    check(
      "team_cards_title_check",
      sql.raw("((length(title) >= 1) AND (length(title) <= 300))")
    ),
    check("team_cards_notes_check", sql.raw("(length(notes) <= 8000)")),
    check(
      "team_cards_due_at_check",
      sql.raw("((due_at > 0) AND (due_at <= '8640000000000000'::bigint))")
    ),
    // PostgreSQL quotes this name in the index it reports.
    index("team_cards_by_column").on(
      t.teamId,
      t.columnId,
      sql`${sql.identifier(t.position.name)}`
    ),
  ]
);

export const teamCardComments = pgTable(
  "team_card_comments",
  {
    cardId: text("card_id")
      .notNull()
      .references(() => teamCards.id, { onDelete: "cascade" }),
    createdAt: int8("created_at").notNull(),
    editedAt: int8("edited_at"),
    id: text("id").primaryKey(),
    personId: text("person_id").references(() => people.id),
    text: text("text").notNull(),
  },
  (t) => [
    check(
      "team_card_comments_text_check",
      sql.raw("((length(text) >= 1) AND (length(text) <= 2000))")
    ),
    index("team_card_comments_by_card").on(t.cardId, t.createdAt, t.id),
    index("team_card_comments_by_person").on(t.personId),
  ]
);
