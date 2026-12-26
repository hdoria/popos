// Who may open and how long a line may keep bytes that do not leave
// (src/server/opening-room.ts): each rule on its own, and the numbers the
// server runs with.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
  callBytes: 10,
  downloadsAtOnce: 1,
  hardBytes: 400,
  lineBytes: 60,
  lineCalls: 3,
  lineWaitMs: 30,
  lineWaitingBytes: 100,
  readerWaitMs: 20,
  readersAloneBelowBytes: 120,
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
      callBytes: MB,
      downloadsAtOnce: 1,
      hardBytes: 256 * MB,
      lineBytes: 32 * MB,
      lineCalls: 16,
      lineWaitMs: 30_000,
      lineWaitingBytes: 8 * MB,
      readerWaitMs: 20_000,
      readersAloneBelowBytes: 96 * MB,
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
  it("lets a page or file be read while less than the readers' limit is unsent, whoever has it", () => {
    expect(mayRead([], false, room)).toBeTruthy();
    expect(mayRead([79], false, room)).toBeTruthy();
    expect(mayRead([40, 39], false, room)).toBeTruthy();
  });

  it("lets none be read from that limit on, when nobody has more than their share", () => {
    expect(mayRead([40, 40], true, room)).toBeFalsy();
    expect(mayRead([30, 30, 30], true, room)).toBeFalsy();
  });

  it("counts a person for no more than their share, so what one has over it does not keep everyone's from being read", () => {
    expect(mayRead([80], true, room)).toBeTruthy();
    expect(mayRead([90, 29], true, room)).toBeTruthy();
    // A share is 50: with 30 of someone else's, the limit is reached.
    expect(mayRead([85, 30], true, room)).toBeFalsy();
  });

  it("lets none be read over the limit beside another reader's process", () => {
    expect(mayRead([80], false, room)).toBeFalsy();
  });

  it("lets none be read once all that is unsent is too much, whoever has it", () => {
    expect(mayRead([119], true, room)).toBeTruthy();
    expect(mayRead([120], true, room)).toBeFalsy();
    expect(mayRead([110, 10], true, room)).toBeFalsy();
  });

  it("runs with 64 MB, 96 MB for a reader alone, and a wait of 20 s", () => {
    expect(OPENING_ROOM.readerWaitMs).toBe(20_000);
    expect(mayRead([64 * MB - 1], false)).toBeTruthy();
    expect(mayRead([64 * MB], false)).toBeFalsy();
    // The most one person's openings leave: the last starts under 64 MB.
    expect(mayRead([(64 + 15) * MB], true)).toBeTruthy();
    expect(mayRead([96 * MB - 1], true)).toBeTruthy();
    expect(mayRead([96 * MB], true)).toBeFalsy();
  });

  it("gives a reader alone less than the process it is spared takes", () => {
    // 40 MB, measured, before it downloads anything.
    expect(
      OPENING_ROOM.readersAloneBelowBytes - OPENING_ROOM.readersBelowBytes
    ).toBeLessThan(40 * MB);
  });
});

describe(lineMayAnswer, () => {
  it("answers a line that has less than a line's ceiling unsent", () => {
    expect(lineMayAnswer(0, 0, room)).toBeTruthy();
    expect(lineMayAnswer(room.lineBytes - 1, 0, room)).toBeTruthy();
  });

  it("makes a line at its ceiling wait", () => {
    expect(lineMayAnswer(room.lineBytes, 0, room)).toBeFalsy();
  });

  it("counts each call that runs as what an answer is taken to be", () => {
    expect(lineMayAnswer(0, 5, room)).toBeTruthy();
    expect(lineMayAnswer(0, 6, room)).toBeFalsy();
    expect(lineMayAnswer(39, 2, room)).toBeTruthy();
    expect(lineMayAnswer(40, 2, room)).toBeFalsy();
  });

  it("runs with 32 MB, above the largest opening measured as it waits to be sent", () => {
    expect(OPENING_ROOM.lineBytes).toBe(32 * MB);
    // A person who reads every conversation: 15 MB as a page takes it, 7 MB
    // as a phone's waits. Twice over, it is still answered.
    expect(lineMayAnswer(2 * 15 * MB, 0)).toBeTruthy();
    expect(lineMayAnswer(32 * MB, 0)).toBeFalsy();
  });

  it("lets a page behind the largest opening run seventeen calls at once", () => {
    expect(lineMayAnswer(15 * MB, 16)).toBeTruthy();
    expect(lineMayAnswer(15 * MB, 17)).toBeFalsy();
  });
});

