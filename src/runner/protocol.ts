// What the runner's link and its boxes say to each other over a box's socket
// (docs/adr/0016): one request a connection, a line of JSON, then the file's
// bytes when there is one. Only the link calls. A box can answer, never ask.
import { once } from "node:events";
import { Transform } from "node:stream";
import type { Readable } from "node:stream";

// Each kind has boxes of its own: code never runs where a browser keeps
// somebody's sign-ins. The link knows a box's kind by where its socket is
// mounted, never by what the box says.
export const BOX_KINDS = ["code"] as const;
export type BoxKind = (typeof BOX_KINDS)[number];

export const isBoxKind = (v: unknown): v is BoxKind =>
  BOX_KINDS.some((kind) => kind === v);

export const BOX_LIMITS = {
  command: 64_000,
  // Linux takes no longer argument than 128 KB.
  commandBytes: 120_000,
  // Bytes of a file going in or out.
  file: 32 * 1024 * 1024,
  // A line of JSON, with the most a command may say in it.
  line: 1_000_000,
  // How long an environment may last, whatever the link does.
  lifeMs: 30 * 60_000,
  // Characters of a command's output, of each of its two streams.
  output: 30_000,
  path: 1000,
  runMs: 10 * 60_000,
} as const;

export type BoxRequest =
  | { op: "close"; env: string }
  | { op: "get"; env: string; path: string; most: number }
  // network: what runs in it may be let out, one address at a time (way-out.ts).
  | { op: "open"; env: string; lifeMs: number; network?: true }
  // Answered once the code calls out, and from then on the two are one line.
  | { op: "out"; env: string }
  | { op: "put"; env: string; path: string; size: number }
  | {
      op: "run";
      env: string;
      command: string;
      output: number;
      timeoutMs: number;
    };

export type BoxRefusal =
  // Something else is running in it.
  | "busy"
  // Nothing more can be started in it.
  | "crowded"
  | "invalid"
  // No such file, or not one that can be read or written there.
  | "missing"
  // It has no room left for the file.
  | "no-room"
  // Not the environment it was opened for.
  | "not-open"
  | "taken"
  | "timeout"
  | "too-big";

const REFUSALS: ReadonlySet<unknown> = new Set<BoxRefusal>([
  "busy",
  "crowded",
  "invalid",
  "missing",
  "no-room",
  "not-open",
  "taken",
  "timeout",
  "too-big",
]);

export const isBoxRefusal = (v: unknown): v is BoxRefusal => REFUSALS.has(v);

export interface Ran {
  // Null when a signal ended it.
  code: number | null;
  // Whether something was left out of the middle of what it said.
  cut: boolean;
  stderr: string;
  stdout: string;
  timedOut: boolean;
}

export const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

// Where what runs in a box with a network finds its way out: this address of
// its own, and no other.
export const WAY_OUT = { host: "127.0.0.1", port: 3128 } as const;

const text = (v: unknown, most: number): v is string =>
  typeof v === "string" && v !== "" && v.length <= most && !v.includes("\0");

const whole = (v: unknown, least: number, most: number): v is number =>
  Number.isSafeInteger(v) && Number(v) >= least && Number(v) <= most;

const ENVIRONMENT = /^[\w-]{1,64}$/u;

// Undefined: not a request a box takes.
export function boxRequest(v: unknown): BoxRequest | undefined {
  if (!isRecord(v)) {
    return undefined;
  }
  const { command, env, lifeMs, most, network, op } = v;
  const { output, path, size, timeoutMs } = v;
  if (typeof env !== "string" || !ENVIRONMENT.test(env)) {
    return undefined;
  }
  if (op === "close" || op === "out") {
    return { env, op };
  }
  if (op === "open" && whole(lifeMs, 1, BOX_LIMITS.lifeMs)) {
    return { env, lifeMs, op, ...(network === true ? { network } : {}) };
  }
  if (
    op === "run" &&
    text(command, BOX_LIMITS.command) &&
    Buffer.byteLength(command) <= BOX_LIMITS.commandBytes &&
    whole(output, 1, BOX_LIMITS.output) &&
    whole(timeoutMs, 1, BOX_LIMITS.runMs)
  ) {
    return { command, env, op, output, timeoutMs };
  }
  if (!text(path, BOX_LIMITS.path)) {
    return undefined;
  }
  if (op === "put" && whole(size, 0, BOX_LIMITS.file)) {
    return { env, op, path, size };
  }
  return op === "get" && whole(most, 0, BOX_LIMITS.file)
    ? { env, most, op, path }
    : undefined;
}

