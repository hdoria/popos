// A routine's runs in a row with nothing new are one line in its conversation (routine-runs.ts), and it is the same line
// while it has any of its runs: one more at its end, earlier ones from the page before, or one less change what it
// counts and never which line it is. So it stays open, keeps the focus and keeps its place on the screen.
import { useMemo, useState } from "react";

import { lineKey, lineRun, runId } from "./routine-runs";
import type { Shown } from "./routine-runs";

// Each line under the key it had on the screen. `held`: the key each run was last under. A line that has the run its
// key names keeps that key before any other line takes it, so no two lines ever share one.
export function keepLines(
  rows: Shown[],
  held: ReadonlyMap<string, string>
): Shown[] {
  const known = new Set(held.values());
  const taken = new Set<string>();
  const own = new Map<Shown, string>();
  for (const row of rows) {
    const key =
      row.kind === "no-news"
        ? row.runs
            .map((run) => lineKey(runId(run)))
            .find((named) => known.has(named))
        : undefined;
    if (key !== undefined) {
      own.set(row, key);
      taken.add(key);
    }
  }
  return rows.map((row) => {
    if (row.kind !== "no-news") {
      return row;
    }
    const key =
      own.get(row) ??
      row.runs
        .map((run) => held.get(runId(run)))
        .find((was) => was !== undefined && !taken.has(was)) ??
      row.key;
    taken.add(key);
    return key === row.key ? row : { ...row, key };
  });
}

// What is on the screen now, for the next time; the same map when it says nothing else.
export function linesHeld(
  rows: Shown[],
  held: ReadonlyMap<string, string>
): ReadonlyMap<string, string> {
  const now = rows.flatMap((row) =>
    row.kind === "no-news"
      ? row.runs.map((run): [string, string] => [runId(run), row.key])
      : []
  );
  return now.every(([run, key]) => held.get(run) === key)
    ? held
    : new Map([...held, ...now]);
}

// `place`: the row someone stopped reading at, from their last visit (session.ts). When it is a line, the one that has
// that run now is it, whatever came before that run meanwhile.
export function useKeptLines(rows: Shown[], place?: string): Shown[] {
  const [held, setHeld] = useState<ReadonlyMap<string, string>>(
    () =>
      new Map(
        place === undefined || lineRun(place) === place
          ? []
          : [[lineRun(place), place]]
      )
  );
  const kept = useMemo(() => keepLines(rows, held), [rows, held]);
  const now = linesHeld(kept, held);
  if (now !== held) {
    setHeld(now);
  }
  return kept;
}
