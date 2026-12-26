// The server's side of one runner (docs/adr/0016): what it was asked and has
// not answered yet, and the environments open on it. It is all in
// memory, because one server answers an installation: after a restart nothing is
// open, and the links end what they still had. It knows nothing of who may use
// a computer (../postgres/computers.ts) or of HTTP (../../server/runner-door.ts).
import { randomUUID } from "node:crypto";

import { boxRequest, ranOf } from "../../runner/protocol.ts";
import type { BoxKind, Ran } from "../../runner/protocol.ts";
import { JobError, refusedOf, WIRE } from "../../runner/wire.ts";
import type {
  BoxState,
  Job,
  JobProblem,
  JobRequest,
  Next,
  Question,
  Refused,
  RefusedFor,
} from "../../runner/wire.ts";

// How a job went, as its link said and checked against what was asked.
export interface Done {
  file?: Uint8Array;
  ran?: Ran;
  // What the code was kept from, when it has a network.
  refused?: Refused[];
}

// Whether what runs in an environment may go to a place.
export type Reach = (url: URL) => Promise<RefusedFor | "yes">;

interface Asked {
  answering: boolean;
  data: Uint8Array | undefined;
  job: Job;
  reject: (error: JobError) => void;
  resolve: (done: Done) => void;
  timer: NodeJS.Timeout;
}

interface Held {
  kind: BoxKind;
  // Unset: it has no network.
  reach: Reach | undefined;
  timer: NodeJS.Timeout;
}

// After these, nobody knows what is left of an environment.
const ENDED: ReadonlySet<JobProblem> = new Set<JobProblem>([
  "away",
  "broken",
  "not-open",
  "timeout",
]);

// Lost its line for less than this, a link is still the one a key opens for.
const GAP_MS = 10_000;
// The same, for a link that has just come: it may be the one before, started
// again. One that is still there asks as soon as it is answered, or a second
// later if its line broke (FIRST_WAIT_MS in ../../runner/serve.ts). Silent for
// longer than this, it loses its place.
const BACK_MS = 2000;
const LOOK_MS = 50;

// The link one key opens for, and what is asked of it.
export class RunnerLine {
  boxes: BoxState[] = [];
  private readonly asked = new Map<string, Asked>();
  private readonly held = new Map<string, Held>();
  private readonly changed: () => void;
  private link: string | undefined;
  private lost: NodeJS.Timeout | undefined;
  // Something to say before the wait is over.
  private news = false;
  // Under way at the door (runner-door.ts).
  requests = 0;
  private queue: Job[] = [];
  // The last link turned away.
  private refused: string | undefined;
  private seen = 0;
  private turn = 0;
  private wake: (() => void) | undefined;

  constructor(changed: () => void) {
    this.changed = changed;
  }

  get connected(): boolean {
    return this.link !== undefined;
  }

  is(link: string): boolean {
    return this.link === link;
  }

  holds(env: string): boolean {
    return this.held.has(env);
  }

  // Boxes that could take one more environment, as far as is known here.
  free(kind: BoxKind): number {
    const open = [...this.held.values()].filter((h) => h.kind === kind);
    const usable = this.boxes.filter(
      (b) => b.kind === kind && b.standing === "closed"
    );
    return usable.length - open.length;
  }

  // ---------- the link ----------

  // Undefined: another link is using this key. A link let in, or one whose key
  // was taken away meanwhile, hears at once what to hold: nothing. So does one
  // that heard something else, whichever way the answer before was lost.
  async next(
    link: string,
    { boxes, hold: told }: Question,
    signal: AbortSignal
  ): Promise<Next | undefined> {
    if (!this.is(link)) {
      await this.letIn(link, signal);
    }
    // Ended, or left to the one there.
    if (!this.is(link)) {
      return this.connected ? undefined : { hold: [], jobs: [] };
    }
    clearTimeout(this.lost);
    const differ = JSON.stringify(this.boxes) !== JSON.stringify(boxes);
    this.boxes = boxes;
    if (differ) {
      this.changed();
    }
    // One it asked before and gave up on. Nobody reads that answer.
    this.turn += 1;
    const { turn } = this;
    this.wake?.();
    if (!this.news && this.holdsOnly(told)) {
      await this.waited(signal);
    }
    // Ended, or taken by another, while it waited.
    if (!this.is(link)) {
      return this.connected ? undefined : { hold: [], jobs: [] };
    }
    const hold = [...this.held.keys()];
    if (turn !== this.turn) {
      return { hold, jobs: [] };
    }
    this.seen = signal.aborted ? 0 : Date.now();
    clearTimeout(this.lost);
    this.lost = setTimeout(() => {
      this.end();
      this.changed();
    }, WIRE.lostMs);
    if (signal.aborted) {
      return { hold, jobs: [] };
    }
    this.news = false;
    const jobs = this.queue;
    this.queue = [];
    return { hold, jobs };
  }

  // These went out and did not arrive. Nobody knows whether they were done, so
  // they are never sent again and their environments end.
  undelivered(jobs: readonly Job[]): void {
    for (const { env } of jobs) {
      this.close(env);
    }
  }

  // The job whose answer is coming in, for one request at a time: a file is held
  // in memory while it does. busy: another one is at it.
  answering(link: string, id: string): Job | "busy" | undefined {
    const asked = this.is(link) ? this.asked.get(id) : undefined;
    if (asked === undefined || asked.answering) {
      return asked && "busy";
    }
    asked.answering = true;
    return asked.job;
  }

  // The answer did not arrive whole. It may come again.
  cutShort(id: string): void {
    const asked = this.asked.get(id);
    if (asked !== undefined) {
      asked.answering = false;
    }
  }

