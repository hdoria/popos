// The link's side of a box (docs/adr/0016): it opens an environment in one,
// runs commands there and moves files in and out. Whatever a box answers may
// have been written by the code it ran, so it is checked and bounded here too.
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readdirSync,
} from "node:fs";
import { connect } from "node:net";
import type { Socket } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { BoxError } from "./box-error.ts";
import {
  BOX_KINDS,
  BOX_LIMITS,
  Counted,
  isBoxRefusal,
  isRecord,
  lineOf,
  LITTLE_WAITS,
  ranOf,
  readLine,
} from "./protocol.ts";
import type { BoxKind, BoxRequest, Ran } from "./protocol.ts";

// What a call may take past the time the box itself gives it.
const GRACE_MS = 10_000;
const SHORT_MS = 10_000;
const FILE_MS = 60_000;

// Only names a file, without opening it. Node has no name for it.
const O_PATH = 0x20_00_00;

// The box writes in the folder its socket is in, so what is there may be a way
// to another box's. This dials the very socket that was looked at.
function dial(socket: string): Socket {
  let at: number | undefined;
  try {
    // Two flags, each a bit of its own.
    at = openSync(socket, O_PATH + constants.O_NOFOLLOW);
  } catch {
    throw new BoxError("away");
  }
  const here = at;
  if (!fstatSync(here).isSocket()) {
    closeSync(here);
    throw new BoxError("broken");
  }
  const link = connect({
    ...LITTLE_WAITS,
    allowHalfOpen: true,
    path: `/proc/self/fd/${here}`,
  });
  link.once("close", () => {
    closeSync(here);
  });
  return link;
}

export class Box {
  readonly kind: BoxKind;
  readonly name: string;
  private readonly socket: string;
  // The connection an environment lasts as long as.
  private lease: { env: string; link: Socket } | undefined;

  constructor(kind: BoxKind, name: string, socket: string) {
    this.kind = kind;
    this.name = name;
    this.socket = socket;
  }

  // Whether the box is closed is not known here: openClosed (closed.ts) is how
  // an environment is opened for an agent.
  async open(env: string, lifeMs: number, network = false): Promise<void> {
    const request = { env, lifeMs, op: "open" } as const;
    await this.call(network ? { ...request, network } : request, SHORT_MS, {
      keep: env,
    });
  }

  // A line to what the code sends out, once it does. Whoever gets it ends it.
  async out(env: string, signal: AbortSignal): Promise<Socket> {
    let line: Socket | undefined;
    await this.call({ env, op: "out" }, BOX_LIMITS.lifeMs, {
      hand: (link) => {
        line = link;
      },
      signal,
    });
    if (line === undefined) {
      throw new BoxError("broken");
    }
    return line;
  }

  // Ends with everything the command started, also when `signal` stops it.
  async run(
    env: string,
    o: {
      command: string;
      output?: number;
      signal?: AbortSignal;
      timeoutMs: number;
    }
  ): Promise<Ran> {
    const { command, output = BOX_LIMITS.output, signal, timeoutMs } = o;
    const said = await this.call(
      { command, env, op: "run", output, timeoutMs },
      timeoutMs + GRACE_MS,
      { signal }
    );
    const ran = ranOf(said.ran, output);
    if (ran === undefined) {
      throw new BoxError("broken");
    }
    return ran;
  }

  async put(env: string, to: string, data: Uint8Array): Promise<void> {
    if (data.length > BOX_LIMITS.file) {
      throw new BoxError("too-big");
    }
    await this.call(
      { env, op: "put", path: to, size: data.length },
      FILE_MS + GRACE_MS,
      { data }
    );
  }

  async get(
    env: string,
    from: string,
    most: number = BOX_LIMITS.file
  ): Promise<Buffer<ArrayBuffer>> {
    let file: Buffer<ArrayBuffer> | undefined;
    await this.call({ env, most, op: "get", path: from }, FILE_MS + GRACE_MS, {
      rest: async (said, link) => {
        const { size } = said;
        if (typeof size !== "number" || !(size >= 0 && size <= most)) {
          throw new BoxError("broken");
        }
        const counted = new Counted(size);
        // Held once: the link has little memory and more than one box.
        const whole = Buffer.alloc(size);
        let at = 0;
        counted.on("data", (part: Buffer) => {
          at += part.copy(whole, at);
        });
        await pipeline(link, counted);
        file = counted.left === 0 ? whole : undefined;
      },
    });
    if (file === undefined) {
      throw new BoxError("broken");
    }
    return file;
  }

  // The box exits, and comes back empty.
  async close(env: string): Promise<void> {
    try {
      await this.call({ env, op: "close" }, SHORT_MS);
    } finally {
      // Ends it even when the box didn't answer, but never another one's.
      if (this.lease?.env === env) {
        this.lease.link.destroy();
      }
    }
  }

  private async call(
    request: BoxRequest,
    ms: number,
    o: {
      data?: Uint8Array;
      // Takes the connection, which this doesn't end then.
      hand?: (link: Socket) => void;
      keep?: string;
      rest?: (said: Record<string, unknown>, link: Socket) => Promise<void>;
      signal?: AbortSignal;
    } = {}
  ): Promise<Record<string, unknown>> {
    // One that already stopped would never say so again, and nothing would
    // end the call.
    o.signal?.throwIfAborted();
    const link = dial(this.socket);
    const stop = (): void => {
      link.destroy();
    };
    // A signal of its own (AbortSignal.timeout) would be kept until its time,
    // however soon the call is over, and a call may have half an hour.
    let late = false;
    const timer = setTimeout(() => {
      late = true;
      stop();
    }, ms);
    o.signal?.addEventListener("abort", stop, { once: true });
    let there = false;
    let handed = false;
    link.once("connect", () => {
      there = true;
    });
    // Told by the reading below, which ends with it.
    link.on("error", stop);
    try {
      link.write(lineOf(request));
      if (o.data !== undefined) {
        Readable.from([o.data]).pipe(link);
      }
      const said = await readLine(link);
      if (!isRecord(said)) {
        throw new BoxError("broken");
      }
      if (said.ok !== true) {
        throw new BoxError(isBoxRefusal(said.error) ? said.error : "broken");
      }
      await o.rest?.(said, link);
      if (o.keep !== undefined) {
        this.lease = { env: o.keep, link: link.resume() };
        // The box ended first. Its half of the connection is not enough to
        // close this one.
        link.once("end", stop);
      }
      if (o.hand !== undefined) {
        handed = true;
        o.hand(link);
      }
      return said;
    } catch (error) {
      o.signal?.throwIfAborted();
      if (late) {
        throw new BoxError("timeout");
      }
      if (error instanceof BoxError) {
        throw error;
      }
      throw new BoxError(there ? "broken" : "away");
    } finally {
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", stop);
      if (!handed && this.lease?.link !== link) {
        link.destroy();
      }
    }
  }
}

// What the rest of the link uses of a box.
export type AnyBox = Pick<
  Box,
  "close" | "get" | "kind" | "name" | "open" | "out" | "put" | "run"
>;

// The boxes mounted under `root`, each at <kind>/<name>/box.sock.
export function boxesAt(root: string): Box[] {
  return BOX_KINDS.flatMap((kind) => {
    const folder = path.join(root, kind);
    let names: string[] = [];
    try {
      names = readdirSync(folder).toSorted();
    } catch {
      return [];
    }
    return names.map(
      (name) => new Box(kind, name, path.join(folder, name, "box.sock"))
    );
  });
}
