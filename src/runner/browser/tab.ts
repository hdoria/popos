// One page of the browser: its line in the DevTools connection, and the scripts
// that run in it.
import { deferred } from "./deferred.ts";
import type { Devtools } from "./devtools.ts";
import { RefusalError } from "./refusal.ts";
import { number, record, text } from "./values.ts";

const WORLD = "popos";

// What every hand on the same page shares.
interface Page {
  // Settles once Chrome took what every page is opened with.
  ready: Promise<void>;
  world?: number;
}

export class Tab {
  readonly session: string;
  readonly target: string;
  readonly page: Page;
  readonly #chrome: Devtools;
  readonly #over?: AbortSignal;

  constructor(
    chrome: Devtools,
    { session, target }: { session: string; target: string },
    page: Page,
    over?: AbortSignal
  ) {
    this.#chrome = chrome;
    this.#over = over;
    this.page = page;
    this.target = target;
    this.session = session;
  }

  // The same page, in hands that can do nothing more to it once `over`.
  until(over: AbortSignal): Tab {
    return new Tab(this.#chrome, this, this.page, over);
  }

  async call(
    method: string,
    params: Record<string, unknown> = {},
    withinMs?: number
  ): Promise<Record<string, unknown>> {
    return await this.#chrome.call(method, params, {
      over: this.#over,
      session: this.session,
      withinMs,
    });
  }

  // Until Chrome took what every page is opened with. It may never, for one that
  // another page opened and then got busy with itself.
  async prepared(withinMs: number): Promise<void> {
    const { promise: late, reject } = deferred<undefined>();
    const stop = (): void => {
      reject(new RefusalError("turn"));
    };
    if (this.#over?.aborted === true) {
      stop();
    }
    this.#over?.addEventListener("abort", stop);
    const timer = setTimeout(() => {
      reject(new RefusalError("stuck"));
    }, withinMs);
    try {
      await Promise.race([late, this.page.ready]);
    } finally {
      clearTimeout(timer);
      this.#over?.removeEventListener("abort", stop);
    }
  }

  // Another document is in it: the world of the one before is gone.
  navigated(): void {
    this.page.world = undefined;
  }

  // In a world of our own, where the page can't see or change what runs.
  async run(expression: string, withinMs?: number): Promise<unknown> {
    try {
      return await this.#evaluate(expression, withinMs);
    } catch (error) {
      if (error instanceof RefusalError && error.code !== "failed") {
        throw error;
      }
      // The page went to another address meanwhile.
      this.page.world = undefined;
      return await this.#evaluate(expression, withinMs);
    }
  }

  async #evaluate(expression: string, withinMs?: number): Promise<unknown> {
    if (this.page.world === undefined) {
      const { executionContextId } = await this.call(
        "Page.createIsolatedWorld",
        // A page's main frame has the page's own id.
        { frameId: this.target, worldName: WORLD },
        withinMs
      );
      this.page.world = number(executionContextId);
    }
    const answer = await this.call(
      "Runtime.evaluate",
      {
        awaitPromise: true,
        contextId: this.page.world,
        expression,
        returnByValue: true,
      },
      withinMs
    );
    if (answer.exceptionDetails !== undefined) {
      throw new RefusalError("failed");
    }
    return record(answer.result).value;
  }

  async address(): Promise<string> {
    const { targetInfo } = await this.#chrome.call(
      "Target.getTargetInfo",
      { targetId: this.target },
      { over: this.#over }
    );
    return text(record(targetInfo).url);
  }
}
