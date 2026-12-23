// The subscriptions signed in to on the server, each answering through its
// provider's own program (docs/adr/0012): claude-program.ts and
// codex-program.ts. Each account is a folder of its own, where the program
// itself keeps the sign-in: nothing here opens those files. A person signs in
// at the provider's page, and a code it gives them goes straight to the
// program that asked for it.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { SIGN_IN_CODE } from "../../shared/ai-accounts";
import type {
  AiSignIn,
  PlanProvider,
  SignInState,
} from "../../shared/ai-accounts";
import { start } from "./confined";
import type { Confine, Started } from "./confined";
import type { PlanProgram, Run, SignedIn } from "./plan-program";
import { UNASKED } from "./plan-round";
import type { PlanAnswer, PlanRound } from "./plan-round";

const PAGE_MS = 30_000;
const SIGN_IN_MS = 10 * 60_000;
const SIGN_OUT_MS = 20_000;

export interface PlanAccount {
  id: string;
  provider: PlanProvider;
}

export interface PlanAccountsOptions {
  // Where the accounts' folders are.
  dir: string;
  programs: Readonly<Record<PlanProvider, PlanProgram>>;
  confine: Confine;
  // Calls at once, and the memory each may take.
  processes: number;
  memoryMb: number;
}

// What the operator allows them (docs/server.md), small unless said: the
// server may share its machine.
export function processLimits(
  env: Readonly<Record<string, string | undefined>>
): Pick<PlanAccountsOptions, "memoryMb" | "processes"> {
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
  stop: AbortController;
  timer?: NodeJS.Timeout;
  // Hands it the code its page gave, once: what comes of it is told by `code`.
  give?: ((code: string) => void) | undefined;
  given: boolean;
  signed: Promise<SignedIn | "unsure" | undefined>;
}

// Hears what became of a sign-in that ended on its own: signed in with no code
// to give back, or not at all.
export type SignInEnded = (signed?: SignedIn) => Promise<void> | void;

// Ours, and a single name: it becomes a folder's.
const ACCOUNT = /^[a-z0-9][a-z0-9-]{0,63}$/u;
// One line, as the page gives it.
const CODE = /^[\u0021-\u007E]{4,}$/u;

// It can't be held to its reach here, or is not there to run.
const MISSING = new Error("the program can't run on this server");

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
    return (await Promise.race([asked(), ended()])) && !signal.aborted;
  } finally {
    over.abort();
  }
}

export class PlanAccounts {
  private readonly o: PlanAccountsOptions;
  private readonly attempts = new Map<string, Attempt>();
  // What runs for each account.
  private readonly running = new Map<Started, string>();
  // The accounts that answer one call at a time, while they do.
  private readonly alone = new Set<string>();
  // Removed. An account's id is never used again.
  private readonly gone = new Set<string>();
  private readonly waiting: (() => void)[] = [];
  private calls = 0;
  private closed = false;

  constructor(o: PlanAccountsOptions) {
    this.o = o;
  }

