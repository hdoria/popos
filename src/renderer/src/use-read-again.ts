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
  // For what the network lost at `nth`: reads again, unless a read that began
  // later is here, or on its way.
  readAfter: (nth: number) => void;
  // Called as a read made apart begins, gives its number and what keeps its
  // answer: over what began before it, and never over a read that began after it.
  reading: () => { keepRead: (now: Found) => void; nth: number };
  retry: () => void;
  // The number of the read in `found`: a greater one began later.
  shown: number;
} {
  const [found, setFound] = useState<Found>();
  const [shown, setShown] = useState(0);
  const [lost, setLost] = useState(NOTHING_LOST);
  const [tries, setTries] = useState(0);
  const stop = useRef<() => void>(undefined);
  // Reads are numbered as they begin: the last one of all, the last one made
  // here, and the one shown. `coming` is the last one made here too, until the
  // network loses it or the server refuses it.
  const reads = useRef({ coming: 0, last: 0, own: 0, shown: 0 });
  const reading = (): { keepRead: (now: Found) => void; nth: number } => {
    reads.current.last += 1;
    const nth = reads.current.last;
    const keepRead = (now: Found): void => {
      if (nth < reads.current.shown) {
        return;
      }
      reads.current.shown = nth;
      setFound(now);
      setShown(nth);
      // One made here that began later still comes, or says that it was lost.
      if (nth > reads.current.own) {
        stop.current?.();
        setLost(NOTHING_LOST);
      }
    };
    return { keepRead, nth };
  };
  useEffect(() => {
    stop.current = readAgain(
      async () => {
        reads.current.last += 1;
        reads.current.own = reads.current.last;
        reads.current.coming = reads.current.own;
        return await read();
      },
      (now) => {
        reads.current.shown = reads.current.own;
        setFound(now);
        setShown(reads.current.own);
        setLost(NOTHING_LOST);
      },
      (again, before) => {
        reads.current.coming = 0;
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
  const retry = (): void => {
    setTries((n) => n + 1);
  };
  return {
    ...lost,
    found,
    keep: (now) => {
      reading().keepRead(now);
    },
    readAfter: (nth) => {
      if (Math.max(reads.current.coming, reads.current.shown) <= nth) {
        retry();
      }
    },
    reading,
    retry,
    shown,
  };
}
