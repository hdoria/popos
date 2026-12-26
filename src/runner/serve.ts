// The link at work (docs/adr/0016): it asks a PopOS server what to do, has a
// box do it, and says how it went. It decides nothing: who may use a computer
// is the server's to know. Every environment here ends when the server stops
// answering, refuses the key or no longer counts it among those to hold.
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

import { BoxError } from "./box-error.ts";
import type { AnyBox } from "./boxes.ts";
import { checked, openClosed } from "./closed.ts";
import { Kept } from "./kept.ts";
import type { Address } from "./names.ts";
import type { BoxKind } from "./protocol.ts";
import { WayOut } from "./way-out.ts";
import { bareName, JobError, nextOf, verdictOf, WIRE } from "./wire.ts";
import type {
  BoxStanding,
  BoxState,
  Job,
  JobProblem,
  Next,
  RefusedFor,
} from "./wire.ts";

export interface ServeOptions {
  boxes: readonly AnyBox[];
  key: string;
  // For tests: who looks up the server's own names.
  lookup?: (host: string) => Promise<Address[]>;
  // More addresses the code is kept from, such as this machine's own.
  refused?: [string, number][];
  // One line for whoever runs it: never a key, a command or what one said.
  say: (line: string) => void;
  signal: AbortSignal;
  // Shorter waits, for a test.
  times?: {
    firstMs?: number;
    lookMs?: number;
    lostMs?: number;
    openMs?: number;
  };
  url: URL;
}

// A box that has just ended takes some seconds to come back.
const OPEN_MS = 25_000;
const AGAIN_MS = 500;
const CALL_MS = 60_000;
const REACH_MS = 15_000;
// For how long an answer is said again. Longer than the server may take to see
// that the one before broke off (runner-door.ts).
const ANSWER_MS = 90_000;
const FIRST_WAIT_MS = 1000;
const LAST_WAIT_MS = 10_000;
const REFUSED_MS = 60_000;
// How often a box that isn't closed is checked again.
const LOOK_MS = 60_000;

const problemOf = (error: unknown): JobProblem =>
  error instanceof BoxError || error instanceof JobError
    ? error.code
    : "broken";

class Link {
  private readonly envs = new Map<string, AnyBox>();
  private readonly found = new Map<AnyBox, string>();
  // Between two tries, at first.
  private readonly firstMs: number;
  private hold = new Set<string>();
  private readonly id = randomUUID();
  private readonly kept: Kept;
  private lastSaid = "";
  private lost: NodeJS.Timeout | undefined;
  private readonly o: ServeOptions;
  // What people call the server, once it said.
  private server: string | undefined;
  private readonly standings = new Map<AnyBox, BoxStanding>();
  private readonly using = new Set<AnyBox>();
  // Of the environments that were given a network.
  private readonly ways = new Map<string, WayOut>();

  constructor(o: ServeOptions) {
    this.o = o;
    this.kept = new Kept({
      asSite: o.lookup,
      lookup: o.lookup,
      own: bareName(o.url),
      ranges: o.refused ?? [],
    });
    this.firstMs = o.times?.firstMs ?? FIRST_WAIT_MS;
  }

  async run(): Promise<void> {
    const { signal } = this.o;
    await this.look();
    void this.keepLooking();
    let pause = this.firstMs;
    while (!signal.aborted) {
      // oxlint-disable-next-line no-await-in-loop -- one question at a time
      const next = await this.next().catch(() => 0);
      if (signal.aborted) {
        break;
      }
      if (typeof next === "number") {
        // oxlint-disable-next-line no-await-in-loop -- as above
        await this.rest(this.turnedAway(next) ?? pause);
        pause = Math.min(pause * 2, LAST_WAIT_MS);
      } else {
        pause = this.firstMs;
        this.say("Connected to the server");
        this.obey(next);
      }
    }
    clearTimeout(this.lost);
    this.endAll();
  }

  // ---------- the server ----------