// What the line that stands for what was left out may add to an output.
const CUT_LINE = 100;

// What a run that could say so much answered, from a box that is not trusted.
// Undefined: not an answer.
export function ranOf(v: unknown, output: number): Ran | undefined {
  if (!isRecord(v)) {
    return undefined;
  }
  const { code, cut, stderr, stdout, timedOut } = v;
  const most = output + CUT_LINE;
  return (code === null || whole(code, 0, 255)) &&
    typeof cut === "boolean" &&
    typeof timedOut === "boolean" &&
    typeof stderr === "string" &&
    typeof stdout === "string" &&
    stderr.length <= most &&
    stdout.length <= most
    ? { code, cut, stderr, stdout, timedOut }
    : undefined;
}

// For a connection whose other side may write a byte at a time. What waits to be
// read or sent is held as it came, and each piece has a cost of its own, so
// little may wait here. The rest waits where it came from.
export const LITTLE_WAITS = { highWaterMark: 256 } as const;

export const lineOf = (v: unknown): string => `${JSON.stringify(v)}\n`;

const NEWLINE = 10;
// Most lines are shorter.
const LINE_START = 1024;

// Something to read, or its end.
async function readable(stream: Readable): Promise<void> {
  if (stream.destroyed || stream.readableEnded) {
    throw new Error("The line ended before it was whole");
  }
  const seen = new AbortController();
  const { signal } = seen;
  try {
    await Promise.race(
      ["readable", "end", "close"].map(async (event) => {
        await once(stream, event, { signal });
      })
    );
  } finally {
    seen.abort();
  }
}

// The first line. What came after it goes back to the stream.
export async function firstLine(
  stream: Readable,
  most: number = BOX_LIMITS.line
): Promise<string> {
  // One, and longer when it has to be: a part has a cost of its own, however
  // short it is.
  let held = Buffer.allocUnsafeSlow(Math.min(most, LINE_START));
  let size = 0;
  for (;;) {
    const chunk: unknown = stream.read();
    if (Buffer.isBuffer(chunk)) {
      const at = chunk.indexOf(NEWLINE);
      const part = at === -1 ? chunk : chunk.subarray(0, at);
      const needed = size + part.length;
      if (needed > most) {
        throw new Error("The line is too long");
      }
      if (needed > held.length) {
        const longer = Buffer.allocUnsafeSlow(
          Math.min(most, Math.max(needed, held.length * 2))
        );
        held.copy(longer, 0, 0, size);
        held = longer;
      }
      size += part.copy(held, size);
      if (at !== -1) {
        if (at + 1 < chunk.length) {
          stream.unshift(chunk.subarray(at + 1));
        }
        return held.toString("utf-8", 0, size);
      }
    } else {
      // oxlint-disable-next-line no-await-in-loop -- one part after the other
      await readable(stream);
    }
  }
}

export async function readLine(stream: Readable): Promise<unknown> {
  const said: unknown = JSON.parse(await firstLine(stream));
  return said;
}

// Passes bytes on, up to a size it was told. More than that ends it.
export class Counted extends Transform {
  left: number;

  constructor(size: number) {
    super();
    this.left = size;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    done: (error?: Error | null, data?: Buffer) => void
  ): void {
    this.left -= chunk.length;
    if (this.left < 0) {
      done(new Error("More bytes than it said"));
    } else {
      done(null, chunk);
    }
  }
}
