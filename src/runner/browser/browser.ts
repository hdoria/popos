// A browser an agent drives and a person can take over (docs/adr/0017). One of
// them has it at a time. Every change of hands raises the turn, and what was
// asked in a turn that passed is refused, even halfway through. Who may do each
// thing is the server's to decide: this only keeps the two apart.
//
// Driving Chrome over its pipe comes from src/core/chrome.ts, of the desktop app.
import type { Readable, Writable } from "node:stream";
import { setTimeout as wait } from "node:timers/promises";

import { SCREEN } from "./chrome-flags.ts";
import { deferred } from "./deferred.ts";
import { Devtools } from "./devtools.ts";
import { click, placeOf, press, scroll, write } from "./hands.ts";
import { FOCUSED, LOOK, PAGE_LIMITS, PICK, POINT } from "./page-scripts.ts";
import { RefusalError } from "./refusal.ts";
import { Screen } from "./screen.ts";
import type { Picture } from "./screen.ts";
import { Tab } from "./tab.ts";
import { CUT, TypedSecrets } from "./typed-secrets.ts";
import { list, number, record, text } from "./values.ts";
import { WriteGate } from "./write-gate.ts";
import type { HeldWrite, Sent } from "./write-gate.ts";
import { onSites } from "./writes.ts";

// The first answer of a Chrome just started on a busy machine is the slow one.
const START_MS = 90_000;
const SETTLE_MS = 10_000;
const ANSWER_MS = 25_000;
const LEAVE_MS = 5000;
const LOOK_MS = 10_000;
const READY_MS = 10_000;
const CLOSE_MS = 15_000;
// A page that is busy with itself doesn't keep a person waiting.
const FOCUS_MS = 1000;
const STEP_MS = 100;
const PAUSE_MS = 300;
const MOST_ROLE = 30;
const MOST_SAID = 200;
const BLANK = "about:blank";

export type Step =
  | { do: "back" }
  | { do: "click"; ref: number }
  | { do: "key"; key: string }
  | { do: "look" }
  | { do: "open"; url: string }
  | { do: "scroll"; down: number }
  | { do: "type"; enter?: boolean; ref: number; text: string };

// What a person does on the picture. Places are fractions of it.
export type PersonInput =
  | { kind: "click"; x: number; y: number }
  | { kind: "key"; key: string }
  | { kind: "scroll"; down: number; x: number; y: number }
  | { kind: "text"; text: string };

export interface PageElement {
  checked: boolean;
  disabled: boolean;
  label: string;
  ref: number;
  role: string;
  value: string;
}

// What the agent is told of the page. All of it is the page's own words.
export interface View {
  // The site the page tried to go to, when it isn't one of the agent's.
  away: string;
  // The sites something was not sent to.
  dropped: string[];
  elements: PageElement[];
  // What would be sent, waiting for a person's answer.
  held: HeldWrite[];
  // It asks for a password: that is for a person to type.
  password: boolean;
  // The message of a box the page opened, already closed.
  said: string;
  text: string;
  title: string;
  url: string;
}

interface Options {
  // Where the agent may go and send, a part of each included.
  sites: readonly string[];
  // The one it opens in, in the agent's hands. When a person takes it from the
  // start, the one before theirs.
  turn: number;
}

// The page is still as someone had it, until it is opened again. given: they
// gave it back, and in the turn right after may have it again as it is. left: it
// is nobody's now, and nobody sees it. So is any page once a turn was skipped:
// it was freed in between, and may be someone else's.
type Remains = "given" | "left";

function remaining(
  how: "begin" | "handBack" | "take",
  { next, person, was }: { next: boolean; person: boolean; was?: Remains }
): Remains | undefined {
  if (was === "left") {
    return "left";
  }
  if (person) {
    return how === "handBack" && next ? "given" : "left";
  }
  return next && (was === undefined || how === "take") ? undefined : "left";
}

