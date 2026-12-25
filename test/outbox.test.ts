// What a line has still to send (src/server/outbox.ts): counted, never in the
// writer's way, and ended when nothing of it leaves. The socket here takes a
// piece only when the test says so, so nothing depends on how much a system's
// own buffers hold.
import { Writable } from "node:stream";
import type { InflateRaw } from "node:zlib";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { outbox } from "../src/server/outbox";

// Every inflater the outbox opens, as the outbox has it.
const { inflaters } = vi.hoisted(() => ({ inflaters: [] as InflateRaw[] }));
vi.mock(import("node:zlib"), async (original) => {
  const zlib = await original();
  return {
    ...zlib,
    createInflateRaw: (...given: Parameters<typeof zlib.createInflateRaw>) => {
      const made = zlib.createInflateRaw(...given);
      inflaters.push(made);
      return made;
    },
  };
});

const KB = 1024;
const STALL = 10_000;

// A socket that holds each piece until `take` lets it through.
const socketThatWaits = () => {
  const held: (() => void)[] = [];
  const got: Buffer[] = [];
  const socket = new Writable({
    write: (chunk: Buffer, _encoding, done) => {
      got.push(chunk);
      held.push(done);
    },
  });
  // Destroyed without a listener, an error would stop the test's process.
  socket.on("error", () => {});
  const take = async (pieces = 1): Promise<void> => {
    for (let i = 0; i < pieces; i += 1) {
      held.shift()?.();
      // The next piece is written from the callback of the one before.
      // oxlint-disable-next-line no-await-in-loop -- one piece after another, as a socket takes them
      await Promise.resolve();
    }
  };
  return { got, socket, take };
};

describe(outbox, () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("takes everything at once from the writer and sends it in order, a piece at a time", async () => {
    const { got, socket, take } = socketThatWaits();
    const out = outbox(socket, {});
    const first = Buffer.alloc(40 * KB, "a");
    const second = Buffer.from("after");
    for (const bytes of [first, second]) {
      out.push(bytes);
    }
    expect(out.unsent()).toBe(first.length + second.length);
    expect(got).toHaveLength(1);

    await take(4);
    expect(out.unsent()).toBe(0);
    expect(Buffer.concat(got).toString()).toBe(
      Buffer.concat([first, second]).toString()
    );
  });

  it("tells each change in what a line has still to send, down to nothing when it closes", async () => {
    const changes: number[] = [];
    let unsent = 0;
    const count = (bytes: number): void => {
      changes.push(bytes);
      unsent += bytes;
    };
    const one = socketThatWaits();
    const other = socketThatWaits();
    outbox(one.socket, { count }).push(Buffer.alloc(32 * KB));
    outbox(other.socket, { count }).push(Buffer.alloc(16 * KB));
    expect(unsent).toBe(48 * KB);

    await one.take();
    expect(changes).toStrictEqual([32 * KB, 16 * KB, -16 * KB]);

    // A line that closes takes what it still had out of the count.
    other.socket.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(unsent).toBe(16 * KB);
  });

  it("ends a line that has bytes to send and none leaving", async () => {
    let unsent = 0;
    const { socket } = socketThatWaits();
    outbox(socket, {
      count: (bytes) => {
        unsent += bytes;
      },
      stallMs: () => STALL,
    }).push(Buffer.alloc(64 * KB));
    await vi.advanceTimersByTimeAsync(STALL - 1);
    expect(socket.destroyed).toBeFalsy();

    await vi.advanceTimersByTimeAsync(1);
    expect(socket.destroyed).toBeTruthy();
    expect(unsent).toBe(0);
  });

  it("keeps a slow line for as long as some of its bytes leave", async () => {
    const { socket, take } = socketThatWaits();
    const out = outbox(socket, { stallMs: () => STALL });
    out.push(Buffer.alloc(160 * KB));
    // Ten pieces, each just inside the limit: ten times longer than a line with none leaving may last.
    for (let piece = 0; piece < 10; piece += 1) {
      // oxlint-disable-next-line no-await-in-loop -- time passes between one piece and the next
      await vi.advanceTimersByTimeAsync(STALL - 100);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await take();
      expect(socket.destroyed).toBeFalsy();
    }
    expect(out.unsent()).toBe(0);
  });

  it("ends a line sooner once the time it is given gets shorter", async () => {
    let limit = STALL * 10;
    const { socket } = socketThatWaits();
    outbox(socket, { stallMs: () => limit }).push(Buffer.alloc(64 * KB));
    await vi.advanceTimersByTimeAsync(STALL);
    expect(socket.destroyed).toBeFalsy();

    // Quiet for longer than the new limit already: gone the next time it is looked at.
    limit = STALL / 2;
    await vi.advanceTimersByTimeAsync(5000);
    expect(socket.destroyed).toBeTruthy();
  });

  it("leaves a line alone that has nothing to send, however long it is quiet", async () => {
    const { socket, take } = socketThatWaits();
    const out = outbox(socket, { stallMs: () => STALL });
    out.push(Buffer.from("event: ping\ndata: \n\n"));
    await take();
    await vi.advanceTimersByTimeAsync(STALL * 10);
    expect(socket.destroyed).toBeFalsy();

    // Quiet for long, then something new: its time starts when it is written.
    out.push(Buffer.alloc(8 * KB));
    await vi.advanceTimersByTimeAsync(STALL - 1);
    expect(socket.destroyed).toBeFalsy();
  });

  it("ends the socket only once everything left", async () => {
    const { socket, take } = socketThatWaits();
    const out = outbox(socket, {});
    out.push(Buffer.alloc(20 * KB));
    out.end();
    expect(socket.writableEnded).toBeFalsy();

    await take(2);
    expect(socket.writableEnded).toBeTruthy();
  });
});

