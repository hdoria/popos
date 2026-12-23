// Claude Code on the server, answering through the subscriptions signed in to
// here (docs/adr/0012). Each account is a folder of its own, where Claude Code
// itself keeps the sign-in: nothing here opens those files. A person signs in
// at Anthropic's page, and the code it gives them goes straight to the
// program that asked for it.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { SIGN_IN_CODE } from "../../shared/ai-accounts";
import type { AiSignIn } from "../../shared/ai-accounts";
import {
  claudeEnvironment,
  ClaudeOutput,
  roundArgs,
  roundEnvironment,
  roundInput,
  signedIn,
  signInPage,
} from "./claude-round";
import { start } from "./confined";
import type { Confine, Started } from "./confined";
import type { PlanAnswer, PlanRound } from "./plan-round";
import { ToolLists } from "./tool-list";

const PAGE_MS = 30_000;
const SIGN_IN_MS = 10 * 60_000;
const CODE_MS = 60_000;
const STATUS_MS = 20_000;
const HELD_MS = 500;
// How the program leaves when it doesn't take a code.
const REFUSED = 1;

export interface ClaudeAccountsOptions {
  // Where the accounts' folders are.
  dir: string;
  // The program's path, or a rejection while there is none.
  program: () => Promise<string>;
  confine: Confine;
  // Calls at once, and the memory each may take.
  processes: number;
  memoryMb: number;
}

// What the operator allows them (docs/server.md), small unless said: the
// server may share its machine.
export function processLimits(
  env: Readonly<Record<string, string | undefined>>
): Pick<ClaudeAccountsOptions, "memoryMb" | "processes"> {
  const read = (name: string, usual: number, max: number): number => {
    const text = env[name]?.trim();
    if (text === undefined || text === "") {
      return usual;
    }
    const n = Number(text);
    if (!Number.isInteger(n) || n < 1 || n > max) {
      throw new Error(`${name} must be a whole number from 1 to ${max}`);
    }
    return n;
  };
  return {
    memoryMb: read("TUCANO_AI_PROCESS_MEMORY", 384, 8192),
    processes: read("TUCANO_AI_PROCESSES", 2, 32),
  };
}

interface Attempt {
  now: AiSignIn;
  child?: Started;
  output: string;
  timer?: NodeJS.Timeout;
  // Its code was given: what comes of it is told by `code`.
  given: boolean;
  closed: boolean;
  fail: (reason: "missing" | "refused" | "expired") => void;
}

// Ours, and a single name: it becomes a folder's.
const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,63}$/u;
// One line, as the page gives it.
const CODE = /^[\u0021-\u007E]{4,}$/u;

const MISSING: PlanAnswer = { ok: false, reason: "missing" };
const CANCELLED: PlanAnswer = { ok: false, reason: "unavailable" };

// `asked`, or false once `signal` ends the wait for it.
async function before(
  signal: AbortSignal,
  asked: () => Promise<boolean>
): Promise<boolean> {
  if (signal.aborted) {
    return false;
  }
  const over = new AbortController();
  const ended = async (): Promise<boolean> => {
    await once(signal, "abort", { signal: over.signal });
    return false;
  };
  try {
    return await Promise.race([asked(), ended()]);
  } finally {
    over.abort();
  }
}

// An empty folder for one run of the program, its home and where it works.
async function within<T>(work: (home: string) => Promise<T>): Promise<T> {
  const home = await mkdtemp(path.join(tmpdir(), "popos-ai-"));
  try {
    return await work(home);
  } finally {
    await rm(home, { force: true, recursive: true });
  }
}

export class ClaudeAccounts {
  private readonly o: ClaudeAccountsOptions;
  private readonly lists = new ToolLists();
  private readonly attempts = new Map<string, Attempt>();
  // What runs for each account.
  private readonly running = new Map<Started, string>();
  // Removed. An account's id is never used again.
  private readonly gone = new Set<string>();
  private readonly waiting: (() => void)[] = [];
  private calls = 0;
  private closed = false;

  constructor(o: ClaudeAccountsOptions) {
    this.o = o;
  }

  // At the server's start: the folders of the accounts there are no more go.
  async open(accounts: readonly string[]): Promise<void> {
    await mkdir(this.o.dir, { mode: 0o700, recursive: true });
    const folders = await readdir(this.o.dir);
    const gone = folders.filter((f) => !accounts.includes(f));
    await Promise.all(
      gone.map(async (f) => {
        await rm(path.join(this.o.dir, f), { force: true, recursive: true });
      })
    );
    if (accounts.length > 0) {
      // A new image may bring another version: fetched before anyone waits.
      const ahead = async (): Promise<void> => {
        try {
          await this.o.program();
        } catch {
          // The next call asks again, and says what is missing.
        }
      };
      void ahead();
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const wake of this.waiting.splice(0)) {
      wake();
    }
    for (const attempt of this.attempts.values()) {
      clearTimeout(attempt.timer);
    }
    await this.end([...this.running.keys()]);
    await this.lists.close();
  }