  // The bytes a job puts in a box, once.
  data(link: string, id: string): Uint8Array | undefined {
    const asked = this.is(link) ? this.asked.get(id) : undefined;
    const data = asked?.data;
    if (asked !== undefined) {
      asked.data = undefined;
    }
    return data;
  }

  // Who says where the code of an environment may go, for the link that has it.
  reachOf(link: string, env: string): Reach | undefined {
    return this.is(link) ? this.held.get(env)?.reach : undefined;
  }

  answered(
    id: string,
    answer: { file: Uint8Array } | { ran?: unknown; refused?: unknown }
  ): void {
    const asked = this.asked.get(id);
    if (asked === undefined) {
      return;
    }
    const { job } = asked;
    if (job.op === "get") {
      const file = "file" in answer ? answer.file : undefined;
      if (file === undefined || file.length > job.most) {
        this.failed(id, "broken");
        return;
      }
      asked.resolve({ file });
    } else if (job.op === "run") {
      const ran = "ran" in answer ? ranOf(answer.ran, job.output) : undefined;
      if (ran === undefined) {
        this.failed(id, "broken");
        return;
      }
      const refused = "refused" in answer ? refusedOf(answer.refused) : [];
      asked.resolve({ ran, refused });
    } else {
      asked.resolve({});
    }
    this.forget(id);
  }

  // What only this job got wrong leaves its environment open.
  failed(id: string, code: JobProblem): void {
    const asked = this.asked.get(id);
    if (asked === undefined) {
      return;
    }
    this.forget(id);
    asked.reject(new JobError(code));
    if (asked.job.op === "open" || ENDED.has(code)) {
      this.close(asked.job.env);
    }
  }

  // ---------- the server ----------

  // Handed over when this returns. What it returns ends with the answer.
  async ask(
    request: JobRequest,
    kind: BoxKind,
    o: { data?: Uint8Array; ms: number; reach?: Reach }
  ): Promise<Done> {
    const { env } = request;
    // The link would refuse it.
    if (boxRequest(request) === undefined) {
      throw new JobError("invalid");
    }
    if (!this.connected) {
      throw new JobError("away");
    }
    if (request.op === "open") {
      const timer = setTimeout(() => {
        this.close(env);
      }, request.lifeMs);
      this.held.set(env, { kind, reach: o.reach, timer });
    } else if (!this.held.has(env)) {
      throw new JobError("not-open");
    }
    const job: Job = { ...request, id: randomUUID(), kind };
    // oxlint-disable-next-line promise/avoid-new -- answered by another request
    return await new Promise<Done>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.failed(job.id, "timeout");
      }, o.ms);
      this.asked.set(job.id, {
        answering: false,
        data: o.data,
        job,
        reject,
        resolve,
        timer,
      });
      this.queue.push(job);
      this.tell();
    });
  }

  // The link hears of it with its next answer. What was asked of it fails now.
  close(env: string): void {
    const held = this.held.get(env);
    if (held === undefined) {
      return;
    }
    clearTimeout(held.timer);
    this.held.delete(env);
    this.queue = this.queue.filter((job) => job.env !== env);
    for (const [id, { job }] of this.asked) {
      if (job.env === env) {
        this.failed(id, "not-open");
      }
    }
    this.tell();
  }

  // The link is gone, or its key is.
  end(): void {
    clearTimeout(this.lost);
    this.link = undefined;
    this.boxes = [];
    this.queue = [];
    for (const { timer } of this.held.values()) {
      clearTimeout(timer);
    }
    this.held.clear();
    for (const id of this.asked.keys()) {
      this.failed(id, "away");
    }
    this.tell();
    this.news = false;
  }

  // The key opens for this link, unless another one is still there. One that has
  // just stopped can look as if it were: its line takes a moment to close, or it
  // had none open. So a link that comes waits for that. The last one turned away
  // doesn't: it is a second runner, and would always be at hand to take the
  // place of the first when that one's line breaks.
  private async letIn(link: string, signal: AbortSignal): Promise<void> {
    let last = link === this.refused;
    const gap = last ? GAP_MS : BACK_MS;
    const until = Date.now() + BACK_MS;
    while (this.there(gap)) {
      if (last) {
        this.refused = link;
        return;
      }
      // After a server that stood still, what came meanwhile is only read now.
      last = Date.now() >= until;
      // oxlint-disable-next-line no-await-in-loop, promise/avoid-new -- one look after the other
      await new Promise<void>((resolve) => {
        setTimeout(resolve, LOOK_MS);
      });
      // It hung up, its key was taken away or the server is closing, or another
      // question of its own got there first.
      if (signal.aborted || !this.connected || this.is(link)) {
        return;
      }
    }
    this.end();
    this.link = link;
    this.news = true;
    this.seen = Date.now();
  }

  private there(gap: number): boolean {
    const asking = this.wake !== undefined;
    return this.connected && (asking || Date.now() - this.seen < gap);
  }

  private forget(id: string): void {
    clearTimeout(this.asked.get(id)?.timer);
    this.asked.delete(id);
  }

  private holdsOnly(envs: readonly string[]): boolean {
    const said = new Set(envs);
    return said.size === this.held.size && envs.every((e) => this.held.has(e));
  }

  private tell(): void {
    this.news = true;
    this.wake?.();
  }

  private async waited(signal: AbortSignal): Promise<void> {
    // oxlint-disable-next-line promise/avoid-new -- woken by another request
    await new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        if (this.wake === done) {
          this.wake = undefined;
        }
        resolve();
      };
      const timer = setTimeout(done, WIRE.waitMs);
      this.wake = done;
      if (signal.aborted) {
        done();
      } else {
        signal.addEventListener("abort", done, { once: true });
      }
    });
  }
}
