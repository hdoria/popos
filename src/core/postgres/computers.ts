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

import { JobError, serverUrl } from "../../runner/wire.ts";
import type { BoxStanding, JobProblem } from "../../runner/wire.ts";
import { seesAgent } from "../../shared/access";
import { COMPUTER_LIMITS } from "../../shared/computers";
import type { ComputersView, RunnerView } from "../../shared/computers";
import { mayReach, placeOf } from "../../shared/destinations";
import { L } from "../../shared/lang";
import { cleanName, hashSecret } from "../people-rules";
import { isAdmin } from "../policy-people";
import type { RunnerLine } from "../runners/line.ts";
import type { Runners } from "../runners/runners.ts";
import {
  audit,
  lockAdministration,
  permissionsIn,
  refuse,
} from "./administration";
import { agentsPaused } from "./agent-pause";
import { activeAgent, presentPerson } from "./agents";
import { destinationRules, tellBlocked } from "./destinations";
import { drizzleOn } from "./drizzle";
import type { Tx } from "./drizzle";
import { OneEachError } from "./one-each-error";
import { CODE, Computer } from "./open-computer";
import type { Network, Permit } from "./open-computer";
import { SaidRefusal } from "./said-refusal";
import { agents, computerAccess, runners as runnersTable } from "./schema";
import { transaction } from "./transaction";

const SNAPSHOT = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
// How long a computer may stay open, whatever is done with it.
const LIFE_MS = 30 * 60_000;
const CHECK_LIFE_MS = 60_000;
const CHECK_MS = 10_000;
// Of the places a computer was kept from by the installation's list, how many
// the history tells: a script may try as many as it likes.
const BLOCKED_TOLD = 10;

export interface ComputersOptions {
  runners: Runners;
  // Where a runner finds this server.
  server: string;
}

const PROBLEMS: Partial<Record<JobProblem, () => string>> = {
  away: () => L("core.computers.away"),
  timeout: () => L("core.computers.late"),
  taken: () => L("core.computers.taken"),
  unsafe: () => L("core.computers.unsafe"),
};

// Who an agent uses a computer for, and which agent.
export interface ComputerUser {
  agentId: string;
  personId: string;
}

// The agents this person may have use one: someone here who may, agents that
// may, and agents at work.
async function agentsFor(c: PoolClient, personId: string): Promise<string[]> {
  const person = await presentPerson(c, personId);
  const holds = await permissionsIn(c, personId);
  if (
    person === undefined ||
    !holds.includes("use_computers") ||
    (await agentsPaused(c))
  ) {
    return [];
  }
  const allowed = await drizzleOn(c)
    .select({ id: agents.id })
    .from(computerAccess)
    .innerJoin(agents, eq(agents.id, computerAccess.agentId))
    .where(isNull(agents.archivedAt));
  return allowed.map((a) => a.id).filter((id) => seesAgent(person, [], id));
}

const mayCompute = async (
  c: PoolClient,
  { agentId, personId }: ComputerUser
): Promise<boolean> => {
  const theirs = await agentsFor(c, personId);
  return theirs.includes(agentId);
};