  // ---------- answering ----------

  // One call. Never rejects; ended by `signal`, with everything it started.
  async answer(
    account: string,
    round: PlanRound,
    signal: AbortSignal
  ): Promise<PlanAnswer> {
    if (!(await this.turn(signal))) {
      return CANCELLED;
    }
    try {
      return await within(async (home) => {
        const list = await this.lists.open(round.tools);
        try {
          return await this.ask(account, round, {
            home,
            signal,
            tools: list.url,
          });
        } finally {
          list.close();
        }
      });
    } catch {
      return CANCELLED;
    } finally {
      this.calls -= 1;
      this.waiting.shift()?.();
    }
  }

  private async ask(
    account: string,
    round: PlanRound,
    o: { home: string; signal: AbortSignal; tools: string }
  ): Promise<PlanAnswer> {
    const child = await this.launch(account, roundArgs(round), {
      env: (folder) =>
        roundEnvironment(round, {
          account: folder,
          home: o.home,
          tools: o.tools,
        }),
      home: o.home,
    });
    if (child === null) {
      // Of an account removed meanwhile, whoever asked says what it was.
      const removed =
        this.gone.has(account) && !(await before(o.signal, round.still));
      return removed ? CANCELLED : MISSING;
    }
    const stop = (): void => {
      void child.stop();
    };
    let held: NodeJS.Timeout | undefined;
    o.signal.addEventListener("abort", stop, { once: true });
    try {
      if (!(await before(o.signal, round.still)) || o.signal.aborted) {
        return CANCELLED;
      }
      child.end(roundInput(round));
      const output = new ClaudeOutput(round.tools);
      for await (const line of child.lines) {
        const answer = output.line(line);
        if (answer !== undefined) {
          return answer;
        }
        if (output.held !== undefined) {
          held ??= setTimeout(stop, HELD_MS);
        }
      }
      return output.ended();
    } finally {
      clearTimeout(held);
      o.signal.removeEventListener("abort", stop);
      await child.stop();
    }
  }

  // Waits for room, for as long as whoever asks does.
  private async turn(signal: AbortSignal): Promise<boolean> {
    while (this.calls >= this.o.processes && !signal.aborted && !this.closed) {
      // oxlint-disable-next-line no-await-in-loop -- woken by whoever leaves, or by the end of the wait
      await this.woken(signal);
    }
    if (signal.aborted || this.closed) {
      // The turn it was woken for goes to the next.
      this.waiting.shift()?.();
      return false;
    }
    this.calls += 1;
    return true;
  }

