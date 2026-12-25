// What a line has still to send, kept here instead of in the socket's own buffer.
// Whoever writes is never held back by a page that takes nothing: the bytes wait
// in this queue, are counted (for the line and for the whole server), and a line
// whose bytes stopped leaving is ended. Bytes count as leaving when the system
// takes another piece for the socket, which on a slow connection it does in
// bursts some seconds apart: the time a line is given has to be longer than that.
import type { Writable } from "node:stream";

export interface Outbox {
  // Ends the socket once everything left.
  end: () => void;
  push: (bytes: Buffer) => void;
  unsent: () => number;
}

// One write at most this large, so even a slow page shows that it takes some.
const PIECE = 16 * 1024;
// The sockets of the lines that have bytes to send now.
const sending = new WeakSet<Writable>();

// Whether a line still has bytes to send on this socket. The socket itself can't
// say it: only one piece at a time is in it.
export const stillSending = (socket: Writable): boolean => sending.has(socket);

// How often a line with bytes to send is looked at again: the time it is given
// can get shorter while it waits.
const LOOK_MS = 5000;

export const outbox = (
  socket: Writable,
  // `count`: told each change in what is unsent, in bytes: more when something
  // is written, less when it left or the line closed. `stallMs`: how long the
  // line may have bytes to send with none leaving, asked each time it is looked at.
  {
    count,
    stallMs,
  }: { count?: (bytes: number) => void; stallMs?: () => number }
): Outbox => {
  const waiting: Buffer[] = [];
  let unsent = 0;
  let flying = false;
  let closed = false;
  let ending = false;
  let movedAt = 0;
  let watch: NodeJS.Timeout | undefined;

  const change = (bytes: number): void => {
    unsent += bytes;
    if (unsent > 0) {
      sending.add(socket);
    } else {
      sending.delete(socket);
    }
    if (bytes !== 0) {
      count?.(bytes);
    }
  };
  // Nothing left for as long as `stallMs` with bytes still to send: the page
  // stopped taking them, and they would only stay in memory.
  const check = (): void => {
    watch = undefined;
    if (closed || unsent === 0 || stallMs === undefined) {
      return;
    }
    const limit = stallMs();
    const quiet = Date.now() - movedAt;
    if (quiet >= limit) {
      socket.destroy();
      return;
    }
    watch = setTimeout(check, Math.min(limit - quiet, LOOK_MS));
    watch.unref();
  };
  const send = (): void => {
    if (flying || closed || socket.destroyed) {
      return;
    }
    const piece = waiting.shift();
    if (!piece) {
      if (ending && !socket.writableEnded) {
        socket.end();
      }
      return;
    }
    flying = true;
    socket.write(piece, () => {
      flying = false;
      if (closed) {
        return;
      }
      change(-piece.length);
      movedAt = Date.now();
      send();
    });
  };
  socket.on("close", () => {
    closed = true;
    clearTimeout(watch);
    waiting.length = 0;
    change(-unsent);
  });

  return {
    end: () => {
      ending = true;
      send();
    },
    push: (bytes) => {
      if (closed || ending || socket.destroyed) {
        return;
      }
      if (unsent === 0) {
        movedAt = Date.now();
      }
      for (let at = 0; at < bytes.length; at += PIECE) {
        waiting.push(bytes.subarray(at, at + PIECE));
      }
      change(bytes.length);
      if (stallMs !== undefined && watch === undefined) {
        watch = setTimeout(check, Math.min(stallMs(), LOOK_MS));
        watch.unref();
      }
      send();
    },
    unsent: () => unsent,
  };
};
