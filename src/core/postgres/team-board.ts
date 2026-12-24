// A team's board on PostgreSQL (docs/postgres-team-board.md), with the rules of
// src/shared/team-board.ts: its columns, and cards with a person on them and a
// due date. The to-dos of one person (tasks.ts) are another list, which nobody
// else reads, and nothing here touches them.
//
// Whoever acts is read again, with their place in the team, in the transaction
// that reads or writes. A team they are not in, one that was deleted and one
// that never existed get the same answer, and so do a card or a column of
// another team and one that is not there.
//
// Every write holds the shared administration lock, so it waits for a change of
// the team's people, a suspension or a removal and then sees it, and the board's
// own lock, so two people moving, adding and deleting take turns. Words and
// columns come with what whoever changed them had read: if someone else changed
// them meanwhile nothing is written ('changed').
import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray, min, sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import { L } from "../../shared/lang";
import { cleanName } from "../../shared/names";
import {
  STARTING_COLUMNS,
  TEAM_BOARD_LIMITS,
  teamBoardRight,
} from "../../shared/team-board";
import type {
  TeamBoard,
  TeamBoardRight,
  TeamCard,
  TeamColumn,
} from "../../shared/team-board";
import { shareAdministration } from "./administration";
import type { Tx } from "./drizzle";
import { drizzleOn } from "./drizzle";
import { Refusal } from "./refusal";
import { people, teamCards, teamColumns, teamPeople, teams } from "./schema";
import { dueOf, KEEP, notesOf, TASK_LIMITS, titleOf } from "./tasks";
import { transaction } from "./transaction";

const READ = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

// Each team's board writes take turns under this lock and the team's id.
const BOARD_LOCK = 731_804_346;

const refuse = (key: string, code?: string): never => {
  throw new Refusal(L(key), code);
};
const invalid = (): never => refuse("core.postgresTasks.invalid", "invalid");
const unavailable = (): never =>
  refuse("core.postgresTeamBoard.unavailable", "not-allowed");
const cardGone = (): never => refuse("shared.teamBoard.cardGone", "not-found");
const columnGone = (): never =>
  refuse("core.postgresTeamBoard.columnGone", "not-found");
const changed = (): never =>
  refuse("core.postgresTeamBoard.changed", "changed");

type Fields = Record<string, unknown>;

const isFields = (v: unknown): v is Fields =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const isId = (v: unknown): v is string =>
  typeof v === "string" &&
  v.length > 0 &&
  v.length <= TASK_LIMITS.id &&
  !v.includes("\0");

// An id a page may leave out: absent, null and '' are none.
const maybeId = (v: unknown): string | undefined => {
  if (v === undefined || v === null || v === "") {
    return undefined;
  }
  return isId(v) ? v : invalid();
};

// A change told to every page that shows the board, `readers`, once it commits.
export interface TeamBoardChange<T> {
  readers: string[];
  result: T;
}

// A board as its reader finds it: what they may do, and what everyone may who
// sees it.
interface Open {
  name: string;
  right: TeamBoardRight;
  rights: Map<string, TeamBoardRight>;
  teamId: string;
}

const openBoard = async (
  db: Tx,
  actorId: string,
  teamId: unknown
): Promise<Open> => {
  if (!isId(teamId)) {
    return unavailable();
  }
  const rows = await db
    .select({
      id: people.id,
      manager: teamPeople.manager,
      name: teams.name,
      role: people.role,
    })
    .from(teams)
    .innerJoin(people, eq(people.active, true))
    .leftJoin(
      teamPeople,
      and(eq(teamPeople.teamId, teams.id), eq(teamPeople.personId, people.id))
    )
    .where(eq(teams.id, teamId))
    .orderBy(asc(people.createdAt), asc(people.name));
  const rights = new Map<string, TeamBoardRight>();
  for (const row of rows) {
    const right = teamBoardRight(row.role, row.manager);
    if (right !== undefined) {
      rights.set(row.id, right);
    }
  }
  const right = rights.get(actorId);
  const [first] = rows;
  if (first === undefined || right === undefined) {
    return unavailable();
  }
  return { name: first.name, right, rights, teamId };
};

type ColumnRow = typeof teamColumns.$inferSelect;
type CardRow = typeof teamCards.$inferSelect;

const columnsOf = async (db: Tx, teamId: string): Promise<ColumnRow[]> =>
  await db
    .select()
    .from(teamColumns)
    .where(eq(teamColumns.teamId, teamId))
    .orderBy(asc(teamColumns.position), asc(teamColumns.id));

