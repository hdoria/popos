// What the page of a team's board (components/TeamBoard.tsx) works out by
// itself: a column's name, the board as it will be once a change is saved, and
// the day a card is due.
import { L } from "../../shared/lang";
import type {
  StartingColumn,
  TeamBoard,
  TeamCardInput,
} from "../../shared/team-board";

// What the server said of a change, once the board was read again after it.
// `told`: the page already said that the board is no longer theirs to see.
export type Saved<T> =
  | { ok: true; value: T }
  | { ok: false; told?: boolean; wrong: unknown };

// `meanwhile`: the board as it will be, shown until the server answers.
export type ChangeBoard = <T>(
  work: () => Promise<T>,
  meanwhile?: (board: TeamBoard) => TeamBoard
) => Promise<Saved<T>>;

const STARTING = {
  doing: "ui.board.doing",
  done: "ui.board.done",
  todo: "ui.board.toDo",
} as const satisfies Record<StartingColumn, string>;

export const columnTitle = (column: {
  name?: string;
  starting?: StartingColumn;
}): string =>
  column.name ??
  (column.starting === undefined ? "" : L(STARTING[column.starting]));

// What a card's panel changes. Its place is moved apart, and never with these.
export type CardChanges = Omit<TeamCardInput, "columnId" | "id">;

const changed = <T>(now: T | undefined, next: T | null | undefined) =>
  next === undefined ? now : (next ?? undefined);

// Above the card `before`, or at the end of the column: also when `before` left
// it meanwhile, as the server does.
export const withMoved = (
  board: TeamBoard,
  id: string,
  column: string,
  before?: string
): TeamBoard => {
  const card = board.cards.find((c) => c.id === id);
  if (card === undefined) {
    return board;
  }
  const others = board.cards.filter((c) => c.id !== id);
  const at = others.findIndex((c) => c.id === before && c.columnId === column);
  return {
    ...board,
    cards: others.toSpliced(at === -1 ? others.length : at, 0, {
      ...card,
      columnId: column,
    }),
  };
};

// What is left out stays, and null clears.
export const withChanges = (
  board: TeamBoard,
  id: string,
  changes: CardChanges
): TeamBoard => ({
  ...board,
  cards: board.cards.map((card) =>
    card.id === id
      ? {
          ...card,
          dueAt: changed(card.dueAt, changes.dueAt),
          personId: changed(card.personId, changes.personId),
          title: changes.title ?? card.title,
        }
      : card
  ),
  open:
    board.open?.id === id
      ? { ...board.open, notes: changed(board.open.notes, changes.notes) }
      : board.open,
});

export const withoutCard = (board: TeamBoard, id: string): TeamBoard => ({
  ...board,
  cards: board.cards.filter((c) => c.id !== id),
});

// A day as a date field has it, in the reader's own calendar. Midday, so the
// clocks changing, or a reader some hours away, leave it on the same day.
export const dayOf = (at: number | undefined): string => {
  if (at === undefined) {
    return "";
  }
  const day = new Date(at);
  return [
    String(day.getFullYear()).padStart(4, "0"),
    String(day.getMonth() + 1).padStart(2, "0"),
    String(day.getDate()).padStart(2, "0"),
  ].join("-");
};

export const middayOf = (value: string): number | null => {
  const [year, month, day] = value.split("-").map(Number);
  return year === undefined || month === undefined || day === undefined
    ? null
    : new Date(year, month - 1, day, 12).getTime();
};

// Past its day, not merely past midday of it.
export const isLate = (dueAt: number, now = Date.now()): boolean =>
  dayOf(dueAt) < dayOf(now);