const addressOf = (url: string): URL => {
  try {
    const address = new URL(url);
    if (
      ["http:", "https:"].includes(address.protocol) &&
      address.username === "" &&
      address.password === ""
    ) {
      return address;
    }
  } catch {
    // Said below.
  }
  throw new RefusalError("address");
};

// Any other would never be passed, or would let a turn that passed come back.
const isNext = (turn: number, last: number): boolean =>
  Number.isSafeInteger(turn) && turn > last;

const isTurn = (error: unknown): boolean =>
  error instanceof RefusalError && error.code === "turn";

async function isStuck(work: Promise<unknown>): Promise<boolean> {
  try {
    await work;
    return false;
  } catch (error) {
    if (isTurn(error)) {
      throw error;
    }
    return error instanceof RefusalError && error.code === "stuck";
  }
}

// A site that doesn't answer is given up on, and nothing of it comes later.
async function answered(
  tab: Tab,
  url: string
): Promise<Record<string, unknown>> {
  try {
    return await tab.call("Page.navigate", { url }, ANSWER_MS);
  } catch (error) {
    if (isTurn(error)) {
      throw error;
    }
    await tab.call("Page.stopLoading", {}, LEAVE_MS);
    throw new RefusalError("failed");
  }
}

async function go(tab: Tab, url: string): Promise<void> {
  const { errorText } = await answered(tab, url);
  // Cancelled is what an address outside the sites looks like: told as `away`.
  if (errorText !== undefined && !text(errorText).includes("ERR_ABORTED")) {
    throw new RefusalError("failed");
  }
}

async function back(tab: Tab): Promise<void> {
  const history = await tab.call("Page.getNavigationHistory");
  const at = number(history.currentIndex) - 1;
  const entry = at < 0 ? undefined : list(history.entries).at(at);
  // The first one is the empty page every tab starts with.
  if (entry !== undefined && text(record(entry).url) !== BLANK) {
    await tab.call("Page.navigateToHistoryEntry", {
      entryId: number(record(entry).id),
    });
  }
}

// Goes to an empty page. A page that is busy with itself, even only once it is
// told to leave, never does.
async function left(tab: Tab): Promise<boolean> {
  const until = Date.now() + LEAVE_MS;
  try {
    await tab.call("Page.navigate", { url: BLANK }, LEAVE_MS);
    // oxlint-disable-next-line no-await-in-loop -- until it left the page
    while ((await tab.address()) !== BLANK) {
      if (Date.now() > until) {
        return false;
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      await wait(STEP_MS);
    }
    await tab.run("0", FOCUS_MS);
    return true;
  } catch (error) {
    if (isTurn(error)) {
      throw error;
    }
    return false;
  }
}

async function read(tab: Tab): Promise<Record<string, unknown>> {
  await tab.prepared(READY_MS);
  try {
    return record(await tab.run(LOOK, LOOK_MS));
  } catch (error) {
    if (isTurn(error)) {
      throw error;
    }
    // A page with nothing to read, such as one still arriving.
    return { url: await tab.address() };
  }
}

interface Focused {
  // What the other password fields of the page hold.
  others: string[];
  // Empty: the page didn't say, and it may be another by now.
  place: string;
  secret: boolean;
  value: string;
}

// Whether what is typed goes into a password field. One that can't be seen into
// counts as one.
async function focused(tab: Tab): Promise<Focused> {
  try {
    const { others, place, secret, value } = record(
      await tab.run(FOCUSED, FOCUS_MS)
    );
    return {
      others: list(others).map(text),
      place: text(place),
      secret: secret !== false,
      value: text(value),
    };
  } catch {
    return { others: [], place: "", secret: true, value: "" };
  }
}

// Chrome refuses while another page is on its way.
async function forgetHistory(tab: Tab): Promise<void> {
  const until = Date.now() + LEAVE_MS;
  for (;;) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- one try after the other
      await tab.call("Page.resetNavigationHistory");
      return;
    } catch (error) {
      if (isTurn(error) || Date.now() > until) {
        throw error;
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      await wait(STEP_MS);
    }
  }
}