const toColumn = (row: ColumnRow): TeamColumn => ({
  id: row.id,
  ...(row.name === null ? {} : { name: row.name }),
  ...(row.starting === null ? {} : { starting: row.starting }),
});

// Whoever is on a card is named only while they see the board. Someone who left
// the team or is suspended is on it again if they come back.
const toCard = (
  row: CardRow,
  seers: ReadonlyMap<string, unknown>
): TeamCard => ({
  columnId: row.columnId,
  createdAt: row.createdAt,
  id: row.id,
  title: row.title,
  ...(row.createdBy === null ? {} : { createdBy: row.createdBy }),
  ...(row.dueAt === null ? {} : { dueAt: row.dueAt }),
  ...(row.notes === null ? {} : { notes: row.notes }),
  ...(row.personId !== null && seers.has(row.personId)
    ? { personId: row.personId }
    : {}),
});

const cardAt = async (
  db: Tx,
  teamId: string,
  id: unknown
): Promise<CardRow> => {
  const [row] = isId(id)
    ? await db
        .select()
        .from(teamCards)
        .where(and(eq(teamCards.id, id), eq(teamCards.teamId, teamId)))
    : [];
  return row ?? cardGone();
};

// The words as sent, and as whoever wrote them had read them.
const unlessChanged = <T extends string | null>(
  now: T,
  next: T | typeof KEEP,
  was: unknown
): T => {
  if (next === KEEP || next === now) {
    return now;
  }
  // Where there are no notes a page has an empty field, and that is what it read.
  return (was === "" ? null : (was ?? null)) === now ? next : changed();
};

const personFor = (
  asked: unknown,
  open: Open,
  now: string | null
): string | null => {
  if (asked === undefined) {
    return now;
  }
  const id = maybeId(asked) ?? null;
  if (id !== null && id !== now && !open.rights.has(id)) {
    return refuse("core.postgresTeamBoard.pickSomeone", "not-found");
  }
  return id;
};

interface AskedColumn {
  id: string | undefined;
  name: string | undefined;
}

const columnName = (v: unknown): string => {
  const name = typeof v === "string" ? cleanName(v) : invalid();
  if (name === "") {
    return refuse("core.postgresTeamBoard.nameTheColumn", "invalid");
  }
  return name.length > TEAM_BOARD_LIMITS.columnName
    ? refuse("core.postgresTeamBoard.columnNameLong", "name-long")
    : name;
};

const askedColumns = (v: unknown): AskedColumn[] => {
  if (!Array.isArray(v) || v.length === 0) {
    return refuse("core.postgresTeamBoard.keepAColumn", "invalid");
  }
  if (v.length > TEAM_BOARD_LIMITS.columns) {
    return refuse("core.postgresTeamBoard.tooManyColumns", "limit");
  }
  const asked = v.map((column: unknown): AskedColumn => {
    if (!isFields(column)) {
      return invalid();
    }
    const id = maybeId(column.id);
    const keeps = id !== undefined && column.name === undefined;
    return { id, name: keeps ? undefined : columnName(column.name) };
  });
  const ids = asked.flatMap(({ id }) => (id === undefined ? [] : [id]));
  return new Set(ids).size === ids.length ? asked : invalid();
};

// Whether these are the columns, their names and their order as they are now.
const sameColumns = (was: unknown, now: readonly ColumnRow[]): boolean =>
  Array.isArray(was) &&
  was.length === now.length &&
  now.every((row, i) => {
    const seen: unknown = was[i];
    return (
      isFields(seen) && seen.id === row.id && (seen.name ?? null) === row.name
    );
  });

const addCard = async (
  db: Tx,
  open: Open,
  card: Omit<CardRow, "columnId" | "id" | "position" | "teamId"> & {
    columnId: string | undefined;
  }
): Promise<CardRow> => {
  const held = await db.$count(teamCards, eq(teamCards.teamId, open.teamId));
  if (held >= TEAM_BOARD_LIMITS.cards) {
    refuse("core.postgresTeamBoard.tooManyCards", "limit");
  }
  const columns = await columnsOf(db, open.teamId);
  const column =
    card.columnId === undefined
      ? columns[0]
      : columns.find(({ id }) => id === card.columnId);
  const columnId = column?.id ?? columnGone();
  const [top] = await db
    .select({ position: min(teamCards.position) })
    .from(teamCards)
    .where(
      and(eq(teamCards.teamId, open.teamId), eq(teamCards.columnId, columnId))
    );
  const [row] = await db
    .insert(teamCards)
    .values({
      ...card,
      columnId,
      id: randomUUID(),
      position: (top?.position ?? 1) - 1,
      teamId: open.teamId,
    })
    .returning();
  return row ?? cardGone();
};

