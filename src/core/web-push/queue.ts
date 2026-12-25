// The messages on their way to the push services: a few at a time, each tried
// a few times, and only the latest of those that would take each other's place
// on the device. They wait in memory: a server that stops loses them, and the
// person finds what they were about on opening the app.
import type { Sent } from "./send";

const AT_ONCE = 8;
// Of those, how many to one service: one that doesn't answer leaves room for
// the others.
const AT_ONCE_EACH = 3;
const MOST_TRIES = 3;
const WAIT_MS = [5000, 30_000];
// Past this, the ones waiting longest are let go.
const MOST_WAITING = 10_000;

// Tries to send it; undefined when there is no longer anyone to tell.
export type Attempt = (signal: AbortSignal) => Promise<Sent | undefined>;

// Where a message goes.
export interface Place {
  // Of those with the same one, only the latest is sent.
  key: string;
  // Who takes it to the device.
  service: string;
}

interface Waiting {
  attempt: Attempt;
  due: number;
  // Until when its service asked not to be written to about that key: whatever
  // takes this one's place waits for it too.
  held: number;
  service: string;
  tries: number;
}

// What waits where nothing is left to send, for the rest of the wait asked.
const NOTHING = async (): Promise<undefined> => {
  await Promise.resolve();
  return undefined;
};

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
  // How many are on their way to each service.
  readonly #busy = new Map<string, number>();
  #timer?: NodeJS.Timeout;

  constructor({ gaveUp, now = Date.now }: Options = {}) {
    this.#gaveUp = gaveUp;
    this.#now = now;
  }

  // One with the same key still waiting is replaced.
  add({ key, service }: Place, attempt: Attempt): void {
    if (this.#stopping.signal.aborted) {
      return;
    }
    const held = this.#waiting.get(key)?.held ?? 0;
    const due = Math.max(this.#now(), held);
    this.#waiting.delete(key);
    this.#waiting.set(key, { attempt, due, held, service, tries: 0 });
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
      const busy = this.#busy.get(one.service) ?? 0;
      if (this.#sending.has(key) || busy >= AT_ONCE_EACH) {
        // Its turn comes when one before it ends.
      } else if (one.due <= now) {
        this.#waiting.delete(key);
        this.#busy.set(one.service, busy + 1);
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
    this.#busy.set(one.service, (this.#busy.get(one.service) ?? 1) - 1);
    if (this.#stopping.signal.aborted) {
      return;
    }
    if (sent?.status === "later") {
      this.#later(key, one, sent);
    } else if (sent?.status === "refused") {
      this.#gaveUp?.(sent.code);
    }
    this.#next();
  }

  #later(
    key: string,
    one: Waiting,
    { after, code }: Extract<Sent, { status: "later" }>
  ): void {
    const now = this.#now();
    const held = after === undefined ? 0 : now + after;
    const tries = one.tries + 1;
    const newer = this.#waiting.get(key);
    if (tries >= MOST_TRIES) {
      this.#gaveUp?.(code);
    }
    if (newer !== undefined) {
      // It took this one's place meanwhile, and goes instead.
      newer.held = held;
      newer.due = Math.max(newer.due, held);
    } else if (tries < MOST_TRIES) {
      const due = after === undefined ? now + (WAIT_MS[one.tries] ?? 0) : held;
      this.#waiting.set(key, { ...one, due, held, tries });
    } else if (held > now) {
      // Given up, but what comes next with that key still has to wait.
      this.#waiting.set(key, { ...one, attempt: NOTHING, due: held, held });
    }
  }
}
