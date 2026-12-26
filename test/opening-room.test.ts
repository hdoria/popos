// Who may open and how long a line may keep bytes that do not leave
// (src/server/opening-room.ts): each rule on its own, and the numbers the
// server runs with.
import { describe, expect, it } from "vitest";

import {
  letOn,
  lineMayAnswer,
  mayOpen,
  mayRead,
  OPENING_ROOM,
  stallFor,
  whenLess,
} from "../src/server/opening-room";
import type { Room } from "../src/server/opening-room";

const MB = 1024 * 1024;

// Half the soft ceiling is 100, and a person's share of it 50.
const room: Room = {
  downloadsAtOnce: 1,
  hardBytes: 400,
  lineBytes: 60,
  lineCalls: 3,
  lineWaitMs: 30,
  lineWaitingBytes: 100,
  readerWaitMs: 20,
  readersBelowBytes: 80,
  shares: 4,
  softBytes: 200,
  stallHeldMs: 20,
  stallMs: 90,
};

describe(mayOpen, () => {
  it("lets everyone open below half the soft ceiling, whatever they have unsent", () => {
    expect(mayOpen(0, 0, room)).toBeTruthy();
    expect(mayOpen(99, 99, room)).toBeTruthy();
  });

  it("makes a person over their share wait from half the soft ceiling, and nobody else", () => {
    expect(mayOpen(100, 50, room)).toBeFalsy();
    expect(mayOpen(100, 49, room)).toBeTruthy();
    expect(mayOpen(199, 0, room)).toBeTruthy();
  });

  it("lets only someone with nothing unsent open above the soft ceiling", () => {
    expect(mayOpen(200, 1, room)).toBeFalsy();
    expect(mayOpen(200, 0, room)).toBeTruthy();
    expect(mayOpen(399, 0, room)).toBeTruthy();
  });

  it("lets nobody open at the hard limit", () => {
    expect(mayOpen(400, 0, room)).toBeFalsy();
    expect(mayOpen(4000, 0, room)).toBeFalsy();
  });

  it("runs with a soft ceiling of 128 MB, eight shares and a hard limit of 256 MB", () => {
    expect(OPENING_ROOM).toStrictEqual({
      downloadsAtOnce: 1,
      hardBytes: 256 * MB,
      lineBytes: 32 * MB,
      lineCalls: 16,
      lineWaitMs: 30_000,
      lineWaitingBytes: 8 * MB,
      readerWaitMs: 20_000,
      readersBelowBytes: 64 * MB,
      shares: 8,
      softBytes: 128 * MB,
      stallHeldMs: 20_000,
      stallMs: 90_000,
    });
    // Told nothing, it goes by those: a share is 16 MB, from 64 MB on.
    expect(mayOpen(64 * MB - 1, 16 * MB)).toBeTruthy();
    expect(mayOpen(64 * MB, 16 * MB)).toBeFalsy();
    expect(mayOpen(64 * MB, 16 * MB - 1)).toBeTruthy();
    expect(mayOpen(128 * MB, 1)).toBeFalsy();
    expect(mayOpen(256 * MB - 1, 0)).toBeTruthy();
    expect(mayOpen(256 * MB, 0)).toBeFalsy();
  });
});

describe(mayRead, () => {
  it("lets a page or file be read while less than the readers' limit is unsent", () => {
    expect(mayRead(0, room)).toBeTruthy();
    expect(mayRead(room.readersBelowBytes - 1, room)).toBeTruthy();
  });

  it("lets none be read from that limit on", () => {
    expect(mayRead(room.readersBelowBytes, room)).toBeFalsy();
    expect(mayRead(room.hardBytes, room)).toBeFalsy();
  });

  it("runs with 64 MB, and a wait of 20 s", () => {
    expect(OPENING_ROOM.readersBelowBytes).toBe(64 * MB);
    expect(OPENING_ROOM.readerWaitMs).toBe(20_000);
    expect(mayRead(64 * MB - 1)).toBeTruthy();
    expect(mayRead(64 * MB)).toBeFalsy();
  });
});

describe(lineMayAnswer, () => {
  it("answers a line that has less than a line's ceiling unsent", () => {
    expect(lineMayAnswer(0, room)).toBeTruthy();
    expect(lineMayAnswer(room.lineBytes - 1, room)).toBeTruthy();
  });

  it("makes a line at its ceiling wait", () => {
    expect(lineMayAnswer(room.lineBytes, room)).toBeFalsy();
  });

  it("runs with 32 MB, above the largest opening measured as it waits to be sent", () => {
    expect(OPENING_ROOM.lineBytes).toBe(32 * MB);
    // A person who reads every conversation: 15 MB as a page takes it, 7 MB
    // as a phone's waits. Twice over, it is still answered.
    expect(lineMayAnswer(2 * 15 * MB)).toBeTruthy();
    expect(lineMayAnswer(32 * MB)).toBeFalsy();
  });
});

// A line with this much unsent, how many of its calls were answered and how
// many told to try again, and the time as its calls see it.
const lineWith = (bytes: number) => {
  const line = {
    answered: 0,
    bytes,
    clock: 0,
    late: 0,
    end: (): void => {
      line.ended = true;
    },
    ended: false,
    less: [] as (() => void)[],
    lessBytes: 0,
    muted: false,
    unsent: (): number => line.bytes,
  };
  // A call that came with this much, and whether it is one that never waits.
  const call = (size = 1, atOnce = false): void => {
    whenLess(
      line,
      room,
      {
        atOnce,
        go: () => {
          line.answered += 1;
        },
        late: () => {
          line.late += 1;
        },
        size,
      },
      { now: () => line.clock }
    );
  };
  return { call, line };
};

