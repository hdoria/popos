// A team's board (docs/postgres-team-board.md): columns of its own, and cards
// that say what is to be done, who is on it and by when. Whoever may see the
// team's work sees all of it; a person's own to-dos (Task) are never on it.
import type { Role } from "./types";
import { MAX_TASK_NOTES, MAX_TASK_TITLE } from "./types";

export const TEAM_BOARD_LIMITS = {
  // On one board.
  cards: 500,
  columnName: 40,
  columns: 12,
  notes: MAX_TASK_NOTES,
  title: MAX_TASK_TITLE,
} as const;

// The columns every team starts with, in this order.
export const STARTING_COLUMNS = ["todo", "doing", "done"] as const;
export type StartingColumn = (typeof STARTING_COLUMNS)[number];

export interface TeamColumn {
  id: string;
  // What someone called it. A column the team started with has none until then,
  // and each reader sees it in their own language (`starting`).
  name?: string;
  starting?: StartingColumn;
}

export interface TeamCard {
  columnId: string;
  createdAt: number;
  createdBy?: string;
  dueAt?: number;
  id: string;
  notes?: string;
  // Who is on it, while they see this board.
  personId?: string;
  title: string;
}

// 'cards': adding, changing, moving and removing cards. 'columns': that, and
// which columns there are.
export type TeamBoardRight = "cards" | "columns";

export interface TeamBoard {
  // In the order of the columns, and inside each from top to bottom.
  cards: TeamCard[];
  columns: TeamColumn[];
  id: string;
  name: string;
  // Everyone who sees this board now, by id: whom a card may be given to.
  people: string[];
  right: TeamBoardRight;
}

// A new card (no `id`), or one changed: what is left out stays as it is, and
// null clears it. A new card goes on top of `columnId`, or of the first column.
export interface TeamCardInput {
  columnId?: string;
  dueAt?: number | null;
  id?: string;
  notes?: string | null;
  personId?: string | null;
  title?: string;
}

// The words of a card as they were read, sent back with the ones that replace
// them.
export interface TeamCardWords {
  notes?: string;
  title: string;
}

// A column as the editor sends it: without an `id` it is a new one, and
// without a `name` it keeps the one it has.
export interface TeamColumnInput {
  id?: string;
  name?: string;
}

// What someone may do on a team's board. `manager`: their mark in that team,
// null when they are not in it. The owner is in no team, and administrators
// change every team already, so both see every board.
export const teamBoardRight = (
  role: Role,
  manager: boolean | null
): TeamBoardRight | undefined => {
  if (role !== "member" || manager === true) {
    return "columns";
  }
  return manager === null ? undefined : "cards";
};
