// The line to a Chrome started with --remote-debugging-pipe: commands and their
// answers, and what Chrome tells by itself. No port is opened, so nothing else
// can drive this Chrome. What passes here is never logged: a password a person
// types is among it.
import type { Readable, Writable } from "node:stream";

import { deferred } from "./deferred.ts";
import { RefusalError } from "./refusal.ts";
import { record, text } from "./values.ts";

const ANSWER_MS = 30_000;

type Said = Record<string, unknown>;
type Listener = (params: Said, session: string) => void;

interface Waiting {
  fail: (error: RefusalError) => void;
  settle: (result: Said) => void;
  timer: NodeJS.Timeout;
}

export class Devtools {
  readonly closed: Promise<void>;
  readonly #toChrome: Writable;
  readonly #listeners = new Map<string, Listener>();
  readonly #waiting = new Map<number, Waiting>();
  #count = 0;
  #ended = false;
  #rest = "";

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

  on(method: string, listener: Listener): void {
    this.#listeners.set(method, listener);
  }

  async call(
    method: string,
    params: Said = {},
    session = "",
    withinMs = ANSWER_MS
  ): Promise<Said> {
    if (this.#ended) {
      throw new RefusalError("closed");
    }
    this.#count += 1;
    const id = this.#count;
    const { promise, reject, resolve } = deferred<Said>();
    const timer = setTimeout(() => {
      this.#waiting.delete(id);
      reject(new RefusalError("closed"));
    }, withinMs);
    this.#waiting.set(id, { fail: reject, settle: resolve, timer });
    const line = { id, method, params, ...(session && { sessionId: session }) };
    this.#toChrome.write(`${JSON.stringify(line)}\0`);
    return await promise;
  }

  #end(): void {
    this.#ended = true;
    for (const { fail, timer } of this.#waiting.values()) {
      clearTimeout(timer);
      fail(new RefusalError("closed"));
    }
    this.#waiting.clear();
  }

  #read(chunk: string, end: () => void): void {
    const parts = (this.#rest + chunk).split("\0");
    this.#rest = parts.pop() ?? "";
    for (const part of parts) {
      let said: unknown;
      try {
        said = JSON.parse(part);
      } catch {
        end();
        return;
      }
      this.#heard(record(said));
    }
  }

  #heard(said: Said): void {
    if (typeof said.id !== "number") {
      const listener = this.#listeners.get(text(said.method));
      listener?.(record(said.params), text(said.sessionId));
      return;
    }
    const waiting = this.#waiting.get(said.id);
    this.#waiting.delete(said.id);
    clearTimeout(waiting?.timer);
    if (said.error === undefined) {
      waiting?.settle(record(said.result));
    } else {
      waiting?.fail(new RefusalError("failed"));
    }
  }
}
