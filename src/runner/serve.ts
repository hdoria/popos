// The link at work (docs/adr/0016): it asks a PopOS server what to do, has a
// box do it, and says how it went. It decides nothing: who may use a computer
// is the server's to know. Every environment here ends when the server stops
// answering, refuses the key or no longer counts it among those to hold.
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

import { BoxError } from "./box-error.ts";
import type { AnyBox } from "./boxes.ts";
import { checked, openClosed } from "./closed.ts";
import type { BoxKind } from "./protocol.ts";
import { JobError, nextOf, WIRE } from "./wire.ts";
import type { BoxState, Job, JobProblem, Next } from "./wire.ts";

export interface ServeOptions {
  boxes: readonly AnyBox[];
  key: string;
  // One line for whoever runs it: never a key, a command or what one said.
  say: (line: string) => void;
  signal: AbortSignal;
  url: URL;
}

// A box that has just ended takes some seconds to come back.
const OPEN_MS = 25_000;
const AGAIN_MS = 500;
const CALL_MS = 60_000;
const ANSWERS = 3;
const FIRST_WAIT_MS = 1000;
const LAST_WAIT_MS = 10_000;
const REFUSED_MS = 60_000;

// Undefined: not an address a key may be sent to. Without https anyone on the
// way could read it, so only this machine and names that never leave a private
// network go without.
export function serverUrl(text: string): URL | undefined {
  if (!URL.canParse(text)) {
    return undefined;
  }
  const url = new URL(text);
  const near = /^(?:[^.:[\]]+|.+\.internal|127\.[\d.]+|\[::1\])$/u;
  const plain = url.protocol === "http:" && near.test(url.hostname);
  if (url.username !== "" || (url.protocol !== "https:" && !plain)) {
    return undefined;
  }
  // It may be in a folder of an address.
  return new URL(`${url.origin}${url.pathname.replace(/\/*$/u, "/")}`);
}

const problemOf = (error: unknown): JobProblem =>
  error instanceof BoxError || error instanceof JobError
    ? error.code
    : "broken";

class Link {
  private readonly envs = new Map<string, AnyBox>();
  private hold = new Set<string>();
  private readonly id = randomUUID();
  private lastSaid = "";
  private lost: NodeJS.Timeout | undefined;
  private readonly o: ServeOptions;
  private readonly states = new Map<AnyBox, boolean>();
  private readonly using = new Set<AnyBox>();

  constructor(o: ServeOptions) {
    this.o = o;
  }

  async run(): Promise<void> {
    const { signal } = this.o;
    await this.look();
    let pause = FIRST_WAIT_MS;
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
        pause = FIRST_WAIT_MS;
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
      closed: this.states.get(box) === true,
      kind: box.kind,
      name: box.name,
    }));
    const res = await this.call(
      "runner/next",
      JSON.stringify({ boxes }),
      WIRE.waitMs + 10_000
    );
    const next = res.ok ? nextOf(await res.json()) : undefined;
    if (next === undefined) {
      return res.status;
    }
    clearTimeout(this.lost);
    this.lost = setTimeout(() => {
      this.endAll();
    }, WIRE.lostMs);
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
      return JSON.stringify({ ok: true, ran });
    }
    if (job.op === "get") {
      return new Uint8Array(await box.get(job.env, job.path, job.most));
    }
    const res = await this.call(`runner/file?job=${job.id}`, "", CALL_MS);
    if (!res.ok) {
      throw new JobError("not-open");
    }
    await box.put(job.env, job.path, new Uint8Array(await res.arrayBuffer()));
    return JSON.stringify({ ok: true });
  }

  // Said again when it may not have arrived: the server takes it once.
  private async answer(
    id: string,
    answer: string | Uint8Array<ArrayBuffer>
  ): Promise<void> {
    for (let n = 0; n < ANSWERS && !this.o.signal.aborted; n += 1) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one try after the other
        await this.call(`runner/answer?job=${id}`, answer, CALL_MS);
        return;
      } catch {
        // oxlint-disable-next-line no-await-in-loop -- as above
        await this.rest(FIRST_WAIT_MS);
      }
    }
  }

  // ---------- the boxes ----------

  private async open({
    env,
    kind,
    lifeMs,
  }: Job & { op: "open" }): Promise<void> {
    const until = Date.now() + OPEN_MS;
    let refused = 0;
    do {
      const free = this.free(kind);
      refused = 0;
      for (const box of free) {
        // oxlint-disable-next-line no-await-in-loop -- one box after the other
        const got = await this.tried(box, env, lifeMs);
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
    throw new JobError("taken");
  }

  // The ones that passed their last check first.
  private free(kind: BoxKind): AnyBox[] {
    return this.o.boxes
      .filter((box) => box.kind === kind && !this.using.has(box))
      .toSorted(
        (a, b) => Number(this.states.get(b)) - Number(this.states.get(a))
      );
  }

  private async tried(
    box: AnyBox,
    env: string,
    lifeMs: number
  ): Promise<"no" | "open" | "unsafe"> {
    // Another job took it while this one was at the box before.
    if (this.using.has(box)) {
      return "no";
    }
    this.using.add(box);
    try {
      const opened = await openClosed(box, lifeMs, env);
      const closed = !("open" in opened);
      this.states.set(box, closed);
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
    return "open";
  }

  private end(env: string): void {
    const box = this.envs.get(env);
    if (box === undefined) {
      return;
    }
    this.envs.delete(env);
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

  // Says how each box is before the first environment, for whoever connects it.
  private async look(): Promise<void> {
    await Promise.all(
      this.o.boxes.map(async (box) => {
        this.using.add(box);
        const { ok, says } = await checked(box);
        this.using.delete(box);
        this.states.set(box, ok);
        this.o.say(`${box.kind} ${box.name}: ${says}`);
      })
    );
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
