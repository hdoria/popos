// What a line has still to send (src/server/outbox.ts): counted, never in the
// writer's way, and ended when nothing of it leaves. The socket here takes a
// piece only when the test says so, so nothing depends on how much a system's
// own buffers hold.
import { Writable } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { outbox } from "../src/server/outbox";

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