// The columns a new team starts with, in the transaction that makes it.
export const startBoard = async (
  c: PoolClient,
  teamId: string
): Promise<void> => {
  await drizzleOn(c)
    .insert(teamColumns)
    .values(
      STARTING_COLUMNS.map((starting, position) => ({
        id: randomUUID(),
        position,
        starting,
        teamId,
      }))
    );
};

export class PostgresTeamBoards {
  private readonly pool: Pool;

  constructor(pool: Pool) {
    this.pool = pool;
  }

  // The teams whose board this person sees.
  async boards(actorId: string): Promise<{ id: string; name: string }[]> {
    return await transaction(
      this.pool,
      async (c) => {
        const rows = await drizzleOn(c)
          .select({
            id: teams.id,
            manager: teamPeople.manager,
            name: teams.name,
            role: people.role,
          })
          .from(teams)
          .innerJoin(
            people,
            and(eq(people.id, actorId), eq(people.active, true))
          )
          .leftJoin(
            teamPeople,
            and(
              eq(teamPeople.teamId, teams.id),
              eq(teamPeople.personId, people.id)
            )
          )
          .orderBy(sql`lower(${teams.name})`);
        return rows
          .filter((row) => teamBoardRight(row.role, row.manager) !== undefined)
          .map(({ id, name }) => ({ id, name }));
      },
      READ
    );
  }

  async board(actorId: string, teamId: unknown): Promise<TeamBoard> {
    return await transaction(
      this.pool,
      async (c) => {
        const db = drizzleOn(c);
        const open = await openBoard(db, actorId, teamId);
        const columns = await columnsOf(db, open.teamId);
        const cards = await db
          .select({ card: teamCards })
          .from(teamCards)
          .innerJoin(teamColumns, eq(teamColumns.id, teamCards.columnId))
          .where(eq(teamCards.teamId, open.teamId))
          .orderBy(
            asc(teamColumns.position),
            asc(teamColumns.id),
            asc(teamCards.position),
            asc(teamCards.id)
          );
        return {
          cards: cards.map(({ card }) => toCard(card, open.rights)),
          columns: columns.map(toColumn),
          id: open.teamId,
          name: open.name,
          people: [...open.rights.keys()],
          right: open.right,
        };
      },
      READ
    );
  }

  // `was`: the title and the notes of the card as they were read, for a change
  // of either. Everything else is the last word that arrived.
  async saveCard(
    actorId: string,
    p: { card: unknown; team: unknown; was?: unknown },
    now = Date.now()
  ): Promise<TeamBoardChange<TeamCard>> {
    const card = isFields(p.card) ? p.card : invalid();
    const id = maybeId(card.id);
    const notes = notesOf(card.notes);
    const title =
      id !== undefined && card.title === undefined ? KEEP : titleOf(card.title);
    const dueAt = dueOf(card.dueAt);
    return await this.change(actorId, p.team, async (db, open) => {
      if (id === undefined) {
        const row = await addCard(db, open, {
          columnId: maybeId(card.columnId),
          createdAt: now,
          createdBy: actorId,
          dueAt: dueAt === KEEP ? null : dueAt,
          notes: notes === KEEP ? null : notes,
          personId: personFor(card.personId, open, null),
          title: title === KEEP ? invalid() : title,
        });
        return toCard(row, open.rights);
      }
      if (card.columnId !== undefined) {
        // Its place is moveCard's to change.
        invalid();
      }
      const prev = await cardAt(db, open.teamId, id);
      const was = isFields(p.was) ? p.was : {};
      const [row] = await db
        .update(teamCards)
        .set({
          dueAt: dueAt === KEEP ? prev.dueAt : dueAt,
          notes: unlessChanged(prev.notes, notes, was.notes),
          personId: personFor(card.personId, open, prev.personId),
          title: unlessChanged(prev.title, title, was.title),
        })
        .where(eq(teamCards.id, prev.id))
        .returning();
      return toCard(row ?? cardGone(), open.rights);
    });
  }

