// One page of the browser: its line in the DevTools connection, and the scripts
// that run in it.
import type { Devtools } from "./devtools.ts";
import { RefusalError } from "./refusal.ts";
import { number, record, text } from "./values.ts";

const WORLD = "popos";

export class Tab {
  readonly session: string;
  readonly target: string;
  // Settles once Chrome took what every page is opened with.
  ready: Promise<void> = Promise.resolve();
  readonly #chrome: Devtools;
  #world?: number;

  constructor(chrome: Devtools, target: string, session: string) {
    this.#chrome = chrome;
    this.target = target;
    this.session = session;
  }

  async call(
    method: string,
    params: Record<string, unknown> = {},
    withinMs?: number
  ): Promise<Record<string, unknown>> {
    return await this.#chrome.call(method, params, this.session, withinMs);
  }

  // Another document is in it: the world of the one before is gone.
  navigated(): void {
    this.#world = undefined;
  }

  // In a world of our own, where the page can't see or change what runs.
  async run(expression: string): Promise<unknown> {
    try {
      return await this.#evaluate(expression);
    } catch (error) {
      if (error instanceof RefusalError && error.code === "closed") {
        throw error;
      }
      // The page went to another address meanwhile.
      this.#world = undefined;
      return await this.#evaluate(expression);
    }
  }

  async #evaluate(expression: string): Promise<unknown> {
    if (this.#world === undefined) {
      const { executionContextId } = await this.call(
        "Page.createIsolatedWorld",
        // A page's main frame has the page's own id.
        { frameId: this.target, worldName: WORLD }
      );
      this.#world = number(executionContextId);
    }
    const answer = await this.call("Runtime.evaluate", {
      awaitPromise: true,
      contextId: this.#world,
      expression,
      returnByValue: true,
    });
    if (answer.exceptionDetails !== undefined) {
      throw new RefusalError("failed");
    }
    return record(answer.result).value;
  }

  async address(): Promise<string> {
    const { targetInfo } = await this.#chrome.call("Target.getTargetInfo", {
      targetId: this.target,
    });
    return text(record(targetInfo).url);
  }
}
