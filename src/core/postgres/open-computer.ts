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
import type { JobRequest } from "../../runner/wire.ts";
import type { Done } from "../runners/line.ts";
import type { Runners } from "../runners/runners.ts";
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

export class Computer {
  private readonly env: string;
  private readonly permit: Permit;
  private readonly pool: Pool;
  private readonly runner: string;
  private readonly runners: Runners;
  // The checks above, from the first step on.
  private asking: Promise<void> | undefined;
  private refused = false;

  constructor(o: {
    env: string;
    permit: Permit;
    pool: Pool;
    runner: string;
    runners: Runners;
  }) {
    this.env = o.env;
    this.permit = o.permit;
    this.pool = o.pool;
    this.runner = o.runner;
    this.runners = o.runners;
  }

  async start(lifeMs: number): Promise<void> {
    await this.step({ env: this.env, lifeMs, op: "open" }, { ms: OPEN_MS });
  }

  async run(o: {
    command: string;
    output: number;
    timeoutMs: number;
  }): Promise<Ran> {
    const { ran } = await this.step(
      { ...o, env: this.env, op: "run" },
      { ms: o.timeoutMs + GRACE_MS }
    );
    if (ran === undefined) {
      throw new JobError("broken");
    }
    return ran;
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

  // With whatever is running there and every file in it.
  close(): void {
    this.runners.line(this.runner).close(this.env);
  }

  private async allowed(c: PoolClient): Promise<boolean> {
    await shareAdministration(c);
    const there = await drizzleOn(c)
      .select({ id: runnersTable.id })
      .from(runnersTable)
      .where(eq(runnersTable.id, this.runner));
    return there.length > 0 && (await this.permit(c));
  }

  // The order leaves in the transaction that allowed it. Its answer is waited
  // for outside.
  private async step(
    request: JobRequest,
    o: { data?: Uint8Array; ms: number }
  ): Promise<Done> {
    const { answer } = await transaction(this.pool, async (c) => {
      if (!(await this.allowed(c))) {
        refuse("not-allowed");
      }
      const asked = this.runners.line(this.runner).ask(request, CODE, o);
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
    const line = this.runners.line(this.runner);
    await setTimeout(WATCH_MS, undefined, { ref: false });
    while (line.holds(this.env)) {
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
