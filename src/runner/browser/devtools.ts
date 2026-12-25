// The line to a Chrome started with --remote-debugging-pipe: commands and their
// answers, and what Chrome tells by itself. No port is opened, so nothing else
// can drive this Chrome. What passes here is never logged: a password a person
// types is among it.
import type { Readable, Writable } from "node:stream";

import { deferred } from "./deferred.ts";
import { RefusalError } from "./refusal.ts";
import { record, text } from "./values.ts";

const ANSWER_MS = 30_000;
// A line longer than this is let go unread. A page can send a body of any size,
// and Chrome tells all of it: that request then stays where it is.
const LONGEST_LINE = 32 * 1024 * 1024;

type Said = Record<string, unknown>;
type Listener = (params: Said, session: string) => void;

interface Asking {
  session?: string;
  // Once it is over, what waits for an answer is refused, and so is the rest.
  over?: AbortSignal;
  withinMs?: number;
}

interface Waiting {
  fail: (error: RefusalError) => void;
  settle: (result: Said) => void;
}

export class Devtools {
  // Settles when this line ends: with Chrome, or because it said something that
  // can't be read. Chrome may still be running then.
  readonly closed: Promise<void>;
  readonly #toChrome: Writable;
  readonly #listeners = new Map<string, Listener>();
  readonly #waiting = new Map<number, Waiting>();
  #count = 0;
  #ended = false;
  // The line still arriving, in pieces, and how long it is so far.
  #pieces: string[] = [];
  #size = 0;

  constructor(toChrome: Writable, fromChrome: Readable) {
    this.#toChrome = toChrome;
    const { promise, resolve } = deferred<undefined>();
    this.closed = promise;
    const end = (): void => {
      this.#end();
      resolve(undefined);
    };
    fromChrome.setEncoding("utf-8");
    fromChrome.on("data", (chunk: string) => {
      this.#read(chunk, end);
    });
    fromChrome.on("close", end);
    fromChrome.on("end", end);
    fromChrome.on("error", end);
    toChrome.on("error", end);
  }

  get ended(): boolean {
    return this.#ended;
  }

  on(method: string, listener: Listener): void {
    this.#listeners.set(method, listener);
  }

  async call(
    method: string,
    params: Said = {},
    { over, session = "", withinMs = ANSWER_MS }: Asking = {}
  ): Promise<Said> {
    if (this.#ended) {
      throw new RefusalError("closed");
    }
    if (over?.aborted === true) {
      throw new RefusalError("turn");
    }
    this.#count += 1;
    const id = this.#count;
    const { promise, reject, resolve } = deferred<Said>();
    const timer = setTimeout(() => {
      reject(new RefusalError("stuck"));
    }, withinMs);
    const stop = (): void => {
      reject(new RefusalError("turn"));
    };
    over?.addEventListener("abort", stop);
    this.#waiting.set(id, { fail: reject, settle: resolve });
    const line = { id, method, params, ...(session && { sessionId: session }) };
    this.#toChrome.write(`${JSON.stringify(line)}\0`);
    try {
      return await promise;
    } finally {
      clearTimeout(timer);
      over?.removeEventListener("abort", stop);
      this.#waiting.delete(id);
    }
  }

  #end(): void {
    this.#ended = true;
    for (const { fail } of this.#waiting.values()) {
      fail(new RefusalError("closed"));
    }
  }

  #read(chunk: string, end: () => void): void {
    const [first = "", ...others] = chunk.split("\0");
    this.#keep(first);
    for (const next of others) {
      const line = this.#pieces.join("");
      const whole = this.#size <= LONGEST_LINE;
      this.#pieces = [];
      this.#size = 0;
      this.#keep(next);
      if (whole && !this.#understood(line)) {
        end();
        return;
      }
    }
  }

  #keep(piece: string): void {
    this.#size += piece.length;
    if (this.#size > LONGEST_LINE) {
      this.#pieces = [];
    } else {
      this.#pieces.push(piece);
    }
  }

  #understood(line: string): boolean {
    let said: unknown;
    try {
      said = JSON.parse(line);
    } catch {
      return false;
    }
    this.#heard(record(said));
    return true;
  }

  #heard(said: Said): void {
    if (typeof said.id !== "number") {
      const listener = this.#listeners.get(text(said.method));
      listener?.(record(said.params), text(said.sessionId));
      return;
    }
    const waiting = this.#waiting.get(said.id);
    if (said.error === undefined) {
      waiting?.settle(record(said.result));
    } else {
      waiting?.fail(new RefusalError("failed"));
    }
  }
}
