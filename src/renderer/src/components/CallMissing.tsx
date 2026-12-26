// In the call, and not in its media: coming in, until it takes too long.
import { useEffect, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";

// Since when, for each time someone came in: drawn again, it counts on. By this
// page's own clock, which may not agree with the server's.
const COMING_MS = 10_000;
const missedSince = new Map<string, number>();
const missedFor = (entry: string): number => {
  const now = performance.now();
  const since = missedSince.get(entry) ?? now;
  missedSince.set(entry, since);
  return now - since;
};

// They got there: the next time they are missed is another wait.
export const useArrived = (entry: string | undefined, here: boolean): void => {
  useEffect(() => {
    if (here && entry !== undefined) {
      missedSince.delete(entry);
    }
  }, [entry, here]);
};

export const Missing = ({
  entry,
  never,
}: {
  entry: string;
  // What is said once it took too long.
  never: string;
}): ReactNode => {
  const [late, setLate] = useState(() => missedFor(entry) >= COMING_MS);
  useEffect(() => {
    const timer = setTimeout(
      () => {
        setLate(true);
      },
      Math.max(0, COMING_MS - missedFor(entry))
    );
    return () => {
      clearTimeout(timer);
    };
  }, [entry]);
  return late ? never : L("ui.calls.connecting");
};
