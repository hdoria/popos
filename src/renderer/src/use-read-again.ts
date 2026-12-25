import { useEffect, useRef, useState } from "react";

import { readAgain } from "./read-again";

interface Lost {
  // Nothing asks again by itself: the server refused, or the last one was lost.
  over: boolean;
  // The card can say it.
  said: boolean;
}
const NOTHING_LOST: Lost = { over: false, said: false };

// What a card shows of the server: read when it opens and each time `when`
// changes, and asked for again when the network loses it (read-again.ts). The
// last answer stays while the next one is on its way, or doesn't come. `read`
// has to be the same function at every render.
export function useReadAgain<Found>(
  read: () => Promise<Found>,
  when: unknown
): Lost & {
  found: Found | undefined;
  // What a change made here answered: newer than a read still on its way.
  keep: (now: Found) => void;
  retry: () => void;
} {
  const [found, setFound] = useState<Found>();
  const [lost, setLost] = useState(NOTHING_LOST);
  const [tries, setTries] = useState(0);
  const stop = useRef<() => void>(undefined);
  const keep = (now: Found): void => {
    stop.current?.();
    setFound(now);
    setLost(NOTHING_LOST);
  };
  useEffect(() => {
    stop.current = readAgain(
      read,
      (now) => {
        setFound(now);
        setLost(NOTHING_LOST);
      },
      (again, before) => {
        // The first one lost is not worth a word: the next is on its way. What
        // was said stays until an answer comes.
        setLost((last) => ({
          over: last.over || !again,
          said: last.said || before > 0 || !again,
        }));
      }
    );
    return stop.current;
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- the last two say the answer is old
  }, [read, when, tries]);
  return {
    ...lost,
    found,
    keep,
    retry: () => {
      setTries((n) => n + 1);
    },
  };
}
