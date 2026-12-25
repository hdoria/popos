// Where the agents of an installation run code (docs/adr/0016,
// docs/agent-computers.md): the runners it takes orders to, the agents that may
// use one, and a computer open for one of them.
//
// Off until someone turns it on: it takes a runner with a key made here, an
// agent an administrator chose and a person who holds use_computers. All three
// are read again at each step (open-computer.ts).
import { randomBytes, randomUUID } from "node:crypto";

import { and, asc, count, eq, isNull, sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import { JobError } from "../../runner/wire.ts";
import type { JobProblem } from "../../runner/wire.ts";
import { seesAgent } from "../../shared/access";
import type { AuditKind } from "../../shared/administration";
import { COMPUTER_LIMITS } from "../../shared/computers";
import type { ComputersView, RunnerView } from "../../shared/computers";
import { L } from "../../shared/lang";
import { cleanName, hashSecret } from "../people-rules";
import { isAdmin } from "../policy-people";
import type { Runners } from "../runners/runners.ts";
import {
  audit,
  lockAdministration,
  permissionsIn,
  refuse,
} from "./administration";
import { agentsPaused } from "./agent-pause";
import { activeAgent, presentPerson } from "./agents";
import { drizzleOn } from "./drizzle";
import type { Tx } from "./drizzle";
import { CODE, Computer } from "./open-computer";
import type { Permit } from "./open-computer";
import { SaidRefusal } from "./said-refusal";
import { agents, computerAccess, runners as runnersTable } from "./schema";
import { transaction } from "./transaction";

const SNAPSHOT = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
// How long a computer may stay open, whatever is done with it.
const LIFE_MS = 30 * 60_000;
const CHECK_LIFE_MS = 60_000;
const CHECK_MS = 10_000;

export interface ComputersOptions {
  runners: Runners;
  // Where a runner finds this server.
  server: string;
}

const PROBLEMS: Partial<Record<JobProblem, () => string>> = {
  away: () => L("core.computers.away"),
  taken: () => L("core.computers.taken"),
  unsafe: () => L("core.computers.unsafe"),
};

// Someone here who may, an agent that may, and agents at work.
async function mayCompute(
  c: PoolClient,
  { agentId, personId }: { agentId: string; personId: string }
): Promise<boolean> {
  const person = await presentPerson(c, personId);
  const agent = await activeAgent(c, agentId);
  const holds = await permissionsIn(c, personId);
  if (
    person === undefined ||
    agent === undefined ||
    !seesAgent(person, [], agent.id) ||
    !holds.includes("use_computers") ||
    (await agentsPaused(c))
  ) {
    return false;
  }
  const allowed = await drizzleOn(c)
    .select({ id: computerAccess.agentId })
    .from(computerAccess)
    .where(eq(computerAccess.agentId, agent.id));
  return allowed.length > 0;
}

async function administrator(c: PoolClient, id: string): Promise<boolean> {
  const here = await presentPerson(c, id);
  return here !== undefined && isAdmin(here);
}

async function allow(c: PoolClient, actorId: string): Promise<void> {
  if (!(await administrator(c, actorId))) {
    refuse("not-allowed");
  }
}

async function runnerNamed(
  db: Tx,
  id: unknown
): Promise<{ id: string; name: string }> {
  const [row] =
    typeof id === "string"
      ? await db
          .select({ id: runnersTable.id, name: runnersTable.name })
          .from(runnersTable)
          .where(eq(runnersTable.id, id))
      : [];
  return row ?? refuse("not-found", L("core.computers.gone"));
}

const note = async (
  c: PoolClient,
  e: {
    actor: string;
    at: number;
    detail: Record<string, string>;
    kind: AuditKind;
    target: string;
  }
): Promise<void> => {
  await audit(c, e);
};

const newRunnerKey = (): string =>
  `popos-runner-${randomBytes(32).toString("base64url")}`;

export class PostgresComputers {
  private readonly o: ComputersOptions;
  private readonly pool: Pool;

  constructor(pool: Pool, o: ComputersOptions) {
    this.pool = pool;
    this.o = o;
  }

  // The runner a key was made for. Asked on every request its link makes.
  async runnerOf(key: string): Promise<string | undefined> {
    const keyHash = hashSecret(key);
    const [row] = await transaction(
      this.pool,
      async (c) =>
        await drizzleOn(c)
          .select({ id: runnersTable.id })
          .from(runnersTable)
          .where(eq(runnersTable.keyHash, keyHash))
    );
    return row?.id;
  }

  // ---------- for administrators ----------

  async list(actorId: string): Promise<ComputersView> {
    return await transaction(
      this.pool,
      async (c) => {
        await allow(c, actorId);
        const db = drizzleOn(c);
        const rows = await db
          .select()
          .from(runnersTable)
          .orderBy(asc(runnersTable.createdAt), asc(runnersTable.id));
        const access = await db
          .select({ id: computerAccess.agentId })
          .from(computerAccess);
        const runners = rows.map(({ createdAt, id, name }): RunnerView => {
          const { boxes, connected } = this.o.runners.line(id);
          const ready = boxes.filter((box) => box.closed).length;
          const refused = boxes.length - ready;
          return { connected, createdAt, id, name, ready, refused };
        });
        const { server } = this.o;
        return { agents: access.map((a) => a.id), runners, server };
      },
      SNAPSHOT
    );
  }

  // The key is said once, here.
  async add(
    actorId: string,
    typed: unknown
  ): Promise<{ id: string; key: string }> {
    const name = typeof typed === "string" ? cleanName(typed) : "";
    if (name === "" || name.length > COMPUTER_LIMITS.name) {
      const max = COMPUTER_LIMITS.name;
      throw new SaidRefusal(() => L("core.computers.nameInvalid", { max }));
    }
    const id = randomUUID();
    const key = newRunnerKey();
    await this.change(actorId, async (c, db, now) => {
      const [{ n } = { n: 0 }] = await db
        .select({ n: count() })
        .from(runnersTable);
      if (n >= COMPUTER_LIMITS.runners) {
        const max = COMPUTER_LIMITS.runners;
        throw new SaidRefusal(() => L("core.computers.tooMany", { max }));
      }
      const same = await db
        .select({ id: runnersTable.id })
        .from(runnersTable)
        .where(sql`lower(${runnersTable.name}) = lower(${name})`);
      if (same.length > 0) {
        throw new SaidRefusal(() => L("core.computers.nameTaken"));
      }
      const keyHash = hashSecret(key);
      await db
        .insert(runnersTable)
        .values({ createdAt: now, id, keyHash, name });
      await note(c, {
        actor: actorId,
        at: now,
        detail: { name },
        kind: "computer.connected",
        target: id,
      });
    });
    return { id, key };
  }

  // Its key opens nothing from the commit on, and what was open there ends.
  async remove(actorId: string, id: unknown): Promise<void> {
    let removed = "";
    await this.change(actorId, async (c, db, now) => {
      const runner = await runnerNamed(db, id);
      await db.delete(runnersTable).where(eq(runnersTable.id, runner.id));
      await note(c, {
        actor: actorId,
        at: now,
        detail: { name: runner.name },
        kind: "computer.removed",
        target: runner.id,
      });
      removed = runner.id;
    });
    this.o.runners.drop(removed);
  }

  async setAccess(
    actorId: string,
    p: { agentId: unknown; allowed: unknown }
  ): Promise<void> {
    const allowed =
      typeof p.allowed === "boolean" ? p.allowed : refuse("invalid");
    await this.change(actorId, async (c, db, now) => {
      const [agent] =
        typeof p.agentId === "string"
          ? await db
              .select({ id: agents.id, name: agents.name })
              .from(agents)
              .where(and(eq(agents.id, p.agentId), isNull(agents.archivedAt)))
          : [];
      if (agent === undefined) {
        throw new SaidRefusal(() => L("core.remote.agentGone"));
      }
      const changed = allowed
        ? await db
            .insert(computerAccess)
            .values({ agentId: agent.id, grantedAt: now })
            .onConflictDoNothing()
            .returning({ id: computerAccess.agentId })
        : await db
            .delete(computerAccess)
            .where(eq(computerAccess.agentId, agent.id))
            .returning({ id: computerAccess.agentId });
      if (changed.length === 0) {
        return;
      }
      await note(c, {
        actor: actorId,
        at: now,
        detail: { agent: agent.name, level: allowed ? "on" : "off" },
        kind: "computer.access",
        target: agent.id,
      });
    });
  }

  // The whole way there and back: opens a computer on this runner, runs
  // something and closes it.
  async check(actorId: string, id: unknown): Promise<void> {
    const runner = await transaction(this.pool, async (c) => {
      await allow(c, actorId);
      return await runnerNamed(drizzleOn(c), id);
    });
    const computer = this.on(
      runner.id,
      async (c) => await administrator(c, actorId)
    );
    try {
      await computer.start(CHECK_LIFE_MS);
      const { stdout } = await computer.run({
        command: "python3 -c 'print(6 * 7)'",
        output: 100,
        timeoutMs: CHECK_MS,
      });
      if (stdout.trim() !== "42") {
        throw new JobError("broken");
      }
    } catch (error) {
      if (error instanceof JobError) {
        throw new SaidRefusal(
          PROBLEMS[error.code] ?? (() => L("core.computers.failed"))
        );
      }
      throw error;
    } finally {
      computer.close();
    }
  }

  // ---------- for an agent ----------

  // On whichever runner has room. Whoever opens it closes it.
  async open(who: { agentId: string; personId: string }): Promise<Computer> {
    const { runners } = this.o;
    let last = new JobError(runners.connected ? "taken" : "away");
    for (const runner of runners.withRoom(CODE)) {
      const computer = this.on(runner, async (c) => await mayCompute(c, who));
      try {
        // oxlint-disable-next-line no-await-in-loop -- the next one only if this one had no room
        await computer.start(LIFE_MS);
        // oxlint-disable-next-line no-await-in-loop -- as above
        await this.used(who, runner);
        return computer;
      } catch (error) {
        computer.close();
        if (!(error instanceof JobError)) {
          throw error;
        }
        last = error;
      }
    }
    throw last;
  }

  private on(runner: string, permit: Permit): Computer {
    const { runners } = this.o;
    const env = randomUUID();
    return new Computer({ env, permit, pool: this.pool, runner, runners });
  }

  private async used(
    { agentId, personId }: { agentId: string; personId: string },
    runner: string
  ): Promise<void> {
    await transaction(this.pool, async (c) => {
      const { name } = await runnerNamed(drizzleOn(c), runner);
      const agent = await activeAgent(c, agentId);
      await note(c, {
        actor: personId,
        at: Date.now(),
        detail: { agent: agent?.name ?? "", name },
        kind: "computer.used",
        target: agentId,
      });
    });
  }

  // Under the lock every step shares, so a change waits for what is being
  // handed over, and the next step reads this one.
  private async change(
    actorId: string,
    apply: (c: PoolClient, db: Tx, now: number) => Promise<void>
  ): Promise<void> {
    await transaction(this.pool, async (c) => {
      await lockAdministration(c);
      await allow(c, actorId);
      await apply(c, drizzleOn(c), Date.now());
    });
  }
}