// Where what one computer runs may go: anywhere on the web, or only where the
// installation's list says (docs/postgres-destinations.md). Which addresses are
// of the internet is the runner's to see, where the name is looked up.
function networkFor({ agentId, personId }: ComputerUser): Network {
  const told = new Set<string>();
  return async (c, url) => {
    const db = drizzleOn(c);
    const rules = await destinationRules(db);
    if (!mayReach(rules, url)) {
      const place = placeOf(url);
      if (!told.has(place) && told.size < BLOCKED_TOLD) {
        told.add(place);
        const agent = await activeAgent(c, agentId);
        await tellBlocked(db, {
          actor: personId,
          agent: agent?.name ?? "",
          at: Date.now(),
          place,
          target: agentId,
        });
      }
      return "list";
    }
    // Any other port is another program's, which only a list can name.
    return rules.restricted || url.port === "" ? undefined : "port";
  };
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

// An address the link takes (wire.ts), and that is not its own container's.
function reachable(server: string): boolean {
  const url = serverUrl(server);
  return (
    url !== undefined &&
    !/^(?:localhost|127\.[\d.]+|\[::1\])$/u.test(url.hostname)
  );
}

const newRunnerKey = (): string =>
  `popos-runner-${randomBytes(32).toString("base64url")}`;

export class PostgresComputers {
  private readonly o: ComputersOptions;
  private readonly pool: Pool;
  // What each person has open, until it is closed. It may have ended on its
  // runner before that.
  private readonly theirs = new Map<string, Computer | "opening">();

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
        const runners = rows.map(({ id, name }): RunnerView => {
          const { boxes, connected } = this.o.runners.line(id);
          const how = (standing: BoxStanding): number =>
            boxes.filter((box) => box.standing === standing).length;
          return {
            connected,
            id,
            name,
            ready: how("closed"),
            refused: how("open"),
            silent: how("silent"),
          };
        });
        const { server } = this.o;
        const reaches = reachable(server);
        return { agents: access.map((a) => a.id), reaches, runners, server };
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
      await audit(c, {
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
      await audit(c, {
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
      await audit(c, {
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
      this.o.runners.line(runner.id),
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

  // Whether an answer may count on one, asked in its own transaction. Every
  // environment may still be in use when it opens one.
  async available(c: PoolClient, who: ComputerUser): Promise<boolean> {
    return this.o.runners.has(CODE) && (await mayCompute(c, who));
  }

  // The same for a page: the agents that could use one for this person now.
  async usableBy(personId: string): Promise<string[]> {
    return this.o.runners.has(CODE)
      ? await transaction(
          this.pool,
          async (c) => await agentsFor(c, personId),
          SNAPSHOT
        )
      : [];
  }

  // One at a time for each person, so that no one takes them all with a few
  // answers. Whoever opens it closes it, and signal does too. permit: what else
  // has to hold at each step. network: whether what runs there may go out.
  async open(
    who: ComputerUser,
    o: { network?: boolean; permit?: Permit; signal?: AbortSignal } = {}
  ): Promise<Computer> {
    const theirs = this.theirs.get(who.personId);
    if (theirs === "opening" || theirs?.isOpen === true) {
      throw new OneEachError();
    }
    this.theirs.set(who.personId, "opening");
    try {
      const computer = await this.openAnywhere(who, {
        ...o,
        closed: (ended) => {
          // Another may be open by now, if this one ended on its runner first.
          if (this.theirs.get(who.personId) === ended) {
            this.theirs.delete(who.personId);
          }
        },
      });
      // Closed meanwhile, there is nothing to hold.
      if (computer.isOpen) {
        this.theirs.set(who.personId, computer);
      } else {
        this.theirs.delete(who.personId);
      }
      return computer;
    } catch (error) {
      this.theirs.delete(who.personId);
      throw error;
    }
  }

  // On whichever runner has room.
  private async openAnywhere(
    who: ComputerUser,
    o: {
      closed: (computer: Computer) => void;
      network?: boolean;
      permit?: Permit;
      signal?: AbortSignal;
    }
  ): Promise<Computer> {
    const { runners } = this.o;
    let last = new JobError(runners.without(CODE));
    for (const [runner, line] of runners.withRoom(CODE)) {
      const computer = this.on(
        runner,
        line,
        async (c) =>
          (await mayCompute(c, who)) && (await (o.permit?.(c) ?? true)),
        { ...o, network: o.network === true ? networkFor(who) : undefined }
      );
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

  private on(
    runner: string,
    line: RunnerLine,
    permit: Permit,
    o: {
      closed?: (computer: Computer) => void;
      network?: Network | undefined;
      signal?: AbortSignal;
    } = {}
  ): Computer {
    return new Computer({
      closed: o.closed,
      env: randomUUID(),
      line,
      network: o.network,
      permit,
      pool: this.pool,
      runner,
      signal: o.signal,
    });
  }

  private async used(
    { agentId, personId }: ComputerUser,
    runner: string
  ): Promise<void> {
    await transaction(this.pool, async (c) => {
      const { name } = await runnerNamed(drizzleOn(c), runner);
      const agent = await activeAgent(c, agentId);
      await audit(c, {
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
