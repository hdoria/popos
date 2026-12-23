// Codex as a subscription's program (docs/adr/0012): one app-server per call,
// spoken to in JSON-RPC over its own input and output, and ended with it.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { rootCertificates } from "node:tls";

import { isRecord } from "../ai/service";
import { parseJson } from "./cli";
import {
  AUTH_STATUS,
  AUTHORITIES,
  CATALOG,
  catalog,
  codexArgs,
  codexEnvironment,
  CodexOutput,
  codexPage,
  codexPlan,
  hasPlan,
  HELLO,
  inputOf,
  roundArgs,
  SIGN_OUT,
  threadOf,
} from "./codex-round";
import type { Started } from "./confined";
import type { PlanProgram, Run } from "./plan-program";
import { UNASKED } from "./plan-round";

const HELD_MS = 500;

type Message = Record<string, unknown>;

class Conversation {
  private readonly child: Started;
  private readonly lines: AsyncIterator<string, unknown>;
  private asked = 0;

  constructor(child: Started) {
    this.child = child;
    this.lines = child.lines[Symbol.asyncIterator]();
  }

  say(method: string, params?: Message): number {
    this.asked += 1;
    this.write({ id: this.asked, method, params });
    return this.asked;
  }

  // What it answers. Undefined for an error, or when it left first.
  async ask(method: string, params?: Message): Promise<unknown> {
    const id = this.say(method, params);
    const answer = await this.until((message) =>
      message.id === id && message.method === undefined ? message : undefined
    );
    return answer?.result;
  }

  // Hands over what it says, in order, until `read` makes something of it.
  // Undefined when it left first.
  async until<T>(
    read: (message: Message) => T | undefined
  ): Promise<T | undefined> {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one line after the other
      const next: IteratorResult<string, unknown> = await this.lines.next();
      if (next.done === true) {
        return undefined;
      }
      const message = parseJson(next.value);
      const found = message === null ? undefined : read(message);
      if (found !== undefined) {
        return found;
      }
    }
  }

  async open(): Promise<this> {
    await this.ask("initialize", HELLO);
    this.write({ method: "initialized" });
    return this;
  }

  private write(message: Message): void {
    this.child.write(`${JSON.stringify(message)}\n`);
  }
}

async function launch(run: Run, args: readonly string[]): Promise<Started> {
  await writeFile(
    path.join(run.home, AUTHORITIES),
    rootCertificates.join("\n")
  );
  return await run.launch(args, codexEnvironment(run));
}

export const codexProgram = (bin: () => Promise<string>): PlanProgram => ({
  // Two at once could each renew the same sign-in, and lose it.
  alone: true,
  answer: async (round, run) => {
    await writeFile(path.join(run.home, CATALOG), catalog(round.model));
    const child = await launch(run, roundArgs(run.home));
    const codex = await new Conversation(child).open();
    const signedIn = hasPlan(await codex.ask("getAuthStatus", AUTH_STATUS));
    if (signedIn === false) {
      return { ok: false, reason: "signed-out" };
    }
    // Ended before it said: that tells nothing of the account.
    if (signedIn === undefined || !(await round.still())) {
      return UNASKED;
    }
    const started = await codex.ask("thread/start", threadOf(round, run.home));
    const thread = isRecord(started) ? started.thread : undefined;
    if (!isRecord(thread)) {
      return { ok: false, reason: "unavailable" };
    }
    codex.say("turn/start", { input: inputOf(round), threadId: thread.id });
    const output = new CodexOutput(round.tools);
    let held: NodeJS.Timeout | undefined;
    const answer = await codex.until((message) => {
      const found = output.message(message);
      if (output.held !== undefined) {
        held ??= setTimeout(() => {
          void child.stop();
        }, HELD_MS);
      }
      return found;
    });
    clearTimeout(held);
    return answer ?? output.ended();
  },
  bin,
  credential: "auth.json",
  signIn: async (run, o) => {
    const child = await launch(run, codexArgs(run.home));
    const codex = await new Conversation(child).open();
    const page = codexPage(
      await codex.ask("account/login/start", { type: "chatgptDeviceCode" })
    );
    if (page !== undefined) {
      o.page(page);
    }
    const signed =
      page !== undefined &&
      (await codex.until(({ method, params }) =>
        method === "account/login/completed"
          ? isRecord(params) && params.success === true
          : undefined
      ));
    return signed === true &&
      hasPlan(await codex.ask("getAuthStatus", AUTH_STATUS)) === true
      ? codexPlan(await codex.ask("account/read", {}))
      : undefined;
  },
  signOut: async (run) => {
    const child = await launch(run, SIGN_OUT);
    await child.exited;
  },
});
