// Holds what a page would send while the agent drives, until a person answers
// (docs/adr/0017). The request itself waits inside Chrome: a yes lets that one
// go, once, and nothing has to be clicked again.
import { setTimeout as wait } from "node:timers/promises";

import type { Devtools } from "./devtools.ts";
import { list, number, record, text } from "./values.ts";
import {
  describeWrite,
  headersOf,
  isRead,
  NO_SOCKETS,
  opensAsPage,
  verdictOn,
} from "./writes.ts";
import type { Write } from "./writes.ts";

// How long a request waits. A page's own patience usually ends before this.
const HOLD_MS = 10 * 60_000;
// How long Chrome may take to say which page a request came from.
const ORIGIN_MS = 500;
const ORIGIN_STEP_MS = 20;
const MOST_ORIGINS = 2000;
const MOST_HELD = 10;
const MOST_HOSTS = 20;

export interface HeldWrite extends Write {
  id: string;
}

interface Held {
  // It would open another page.
  leaves: boolean;
  network: string;
  request: string;
  timer: NodeJS.Timeout;
  write: HeldWrite;
}

type Said = Record<string, unknown>;

export class WriteGate {
  readonly #chrome: Devtools;
  readonly #sites: readonly string[];
  readonly #held = new Map<string, Held>();
  // The open pages, by the id Chrome gives a page's main frame, and whether the
  // agent has acted on what is in each.
  readonly #pages = new Map<string, boolean>();
  // Which document each request came from, and the documents of before.
  readonly #origins = new Map<string, string>();
  #before = new Set<string>();
  #agent = true;
  #away = "";
  #count = 0;
  #dropped = new Set<string>();

  constructor(chrome: Devtools, sites: readonly string[]) {
    this.#chrome = chrome;
    this.#sites = sites;
  }

