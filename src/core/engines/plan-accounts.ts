// The subscriptions signed in to on the server, each answering through its
// provider's own program (docs/adr/0012): claude-program.ts, codex-program.ts
// and grok-program.ts. The program itself keeps each sign-in, in the account's
// folder (plan-folders.ts). A person signs in at the provider's page, and a
// code it gives them goes straight to the program that asked for it.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { SIGN_IN_CODE } from "../../shared/ai-accounts";
import type {
  AiSignIn,
  PlanProvider,
  SignInFailure,
  SignInState,
} from "../../shared/ai-accounts";
import { start } from "./confined";
import type { Confine, Started } from "./confined";
import { onlyThese, PlanFolders } from "./plan-folders";
import type { Placed } from "./plan-folders";
import { RENEW_MS, UnsettledError } from "./plan-program";
import type { NotSignedIn, PlanProgram, Run, SignedIn } from "./plan-program";
import { UNASKED } from "./plan-round";
import type { PlanAnswer, PlanFailure, PlanRound } from "./plan-round";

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

// What became of a sign-in: nothing when nobody signed in, why its program
// refused it, or why the one that was made could not be recorded.
type Outcome =
  | { signed: SignedIn }
  | { lost: unknown }
  | NotSignedIn
  | undefined;

interface Use {
  folder: string;
  // Of an account removed, its own end alone still runs.
  leaving?: true;
  signal: AbortSignal;
  // Told when `signal` ends it and it can't be ended yet: nobody has to wait.
  leave?: () => void;
}

interface Attempt {
  now: AiSignIn;
  // Where it is made.
  folder: string;
  stop: AbortController;
  timer?: NodeJS.Timeout;
  // Hands it the code its page gave, once: what comes of it is told by `code`.
  give?: ((code: string) => void) | undefined;
  given: boolean;
  // Past giving up: its code was given, or what it made is being recorded.
  finishing: boolean;
  outcome: Promise<Outcome>;
}

export interface SignInEnds {
  // Records a sign-in that was made. `place` puts it in force, with the time
  // it is recorded at: the last thing before the record stands. A rejection
  // leaves the account as it was, unless it is an `UnsettledError`.
  keep: (
    signed: SignedIn,
    place: (at: number) => Promise<void>
  ) => Promise<void>;
  // It ended on its own: at its page, or with nobody signed in.
  ended?: () => void;
}

// What an answer says of the sign-in it came through, and not of the call.
const ITS_OWN: ReadonlySet<PlanFailure> = new Set(["limit", "signed-out"]);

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

// There to run, fetched first when it wasn't.
const ready = (program: PlanProgram) => async (): Promise<boolean> => {
  await program.bin();
  return true;
};

function whyNot(attempt: Attempt, outcome: Outcome): SignInFailure {
  if (outcome !== undefined && "failed" in outcome) {
    return outcome.failed;
  }
  if (attempt.given) {
    return "refused";
  }
  // One that left before its page never ran as it should.
  return attempt.now.state === "preparing" ? "missing" : "expired";
}

export class PlanAccounts {
  private readonly o: PlanAccountsOptions;
  private readonly folders: PlanFolders;
  // The last sign-in of each account, and all that did not end yet.
  private readonly attempts = new Map<string, Attempt>();
  private readonly unsettled = new Map<Attempt, string>();
  // What runs, for which account, and what is not to be ended half way.
  private readonly running = new Map<
    Started,
    { account: string; whole?: Promise<unknown> }
  >();
  // The accounts that answer one call at a time, while they do.
  private readonly alone = new Set<string>();
  // Removed. An account's id is never used again.
  private readonly gone = new Set<string>();
  private readonly waiting: (() => void)[] = [];
  // The last sign-out asked for. They run one at a time.
  private leaving: Promise<void> = Promise.resolve();
  private calls = 0;
  private closed = false;

  constructor(o: PlanAccountsOptions) {
    this.o = o;
    this.folders = new PlanFolders(o.dir);
  }

