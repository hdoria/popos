// Turns for work that is too heavy to do for everyone at once: a few at a time, the
// rest in line. A page's opening holds the whole of what its person may read in
// memory while it is read, written out and compressed, so many pages opening
// together are read a few at a time (postgres-chat.ts).
//
// The turns go round between people: one at a time for each person, and a person's
// own in the order they came, so someone with many pages open stands in line once,
// not once for each page.

export interface Turns {
  // Resolves when it is this person's turn, with what gives it back. Giving back
  // twice counts once. A turn kept longer than `limitMs` is given back for its
  // holder, so work that never ends cannot stop the line.
  take: (who: string, limitMs: number) => Promise<() => void>;
  // Whether this person has someone in line.
  waits: (who: string) => boolean;
  // What `open` looks at changed: turns it held back may start now.
  wake: () => void;
}

// `open`: asked for a person before their turn starts. While it says no for
// someone, the next person in line goes first, and that one keeps their place.
export const turns = (
  atOnce: number,
  open: (who: string) => boolean = () => true
): Turns => {
  let taken = 0;
  const busy = new Set<string>();
  const lines = new Map<string, (() => void)[]>();
  // The people whose turn is due, in order. Whoever has a turn now is not among
  // them, and comes back at the end once it is given back.
  const round: string[] = [];
  const start = (): void => {
    while (taken < atOnce) {
      const at = round.findIndex((who) => open(who));
      const who = at === -1 ? undefined : round.splice(at, 1)[0];
      const line = who === undefined ? undefined : lines.get(who);
      const first = line?.shift();
      if (who === undefined || line === undefined || first === undefined) {
        return;
      }
      if (line.length === 0) {
        lines.delete(who);
      }
      taken += 1;
      busy.add(who);
      first();
    }
  };
  return {
    take: async (who, limitMs) => {
      // oxlint-disable-next-line promise/avoid-new -- a place in line is a promise the one ahead settles
      const turn = new Promise<void>((resolve) => {
        const line = lines.get(who);
        if (line) {
          line.push(resolve);
        } else {
          lines.set(who, [resolve]);
        }
        if (!busy.has(who) && !round.includes(who)) {
          round.push(who);
        }
      });
      start();
      await turn;
      let given = false;
      const give = (): void => {
        if (given) {
          return;
        }
        given = true;
        clearTimeout(limit);
        taken -= 1;
        busy.delete(who);
        if (lines.has(who)) {
          round.push(who);
        }
        start();
      };
      const limit = setTimeout(give, limitMs);
      limit.unref();
      return give;
    },
    waits: (who) => lines.has(who),
    wake: start,
  };
};