  async start(): Promise<void> {
    this.#chrome.on("Fetch.requestPaused", (said) => {
      void this.#paused(said);
    });
    this.#chrome.on("Network.requestWillBeSent", (said) => {
      this.#sent(said);
    });
    this.#chrome.on("Network.loadingFailed", (said) => {
      this.#lost(text(said.requestId));
    });
    await this.#chrome.call("Fetch.enable", {
      patterns: [{ urlPattern: "*" }],
    });
  }

  get held(): HeldWrite[] {
    return [...this.#held.values()].map(({ write }) => write);
  }

  get leaving(): boolean {
    return [...this.#held.values()].some(({ leaves }) => leaves);
  }

  // One opened by a page the agent acted on is that action's doing, until it
  // shows a document of a site.
  pageAdded(frame: string): void {
    this.#pages.set(frame, this.#touched());
  }

  pageGone(frame: string): void {
    this.#pages.delete(frame);
  }

  // Another document took the page. What the one before it still held for a
  // person was about something no longer on the screen.
  async pageOpened(frame: string, loader: string, url: string): Promise<void> {
    // An empty page is whatever the one that opened it writes there.
    if (!/^https?:/u.test(url)) {
      return;
    }
    this.#pages.set(frame, false);
    this.#before = new Set(this.#origins.values());
    this.#before.delete(loader);
    await this.refuse();
  }

  // What the action before this one left to tell.
  forget(): void {
    this.#dropped = new Set();
    this.#away = "";
  }

  // A person left the page at an address the agent may not open.
  leftAt(url: string): void {
    this.#note("away", url);
  }

  // The agent acts on a page: from here on, what it sends may be the agent's
  // doing.
  touched(frame: string): void {
    if (this.#pages.has(frame)) {
      this.#pages.set(frame, true);
    }
  }

  // The sites something was not sent to, and the one the page tried to go to.
  told(): { away: string; dropped: string[] } {
    return { away: this.#away, dropped: [...this.#dropped] };
  }

  async toPerson(): Promise<void> {
    await this.refuse();
    this.#agent = false;
  }

  toAgent(): void {
    this.#agent = true;
  }

  // Those that were still there to be sent.
  async send(ids: readonly string[]): Promise<string[]> {
    const sent = await Promise.all(
      ids.map(async (id) => {
        const held = this.#take(id);
        if (!held) {
          return [];
        }
        try {
          await this.#chrome.call("Fetch.continueRequest", {
            interceptResponse: true,
            requestId: held.request,
          });
          return [id];
        } catch {
          return [];
        }
      })
    );
    return sent.flat();
  }

  async refuse(): Promise<void> {
    await Promise.all(
      [...this.#held.keys()].map(async (id) => {
        const held = this.#take(id);
        if (held) {
          await this.#fail(held.request);
        }
      })
    );
  }

  #take(id: string): Held | undefined {
    const held = this.#held.get(id);
    this.#held.delete(id);
    clearTimeout(held?.timer);
    return held;
  }

  #sent(said: Said): void {
    this.#origins.set(text(said.requestId), text(said.loaderId));
    const [oldest] = this.#origins.keys();
    if (this.#origins.size > MOST_ORIGINS && oldest !== undefined) {
      this.#origins.delete(oldest);
    }
  }

  // The page gave up on it.
  #lost(network: string): void {
    for (const [id, held] of this.#held) {
      if (held.network === network) {
        this.#take(id);
      }
    }
  }

  // Failing says it was cancelled: the page stays where it was.
  async #fail(request: string, reason = "Aborted"): Promise<void> {
    await this.#try("Fetch.failRequest", {
      errorReason: reason,
      requestId: request,
    });
  }

  // A page that closed took its requests with it.
  async #try(method: string, params: Said): Promise<void> {
    try {
      await this.#chrome.call(method, params);
    } catch {
      // Nothing is left to answer.
    }
  }

  #touched(frame = ""): boolean {
    return this.#pages.get(frame) ?? [...this.#pages.values()].includes(true);
  }

  // Whether it is known to come from a document opened after the last one the
  // agent acted on.
  async #fresh(network: string): Promise<boolean> {
    const until = Date.now() + ORIGIN_MS;
    while (!this.#origins.has(network) && Date.now() < until) {
      // oxlint-disable-next-line no-await-in-loop -- Chrome tells it in its own time
      await wait(ORIGIN_STEP_MS);
    }
    const origin = this.#origins.get(network);
    return origin !== undefined && !this.#before.has(origin);
  }

  async #paused(said: Said): Promise<void> {
    const requestId = text(said.requestId);
    if (said.responseErrorReason !== undefined) {
      await this.#fail(requestId, text(said.responseErrorReason));
      return;
    }
    if (said.responseStatusCode !== undefined) {
      await this.#answered(said);
      return;
    }
    if (!this.#agent) {
      await this.#try("Fetch.continueRequest", { requestId });
      return;
    }
    await this.#judge(said, requestId);
  }

  async #judge(said: Said, requestId: string): Promise<void> {
    const request = record(said.request);
    const frame = text(said.frameId);
    const network = text(said.networkId);
    const type = text(said.resourceType);
    const url = text(request.url);
    const method = text(request.method);
    const touched = this.#touched(frame);
    const asked = { method, page: this.#pages.has(frame), touched, type, url };
    const first = verdictOn(asked, this.#sites);
    // A straggler of the page before would pass for the new one's.
    const stray =
      first === "pass" && !isRead(method) && !(await this.#fresh(network));
    const verdict = stray ? "drop" : first;
    if (verdict === "pass") {
      // A page, or what a worker runs: its answer is where sockets are closed.
      const runs = ["Document", "Other", "Script"].includes(type);
      await this.#try("Fetch.continueRequest", {
        requestId,
        ...(runs && { interceptResponse: true }),
      });
    } else if (verdict === "hold" && this.#held.size < MOST_HELD) {
      this.#hold(describeWrite(request), {
        leaves: type === "Document",
        network,
        request: requestId,
      });
    } else {
      this.#note(verdict, url);
      await this.#fail(requestId);
    }
  }

  #note(verdict: string, url: string): void {
    const { hostname } = new URL(url);
    if (verdict === "away") {
      this.#away = hostname;
    } else if (this.#dropped.size < MOST_HOSTS) {
      this.#dropped.add(hostname);
    }
  }

  #hold(
    write: Write,
    from: { leaves: boolean; network: string; request: string }
  ): void {
    this.#count += 1;
    const id = String(this.#count);
    const timer = setTimeout(() => {
      if (this.#take(id)) {
        void this.#fail(from.request);
      }
    }, HOLD_MS);
    timer.unref();
    this.#held.set(id, { ...from, timer, write: { id, ...write } });
  }

  async #answered(said: Said): Promise<void> {
    const requestId = text(said.requestId);
    const status = number(said.responseStatusCode);
    const headers = headersOf(said.responseHeaders);
    const moved = status >= 300 && status < 400;
    if (moved || !this.#agent) {
      await this.#try("Fetch.continueRequest", { requestId });
      return;
    }
    if (text(said.resourceType) !== "Document") {
      await this.#try("Fetch.continueResponse", {
        requestId,
        responseCode: status,
        responseHeaders: [...headers, NO_SOCKETS],
      });
      return;
    }
    if (!opensAsPage(headers)) {
      await this.#try("Fetch.continueRequest", { requestId });
      return;
    }
    await this.#reopen(requestId, status, headers);
  }

  // Chrome only minds a header added to a page when the page is answered anew.
  async #reopen(
    requestId: string,
    responseCode: number,
    headers: { name: string; value: string }[]
  ): Promise<void> {
    try {
      const { base64Encoded, body } = await this.#chrome.call(
        "Fetch.getResponseBody",
        { requestId }
      );
      await this.#chrome.call("Fetch.fulfillRequest", {
        body:
          base64Encoded === true
            ? body
            : Buffer.from(text(body)).toString("base64"),
        requestId,
        responseCode,
        responseHeaders: [
          ...list(headers).filter(
            (header) =>
              !/^content-(?:encoding|length)$/iu.test(text(record(header).name))
          ),
          NO_SOCKETS,
        ],
      });
    } catch {
      // Without the header it could open a socket, so it doesn't open.
      await this.#fail(requestId);
    }
  }
}
