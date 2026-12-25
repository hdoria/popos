// The messages on their way to the push services: a few at a time, each tried
// a few times, and only the latest of those that would take each other's place
// on the device. They wait in memory: a server that stops loses them, and the
// person finds what they were about on opening the app.
//
// Thousands may wait while a service is down. Those whose time came stand in
// line by service, and each of the others has its own timer, so that sending
// one never looks at the rest.
import type { Sent } from "./send";

const AT_ONCE = 8;
// Of those, how many to one service: one that doesn't answer leaves room for
// the others.
const AT_ONCE_EACH = 3;
// One that answers soon may have more, as long as these stay free: what it has
// on the way when it stops answering must not be all there is.
const LEFT_FREE = 2;
const SOON_MS = 2000;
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

interface Message {
  attempt: Attempt;
  service: string;
  tries: number;
}

interface Waiting extends Message {
  due: number;
  // Until when its service asked not to be written to about that key: whatever
  // takes this one's place waits for it too.
  held: number;
  timer?: NodeJS.Timeout;
  // Its place among those whose time came, whatever their service.
  turn?: number;
}

interface Service {
  // How many are on their way to it.
  busy: number;
  // Those whose time came, the first in line first.
  ready: Map<string, Waiting>;
  // It answered the last one, and soon.
  well: boolean;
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
  // All that wait, whatever for.
  readonly #waiting = new Map<string, Waiting>();
  readonly #sending = new Map<string, Promise<void>>();
  // As many as there are push services: a handful.
  readonly #services = new Map<string, Service>();
  #turns = 0;

  constructor({ gaveUp, now = Date.now }: Options = {}) {
    this.#gaveUp = gaveUp;
    this.#now = now;
  }

  // One with the same key still waiting is replaced.
  add({ key, service }: Place, attempt: Attempt): void {
    if (this.#stopping.signal.aborted) {
      return;
    }
    this.#replace(key, { attempt, service, tries: 0 });
    const [oldest] = this.#waiting.keys();
    if (this.#waiting.size > MOST_WAITING && oldest !== undefined) {
      this.#take(oldest);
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
    for (const key of this.#waiting.keys()) {
      this.#take(key);
    }
    await Promise.all(this.#sending.values());
  }

  #service(name: string): Service {
    const known = this.#services.get(name);
    if (known !== undefined) {
      return known;
    }
    const service: Service = { busy: 0, ready: new Map(), well: false };
    this.#services.set(name, service);
    return service;
  }

  // Out of wherever it waits.
  #take(key: string): Waiting | undefined {
    const one = this.#waiting.get(key);
    if (one !== undefined) {
      clearTimeout(one.timer);
      this.#waiting.delete(key);
      this.#service(one.service).ready.delete(key);
    }
    return one;
  }

  // In the place of the one waiting with that key, and until when its service
  // asked.
  #replace(key: string, message: Message): void {
    const held = this.#take(key)?.held ?? 0;
    const due = Math.max(this.#now(), held);
    this.#wait(key, { ...message, due, held });
  }

  // First for the one with its key to end, then for its time, then in line.
  #wait(key: string, one: Waiting): void {
    this.#waiting.set(key, one);
    if (this.#sending.has(key)) {
      return;
    }
    const left = one.due - this.#now();
    if (left > 0) {
      one.timer = setTimeout(() => {
        this.#wait(key, one);
        this.#next();
      }, left);
      one.timer.unref();
      return;
    }
    this.#turns += 1;
    one.turn = this.#turns;
    this.#service(one.service).ready.set(key, one);
  }

  #next(): void {
    while (this.#sending.size < AT_ONCE) {
      const key = this.#first();
      const one = key === undefined ? undefined : this.#take(key);
      if (key === undefined || one === undefined) {
        return;
      }
      this.#service(one.service).busy += 1;
      this.#sending.set(key, this.#send(key, one));
    }
  }

  // Of the services with room for one more, the first in line.
  #first(): string | undefined {
    const spare = this.#sending.size < AT_ONCE - LEFT_FREE;
    let first: string | undefined;
    let soonest = Infinity;
    for (const { busy, ready, well } of this.#services.values()) {
      const [head] = ready;
      if (head !== undefined && (busy < AT_ONCE_EACH || (well && spare))) {
        const [key, { turn = 0 }] = head;
        if (turn < soonest) {
          first = key;
          soonest = turn;
        }
      }
    }
    return first;
  }

  async #send(key: string, one: Waiting): Promise<void> {
    const start = this.#now();
    let went: Sent | undefined;
    try {
      went = await one.attempt(this.#stopping.signal);
    } catch {
      went = { status: "later" };
    }
    this.#sending.delete(key);
    const service = this.#service(one.service);
    service.busy -= 1;
    if (this.#stopping.signal.aborted) {
      return;
    }
    if (went !== undefined) {
      const soon = this.#now() - start <= SOON_MS;
      service.well = soon && went.status !== "later";
    }
    // It came meanwhile, and was waiting for this end.
    const newer = this.#waiting.get(key);
    if (went?.status === "later") {
      this.#later(key, one, went);
    } else if (went?.status === "refused") {
      this.#gaveUp?.(went.code);
    }
    if (newer !== undefined) {
      this.#wait(key, newer);
    }
    this.#next();
  }

  #later(
    key: string,
    { attempt, service, tries: before }: Waiting,
    { after, code }: Extract<Sent, { status: "later" }>
  ): void {
    const now = this.#now();
    const held = after === undefined ? 0 : now + after;
    const tries = before + 1;
    const newer = this.#waiting.get(key);
    if (tries >= MOST_TRIES) {
      this.#gaveUp?.(code);
    }
    if (newer !== undefined) {
      // It took this one's place meanwhile, and goes instead.
      newer.held = held;
      newer.due = Math.max(newer.due, held);
    } else if (tries < MOST_TRIES) {
      const due = after === undefined ? now + (WAIT_MS[before] ?? 0) : held;
      this.#wait(key, { attempt, due, held, service, tries });
    } else if (held > now) {
      // Given up, but what comes next with that key still has to wait.
      this.#wait(key, {
        attempt: NOTHING,
        due: held,
        held,
        service,
        tries,
      });
    }
  }
}
