// Turns for work that is too heavy to do for everyone at once: a few at a time, the
// rest in line, first come first served. A page's opening holds the whole of what
// its person may read in memory while it is read and written, so many pages opening
// together are read a few at a time (postgres-chat.ts).

export interface Turns {
  // Resolves when a turn is free, with what gives it back. Giving back twice counts
  // once. A turn kept longer than `limitMs` is given back for its holder, so work
  // that never ends cannot stop the line.
  take: (limitMs: number) => Promise<() => void>;
}

export const turns = (atOnce: number): Turns => {
  let taken = 0;
  const line: (() => void)[] = [];
  const pass = (): void => {
    const first = line.shift();
    if (first) {
      first();
    } else {
      taken -= 1;
    }
  };
  return {
    take: async (limitMs) => {
      if (taken < atOnce) {
        taken += 1;
      } else {
        // The turn is handed over as it is, so nobody who came later takes it first.
        // oxlint-disable-next-line promise/avoid-new -- a place in line is a promise the one ahead settles
        await new Promise<void>((resolve) => {
          line.push(resolve);
        });
      }
      let given = false;
      const give = (): void => {
        if (given) {
          return;
        }
        given = true;
        clearTimeout(limit);
        pass();
      };
      const limit = setTimeout(give, limitMs);
      limit.unref();
      return give;
    },
  };
};
