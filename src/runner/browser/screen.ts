import { deferred } from "./deferred.ts";
import { RefusalError } from "./refusal.ts";
import type { Tab } from "./tab.ts";
// The newest picture of the page and nothing older, in memory only. Whoever
// watches asks for one at a time, so a slow line gets fewer pictures and never
// late ones.
import { number, record, text } from "./values.ts";

const QUALITY = 60;
// The pace while someone watches, and while nobody does.
const WATCHED_MS = 80;
const ALONE_MS = 2000;
// Nobody asked for this long: nobody watches.
const LEFT_MS = 5000;
// Chrome may skip the last picture of a change that came in a burst.
const QUIET_MS = 700;
// Chrome may never answer for a page that goes to another site meanwhile.
const CAPTURE_MS = 3000;

async function quietly(work: Promise<unknown>): Promise<void> {
  try {
    await work;
  } catch {
    // The page closed: there is nothing left to show.
  }
}

export interface Picture {
  jpeg: Buffer;
  seq: number;
}

export class Screen {
  readonly #size: { maxHeight: number; maxWidth: number };
  // Answers Chrome's last picture, so it sends another.
  #answer?: () => void;
  #asked = 0;
  // When the last whole capture began. Chrome may still send older pictures.
  #captured = 0;
  #capturing = false;
  #changed = false;
  // How many times it was hidden: a capture begun before is of what was there.
  #era = 0;
  #hidden = false;
  #newest?: Picture;
  #seq = 0;
  #tab?: Tab;
  #told = "";
  #waiting = new Set<() => void>();

  constructor({ height, width }: { height: number; width: number }) {
    this.#size = { maxHeight: height, maxWidth: width };
  }

  // The page to show from now on.
  async follow(tab: Tab): Promise<void> {
    const before = this.#tab;
    this.#tab = tab;
    if (before && before !== tab) {
      // One that is busy with itself doesn't keep the next one waiting.
      void quietly(before.call("Page.stopScreencast"));
    }
    await quietly(
      tab.call("Page.startScreencast", {
        ...this.#size,
        format: "jpeg",
        quality: QUALITY,
      })
    );
  }

  // What was on the screen is forgotten, and nothing is shown until told.
  hide(): void {
    this.#hidden = true;
    this.#era += 1;
    this.#newest = undefined;
    this.#told = "";
  }

  show(): void {
    this.#hidden = false;
    this.#captured = Date.now();
    this.#changed = true;
    this.#wake();
  }

  heard(said: Record<string, unknown>, session: string): void {
    const tab = this.#tab;
    if (!tab || session !== tab.session) {
      return;
    }
    const { timestamp } = record(said.metadata);
    const picture = text(said.data);
    // A capture makes Chrome send the same picture once more.
    const same = picture === this.#told;
    if (!same && number(timestamp) * 1000 >= this.#captured) {
      this.#told = picture;
      this.#changed = true;
      this.#take(picture);
    }
    let answered = false;
    const answer = (): void => {
      if (!answered) {
        answered = true;
        void quietly(
          tab.call("Page.screencastFrameAck", {
            sessionId: number(said.sessionId),
          })
        );
      }
    };
    this.#answer = answer;
    const watched = Date.now() - this.#asked < LEFT_MS;
    // Chrome sends the next ones after this answer: it sets the pace.
    setTimeout(answer, watched ? WATCHED_MS : ALONE_MS).unref();
  }

  // The newest one after the one they have, as soon as there is one. Undefined:
  // nothing changed in that time. Refused once `over`, even halfway: what comes
  // next may be someone else's.
  async after(
    seq: number,
    withinMs: number,
    over: AbortSignal
  ): Promise<Picture | undefined> {
    const until = Date.now() + withinMs;
    if (Date.now() - this.#asked > LEFT_MS) {
      this.#newest = undefined;
      this.#changed = true;
      this.#answer?.();
    }
    for (;;) {
      if (over.aborted) {
        throw new RefusalError("turn");
      }
      this.#asked = Date.now();
      if (this.#newest && this.#newest.seq > seq) {
        return this.#newest;
      }
      const left = until - Date.now();
      if (left <= 0) {
        return undefined;
      }
      if (!this.#newest) {
        void this.#capture();
      }
      // oxlint-disable-next-line no-await-in-loop -- one wait after the other
      const came = await this.#next(Math.min(left, QUIET_MS), over);
      if (!came && this.#changed) {
        void this.#capture();
      }
    }
  }

  #take(data: string): void {
    if (this.#hidden || data === "") {
      return;
    }
    this.#seq += 1;
    this.#newest = { jpeg: Buffer.from(data, "base64"), seq: this.#seq };
    this.#wake();
  }

  // Whoever waits looks again.
  #wake(): void {
    const waiting = this.#waiting;
    this.#waiting = new Set();
    for (const wake of waiting) {
      wake();
    }
  }

  async #next(withinMs: number, over: AbortSignal): Promise<boolean> {
    const { promise, resolve } = deferred<boolean>();
    const wake = (): void => {
      resolve(true);
    };
    this.#waiting.add(wake);
    over.addEventListener("abort", wake);
    const timer = setTimeout(() => {
      resolve(false);
    }, withinMs);
    const came = await promise;
    clearTimeout(timer);
    over.removeEventListener("abort", wake);
    this.#waiting.delete(wake);
    return came;
  }

  async #capture(): Promise<void> {
    const tab = this.#tab;
    if (!tab || this.#capturing || this.#hidden) {
      return;
    }
    this.#capturing = true;
    this.#changed = false;
    const began = Date.now();
    const era = this.#era;
    try {
      const { data } = await tab.call(
        "Page.captureScreenshot",
        { format: "jpeg", quality: QUALITY },
        CAPTURE_MS
      );
      if (tab === this.#tab && era === this.#era) {
        this.#captured = began;
        this.#take(text(data));
      }
    } catch {
      this.#changed = true;
    } finally {
      this.#capturing = false;
    }
  }
}