  // At the server's start, with the sign-in recorded for each account. The ids
  // of those whose sign-in is not there any more.
  async open(
    accounts: readonly (PlanAccount & { signedInAt: number | null })[]
  ): Promise<string[]> {
    const lost = await this.folders.open(
      accounts.map(({ id, provider, signedInAt }) => ({
        credential: this.o.programs[provider].credential,
        id,
        signedInAt,
      }))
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
    return lost;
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
    if (!(await this.turn(of.id, alone, signal, round.waits))) {
      return UNASKED;
    }
    const left = new AbortController();
    const leave = (): void => {
      left.abort();
    };
    const leaving = async (): Promise<PlanAnswer> => {
      await once(left.signal, "abort");
      return UNASKED;
    };
    const answering = async (): Promise<PlanAnswer> => {
      const folder = this.folders.current(of.id);
      try {
        const answer = await this.run(
          of,
          { folder, leave, signal },
          async (run) =>
            await program.answer(
              {
                ...round,
                still: async () =>
                  (await before(signal, round.still)) && !this.over(of),
              },
              run
            )
        );
        // Another took its place meanwhile, or it was being recorded and was
        // undone: that says nothing of the account.
        return !answer.ok &&
          ITS_OWN.has(answer.reason) &&
          folder !== this.folders.current(of.id)
          ? UNASKED
          : answer;
      } catch (error) {
        if (this.gone.has(of.id)) {
          // Removed meanwhile: whoever asked looks at what became of it.
          await before(signal, round.still);
          return UNASKED;
        }
        return error === MISSING ? { ok: false, reason: "missing" } : UNASKED;
      } finally {
        this.calls -= 1;
        if (alone) {
          this.alone.delete(of.id);
        }
        this.wake();
      }
    };
    return await Promise.race([answering(), leaving()]);
  }

  private over(of: PlanAccount): boolean {
    return this.closed || this.gone.has(of.id);
  }

  // Waits for room, for as long as whoever asks does.
  private async turn(
    id: string,
    alone: boolean,
    signal: AbortSignal,
    waits?: (waiting: boolean) => void
  ): Promise<boolean> {
    const full = (): boolean =>
      this.calls >= this.o.processes || (alone && this.alone.has(id));
    const waited = full() && !signal.aborted && !this.closed;
    if (waited) {
      waits?.(true);
    }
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
    if (waited) {
      waits?.(false);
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
  // account has stays in force until another sign-in is recorded. Its program
  // runs beside the calls, so it waits for those before it to be gone: whoever
  // asks keeps two people from waiting for one another (ai-accounts.ts).
  signIn(of: PlanAccount, ends: SignInEnds): AiSignIn {
    const id = randomUUID();
    const folder = this.folders.apart(of.id, id);
    this.cancel(of.id);
    const earlier = [...this.unsettled.keys()].map(
      async ({ outcome }) => await outcome
    );
    let give: Attempt["give"];
    // oxlint-disable-next-line promise/avoid-new -- the person gives it, or never does
    const code = new Promise<string>((resolve) => {
      give = resolve;
    });
    const attempt: Attempt = {
      finishing: false,
      folder,
      give,
      given: false,
      now: { attempt: id, state: "preparing" },
      outcome: Promise.resolve(undefined),
      stop: new AbortController(),
    };
    this.attempts.set(of.id, attempt);
    this.unsettled.set(attempt, of.id);
    attempt.outcome = this.signing(of, attempt, { code, earlier, ends });
    return attempt.now;
  }

  private async signing(
    of: PlanAccount,
    attempt: Attempt,
    o: {
      code: Promise<string>;
      earlier: readonly Promise<unknown>[];
      ends: SignInEnds;
    }
  ): Promise<Outcome> {
    const { code, ends } = o;
    const tell = (now: SignInState): void => {
      attempt.now = { attempt: attempt.now.attempt, ...now };
    };
    await Promise.allSettled(o.earlier);
    const made = await this.made(of, attempt, { code, tell });
    clearTimeout(attempt.timer);
    let outcome: Outcome;
    try {
      // Given up, or out of time, just before it was made: nobody keeps it.
      if (
        made !== undefined &&
        "signed" in made &&
        !attempt.stop.signal.aborted
      ) {
        attempt.finishing = true;
        outcome = await this.keep(of, attempt, { ends, ...made });
      } else {
        outcome = made !== undefined && "failed" in made ? made : undefined;
        await this.discard(of, attempt.folder);
      }
    } finally {
      this.unsettled.delete(attempt);
      attempt.finishing = false;
    }
    if (this.attempts.get(of.id) !== attempt) {
      return outcome;
    }
    if (outcome === undefined || !("signed" in outcome)) {
      tell({ reason: whyNot(attempt, outcome), state: "failed" });
      ends.ended?.();
    } else if (attempt.given) {
      this.cancel(of.id);
    } else {
      tell({ state: "done" });
      this.timed(attempt, SIGN_IN_MS, () => {
        this.cancel(of.id);
      });
      ends.ended?.();
    }
    return outcome;
  }

  // The program's own sign-in, in a folder apart. Never rejects.
  private async made(
    of: PlanAccount,
    attempt: Attempt,
    o: { code: Promise<string>; tell: (now: SignInState) => void }
  ): Promise<{ signed: SignedIn } | NotSignedIn | undefined> {
    const program = this.o.programs[of.provider];
    const { folder } = attempt;
    const { signal } = attempt.stop;
    const over = (): void => {
      attempt.stop.abort();
    };
    try {
      return await this.run(of, { folder, signal }, async (run) => {
        // Fetching the program may take longer than either wait. Whoever gave
        // up doesn't wait for it, nor do those after them.
        if (!(await before(signal, ready(program)))) {
          throw new Error("nobody waits for it any more");
        }
        this.timed(attempt, PAGE_MS, over);
        const made = await program.signIn(run, {
          code: o.code,
          page: (page) => {
            if (attempt.now.state === "preparing") {
              o.tell({ state: "waiting", ...page });
              this.timed(attempt, SIGN_IN_MS, over);
            }
          },
        });
        return made === undefined || "failed" in made ? made : { signed: made };
      });
    } catch {
      return undefined;
    }
  }

  // Records what was made and puts it in force, or leaves all as it was.
  private async keep(
    of: PlanAccount,
    attempt: Attempt,
    o: { ends: SignInEnds; signed: SignedIn }
  ): Promise<Outcome> {
    let placed: Placed | undefined;
    try {
      await o.ends.keep(o.signed, async (at) => {
        placed = await this.folders.place(of.id, attempt.folder, at);
      });
    } catch (error) {
      // Both stay until the next start, which knows the one recorded.
      if (!(error instanceof UnsettledError)) {
        placed?.undo();
        await this.discard(of, placed?.folder ?? attempt.folder);
      }
      return { lost: error };
    }
    if (placed?.old !== undefined) {
      await this.dropped(placed.old);
    }
    return { signed: o.signed };
  }

  // A sign-in nobody keeps: ended with its provider too, when one was made.
  private async discard(of: PlanAccount, folder: string): Promise<void> {
    const { credential } = this.o.programs[of.provider];
    try {
      await access(path.join(folder, credential));
      await this.signOut(of, folder);
    } catch {
      // Nothing to sign out of, or to sign out with.
    }
    await this.dropped(folder);
  }

  // Never rejects: a sign-in is over whether or not its folder could go.
  private async dropped(folder: string): Promise<void> {
    try {
      await this.folders.drop(folder);
    } catch {
      // It goes with its account, or at a next start that can delete it.
    }
  }

  // One at a time: removing several accounts would start as many programs.
  private async signOut(of: PlanAccount, folder: string): Promise<void> {
    const earlier = this.leaving;
    const leave = async (): Promise<void> => {
      await Promise.allSettled([earlier]);
      const program = this.o.programs[of.provider];
      const signal = AbortSignal.timeout(SIGN_OUT_MS);
      if (await before(signal, ready(program))) {
        await this.run(of, { folder, leaving: true, signal }, async (run) => {
          await program.signOut(run);
        });
      }
    };
    this.leaving = leave();
    await this.leaving;
  }

  private timed(attempt: Attempt, ms: number, end: () => void): void {
    clearTimeout(attempt.timer);
    if (!this.closed) {
      attempt.timer = setTimeout(end, ms);
      attempt.timer.unref();
    }
  }

  signInNow(account: string): AiSignIn | undefined {
    return this.attempts.get(account)?.now;
  }

  // What comes of a sign-in that is past giving up, if this account has one.
  finishing(account: string): Promise<unknown> | undefined {
    const attempt = this.attempts.get(account);
    return attempt?.finishing === true ? attempt.outcome : undefined;
  }

  // The code of this very attempt, once. Undefined when it was not taken,
  // "unsure" when nothing tells, and rejects when what it made could not be
  // recorded: in all of them the account is as it was.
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
    attempt.finishing = true;
    // The program checks it in its own time.
    clearTimeout(attempt.timer);
    attempt.give?.(code);
    attempt.give = undefined;
    const outcome = await attempt.outcome;
    if (outcome !== undefined && "lost" in outcome) {
      throw outcome.lost;
    }
    if (outcome !== undefined && "failed" in outcome) {
      return outcome.failed === "unsure" ? "unsure" : undefined;
    }
    return outcome?.signed;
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

  // For good: ends what runs for the account, signs it out with its provider
  // when it can, and deletes its folder whatever happens.
  async remove(of: PlanAccount): Promise<void> {
    const folder = this.folders.current(of.id);
    this.gone.add(of.id);
    this.cancel(of.id);
    const its = [...this.running].filter(([, r]) => r.account === of.id);
    await this.end(its.map(([child]) => child));
    const making = [...this.unsettled].filter(([, a]) => a === of.id);
    await Promise.all(making.map(async ([attempt]) => await attempt.outcome));
    await this.discard(of, folder);
    await this.folders.remove(of.id);
  }

  // ---------- running ----------

  private async end(children: readonly Started[]): Promise<void> {
    await Promise.all(
      children.map(async (child) => {
        const whole = this.running.get(child)?.whole;
        if (whole !== undefined) {
          await Promise.race([
            whole,
            delay(RENEW_MS, undefined, { ref: false }),
          ]);
        }
        await child.stop();
      })
    );
  }

  // What a program does for an account, in a folder made for it, which is its
  // home and where it works. All it started ends with it, or with `signal`.
  private async run<T>(
    of: PlanAccount,
    o: Use,
    work: (run: Run) => Promise<T>
  ): Promise<T> {
    return await this.folders.using(
      o.folder,
      async () => await this.ran(of, o, work)
    );
  }

  private async ran<T>(
    of: PlanAccount,
    o: Use,
    work: (run: Run) => Promise<T>
  ): Promise<T> {
    const { folder, signal } = o;
    const home = await mkdtemp(path.join(tmpdir(), "popos-ai-"));
    const children: Started[] = [];
    const stop = (): void => {
      if (children.some((c) => this.running.get(c)?.whole !== undefined)) {
        o.leave?.();
      }
      void this.end(children);
    };
    signal.addEventListener("abort", stop, { once: true });
    try {
      return await work({
        account: folder,
        home,
        launch: async (args, env, still) =>
          await this.launch(of, args, {
            children,
            env,
            folder,
            home,
            over: () =>
              signal.aborted ||
              this.closed ||
              (this.gone.has(of.id) && o.leaving !== true),
            still,
          }),
        whole: async (child, saving) => {
          const running = this.running.get(child);
          if (running === undefined) {
            return await saving;
          }
          running.whole = Promise.allSettled([saving]);
          try {
            return await saving;
          } finally {
            delete running.whole;
          }
        },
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
      folder: string;
      home: string;
      over: () => boolean;
      still?: (() => Promise<boolean>) | undefined;
    }
  ): Promise<Started> {
    let bin: string;
    try {
      bin = await this.o.programs[of.provider].bin();
    } catch {
      throw MISSING;
    }
    const refuse = (still = true): void => {
      if (!still || o.over()) {
        throw new Error("nobody waits for it any more");
      }
    };
    // It may have been removed while this waited for room or for the program.
    refuse();
    await mkdir(o.folder, { mode: 0o700, recursive: true });
    const { keeps } = this.o.programs[of.provider];
    if (keeps !== undefined) {
      await onlyThese(o.folder, keeps);
    }
    const command = await this.o.confine(
      { bin, folders: [o.folder, o.home] },
      args
    );
    if (command === null) {
      throw MISSING;
    }
    refuse(await o.still?.());
    const child = start(command, {
      cwd: o.home,
      env: o.env,
      memoryMb: this.o.memoryMb,
    });
    o.children.push(child);
    this.running.set(child, { account: of.id });
    const forget = async (): Promise<void> => {
      await child.exited;
      this.running.delete(child);
    };
    void forget();
    return child;
  }
}