  private async call(
    path: string,
    body: string | Uint8Array<ArrayBuffer>,
    ms: number
  ): Promise<Response> {
    const { key, signal, url } = this.o;
    return await fetch(new URL(path, url), {
      body,
      headers: {
        authorization: `Bearer ${key}`,
        "content-type":
          typeof body === "string"
            ? "application/json"
            : "application/octet-stream",
        [WIRE.who]: this.id,
      },
      method: "POST",
      // The key goes nowhere else.
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(ms)]),
    });
  }

  // The status, when it is not an answer.
  private async next(): Promise<Next | number> {
    const boxes: BoxState[] = this.o.boxes.map((box) => ({
      kind: box.kind,
      name: box.name,
      standing: this.standings.get(box) ?? "silent",
    }));
    const res = await this.call(
      "runner/next",
      JSON.stringify({ boxes, hold: [...this.hold] }),
      WIRE.waitMs + 10_000
    );
    const next = res.ok ? nextOf(await res.json()) : undefined;
    if (next === undefined) {
      return res.status;
    }
    clearTimeout(this.lost);
    this.lost = setTimeout(() => {
      this.endAll();
    }, this.o.times?.lostMs ?? WIRE.lostMs);
    return next;
  }

  // How long to wait before asking again. Undefined: as after any failure.
  private turnedAway(status: number): number | undefined {
    if (status === 401) {
      this.endAll();
      this.say("The server refused the key. Make a new one in PopOS");
      return REFUSED_MS;
    }
    if (status === 409) {
      this.endAll();
      this.say("Another runner is using this key");
      return LAST_WAIT_MS;
    }
    this.say("The server doesn't answer. Trying again");
    return undefined;
  }

  // ---------- the jobs ----------

  private obey({ hold, jobs }: Next): void {
    this.hold = new Set(hold);
    for (const env of this.envs.keys()) {
      if (!this.hold.has(env)) {
        this.end(env);
      }
    }
    for (const job of jobs) {
      void this.take(job);
    }
  }

  private async take(job: Job): Promise<void> {
    let answer: string | Uint8Array<ArrayBuffer>;
    try {
      answer = await this.done(job);
    } catch (error) {
      answer = JSON.stringify({ error: problemOf(error) });
    }
    await this.answer(job.id, answer);
  }

  private async done(job: Job): Promise<string | Uint8Array<ArrayBuffer>> {
    if (job.op === "open") {
      await this.open(job);
      return JSON.stringify({ ok: true });
    }
    const box = this.envs.get(job.env);
    if (box === undefined) {
      throw new JobError("not-open");
    }
    if (job.op === "run") {
      const { command, env, output, timeoutMs } = job;
      const ran = await box.run(env, { command, output, timeoutMs });
      const refused = this.ways.get(env)?.told() ?? [];
      return JSON.stringify({ ok: true, ran, refused });
    }
    if (job.op === "get") {
      return await box.get(job.env, job.path, job.most);
    }
    const res = await this.call(`runner/file?job=${job.id}`, "", CALL_MS);
    if (!res.ok) {
      throw new JobError("not-open");
    }
    await box.put(job.env, job.path, new Uint8Array(await res.arrayBuffer()));
    return JSON.stringify({ ok: true });
  }

  // Said again when it may not have arrived: the server takes it once, and 404
  // is how it says that it did, or that it gave up on the job.
  private async answer(
    id: string,
    answer: string | Uint8Array<ArrayBuffer>
  ): Promise<void> {
    const until = Date.now() + ANSWER_MS;
    let pause = this.firstMs;
    do {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one try after the other
        const res = await this.call(`runner/answer?job=${id}`, answer, CALL_MS);
        if (res.ok || res.status === 404) {
          return;
        }
      } catch {
        // It may not have arrived.
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      await this.rest(pause);
      pause = Math.min(pause * 2, LAST_WAIT_MS);
    } while (Date.now() < until && !this.o.signal.aborted);
    if (!this.o.signal.aborted) {
      this.say("The server didn't take an answer");
    }
  }

  // ---------- the boxes ----------

  private async open({
    env,
    kind,
    lifeMs,
    network,
  }: Job & { op: "open" }): Promise<void> {
    const until = Date.now() + (this.o.times?.openMs ?? OPEN_MS);
    let refused = 0;
    do {
      const free = this.free(kind);
      refused = 0;
      for (const box of free) {
        // oxlint-disable-next-line no-await-in-loop -- one box after the other
        const got = await this.tried(box, {
          env,
          lifeMs,
          network: network === true,
        });
        if (got === "open") {
          return;
        }
        refused += got === "unsafe" ? 1 : 0;
      }
      if (refused > 0 && refused === free.length) {
        throw new JobError("unsafe");
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      await this.rest(AGAIN_MS);
    } while (Date.now() < until && !this.o.signal.aborted);
    const busy = [...this.envs.values()].some((box) => box.kind === kind);
    throw new JobError(busy ? "taken" : "away");
  }

  // The ones that passed their last check first.
  private free(kind: BoxKind): AnyBox[] {
    return this.o.boxes
      .filter((box) => box.kind === kind && !this.using.has(box))
      .toSorted(
        (a, b) =>
          Number(this.standings.get(b) === "closed") -
          Number(this.standings.get(a) === "closed")
      );
  }

  private async tried(
    box: AnyBox,
    o: { env: string; lifeMs: number; network: boolean }
  ): Promise<"no" | "open" | "unsafe"> {
    const { env, lifeMs, network } = o;
    // Another job took it while this one was at the box before.
    if (this.using.has(box)) {
      return "no";
    }
    this.using.add(box);
    try {
      const opened = await openClosed(box, lifeMs, env, network);
      const closed = !("open" in opened);
      this.standings.set(box, closed ? "closed" : "open");
      if (!closed) {
        this.using.delete(box);
        return "unsafe";
      }
    } catch {
      this.using.delete(box);
      return "no";
    }
    this.envs.set(env, box);
    // The server gave up on it meanwhile.
    if (!this.hold.has(env)) {
      this.end(env);
      throw new JobError("not-open");
    }
    // After the check, which finds the box as closed as any other.
    if (network) {
      this.ways.set(env, this.wayOut(box, env));
    }
    return "open";
  }

  private wayOut(box: AnyBox, env: string): WayOut {
    return new WayOut({
      ask: async (host, port) => await this.reach(env, host, port),
      call: async (signal) => await box.out(env, signal),
      kept: async () => await this.kept.list(this.server),
    });
  }

  private async reach(
    env: string,
    host: string,
    port: number
  ): Promise<RefusedFor | "yes"> {
    const res = await this.call(
      `runner/reach?env=${env}`,
      JSON.stringify({ host, port }),
      REACH_MS
    );
    const said = res.ok ? verdictOf(await res.json()) : undefined;
    if (said === undefined) {
      throw new Error("The server didn't say");
    }
    this.server = said.server;
    return said.may;
  }

  private end(env: string): void {
    const box = this.envs.get(env);
    if (box === undefined) {
      return;
    }
    this.envs.delete(env);
    this.ways.get(env)?.end();
    this.ways.delete(env);
    this.using.delete(box);
    // It ends by itself at its time if it doesn't answer.
    box.close(env).catch(() => null);
  }

  private endAll(): void {
    this.hold.clear();
    for (const env of this.envs.keys()) {
      this.end(env);
    }
  }

  // Every box before the first environment, then the ones that didn't pass:
  // a busy machine, or a box that is slow to come back, is no reason to leave
  // one out for good. Says how each one is when that changes.
  private async look(): Promise<void> {
    const left = this.o.boxes.filter(
      (box) => !this.using.has(box) && this.standings.get(box) !== "closed"
    );
    await Promise.all(
      left.map(async (box) => {
        this.using.add(box);
        const { says, standing } = await checked(box);
        this.using.delete(box);
        if (standing !== undefined) {
          this.standings.set(box, standing);
        }
        if (this.found.get(box) !== says) {
          this.found.set(box, says);
          this.o.say(`${box.kind} ${box.name}: ${says}`);
        }
      })
    );
  }

  private async keepLooking(): Promise<void> {
    while (!this.o.signal.aborted) {
      // oxlint-disable-next-line no-await-in-loop -- one look after the other
      await this.rest(this.o.times?.lookMs ?? LOOK_MS);
      if (!this.o.signal.aborted) {
        // oxlint-disable-next-line no-await-in-loop -- as above
        await this.look();
      }
    }
  }

  // ---------- the rest ----------

  // Once for each change, not for each try.
  private say(line: string): void {
    if (line !== this.lastSaid) {
      this.lastSaid = line;
      this.o.say(line);
    }
  }

  private async rest(ms: number): Promise<void> {
    if (ms > 0 && !this.o.signal.aborted) {
      await wait(ms, undefined, { signal: this.o.signal }).catch(() => null);
    }
  }
}

// Until `signal` ends it.
export const serve = async (o: ServeOptions): Promise<void> => {
  await new Link(o).run();
};