describe(whenLess, () => {
  it("answers a call at once on a line under its ceiling", () => {
    const { call, line } = lineWith(room.lineBytes - 1);
    call();
    expect(line.answered).toBe(1);
  });

  it("makes a call wait on a line at its ceiling, and answers it once when that left", () => {
    const { call, line } = lineWith(room.lineBytes);
    call();
    letOn(line);
    expect(line.answered).toBe(0);

    line.bytes = 0;
    letOn(line);
    letOn(line);
    expect(line.answered).toBe(1);
  });

  it("answers a call that waited less than a call may", () => {
    const { call, line } = lineWith(room.lineBytes);
    call();
    line.clock = room.lineWaitMs - 1;
    line.bytes = 0;
    letOn(line);
    expect(line).toMatchObject({ answered: 1, late: 0 });
  });

  it("never runs a call that waited as long as a call may, and tells it to try again once", () => {
    const { call, line } = lineWith(room.lineBytes);
    call();
    line.clock = room.lineWaitMs;
    line.bytes = 0;
    letOn(line);
    letOn(line);
    expect(line).toMatchObject({ answered: 0, late: 1 });
  });

  it("counts the wait from the call, not from the last time it looked", () => {
    const { call, line } = lineWith(room.lineBytes);
    call();
    line.clock = room.lineWaitMs - 10;
    letOn(line);
    line.clock = room.lineWaitMs + 10;
    line.bytes = 0;
    letOn(line);
    expect(line).toMatchObject({ answered: 0, late: 1 });
  });

  it("lets a call wait 30 s, half of what a phone app waits for one", () => {
    expect(OPENING_ROOM.lineWaitMs).toBe(30_000);
    expect(OPENING_ROOM.lineWaitMs).toBeLessThan(60_000);
  });

  it("never answers a call that waited on a line that ended", () => {
    const { call, line } = lineWith(room.lineBytes);
    call();
    line.ended = true;
    line.bytes = 0;
    letOn(line);
    expect(line.answered).toBe(0);
  });

  it("never answers a call that waited on a line whose device was disconnected meanwhile", () => {
    const { call, line } = lineWith(room.lineBytes);
    call();
    line.muted = true;
    line.bytes = 0;
    letOn(line);
    expect(line.answered).toBe(0);
  });

  it("answers a call that comes to such a line under its ceiling, as before", () => {
    const { call, line } = lineWith(0);
    line.muted = true;
    call();
    expect(line.answered).toBe(1);
  });

  it("lets calls wait as long as what they came with fits, and holds none of it once they went", () => {
    const { call, line } = lineWith(room.lineBytes);
    call(60);
    call(40);
    expect(line).toMatchObject({ ended: false, lessBytes: 100 });

    line.bytes = 0;
    letOn(line);
    expect(line).toMatchObject({ answered: 2, lessBytes: 0 });
  });

  it("ends a line when one more call would take what waits over what a line may hold, with none answered", () => {
    const { call, line } = lineWith(room.lineBytes);
    call(60);
    call(41);
    expect(line.ended).toBeTruthy();

    line.bytes = 0;
    letOn(line);
    expect(line).toMatchObject({ answered: 0, lessBytes: 0 });
  });

  it("runs at once a call that is larger than all that may wait, and keeps the line", () => {
    const { call, line } = lineWith(room.lineBytes);
    call(60);
    call(room.lineWaitingBytes + 1);
    expect(line).toMatchObject({ answered: 1, ended: false, lessBytes: 60 });
  });

  it("runs at once a call that never waits, on a line at its ceiling", () => {
    const { call, line } = lineWith(room.lineBytes);
    call(1, true);
    expect(line).toMatchObject({ answered: 1, ended: false, lessBytes: 0 });
  });

  it("holds nothing more for a call it told to try again", () => {
    const { call, line } = lineWith(room.lineBytes);
    call(60);
    line.clock = room.lineWaitMs;
    letOn(line);
    expect(line).toMatchObject({ late: 1, lessBytes: 0 });
  });

  it("lets 8 MB wait on a line, a quarter of its own ceiling", () => {
    expect(OPENING_ROOM.lineWaitingBytes).toBe(8 * MB);
    expect(OPENING_ROOM.lineWaitingBytes * 4).toBe(OPENING_ROOM.lineBytes);
  });

  it("ends a line at its ceiling at one call more than may wait, with none answered", () => {
    const { call, line } = lineWith(room.lineBytes);
    for (let nth = 0; nth < room.lineCalls; nth += 1) {
      call();
    }
    expect(line.ended).toBeFalsy();

    call();
    expect(line.ended).toBeTruthy();
    line.bytes = 0;
    letOn(line);
    expect(line.answered).toBe(0);
  });
});

describe(stallFor, () => {
  it("gives a line the long time while nothing of its person's is held back", () => {
    expect(stallFor(0, 0, false, room)).toBe(90);
    // An opening of theirs waits, but only for its turn.
    expect(stallFor(99, 99, true, room)).toBe(90);
    // Over their share, with no opening waiting on it.
    expect(stallFor(150, 60, false, room)).toBe(90);
  });

  it("gives it the short time once its person's next opening is held back", () => {
    expect(stallFor(150, 60, true, room)).toBe(20);
  });

  it("gives every line the short time above the soft ceiling", () => {
    expect(stallFor(200, 0, false, room)).toBe(20);
  });

  it("runs with 90 s, and 20 s for a line that is held back", () => {
    expect(stallFor(0, 0, false)).toBe(90_000);
    expect(stallFor(128 * MB, 0, false)).toBe(20_000);
  });
});
