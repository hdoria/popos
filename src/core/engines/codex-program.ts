// Codex as a subscription's program (docs/adr/0012): one app-server per call,
// spoken to in JSON-RPC over its own input and output, and ended with it.
import { writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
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
  CONFIG_READ,
  hasPlan,
  HELLO,
  inputOf,
  isManaged,
  ITS_NAMES,
  roundArgs,
  SIGN_OUT,
  threadOf,
} from "./codex-round";
import type { Started } from "./confined";
import { Outlet } from "./outlet";
import { answerOf, RENEW_MS, UNSURE } from "./plan-program";
import type {
  NotSignedIn,
  PlanProgram,
  Run,
  SignedIn,
  SignInPage,
} from "./plan-program";
import { UNASKED } from "./plan-round";
import type { PlanAnswer, PlanRound } from "./plan-round";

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
    const answer = await this.reply(method, params);
    return answer?.result;
  }

  // The same, with its error if it gave one.
  async reply(method: string, params?: Message): Promise<Message | undefined> {
    const id = this.say(method, params);
    return await this.until((message) =>
      message.id === id && message.method === undefined ? message : undefined
    );
  }

  // Hands over what it says, in order, until `read` makes something of it.
  // Undefined when it left first.
  async until<T>(
    read: (message: Message) => T | undefined
  ): Promise<T | undefined> {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- one line after the other
      const message = await this.next();
      const found = message === undefined ? undefined : read(message);
      if (message === undefined || found !== undefined) {
        return found;
      }
    }
  }

  // The next thing it says. Undefined once it left.
  async next(): Promise<Message | undefined> {
    const line: IteratorResult<string, unknown> = await this.lines.next();
    return line.done === true ? undefined : (parseJson(line.value) ?? {});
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

type Launch = (run: Run, args: readonly string[]) => Promise<Started>;

async function launchThrough(
  outlet: Outlet,
  run: Run,
  args: readonly string[]
): Promise<Started> {
  await writeFile(
    path.join(run.home, AUTHORITIES),
    rootCertificates.join("\n")
  );
  return await run.launch(
    args,
    codexEnvironment({ ...run, out: await outlet.url() })
  );
}

async function isSetElsewhere(
  codex: Conversation
): Promise<boolean | undefined> {
  return isManaged(
    await codex.ask("config/read", CONFIG_READ),
    await codex.ask("configRequirements/read")
  );
}

// How the account stands, before anything is asked of it: whether its folder
// is signed in, and whether someone else sets how Codex runs. Each undefined
// when it did not say.
async function standing(
  codex: Conversation
): Promise<{ setElsewhere?: boolean; signedIn?: boolean }> {
  await codex.open();
  const signedIn = hasPlan(await codex.ask("getAuthStatus", AUTH_STATUS));
  if (signedIn === undefined) {
    return {};
  }
  const setElsewhere = await isSetElsewhere(codex);
  return { signedIn, ...(setElsewhere === undefined ? {} : { setElsewhere }) };
}

// The person signs in at the page, and it hears of it by itself. "declined"
// when OpenAI gave no page to sign in at. "managed" when its workspace has it go
// where it has no way to, which ends the sign-in.
async function signedInAtPage(
  launch: Launch,
  run: Run,
  show: (page: SignInPage) => void
): Promise<boolean | "declined" | "managed"> {
  const child = await launch(run, codexArgs(run.home));
  const codex = await new Conversation(child).open();
  const asked = await codex.reply("account/login/start", {
    type: "chatgptDeviceCode",
  });
  const page = codexPage(asked?.result);
  if (page === undefined) {
    return asked !== undefined && "declined";
  }
  show(page);
  const signedIn = await codex.until(({ method, params }) =>
    method === "account/login/completed"
      ? isRecord(params) && params.success === true
      : undefined
  );
  const managed = signedIn === false && (await isSetElsewhere(codex)) === true;
  await child.stop();
  return managed ? "managed" : signedIn === true;
}

async function signIn(
  launch: Launch,
  run: Run,
  { page }: { page: (page: SignInPage) => void }
): Promise<SignedIn | NotSignedIn | undefined> {
  const signed = await signedInAtPage(launch, run, page);
  if (typeof signed === "string") {
    return { failed: signed };
  }
  if (!signed) {
    return undefined;
  }
  // What a workspace sends comes as it starts signed in, as each call will.
  const child = await launch(run, codexArgs(run.home));
  const codex = new Conversation(child);
  const { setElsewhere, signedIn } = await standing(codex);
  if (setElsewhere === true) {
    return { failed: "managed" };
  }
  return signedIn === true
    ? codexPlan(await codex.ask("account/read", {}))
    : UNSURE;
}

// Codex asks OpenAI about the account on its own as it starts, says nothing of
// it, and renews a sign-in refused there. It says how the account is only once
// it is done.
async function settled(codex: Conversation): Promise<void> {
  const slow = new AbortController();
  try {
    await Promise.race([
      codex.ask("account/read", {}),
      delay(RENEW_MS, undefined, { signal: slow.signal }),
    ]);
  } finally {
    slow.abort();
  }
}

// Asks the model, if the account may be used. Why it wasn't asked, when it
// wasn't.
async function ask(
  round: PlanRound,
  run: Run,
  codex: Conversation
): Promise<PlanAnswer | undefined> {
  const { setElsewhere, signedIn } = await standing(codex);
  // Before the sign-in itself, whose kind a workspace may set too.
  if (signedIn !== undefined && setElsewhere === true) {
    return { ok: false, reason: "managed" };
  }
  if (signedIn === false) {
    return { ok: false, reason: "signed-out" };
  }
  // Ended before it said, or can't tell: that says nothing of the account.
  if (signedIn === undefined || setElsewhere === undefined) {
    return UNASKED;
  }
  const started = await codex.ask("thread/start", threadOf(round, run.home));
  const thread = isRecord(started) ? started.thread : undefined;
  if (!isRecord(thread)) {
    return { ok: false, reason: "unavailable" };
  }
  // Nothing of the conversation went out yet.
  if (!(await round.still())) {
    return UNASKED;
  }
  codex.say("turn/start", { input: inputOf(round), threadId: thread.id });
  return undefined;
}

export function codexProgram(bin: () => Promise<string>): PlanProgram {
  const outlet = new Outlet(ITS_NAMES);
  const launch: Launch = async (run, args) =>
    await launchThrough(outlet, run, args);
  return {
    // Two at once could each renew the same sign-in, and lose it.
    alone: true,
    answer: async (round, run) => {
      await writeFile(path.join(run.home, CATALOG), catalog(round));
      const child = await launch(run, roundArgs(run.home));
      const codex = new Conversation(child);
      const asked = async (): Promise<PlanAnswer | undefined> => {
        const why = await ask(round, run, codex);
        if (why !== undefined) {
          await settled(codex);
        }
        return why;
      };
      const why = await run.whole(child, asked());
      if (why !== undefined) {
        return why;
      }
      const output = new CodexOutput(round.tools);
      let held: NodeJS.Timeout | undefined;
      const answer = await answerOf(run, child, {
        answering: () => output.answering,
        next: async () => {
          const message = await codex.next();
          if (message === undefined) {
            return output.ended();
          }
          const found = output.message(message);
          if (output.held !== undefined) {
            held ??= setTimeout(() => {
              void child.stop();
            }, HELD_MS);
          }
          return found;
        },
        said: () => output.said,
        wrote: round.wrote,
      });
      clearTimeout(held);
      return answer;
    },
    bin,
    close: async () => {
      await outlet.close();
    },
    credential: "auth.json",
    // The other is a number it gives itself, and sends with each request.
    keeps: ["auth.json", "installation_id"],
    signIn: async (run, o) => await signIn(launch, run, o),
    signOut: async (run) => {
      const child = await launch(run, SIGN_OUT);
      await child.exited;
    },
  };
}
