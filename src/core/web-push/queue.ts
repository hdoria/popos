// The messages on their way to the push services: a few at a time, each tried
// a few times, and only the latest of those that would take each other's place
// on the device. They wait in memory: a server that stops loses them, and the
// person finds what they were about on opening the app.
import type { Sent } from "./send";

const AT_ONCE = 8;
const MOST_TRIES = 3;
const WAIT_MS = [5000, 30_000];
// Past this, the ones waiting longest are let go.
const MOST_WAITING = 10_000;

// Tries to send it; undefined when there is no longer anyone to tell.
export type Attempt = (signal: AbortSignal) => Promise<Sent | undefined>;

interface Waiting {
  attempt: Attempt;
  due: number;
  tries: number;
}

interface Options {
  // A message was given up: the service's answer, never where it was going.
  gaveUp?: (code: number | undefined) => void;
  now?: () => number;
}

export class PushQueue {
  readonly #gaveUp: Options["gaveUp"];
  readonly #now: () => number;
  readonly #stopping = new AbortController();
  readonly #waiting = new Map<string, Waiting>();
  readonly #sending = new Map<string, Promise<void>>();
  #timer?: NodeJS.Timeout;

  constructor({ gaveUp, now = Date.now }: Options = {}) {
    this.#gaveUp = gaveUp;
    this.#now = now;
  }

  // One with the same key still waiting is replaced.
  add(key: string, attempt: Attempt): void {
    if (this.#stopping.signal.aborted) {
      return;
    }
    this.#waiting.delete(key);
    this.#waiting.set(key, { attempt, due: this.#now(), tries: 0 });
    const [oldest] = this.#waiting.keys();
    if (this.#waiting.size > MOST_WAITING && oldest !== undefined) {
      this.#waiting.delete(oldest);
    }
    this.#next();
  }

  // What was due has left; what waits to be tried again still waits.
  async idle(): Promise<void> {
    while (this.#sending.size > 0) {
      // oxlint-disable-next-line no-await-in-loop -- the end of one starts the next
      await Promise.all(this.#sending.values());
    }
  }

  // Nothing more leaves, and what was on its way is cut short.
  async stop(): Promise<void> {
    this.#stopping.abort();
    clearTimeout(this.#timer);
    this.#waiting.clear();
    await Promise.all(this.#sending.values());
  }

  #next(): void {
    clearTimeout(this.#timer);
    const now = this.#now();
    let soonest = Infinity;
    for (const [key, one] of this.#waiting) {
      if (this.#sending.size >= AT_ONCE) {
        return;
      }
      if (this.#sending.has(key)) {
        // Its turn comes when the one before it ends.
      } else if (one.due <= now) {
        this.#waiting.delete(key);
        this.#sending.set(key, this.#send(key, one));
      } else {
        soonest = Math.min(soonest, one.due);
      }
    }
    if (soonest !== Infinity) {
      this.#timer = setTimeout(() => {
        this.#next();
      }, soonest - now);
      this.#timer.unref();
    }
  }

  async #send(key: string, one: Waiting): Promise<void> {
    let sent: Sent | undefined;
    try {
      sent = await one.attempt(this.#stopping.signal);
    } catch {
      sent = { status: "later" };
    }
    this.#sending.delete(key);
    if (this.#stopping.signal.aborted) {
      return;
    }
    if (sent?.status === "later" && one.tries + 1 < MOST_TRIES) {
      // A newer one took its place meanwhile: that one goes.
      if (!this.#waiting.has(key)) {
        const wait = sent.after ?? WAIT_MS[one.tries] ?? 0;
        this.#waiting.set(key, {
          attempt: one.attempt,
          due: this.#now() + wait,
          tries: one.tries + 1,
        });
      }
    } else if (sent?.status === "later" || sent?.status === "refused") {
      this.#gaveUp?.(sent.code);
    }
    this.#next();
  }
}
