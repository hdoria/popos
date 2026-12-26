// Where a conversation opens again: the row someone was reading when they left (session.ts), and the nearest one still
// there once that one is known to be gone. "Not in the list" alone doesn't say which: it can also be further back, on a
// page still to come. Asked for the messages back to it (olderMessages), the core brings it if it exists, so an answer
// without it settles the question. At most two are asked for: that row, and the one that was after it.
import { useEffect, useState } from "react";

import { idsOf, lineRun } from "./routine-runs";
import type { Shown } from "./routine-runs";
import type { Position } from "./session";
import { loadOlder, useStore } from "./store";

// `end`: none of them is near, as in a conversation opened for the first time.
export type Return = { id: string; offset: number } | "end";

const keyOf = (row: Shown): string =>
  row.kind === "message" ? row.message.id : row.key;

// A line of runs lasts until its last one: what was among them is still in it.
const lastAt = (row: Shown): number => {
  if (row.kind === "message") {
    return row.message.at;
  }
  const run = row.kind === "no-news" ? row.runs.at(-1) : undefined;
  return run ? (run.reply ?? run.ask).at : 0;
};

// `cut`: there is more before the first row. `asks`: what is left to ask the core for. Undefined: not known until then.
export function returnTo(
  rows: Shown[],
  saved: Position,
  { asks, cut }: { asks: number; cut: boolean }
): Return | undefined {
  const { at, id, next, offset } = saved;
  const holding = (named: string): number =>
    rows.findIndex((row) => idsOf(row).includes(lineRun(named)));
  const own = rows[holding(id)];
  if (own) {
    return { id: keyOf(own), offset: keyOf(own) === id ? offset : 0 };
  }
  if (asks === 2) {
    return undefined;
  }
  const after = next === undefined ? -1 : holding(next);
  const following = rows[after];
  if (following) {
    // A line that lost the run it was known by is still the row before it.
    const line = rows[after - 1];
    const still =
      line?.kind === "no-news" && at !== undefined && lastAt(line) > at;
    return { id: keyOf(still ? line : following), offset: 0 };
  }
  // Both gone: by when it was said, if what is here goes back that far.
  if (at !== undefined) {
    const later = rows.findIndex((row) => lastAt(row) >= at);
    const row = rows.at(later);
    if (row && (later !== 0 || !cut)) {
      return { id: keyOf(row), offset: 0 };
    }
  }
  return asks > 0 && next !== undefined ? undefined : "end";
}

// `older`: this screen reads further back. Once found, the place is that one: what comes or goes after doesn't move it.
export function useReturn(
  rows: Shown[],
  saved: Position | undefined,
  { conversationId, older }: { conversationId: string; older: boolean }
): Return | undefined {
  const cut = useStore((s) => Boolean(s.history[conversationId]));
  const [asks, setAsks] = useState(2);
  const [found, setFound] = useState<Return>();
  const place =
    found ?? (saved && returnTo(rows, saved, { asks: older ? asks : 0, cut }));
  if (place !== found) {
    setFound(place);
  }
  const waiting = older && saved !== undefined && place === undefined;
  const through = asks === 2 ? saved?.id : saved?.next;
  useEffect(() => {
    let here = true;
    const ask = async (id: string): Promise<void> => {
      const answered = await loadOlder(conversationId, lineRun(id));
      if (here && answered) {
        setAsks((left) => left - 1);
      }
    };
    if (waiting && through !== undefined) {
      void ask(through);
    }
    return () => {
      here = false;
    };
  }, [conversationId, through, waiting]);
  return place;
}