  // At the server's start: the folders of the accounts there are no more go.
  async open(accounts: readonly PlanAccount[]): Promise<void> {
    await mkdir(this.o.dir, { mode: 0o700, recursive: true });
    const folders = await readdir(this.o.dir);
    const gone = folders.filter((f) => !accounts.some((a) => a.id === f));
    await Promise.all(
      gone.map(async (f) => {
        await rm(path.join(this.o.dir, f), { force: true, recursive: true });
      })
    );
    // A new image may bring another version: fetched before anyone waits.
    const ahead = async (provider: PlanProvider): Promise<void> => {
      try {
        await this.o.programs[provider].bin();
      } catch {
        // The next call asks again, and says what is missing.
      }
    };
    for (const provider of new Set(accounts.map((a) => a.provider))) {
      void ahead(provider);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    this.wake();
    for (const attempt of this.attempts.values()) {
      clearTimeout(attempt.timer);
    }
    await this.end([...this.running.keys()]);
    await Promise.all(
      Object.values(this.o.programs).map(async (p) => {
        await p.close?.();
      })
    );
  }

  // ---------- answering ----------

  // One call. Never rejects; ended by `signal`, with everything it started.
  async answer(
    of: PlanAccount,
    round: PlanRound,
    signal: AbortSignal
  ): Promise<PlanAnswer> {
    const program = this.o.programs[of.provider];
    const alone = program.alone === true;
    if (!(await this.turn(of.id, alone, signal))) {
      return UNASKED;
    }
    try {
      return await this.run(
        of,
        signal,
        async (run) =>
          await program.answer(
            { ...round, still: async () => await before(signal, round.still) },
            run
          )
      );
    } catch (error) {
      return error === MISSING ? { ok: false, reason: "missing" } : UNASKED;
    } finally {
      this.calls -= 1;
      if (alone) {
        this.alone.delete(of.id);
      }
      this.wake();
    }
  }

  // Waits for room, for as long as whoever asks does.
  private async turn(
    id: string,
    alone: boolean,
    signal: AbortSignal
  ): Promise<boolean> {
    const full = (): boolean =>
      this.calls >= this.o.processes || (alone && this.alone.has(id));
    while (full() && !signal.aborted && !this.closed) {
      // oxlint-disable-next-line no-await-in-loop -- woken by whoever leaves, or by the end of the wait
      await this.woken(signal);
    }
    if (signal.aborted || this.closed) {
      return false;
    }
    this.calls += 1;
    if (alone) {
      this.alone.add(id);
    }
    return true;
  }

  // Everyone who waits looks again, in the order they came: the first may wait
  // for its account while the next has room.
  private wake(): void {
    for (const wake of this.waiting.splice(0)) {
      wake();
    }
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
  // folder has stays until another sign-in is finished.
  signIn(of: PlanAccount, ended?: SignInEnded): AiSignIn {
    this.cancel(of.id);
    let give: Attempt["give"];
    // oxlint-disable-next-line promise/avoid-new -- the person gives it, or never does
    const code = new Promise<string>((resolve) => {
      give = resolve;
    });
    const attempt: Attempt = {
      give,
      given: false,
      now: { attempt: randomUUID(), state: "preparing" },
      signed: Promise.resolve(undefined),
      stop: new AbortController(),
    };
    this.attempts.set(of.id, attempt);
    attempt.signed = this.signing(of, attempt, code, ended);
    return attempt.now;
  }

  private async signing(
    of: PlanAccount,
    attempt: Attempt,
    code: Promise<string>,
    ended: SignInEnded | undefined
  ): Promise<SignedIn | "unsure" | undefined> {
    const tell = (now: SignInState): void => {
      attempt.now = { attempt: attempt.now.attempt, ...now };
    };
    let signed: SignedIn | "unsure" | undefined;
    try {
      signed = await this.run(of, attempt.stop.signal, async (run) => {
        // Fetching the program may take longer than either wait.
        await this.o.programs[of.provider].bin();
        const end = (): void => {
          this.expire(of.id, attempt);
        };
        attempt.timer = setTimeout(end, PAGE_MS);
        return await this.o.programs[of.provider].signIn(run, {
          code,
          page: (page) => {
            if (attempt.now.state === "preparing") {
              tell({ state: "waiting", ...page });
              clearTimeout(attempt.timer);
              attempt.timer = setTimeout(end, SIGN_IN_MS);
              attempt.timer.unref();
            }
          },
        });
      });
      // Kept even when it was given up a moment before: it is in the folder.
      if (signed !== undefined && signed !== "unsure") {
        if (!attempt.given) {
          await ended?.(signed);
          tell({ state: "done" });
        } else if (this.attempts.get(of.id) === attempt) {
          this.cancel(of.id);
        }
        return signed;
      }
    } catch {
      // Told below, by how far it went.
    }
    clearTimeout(attempt.timer);
    if (this.attempts.get(of.id) === attempt) {
      // One that left before its page never ran as it should.
      const early = attempt.now.state === "preparing" ? "missing" : "expired";
      tell({ reason: attempt.given ? "refused" : early, state: "failed" });
      await ended?.();
    }
    return signed === "unsure" ? signed : undefined;
  }

  // What is done was seen by now, and goes. The rest ends where it is.
  private expire(account: string, attempt: Attempt): void {
    if (attempt.now.state === "done") {
      this.cancel(account);
    } else {
      attempt.stop.abort();
    }
  }

  signInNow(account: string): AiSignIn | undefined {
    return this.attempts.get(account)?.now;
  }

  // The code of this very attempt, once. Undefined when it was not taken: what
  // the account had is as it was. "unsure" when nothing tells which sign-in its
  // folder has now.
  async code(
    account: string,
    attemptId: string,
    code: string
  ): Promise<SignedIn | "unsure" | undefined> {
    const attempt = this.attempts.get(account);
    if (
      attempt?.now.state !== "waiting" ||
      attempt.given ||
      // One the person types at the page, not one it gives.
      attempt.now.userCode !== undefined ||
      attempt.now.attempt !== attemptId ||
      code.length > SIGN_IN_CODE.max ||
      !CODE.test(code)
    ) {
      return undefined;
    }
    attempt.given = true;
    attempt.give?.(code);
    attempt.give = undefined;
    return await attempt.signed;
  }

  cancel(account: string): void {
    const attempt = this.attempts.get(account);
    if (attempt === undefined) {
      return;
    }
    this.attempts.delete(account);
    clearTimeout(attempt.timer);
    attempt.stop.abort();
  }

  // For good: nothing runs for this account again.
  async remove(of: PlanAccount): Promise<void> {
    this.gone.add(of.id);
    await this.signOut(of);
  }

  // Ends what runs for the account, signs it out with its provider when it can,
  // and deletes its folder whatever happens.
  async signOut(of: PlanAccount): Promise<void> {
    this.cancel(of.id);
    const its = [...this.running].filter(([, a]) => a === of.id);
    await this.end(its.map(([child]) => child));
    const folder = this.folder(of.id);
    try {
      await this.run(
        of,
        AbortSignal.timeout(SIGN_OUT_MS),
        async (run) => {
          await this.o.programs[of.provider].signOut(run);
        },
        true
      );
    } catch {
      // Nothing to sign out with.
    } finally {
      await rm(folder, { force: true, recursive: true });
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

  // What a program does for an account, in an empty folder that is its home and
  // where it works. All it started ends with it, or with `signal`.
  private async run<T>(
    of: PlanAccount,
    signal: AbortSignal,
    work: (run: Run) => Promise<T>,
    // Of an account removed, its own end alone still runs.
    leaving = false
  ): Promise<T> {
    const account = this.folder(of.id);
    const home = await mkdtemp(path.join(tmpdir(), "popos-ai-"));
    const children: Started[] = [];
    const stop = (): void => {
      void this.end(children);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await work({
        account,
        home,
        launch: async (args, env) =>
          await this.launch(of, args, {
            children,
            env,
            home,
            over: () =>
              this.closed ||
              signal.aborted ||
              (this.gone.has(of.id) && !leaving),
          }),
      });
    } finally {
      signal.removeEventListener("abort", stop);
      await this.end(children);
      await rm(home, { force: true, recursive: true });
    }
  }

  // Refuses where it can't be held to its reach. Never runs any other way.
  private async launch(
    of: PlanAccount,
    args: readonly string[],
    o: {
      children: Started[];
      env: Record<string, string>;
      home: string;
      over: () => boolean;
    }
  ): Promise<Started> {
    const folder = this.folder(of.id);
    let bin: string;
    try {
      bin = await this.o.programs[of.provider].bin();
    } catch {
      throw MISSING;
    }
    const refuse = (): void => {
      if (o.over()) {
        throw new Error("nobody waits for it any more");
      }
    };
    // It may have been removed while this waited for room or for the program.
    refuse();
    await mkdir(folder, { mode: 0o700, recursive: true });
    const command = await this.o.confine(
      { bin, folders: [folder, o.home] },
      args
    );
    if (command === null) {
      throw MISSING;
    }
    refuse();
    const child = start(command, {
      cwd: o.home,
      env: o.env,
      memoryMb: this.o.memoryMb,
    });
    o.children.push(child);
    this.running.set(child, of.id);
    const forget = async (): Promise<void> => {
      await child.exited;
      this.running.delete(child);
    };
    void forget();
    return child;
  }
}