  private async woken(signal: AbortSignal): Promise<void> {
    // oxlint-disable-next-line promise/avoid-new -- woken by an event
    await new Promise<void>((resolve) => {
      const wake = (): void => {
        signal.removeEventListener("abort", wake);
        const at = this.waiting.indexOf(wake);
        if (at !== -1) {
          this.waiting.splice(at, 1);
        }
        resolve();
      };
      this.waiting.push(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  // ---------- signing in ----------

  // Starts a sign-in, in place of one still open for this account. What the
  // folder has stays until another sign-in is finished. `failed` hears it end on
  // its own.
  signIn(account: string, failed?: () => void): AiSignIn {
    this.cancel(account);
    const attempt: Attempt = {
      closed: false,
      fail: (reason) => {
        if (attempt.closed || attempt.now.state === "failed") {
          return;
        }
        attempt.now = { attempt: attempt.now.attempt, reason, state: "failed" };
        failed?.();
      },
      given: false,
      now: { attempt: randomUUID(), state: "preparing" },
      output: "",
    };
    this.attempts.set(account, attempt);
    attempt.timer = setTimeout(() => {
      attempt.fail("expired");
      void attempt.child?.stop();
    }, SIGN_IN_MS + PAGE_MS);
    attempt.timer.unref();
    const open = async (): Promise<void> => {
      try {
        await within(async (home) => {
          await this.page(account, attempt, home);
        });
        if (!attempt.given) {
          // One that left before its page never ran as it should.
          attempt.fail(
            attempt.now.state === "preparing" ? "missing" : "expired"
          );
        }
      } catch {
        attempt.fail("missing");
      }
    };
    void open();
    return attempt.now;
  }

  // The program at its page, until it leaves.
  private async page(
    account: string,
    attempt: Attempt,
    home: string
  ): Promise<void> {
    const child = await this.launch(account, ["auth", "login", "--claudeai"], {
      home,
    });
    if (child === null) {
      throw new Error("Claude Code can't run here");
    }
    attempt.child = child;
    if (attempt.closed) {
      await child.stop();
      return;
    }
    const slow = setTimeout(() => {
      void child.stop();
    }, PAGE_MS);
    try {
      for await (const line of child.lines) {
        attempt.output = `${attempt.output}${line}\n`.slice(-8000);
        const url = signInPage(attempt.output);
        if (url !== undefined && attempt.now.state === "preparing") {
          clearTimeout(slow);
          attempt.now = {
            attempt: attempt.now.attempt,
            state: "waiting",
            url,
          };
        }
      }
      await child.exited;
    } finally {
      clearTimeout(slow);
    }
  }

  signInNow(account: string): AiSignIn | undefined {
    return this.attempts.get(account)?.now;
  }

  // The code of this very attempt, once. Undefined when it was not taken: what
  // the account had is as it was, which only the program's own refusal says.
  // "unsure" when it was ended, or nothing tells which sign-in its folder has.
  async code(
    account: string,
    attemptId: string,
    code: string
  ): Promise<{ plan?: string } | "unsure" | undefined> {
    const attempt = this.attempts.get(account);
    if (
      attempt?.child === undefined ||
      attempt.given ||
      attempt.now.state !== "waiting" ||
      attempt.now.attempt !== attemptId ||
      code.length > SIGN_IN_CODE.max ||
      !CODE.test(code)
    ) {
      return undefined;
    }
    attempt.given = true;
    // From here on it has the time of a code, not of a page.
    clearTimeout(attempt.timer);
    attempt.child.end(`${code}\n`);
    const left = await Promise.race([
      attempt.child.exited,
      delay(CODE_MS, null, { ref: false }),
    ]);
    await attempt.child.stop();
    if (left === 0) {
      try {
        const status = await this.status(account);
        if (status !== undefined) {
          this.cancel(account);
          return status;
        }
      } catch {
        // It could not be asked: as when it says nothing.
      }
    }
    attempt.fail("refused");
    return left === REFUSED ? undefined : "unsure";
  }

  cancel(account: string): void {
    const attempt = this.attempts.get(account);
    if (attempt === undefined) {
      return;
    }
    this.attempts.delete(account);
    attempt.closed = true;
    clearTimeout(attempt.timer);
    void attempt.child?.stop();
  }

  private async status(
    account: string
  ): Promise<{ plan?: string } | undefined> {
    return await within(async (home) => {
      const child = await this.launch(account, ["auth", "status"], { home });
      const timer = setTimeout(() => {
        void child?.stop();
      }, STATUS_MS);
      const lines: string[] = [];
      for await (const line of child?.lines ?? []) {
        lines.push(line);
      }
      clearTimeout(timer);
      return signedIn(lines.join("\n"));
    });
  }

  // For good: nothing runs for this account again.
  async remove(account: string): Promise<void> {
    this.gone.add(account);
    await this.signOut(account);
  }

  // Ends what runs for the account, signs it out with Anthropic when it can,
  // and deletes its folder whatever happens.
  async signOut(account: string): Promise<void> {
    this.cancel(account);
    const its = [...this.running].filter(([, a]) => a === account);
    await this.end(its.map(([child]) => child));
    try {
      await within(async (home) => {
        const child = await this.launch(account, ["auth", "logout"], {
          home,
          leaving: true,
        });
        const timer = setTimeout(() => {
          void child?.stop();
        }, STATUS_MS);
        await child?.exited;
        clearTimeout(timer);
      });
    } finally {
      await rm(this.folder(account), { force: true, recursive: true });
    }
  }

  // ---------- running ----------

  private async end(children: readonly Started[]): Promise<void> {
    await Promise.all(
      children.map(async (child) => {
        this.running.delete(child);
        await child.stop();
      })
    );
  }

  private folder(account: string): string {
    if (!ACCOUNT.test(account)) {
      throw new Error("not an account of this installation");
    }
    return path.join(this.o.dir, account);
  }

  // Null where it can't be held to its reach. Never runs any other way.
  private async launch(
    account: string,
    args: readonly string[],
    o: {
      env?: (folder: string) => Record<string, string>;
      home: string;
      // Of an account removed, its own end alone still runs.
      leaving?: true;
    }
  ): Promise<Started | null> {
    const folder = this.folder(account);
    const over = (): boolean =>
      this.closed || (this.gone.has(account) && o.leaving === undefined);
    let bin: string;
    try {
      bin = await this.o.program();
    } catch {
      return null;
    }
    // It may have been removed while this waited for room or for the program.
    if (over()) {
      return null;
    }
    await mkdir(folder, { mode: 0o700, recursive: true });
    const command = await this.o.confine(
      { bin, folders: [folder, o.home] },
      args
    );
    if (command === null || over()) {
      return null;
    }
    const child = start(command, {
      cwd: o.home,
      env:
        o.env?.(folder) ?? claudeEnvironment({ account: folder, home: o.home }),
      memoryMb: this.o.memoryMb,
    });
    this.running.set(child, account);
    const forget = async (): Promise<void> => {
      await child.exited;
      this.running.delete(child);
    };
    void forget();
    return child;
  }
}
