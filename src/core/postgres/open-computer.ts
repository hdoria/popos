// A computer open for an agent (computers.ts, docs/adr/0016). Every step asks
// again, in the transaction that hands it to the runner and under the lock a
// change of who may do what waits for, whether it may go on. While it is open
// that is asked again every few seconds, between steps too, and a no ends it.
// What is run and what comes back is never kept or logged here.
import { setTimeout } from "node:timers/promises";

import { eq } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import type { Ran } from "../../runner/protocol.ts";
import { JobError } from "../../runner/wire.ts";
import type { JobRequest, Refused, RefusedFor } from "../../runner/wire.ts";
import type { Done, RunnerLine } from "../runners/line.ts";
import { refuse, shareAdministration } from "./administration";
import { drizzleOn } from "./drizzle";
import { runners as runnersTable } from "./schema";
import { still, transaction } from "./transaction";

// The kind of box agents run code in.
export const CODE = "code";
// What each step may take past the time it was given: finding a box that is
// back, or a file going both ways.
const OPEN_MS = 75_000;
const FILE_MS = 130_000;
const GRACE_MS = 30_000;
const WATCH_MS = 5000;

// May this go on? Asked in the transaction of each step.
export type Permit = (c: PoolClient) => Promise<boolean>;
// Why what runs there may not go to a place. Asked in the transaction that
// answers, after whether it may go on.
export type Network = (
  c: PoolClient,
  url: URL
) => Promise<RefusedFor | undefined>;

export class Computer {
  private readonly env: string;
  // The one it was opened on: a removed runner's is never asked for again.
  private readonly line: RunnerLine;
  private readonly network: Network | undefined;
  private readonly permit: Permit;
  private readonly pool: Pool;
  private readonly runner: string;
  private readonly signal: AbortSignal | undefined;
  private readonly closed: ((computer: Computer) => void) | undefined;
  // The checks above, from the first step on.
  private asking: Promise<void> | undefined;
  private refused = false;
  private readonly end = (): void => {
    this.close();
  };

  // signal: ends it. closed: told each time close is called. network: unset, it
  // has none.
  constructor(o: {
    env: string;
    line: RunnerLine;
    network?: Network | undefined;
    permit: Permit;
    pool: Pool;
    runner: string;
    signal?: AbortSignal | undefined;
    closed?: ((computer: Computer) => void) | undefined;
  }) {
    this.env = o.env;
    this.line = o.line;
    this.network = o.network;
    this.permit = o.permit;
    this.pool = o.pool;
    this.runner = o.runner;
    this.signal = o.signal;
    this.closed = o.closed;
    this.signal?.addEventListener("abort", this.end, { once: true });
  }

  get isOpen(): boolean {
    return this.line.holds(this.env);
  }

  async start(lifeMs: number): Promise<void> {
    const request = { env: this.env, lifeMs, op: "open" } as const;
    const { network } = this;
    await (network === undefined
      ? this.step(request, { ms: OPEN_MS })
      : this.step(
          { ...request, network: true },
          {
            ms: OPEN_MS,
            reach: async (url) => await this.mayReach(network, url),
          }
        ));
  }

  async run(o: {
    command: string;
    output: number;
    timeoutMs: number;
  }): Promise<Ran & { refused?: Refused[] }> {
    const { ran, refused = [] } = await this.step(
      { ...o, env: this.env, op: "run" },
      { ms: o.timeoutMs + GRACE_MS }
    );
    if (ran === undefined) {
      throw new JobError("broken");
    }
    return { ...ran, refused };
  }

  async put(path: string, data: Uint8Array): Promise<void> {
    await this.step(
      { env: this.env, op: "put", path, size: data.length },
      { data, ms: FILE_MS }
    );
  }

  async get(path: string, most: number): Promise<Uint8Array> {
    const { file } = await this.step(
      { env: this.env, most, op: "get", path },
      { ms: FILE_MS }
    );
    if (file === undefined) {
      throw new JobError("broken");
    }
    return file;
  }

  // With whatever is running there and every file in it. Nothing may hold on to
  // this one after: permit reaches the whole answer, files included, and Node
  // keeps a signal made of others for as long as someone listens to it.
  close(): void {
    this.signal?.removeEventListener("abort", this.end);
    this.line.close(this.env);
    this.closed?.(this);
  }

  private async allowed(c: PoolClient): Promise<boolean> {
    await shareAdministration(c);
    const there = await drizzleOn(c)
      .select({ id: runnersTable.id })
      .from(runnersTable)
      .where(eq(runnersTable.id, this.runner));
    const may = there.length > 0 && (await this.permit(c));
    // Ended before there was anything to close: nothing opens after it.
    return may && this.signal?.aborted !== true;
  }

  // Each connection asks, as each step does. A no to the whole of it ends it.
  private async mayReach(
    network: Network,
    url: URL
  ): Promise<RefusedFor | "yes"> {
    // In an object: transaction undoes what answers with words, and a refusal
    // may be in the history by then.
    const { said } = await transaction<{
      said: RefusedFor | "yes" | undefined;
    }>(this.pool, async (c) => ({
      said: (await this.allowed(c))
        ? ((await network(c, url)) ?? "yes")
        : undefined,
    }));
    if (said === undefined) {
      this.refused = true;
      this.close();
      refuse("not-allowed");
    }
    return said;
  }

  // The order leaves in the transaction that allowed it. Its answer is waited
  // for outside.
  private async step(
    request: JobRequest,
    o: Parameters<RunnerLine["ask"]>[2]
  ): Promise<Done> {
    const { answer } = await transaction(this.pool, async (c) => {
      if (!(await this.allowed(c))) {
        refuse("not-allowed");
      }
      const asked = this.line.ask(request, CODE, o);
      // Told by whoever waits for it below, also if the commit fails first.
      asked.catch(() => null);
      return { answer: asked };
    }).catch((error: unknown) => {
      this.close();
      throw error;
    });
    this.asking ??= this.keepAsking();
    try {
      return await answer;
    } catch (error) {
      if (this.refused) {
        refuse("not-allowed");
      }
      throw error;
    }
  }

  // Until it is closed, here, by its runner or at its time.
  private async keepAsking(): Promise<void> {
    const check = still(this.pool, async (c) => await this.allowed(c));
    await setTimeout(WATCH_MS, undefined, { ref: false });
    while (this.line.holds(this.env)) {
      // oxlint-disable-next-line no-await-in-loop -- one check after the other
      if (!(await check())) {
        this.refused = true;
        this.close();
        return;
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      await setTimeout(WATCH_MS, undefined, { ref: false });
    }
  }
}