export class Browser {
  readonly #chrome: Devtools;
  readonly #gate: WriteGate;
  readonly #screen = new Screen(SCREEN);
  readonly #secrets = new TypedSecrets();
  // The field last seen with the focus.
  #place = "";
  readonly #sites: readonly string[];
  readonly #tabs = new Map<string, Tab>();
  #agentName: Record<string, unknown> = {};
  #current?: Tab;
  // What the page was just before the agent acted on it.
  #last: Record<string, unknown> = {};
  // Over when the browser changes hands, and all that was going on with it.
  #hands = new AbortController();
  #person = false;
  #queue: Promise<void> = Promise.resolve();
  #remains?: Remains;
  #said = "";
  #turn: number;

  private constructor(chrome: Devtools, { sites, turn }: Options) {
    this.#chrome = chrome;
    this.#sites = sites;
    this.#turn = turn;
    this.#gate = new WriteGate(chrome, sites);
  }

  // Chrome is of whoever started it, who ends it too: once `closed` settles, and
  // when this fails.
  static async open(
    toChrome: Writable,
    fromChrome: Readable,
    options: Options
  ): Promise<Browser> {
    if (!Number.isSafeInteger(options.turn)) {
      throw new RefusalError("turn");
    }
    const browser = new Browser(new Devtools(toChrome, fromChrome), options);
    await browser.#start();
    return browser;
  }

  // Settles when nothing more can be asked of Chrome. It may still be running.
  get closed(): Promise<void> {
    return this.#chrome.closed;
  }