// A line with this much unsent, how many of its calls were run and how many
// told to try again, and the time as its calls see it. A call is answered as
// it runs, unless the line is `slow`: then once its `over` is called.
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
    open: (): boolean => line.socket,
    over: [] as (() => void)[],
    running: 0,
    slow: false,
    // Whether its socket is open.
    socket: true,
    unsent: (): number => line.bytes,
  };
  // A call that came with this much, and whether it is one that never waits.
  const call = (size = 1, atOnce = false): void => {
    whenLess(
      line,
      room,
      {
        atOnce,
        go: (done) => {
          line.answered += 1;
          if (line.slow) {
            line.over.push(done);
          } else {
            done();
          }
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

// A line with nothing unsent and as many calls running as it may have.
const fullOfCalls = () => {
  const made = lineWith(0);
  made.line.slow = true;
  for (let nth = 0; nth * room.callBytes < room.lineBytes; nth += 1) {
    made.call();
  }
  return made;
};

// No test here waits for a real clock.
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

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

describe("the calls that run on a line", () => {
  it("count toward its ceiling, so one more waits until one of them is answered", () => {
    const { call, line } = fullOfCalls();
    expect(line).toMatchObject({ answered: 6, running: 6 });

    call();
    expect(line).toMatchObject({ answered: 6, ended: false });
    line.over.shift()?.();
    expect(line).toMatchObject({ answered: 7, running: 6 });
  });

  it("never make a call wait that comes alone, whatever is unsent under the ceiling", () => {
    const { call, line } = lineWith(room.lineBytes - 1);
    line.slow = true;
    call();
    expect(line).toMatchObject({ answered: 1, running: 1 });
  });

  it("count no more once they are answered", () => {
    const { call, line } = lineWith(0);
    for (let nth = 0; nth < 20; nth += 1) {
      call();
    }
    expect(line).toMatchObject({ answered: 20, running: 0 });
  });

  it("let on the calls that waited in the order they came", () => {
    const { line } = fullOfCalls();
    const order: number[] = [];
    for (const nth of [1, 2, 3]) {
      whenLess(line, room, {
        go: () => {
          order.push(nth);
        },
        late: () => {},
        size: 1,
      });
    }
    line.over.shift()?.();
    expect(order).toStrictEqual([1]);
    line.over.shift()?.();
    line.over.shift()?.();
    expect(order).toStrictEqual([1, 2, 3]);
  });

  it("let on none of those that wait when the line closes", () => {
    const { call, line } = fullOfCalls();
    call();
    // The socket goes first, and what was on its way is given up with it.
    line.socket = false;
    for (const over of line.over.splice(0)) {
      over();
    }
    expect(line.answered).toBe(6);

    line.ended = true;
    letOn(line);
    expect(line).toMatchObject({ answered: 6, late: 0, lessBytes: 0 });
  });
});

// The clocks that keep the process open: no other is listed.
const clocks = (): number =>
  process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;

describe("the clock of a call that waits", () => {
  it("tells it to try again though nothing leaves its line, and holds nothing more for it", () => {
    const { call, line } = lineWith(room.lineBytes);
    call(60);
    vi.advanceTimersByTime(room.lineWaitMs - 1);
    expect(line).toMatchObject({ late: 0, lessBytes: 60 });

    vi.advanceTimersByTime(1);
    expect(line).toMatchObject({
      answered: 0,
      late: 1,
      less: [],
      lessBytes: 0,
    });
    line.bytes = 0;
    letOn(line);
    expect(line).toMatchObject({ answered: 0, late: 1 });
  });

  it("counts from when the call came, however often its line was looked at", () => {
    const { call, line } = lineWith(room.lineBytes);
    call();
    line.clock = 20;
    vi.advanceTimersByTime(20);
    letOn(line);
    line.clock = room.lineWaitMs;
    vi.advanceTimersByTime(room.lineWaitMs - 20);
    expect(line.late).toBe(1);
  });

  it("lets go of that call alone", () => {
    const { call, line } = lineWith(room.lineBytes);
    call(60);
    line.clock = 20;
    vi.advanceTimersByTime(20);
    call(40);
    line.clock = room.lineWaitMs;
    vi.advanceTimersByTime(room.lineWaitMs - 20);
    expect(line).toMatchObject({ late: 1, lessBytes: 40 });

    line.bytes = 0;
    letOn(line);
    expect(line).toMatchObject({ answered: 1, late: 1, lessBytes: 0 });
  });

  it("is gone once the call ran, and once the line ended", () => {
    const { call, line } = lineWith(room.lineBytes);
    call();
    expect(vi.getTimerCount()).toBe(1);
    line.bytes = 0;
    letOn(line);
    expect(vi.getTimerCount()).toBe(0);

    line.bytes = room.lineBytes;
    call();
    expect(vi.getTimerCount()).toBe(1);
    line.ended = true;
    letOn(line);
    expect(vi.getTimerCount()).toBe(0);
    expect(line).toMatchObject({ answered: 1, late: 0 });
  });

  it("tells nothing on a line whose device was disconnected", () => {
    const { call, line } = lineWith(room.lineBytes);
    call();
    line.muted = true;
    vi.advanceTimersByTime(room.lineWaitMs);
    expect(line).toMatchObject({ answered: 0, late: 0, lessBytes: 0 });
  });

  it("never keeps the process open", () => {
    vi.useRealTimers();
    const before = clocks();
    const { call, line } = lineWith(room.lineBytes);
    call();
    expect(clocks()).toBe(before);
    expect(line.less).toHaveLength(1);
    line.ended = true;
    letOn(line);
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