  // Into a column, above the card `before`, or at the end: also when `before`
  // left that column meanwhile. The server counts the places, so two people
  // moving at once leave each card in one place.
  async moveCard(
    actorId: string,
    p: { before?: unknown; column: unknown; id: unknown; team: unknown }
  ): Promise<TeamBoardChange<void>> {
    const before = maybeId(p.before);
    return await this.change(actorId, p.team, async (db, open) => {
      const card = await cardAt(db, open.teamId, p.id);
      if (before === card.id) {
        invalid();
      }
      const columns = await columnsOf(db, open.teamId);
      const column = columns.find(({ id }) => id === p.column) ?? columnGone();
      const there = await db
        .select({ id: teamCards.id })
        .from(teamCards)
        .where(
          and(
            eq(teamCards.teamId, open.teamId),
            eq(teamCards.columnId, column.id)
          )
        )
        .orderBy(asc(teamCards.position), asc(teamCards.id));
      const ids = there.map(({ id }) => id).filter((id) => id !== card.id);
      const at = before === undefined ? -1 : ids.indexOf(before);
      ids.splice(at === -1 ? ids.length : at, 0, card.id);
      await db.execute(sql`
        UPDATE team_cards SET column_id = ${column.id}, position = place.n
          FROM unnest(${sql.param(ids)}::text[]) WITH ORDINALITY AS place (id, n)
         WHERE team_cards.id = place.id AND team_cards.team_id = ${open.teamId}
           AND (team_cards.column_id, team_cards.position) IS DISTINCT FROM (${column.id}, place.n)`);
    });
  }

  async removeCard(
    actorId: string,
    p: { id: unknown; team: unknown }
  ): Promise<TeamBoardChange<void>> {
    return await this.change(actorId, p.team, async (db, open) => {
      const card = await cardAt(db, open.teamId, p.id);
      await db.delete(teamCards).where(eq(teamCards.id, card.id));
    });
  }

  // Every column at once, in order. `was`: the columns as whoever changes them
  // read them. One with cards is never taken away.
  async setColumns(
    actorId: string,
    p: { columns: unknown; team: unknown; was: unknown }
  ): Promise<TeamBoardChange<TeamColumn[]>> {
    const asked = askedColumns(p.columns);
    return await this.change(actorId, p.team, async (db, open) => {
      if (open.right !== "columns") {
        refuse("core.postgresTeamBoard.managersOnly", "not-allowed");
      }
      const now = await columnsOf(db, open.teamId);
      if (!sameColumns(p.was, now)) {
        changed();
      }
      const kept = new Set(asked.flatMap(({ id }) => id ?? []));
      const left = now.map(({ id }) => id).filter((id) => !kept.has(id));
      if (left.length > 0) {
        const [used] = await db
          .select({ id: teamCards.id })
          .from(teamCards)
          .where(
            and(
              eq(teamCards.teamId, open.teamId),
              inArray(teamCards.columnId, left)
            )
          )
          .limit(1);
        if (used !== undefined) {
          refuse("shared.teamBoard.columnHasCards", "invalid");
        }
        await db
          .delete(teamColumns)
          .where(
            and(
              eq(teamColumns.teamId, open.teamId),
              inArray(teamColumns.id, left)
            )
          );
      }
      const rows = asked.map((column, position): ColumnRow => {
        const prev = now.find(({ id }) => id === column.id);
        if (column.id !== undefined && prev === undefined) {
          return columnGone();
        }
        return {
          id: prev?.id ?? randomUUID(),
          name: column.name ?? prev?.name ?? null,
          position,
          starting: prev?.starting ?? null,
          teamId: open.teamId,
        };
      });
      await db
        .insert(teamColumns)
        .values(rows)
        .onConflictDoUpdate({
          set: {
            name: sql`excluded.name`,
            position: sql`excluded.position`,
          },
          target: teamColumns.id,
        });
      return rows.map(toColumn);
    });
  }

  private async change<T>(
    actorId: string,
    teamId: unknown,
    write: (db: Tx, open: Open) => Promise<T>
  ): Promise<TeamBoardChange<T>> {
    return await transaction(this.pool, async (c) => {
      await shareAdministration(c);
      const db = drizzleOn(c);
      const open = await openBoard(db, actorId, teamId);
      await c.query("SELECT pg_advisory_xact_lock($1, hashtext($2))", [
        BOARD_LOCK,
        open.teamId,
      ]);
      const result = await write(db, open);
      return { readers: [...open.rights.keys()], result };
    });
  }
}