// A large answer is compressed by the system's own threads, which no fake
// clock moves: these wait for it for real.
// Lets the socket take pieces, one after another, until something is so.
const takeUntil = async (
  take: () => Promise<void>,
  done: () => boolean
): Promise<void> => {
  for (let i = 0; i < 10_000 && !done(); i += 1) {
    // oxlint-disable-next-line no-await-in-loop -- one piece after another, as a socket takes them
    await take();
    // The next piece is inflated by the system's threads: let it arrive.
    // oxlint-disable-next-line no-await-in-loop -- as above
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
};

describe("a large answer in the outbox", () => {
  // Text that compresses to a small part of itself, as an opening does.
  const large = Buffer.from(
    Array.from({ length: 40_000 }, (_, i) => `{"n":${i},"text":"said"}`).join(
      ","
    )
  );

  it("keeps it compressed while it waits, hands the socket one piece at a time, and counts it until its last piece left", async () => {
    const { got, socket, take } = socketThatWaits();
    const changes: number[] = [];
    const out = outbox(socket, {
      count: (bytes) => {
        changes.push(bytes);
      },
    });
    let ready = 0;
    out.pack(large, () => {
      ready += 1;
    });
    await expect.poll(() => ready).toBe(1);
    const held = out.unsent();
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThan(large.length / 4);
    expect(changes).toStrictEqual([held]);
    // One piece is with the socket, and the rest is still compressed.
    await expect.poll(() => got.length).toBe(1);
    expect(got[0]?.length).toBeLessThanOrEqual(64 * KB);

    // The socket takes it all but the last piece: still counted whole.
    await takeUntil(take, () => Buffer.concat(got).length === large.length);
    expect(out.unsent()).toBe(held);
    await take();
    await expect.poll(() => out.unsent()).toBe(0);
    expect(changes).toStrictEqual([held, -held]);
    expect(Buffer.concat(got).toString()).toBe(large.toString());
    expect(ready).toBe(1);
  });

  it("keeps a slow line for as long as some of its pieces leave", async () => {
    // Only the clock: the system's threads still answer for real.
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      const { got, socket, take } = socketThatWaits();
      const out = outbox(socket, { stallMs: () => STALL });
      out.pack(large);
      // Ten pieces, each just inside the limit. The count does not change
      // before the last piece left, so only the pieces show that it moves.
      for (let piece = 1; piece <= 10; piece += 1) {
        // oxlint-disable-next-line no-await-in-loop -- one piece after another, as a socket takes them
        await expect.poll(() => got.length).toBe(piece);
        vi.advanceTimersByTime(STALL - 100);
        expect(socket.destroyed).toBeFalsy();
        // oxlint-disable-next-line no-await-in-loop -- as above
        await take();
      }
      expect(out.unsent()).toBeGreaterThan(0);

      // Then none leaves: it ends like any other line.
      vi.advanceTimersByTime(STALL);
      expect(socket.destroyed).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps what was written before and after it in order", async () => {
    const { got, socket, take } = socketThatWaits();
    const out = outbox(socket, {});
    out.push(Buffer.from("before "));
    out.pack(large);
    out.push(Buffer.from(" after"));
    await takeUntil(take, () => out.unsent() === 0);
    expect(Buffer.concat(got).toString()).toBe(
      `before ${large.toString()} after`
    );
  });

  it("lets go of everything when the line closes, and tells whoever waited once", async () => {
    const { socket } = socketThatWaits();
    let unsent = 0;
    let ready = 0;
    const out = outbox(socket, {
      count: (bytes) => {
        unsent += bytes;
      },
    });
    const told = (): void => {
      ready += 1;
    };
    // One is being sent, and one has no compressed copy yet.
    out.pack(large, told);
    await expect.poll(() => ready).toBe(1);
    out.pack(large, told);
    socket.destroy();
    await expect.poll(() => ready).toBe(2);
    expect(unsent).toBe(0);
    expect(out.unsent()).toBe(0);

    // The compressed copy that comes too late changes nothing.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 200);
    });
    expect(ready).toBe(2);
    expect(unsent).toBe(0);
  });

  // The inflater of an answer whose first piece is with the socket.
  const inflating = async (out: ReturnType<typeof outbox>) => {
    const before = inflaters.length;
    out.pack(large);
    await expect.poll(() => inflaters.length).toBe(before + 1);
    const open = inflaters.at(-1);
    if (open === undefined) {
      throw new Error("no inflater");
    }
    return open;
  };

  it("lets go of what was inflating an answer when the line closes", async () => {
    const { socket } = socketThatWaits();
    const open = await inflating(outbox(socket, {}));
    expect(open.destroyed).toBeFalsy();

    socket.destroy();
    await expect.poll(() => open.destroyed).toBeTruthy();
  });

  it("ends the line when an answer cannot be inflated", async () => {
    const { socket } = socketThatWaits();
    const out = outbox(socket, {});
    const open = await inflating(out);
    expect(socket.destroyed).toBeFalsy();

    open.destroy(new Error("not what was compressed"));
    await expect.poll(() => socket.destroyed).toBeTruthy();
    expect(out.unsent()).toBe(0);
  });
});