  // The agent begins to work for someone. What it was doing for an answer before
  // stops there, and what that one held is cancelled.
  async begin(turn: number): Promise<void> {
    const over = this.#change(turn, "begin");
    await this.#next(async () => {
      if (this.#remains !== undefined) {
        await this.#afresh(over);
        return;
      }
      this.#gate.forget();
      this.#said = "";
      await this.#gate.refuse();
    });
  }

  // The agent does one thing, and is told what the page became.
  async act(turn: number, step: Step): Promise<View> {
    return await this.#inTurn(turn, false, async (over) => {
      if (step.do !== "look") {
        if (this.#gate.held.length > 0) {
          throw new RefusalError("waiting");
        }
        this.#gate.forget();
        this.#said = "";
        await this.#step(over, step);
        await this.#settle(over, SETTLE_MS);
      }
      return await this.#view(over);
    });
  }

  // A person answered what was held: those go, the others are cancelled. What
  // the page no longer waits for is in neither list. Whether they may still use
  // it is for the server to ask again right before this.
  async decide(
    turn: number,
    ids: readonly string[]
  ): Promise<Sent & { view?: View }> {
    return await this.#inTurn(turn, false, async (over) => {
      this.#gate.forget();
      const told = await this.#gate.send(ids);
      const none = told.sent.length + told.unsure.length === 0;
      try {
        await this.#gate.refuse();
        if (none) {
          await this.#leaveEmpty(over);
        }
        await this.#settle(over, SETTLE_MS);
        return { ...told, view: await this.#view(over) };
      } catch (error) {
        // It went, or may have, whatever came after: untold, the agent would
        // send it again.
        if (none) {
          throw error;
        }
        return told;
      }
    });
  }

  // A person takes it. What the agent was doing stops there, what was held is
  // cancelled, and the page sends nothing more of it until they do something.
  // From another person, it is opened again first, as in `handBack`.
  async take(turn: number): Promise<void> {
    const over = this.#change(turn, "take");
    await this.#next(async () => {
      if (this.#remains !== undefined) {
        await this.#afresh(over);
      }
      await this.#gate.toPerson();
      await this.#noteFields(over);
      if (this.#chrome.ended) {
        throw new RefusalError("closed");
      }
    });
  }

  async input(turn: number, inputs: readonly PersonInput[]): Promise<void> {
    await this.#inTurn(turn, true, async (over) => {
      for (const input of inputs) {
        // oxlint-disable-next-line no-await-in-loop -- in the order they were made
        const tab = await this.#tab(over);
        this.#gate.personActs();
        // oxlint-disable-next-line no-await-in-loop -- as above
        await this.#input(tab, input);
      }
    });
  }

  // Back to the agent, on the same address opened again: what the person typed,
  // and what the page did with it, doesn't stay behind. When the address doesn't
  // open, the page is empty.
  async handBack(turn: number): Promise<View> {
    if (isNext(turn, this.#turn) && !this.#person) {
      throw new RefusalError("control");
    }
    const over = this.#change(turn, "handBack");
    return await this.#next(async () => {
      await this.#afresh(over);
      await this.#settle(over, SETTLE_MS);
      return await this.#view(over);
    });
  }

  // For whoever watches in that turn: see Screen. Who may see it is not known
  // here.
  async picture(
    turn: number,
    after: number,
    withinMs: number
  ): Promise<Picture | undefined> {
    if (turn !== this.#turn) {
      throw new RefusalError("turn");
    }
    return await this.#screen.after(after, withinMs, this.#hands.signal);
  }

  // Asked to close, Chrome writes its cookies first. Killed, it loses those of
  // the last seconds.
  async close(): Promise<void> {
    try {
      await this.#chrome.call("Browser.close", {}, { withinMs: CLOSE_MS });
    } catch {
      // It was already closing.
    }
    await Promise.race([
      this.closed,
      wait(CLOSE_MS, undefined, { ref: false }),
    ]);
  }

  async #start(): Promise<void> {
    const chrome = this.#chrome;
    chrome.on("Target.attachedToTarget", (said) => {
      this.#attached(said);
    });
    chrome.on("Target.detachedFromTarget", (said) => {
      this.#detached(text(said.sessionId));
    });
    chrome.on("Page.frameNavigated", (said) => {
      this.#navigated(record(said.frame));
    });
    chrome.on("Page.javascriptDialogOpening", (said, session) => {
      void this.#dialog(said, session);
    });
    chrome.on("Page.screencastFrame", (said, session) => {
      this.#screen.heard(said, session);
    });
    const { userAgent } = await chrome.call(
      "Browser.getVersion",
      {},
      { withinMs: START_MS }
    );
    this.#agentName = {
      userAgent: text(userAgent).replace("HeadlessChrome", "Chrome"),
    };
    await this.#gate.start();
    await chrome.call("Browser.setDownloadBehavior", { behavior: "deny" });
    // Each page waits, on opening, until it is prepared.
    await chrome.call("Target.setAutoAttach", {
      autoAttach: true,
      filter: [{ type: "page" }, { exclude: true }],
      flatten: true,
      waitForDebuggerOnStart: true,
    });
    if (!this.#current) {
      await chrome.call("Target.createTarget", { url: BLANK });
    }
    const tab = await this.#newest(this.#hands.signal);
    await tab.prepared(START_MS);
  }

  #attached(said: Record<string, unknown>): void {
    const info = record(said.targetInfo);
    if (text(info.type) !== "page") {
      return;
    }
    const target = text(info.targetId);
    const session = text(said.sessionId);
    const tab = new Tab(
      this.#chrome,
      { session, target },
      { ready: Promise.resolve() }
    );
    this.#tabs.set(target, tab);
    const reaches = info.canAccessOpener === true;
    this.#gate.pageAdded(target, reaches ? text(info.openerId) : "");
    // The newest page is the one in use: a link or a sign-in opened it.
    this.#current = tab;
    tab.page.ready = this.#prepare(tab);
  }

  async #prepare(tab: Tab): Promise<void> {
    const calls = [
      tab.call("Page.enable"),
      tab.call("Network.enable"),
      tab.call("Network.setUserAgentOverride", this.#agentName),
      tab.call("Emulation.setDeviceMetricsOverride", {
        ...SCREEN,
        deviceScaleFactor: 1,
        mobile: false,
      }),
      tab.call("Runtime.runIfWaitingForDebugger"),
    ];
    await Promise.allSettled(calls);
    await this.#screen.follow(tab);
  }

  #detached(session: string): void {
    const tab = [...this.#tabs.values()].find((t) => t.session === session);
    if (!tab) {
      return;
    }
    this.#tabs.delete(tab.target);
    this.#gate.pageGone(tab.target);
    if (this.#current !== tab) {
      return;
    }
    this.#current = [...this.#tabs.values()].at(-1);
    void this.#replace(this.#current);
  }

  // The page in use closed: the one before it, or an empty one.
  async #replace(tab?: Tab): Promise<void> {
    try {
      await (tab
        ? this.#screen.follow(tab)
        : this.#chrome.call("Target.createTarget", { url: BLANK }));
    } catch {
      // Chrome is ending.
    }
  }

  #navigated(frame: Record<string, unknown>): void {
    const tab = this.#tabs.get(text(frame.id));
    if (tab) {
      tab.navigated();
      void this.#gate.pageOpened(
        tab.target,
        text(frame.loaderId),
        text(frame.url)
      );
    }
  }

  // Nothing is confirmed for anyone: a question is answered no.
  async #dialog(said: Record<string, unknown>, session: string): Promise<void> {
    const kind = text(said.type);
    this.#said = text(said.message).slice(0, CUT.words);
    try {
      await this.#chrome.call(
        "Page.handleJavaScriptDialog",
        { accept: kind === "alert" || kind === "beforeunload" },
        { session }
      );
    } catch {
      // It closed by itself.
    }
  }

  // The page in use, for as long as the browser is in these hands.
  async #tab(over: AbortSignal): Promise<Tab> {
    const tab = await this.#newest(over);
    await tab.prepared(READY_MS);
    return tab;
  }

  // The same, though it may never answer: to leave it for another address.
  async #newest(over: AbortSignal): Promise<Tab> {
    const until = Date.now() + LEAVE_MS;
    while (!this.#current && !over.aborted && Date.now() < until) {
      // oxlint-disable-next-line no-await-in-loop -- until Chrome tells of it
      await wait(STEP_MS);
    }
    const tab = this.#current;
    if (!tab) {
      throw new RefusalError(over.aborted ? "turn" : "closed");
    }
    return tab.until(over);
  }

  #change(turn: number, how: "begin" | "handBack" | "take"): AbortSignal {
    if (!isNext(turn, this.#turn)) {
      throw new RefusalError("turn");
    }
    this.#remains = remaining(how, {
      next: turn === this.#turn + 1,
      person: this.#person,
      was: this.#remains,
    });
    if (this.#remains !== undefined) {
      // Whoever watches sees nothing more of what the person had.
      this.#screen.hide();
    }
    this.#turn = turn;
    this.#person = how === "take";
    this.#hands.abort();
    this.#hands = new AbortController();
    return this.#hands.signal;
  }

  // One thing at a time, in the order they were asked.
  async #next<T>(job: () => Promise<T>): Promise<T> {
    const before = this.#queue;
    const { promise, resolve } = deferred<undefined>();
    this.#queue = promise;
    await before;
    try {
      return await job();
    } finally {
      resolve(undefined);
    }
  }

  async #inTurn<T>(
    turn: number,
    person: boolean,
    job: (over: AbortSignal) => Promise<T>
  ): Promise<T> {
    return await this.#next(async () => {
      if (turn !== this.#turn) {
        throw new RefusalError("turn");
      }
      if (this.#person !== person) {
        throw new RefusalError("control");
      }
      return await job(this.#hands.signal);
    });
  }

  async #step(over: AbortSignal, step: Step): Promise<void> {
    if (step.do === "open") {
      const address = addressOf(step.url);
      if (!onSites(address.href, this.#sites)) {
        throw new RefusalError("site");
      }
      const tab = await this.#empty(await this.#newest(over), over);
      await go(tab, address.href);
      return;
    }
    const tab = await this.#tab(over);
    if (step.do === "back") {
      await back(tab);
    } else if (step.do === "scroll") {
      await scroll(tab, { x: 0.5, y: 0.5 }, step.down);
    } else if (step.do === "key") {
      await this.#touch(tab);
      await press(tab, step.key);
    } else if (step.do === "click") {
      await this.#point(tab, step.ref);
    } else if (step.do === "type") {
      await this.#type(tab, step);
    }
  }

  async #touch(tab: Tab): Promise<void> {
    this.#last = await read(tab);
    this.#gate.touched(tab.target);
  }

  // Clicks an element. Whether it is a list, which opens nothing to click on.
  async #point(tab: Tab, ref: number): Promise<boolean> {
    const at = await tab.run(POINT(ref, false));
    if (at === null || at === undefined) {
      throw new RefusalError("gone");
    }
    await this.#touch(tab);
    const { list: isList, x, y } = record(at);
    if (isList !== true) {
      await click(tab, number(x), number(y));
    }
    return isList === true;
  }

  async #type(
    tab: Tab,
    step: { enter?: boolean; ref: number; text: string }
  ): Promise<void> {
    if (await this.#point(tab, step.ref)) {
      if ((await tab.run(PICK(step.ref, step.text))) !== true) {
        throw new RefusalError("option");
      }
      return;
    }
    if (record(await tab.run(POINT(step.ref, true))).x === undefined) {
      throw new RefusalError("gone");
    }
    await write(tab, step.text);
    if (step.enter === true) {
      await this.#touch(tab);
      await press(tab, "enter");
    }
  }

  async #input(tab: Tab, input: PersonInput): Promise<void> {
    const before = await focused(tab);
    // What came before may have changed it with nobody left to look.
    this.#shown(before);
    if (input.kind === "text") {
      this.#knowable();
      let after: Focused | undefined;
      try {
        await write(tab, input.text);
        // The page may have moved to a password field in between.
        after = await focused(tab);
      } finally {
        this.#typed(input.text, before, after);
      }
    } else if (input.kind === "scroll") {
      await scroll(tab, input, input.down);
    } else if (input.kind === "click") {
      this.#secrets.done();
      const { x, y } = await placeOf(tab, input);
      await click(tab, x, y);
    } else {
      if (["enter", "tab"].includes(input.key)) {
        this.#secrets.done();
      }
      await this.#key(tab, input.key, before);
    }
  }

  // The page failed so often on what they typed that it could no longer be kept
  // from the agent. A click, an enter or a tab begins it anew.
  #knowable(): void {
    if (this.#secrets.full) {
      throw new RefusalError("stuck");
    }
  }

  async #key(tab: Tab, key: string, before: Focused): Promise<void> {
    this.#knowable();
    let after: Focused | undefined;
    try {
      await press(tab, key);
      after = await focused(tab);
    } finally {
      if (key === "backspace") {
        this.#secrets.erased(after === undefined);
      }
      this.#typed(key === "space" ? " " : "", before, after);
    }
  }

  // Without a look after it, it failed or was given back halfway, and may have
  // got there all the same.
  #typed(words: string, before: Focused, after?: Focused): void {
    if (words !== "" && (before.secret || after?.secret !== false)) {
      this.#secrets.typed(words, after === undefined);
    }
    if (after) {
      this.#shown(after);
    }
  }

  // Which fields are of a password now: one stays so after "show password".
  async #noteFields(over: AbortSignal): Promise<void> {
    const noted = async (): Promise<void> => {
      try {
        await focused(await this.#tab(over));
      } catch {
        // No page to look at yet.
      }
    };
    await Promise.race([noted(), wait(FOCUS_MS)]);
  }

  // The page may leave a password by itself.
  #follow({ place }: Focused): void {
    if (place === "" || place !== this.#place) {
      this.#secrets.moved();
    }
    this.#place = place || this.#place;
  }

  #shown(after: Focused): void {
    this.#follow(after);
    const { others, place, secret, value } = after;
    // One that didn't answer says nothing of them.
    if (place !== "") {
      this.#secrets.others(others);
    }
    if (secret && value !== "") {
      this.#secrets.shows(value);
    }
  }

  // Opens the page again, without what a person did on it.
  async #afresh(over: AbortSignal): Promise<void> {
    try {
      await this.#settle(over, LEAVE_MS);
      await this.#reopen(over);
    } catch (error) {
      // Halfway, the page a person used could be left for someone else. Taken
      // again meanwhile by whoever gave it, it is still theirs.
      if (!over.aborted) {
        await this.close();
      } else if (this.#remains === undefined) {
        this.#screen.show();
      }
      throw error;
    }
  }

  async #reopen(over: AbortSignal): Promise<void> {
    this.#secrets.done();
    this.#gate.toAgent();
    this.#gate.forget();
    this.#said = "";
    const before = await this.#newest(over);
    // What the last key did, when nobody was left to look.
    this.#shown(await focused(before));
    this.#secrets.done();
    const url = await before.address();
    const tab = await this.#empty(before, over);
    if (over.aborted) {
      throw new RefusalError("turn");
    }
    this.#remains = undefined;
    this.#screen.show();
    if (onSites(url, this.#sites)) {
      try {
        await go(tab, url);
      } catch (error) {
        if (isTurn(error)) {
          throw error;
        }
      }
    } else if (!["", BLANK].includes(url)) {
      this.#gate.leftAt(url);
    }
  }

  // An empty page, the only one, and nothing to go back to: "back" would bring
  // what was there. What the site keeps for this tab stays, unless the page is
  // busy with itself and another tab has to take its place.
  async #empty(before: Tab, over: AbortSignal): Promise<Tab> {
    const tab = (await left(before)) ? before : await this.#another(over);
    await this.#closeOthers(tab);
    await forgetHistory(tab);
    return tab;
  }

  async #another(over: AbortSignal): Promise<Tab> {
    const { targetId } = await this.#chrome.call("Target.createTarget", {
      url: BLANK,
    });
    const until = Date.now() + LEAVE_MS;
    while (!this.#tabs.has(text(targetId)) && Date.now() < until) {
      // oxlint-disable-next-line no-await-in-loop -- until Chrome tells of it
      await wait(STEP_MS);
    }
    const tab = this.#tabs.get(text(targetId));
    if (!tab) {
      throw new RefusalError("closed");
    }
    const mine = tab.until(over);
    await mine.prepared(ANSWER_MS);
    return mine;
  }

  async #closeTab(tab: Tab, busy: boolean): Promise<void> {
    if (busy) {
      // Nobody is left there to answer this one.
      await isStuck(tab.call("Page.crash", {}, FOCUS_MS));
    }
    await this.#chrome.call(
      "Target.closeTarget",
      { targetId: tab.target },
      { withinMs: FOCUS_MS }
    );
  }

  // Closing, a page may open another. One that is still there after a while is
  // busy with itself.
  async #closeOthers(tab: Tab): Promise<void> {
    const since = Date.now();
    for (;;) {
      const others = [...this.#tabs.values()].filter(
        (other) => other.target !== tab.target
      );
      if (others.length === 0) {
        break;
      }
      const spent = Date.now() - since;
      if (spent > LEAVE_MS) {
        throw new RefusalError("closed");
      }
      // oxlint-disable-next-line no-await-in-loop -- until none is left
      await Promise.allSettled(
        others.map(async (other) => {
          await this.#closeTab(other, spent > FOCUS_MS);
        })
      );
      // oxlint-disable-next-line no-await-in-loop -- until Chrome tells of it
      await wait(STEP_MS);
    }
  }

  // A page opened only to send what was then refused stays empty.
  async #leaveEmpty(over: AbortSignal): Promise<void> {
    const tab = await this.#newest(over);
    if (this.#tabs.size > 1 && ["", BLANK].includes(await tab.address())) {
      await this.#chrome.call("Target.closeTarget", { targetId: tab.target });
      while (this.#current?.target === tab.target && !over.aborted) {
        // oxlint-disable-next-line no-await-in-loop -- until Chrome tells of it
        await wait(STEP_MS);
      }
    }
  }

  // Lets what was started finish: another page, a request, a change on screen.
  async #settle(over: AbortSignal, withinMs: number): Promise<void> {
    const until = Date.now() + withinMs;
    await wait(PAUSE_MS);
    while (
      Date.now() < until &&
      !over.aborted &&
      this.#gate.held.length === 0
    ) {
      // oxlint-disable-next-line no-await-in-loop -- until the page is there
      if (await this.#loaded(over)) {
        break;
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      await wait(STEP_MS);
    }
    await wait(PAUSE_MS);
    if (over.aborted) {
      throw new RefusalError("turn");
    }
  }

  async #loaded(over: AbortSignal): Promise<boolean> {
    const tab = await this.#newest(over);
    try {
      return (await tab.run("document.readyState", FOCUS_MS)) === "complete";
    } catch {
      return false;
    }
  }

  // While another page waits to be asked for, Chrome runs nothing in this one,
  // even when that began halfway through a look: this is how it was. Nor does it
  // take anything for a tab that was opened only for that page.
  async #read(tab: Tab): Promise<Record<string, unknown>> {
    if (this.#gate.leaving) {
      return this.#last;
    }
    const reading = read(tab);
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- until one of the two
      const page = await Promise.race([reading, wait(STEP_MS)]);
      if (page !== undefined) {
        return page;
      }
      if (this.#gate.leaving) {
        return this.#last;
      }
    }
  }

  // All of it passes here, and what a person typed is hidden before it is cut.
  async #view(over: AbortSignal): Promise<View> {
    const tab = await this.#newest(over);
    const mask = (
      v: unknown,
      most: number,
      kept: number = CUT.words
    ): string => {
      const words = text(v).slice(0, kept);
      return this.#secrets.mask(words, words.length >= kept).slice(0, most);
    };
    const page = await this.#read(tab);
    const { away, dropped } = this.#gate.told();
    return {
      away: mask(away, PAGE_LIMITS.label),
      dropped: dropped.map((site) => mask(site, PAGE_LIMITS.label)),
      elements: list(page.elements).map((element) => {
        const { checked, disabled, label, ref, role, value } = record(element);
        return {
          checked: checked === true,
          disabled: disabled === true,
          label: mask(label, PAGE_LIMITS.label),
          ref: number(ref),
          role: mask(role, MOST_ROLE),
          value: mask(value, PAGE_LIMITS.label),
        };
      }),
      held: this.#gate.held.map((held) => ({
        fields: held.fields.map((field) => mask(field, PAGE_LIMITS.label)),
        id: held.id,
        method: mask(held.method, MOST_ROLE),
        url: mask(held.url, PAGE_LIMITS.url, CUT.url),
      })),
      password: page.password === true,
      said: mask(this.#said, MOST_SAID),
      text: mask(page.text, PAGE_LIMITS.text, CUT.text),
      title: mask(page.title, PAGE_LIMITS.label),
      url: mask(page.url, PAGE_LIMITS.url, CUT.url),
    };
  }
}
