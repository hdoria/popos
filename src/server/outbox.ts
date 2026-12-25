// What a line has still to send, kept here instead of in the socket's own buffer.
// Whoever writes is never held back by a page that takes nothing: the bytes wait
// in this queue, are counted (for the line and for the whole server), and a line
// whose bytes stopped leaving is ended. Bytes count as leaving when the system
// takes another piece for the socket, which on a slow connection it does in
// bursts some seconds apart: the time a line is given has to be longer than that.
import type { Writable } from "node:stream";
import { promisify } from "node:util";
import { constants, createInflateRaw, deflateRaw } from "node:zlib";
import type { InflateRaw } from "node:zlib";

export interface Outbox {
  // Ends the socket once everything left.
  end: () => void;
  // A large answer: kept compressed while it waits, and inflated a piece at a
  // time as the socket takes it, so it never stands whole in memory behind a
  // slow line. What the socket gets is the same bytes. `ready`: told once the
  // compressed copy is made, or the line closed first.
  pack: (bytes: Buffer, ready?: () => void) => void;
  push: (bytes: Buffer) => void;
  unsent: () => number;
}

// A large answer in line. `held`: its compressed copy, once made: until then
// what came after it waits behind it. `open`: what inflates it while it is sent.
interface Packed {
  asked?: boolean;
  held?: Buffer;
  open?: InflateRaw;
}

const deflate = promisify(deflateRaw);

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
  const waiting: (Buffer | Packed)[] = [];
  // Who waits to hear that a compressed copy is made.
  const packing = new Set<() => void>();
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
  const added = (bytes: number): void => {
    if (unsent === 0) {
      movedAt = Date.now();
    }
    change(bytes);
    if (stallMs !== undefined && watch === undefined) {
      watch = setTimeout(check, Math.min(stallMs(), LOOK_MS));
      watch.unref();
    }
  };
  // `counted`: how many unsent bytes this piece was counted as.
  const write = (piece: Buffer, counted: number, then: () => void): void => {
    flying = true;
    socket.write(piece, () => {
      flying = false;
      if (closed) {
        return;
      }
      change(-counted);
      movedAt = Date.now();
      then();
    });
  };
  const send = (): void => {
    if (flying || closed || socket.destroyed) {
      return;
    }
    const [next] = waiting;
    if (next === undefined) {
      if (ending && !socket.writableEnded) {
        socket.end();
      }
      return;
    }
    if (Buffer.isBuffer(next)) {
      waiting.shift();
      write(next, next.length, send);
      return;
    }
    const { held } = next;
    if (held === undefined) {
      return;
    }
    // Inflated only as far as the socket takes it: `read` gives one piece, and
    // the rest stays compressed until that piece left.
    const open = next.open ?? createInflateRaw();
    if (next.open === undefined) {
      next.open = open;
      open.on("error", () => {
        socket.destroy();
      });
      open.on("end", send);
      open.end(held);
    }
    // oxlint-disable-next-line no-unsafe-type-assertion -- a stream of bytes with no encoding set gives buffers
    const piece = open.read() as Buffer | null;
    if (piece !== null) {
      write(piece, 0, send);
      return;
    }
    if (open.readableEnded) {
      // Its last piece left: only now is the compressed copy let go.
      waiting.shift();
      change(-held.length);
      send();
      return;
    }
    if (next.asked !== true) {
      next.asked = true;
      open.once("readable", () => {
        next.asked = false;
        send();
      });
    }
  };
  socket.on("close", () => {
    closed = true;
    clearTimeout(watch);
    for (const part of waiting) {
      if (!Buffer.isBuffer(part)) {
        part.open?.destroy();
      }
    }
    waiting.length = 0;
    change(-unsent);
    for (const told of packing) {
      told();
    }
  });

  return {
    end: () => {
      ending = true;
      send();
    },
    pack: (bytes, ready) => {
      if (closed || ending || socket.destroyed) {
        ready?.();
        return;
      }
      const packed: Packed = {};
      waiting.push(packed);
      const told = (): void => {
        if (packing.delete(told)) {
          ready?.();
        }
      };
      packing.add(told);
      // The fastest level: it is kept in memory for a while, not sent.
      const keep = async (): Promise<void> => {
        const held = await deflate(bytes, { level: constants.Z_BEST_SPEED });
        if (closed) {
          return;
        }
        packed.held = held;
        added(held.length);
        told();
        send();
      };
      keep().catch(() => {
        socket.destroy();
      });
    },
    push: (bytes) => {
      if (closed || ending || socket.destroyed) {
        return;
      }
      for (let at = 0; at < bytes.length; at += PIECE) {
        waiting.push(bytes.subarray(at, at + PIECE));
      }
      added(bytes.length);
      send();
    },
    unsent: () => unsent,
  };
};
