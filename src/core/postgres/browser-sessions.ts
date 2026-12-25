// The browsers agents use on PostgreSQL (docs/postgres-browser.md, docs/adr/
// 0017): who may use each and who has it now. browser-setups.ts is what an
// administrator sets. The browser itself runs elsewhere (src/runner/browser)
// and knows nobody: the server asks here before each thing it asks of it.
//
// A session is used in someone's own conversation with its agent, so the person
// and the agent say which conversation. What calling the agent there takes is
// read again each time, with the list of who may use the session. Once any of
// it is lost, the next step, picture or key is refused, and `sweep` says which
// browsers to end.
import { and, asc, eq, inArray, isNotNull, or } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import { seesAgent } from "../../shared/access";
import type { AuditKind } from "../../shared/administration";
import { missingFor } from "../../shared/agents";
import type { BrowserHands, BrowserView } from "../../shared/browser-sessions";
import { L } from "../../shared/lang";
import {
  begin,
  freed,
  going,
  handBack,
  holdNow,
  keptUntil,
  take,
} from "../browser-control";
import type { Control, ControlRefusal, InTurn } from "../browser-control";
import {
  audit,
  lockAdministration,
  permissionsIn,
  shareAdministration,
} from "./administration";
import { agentsPaused, refuseWhilePaused } from "./agent-pause";
import { activeAgent, presentPerson } from "./agents";
import { freeHolds } from "./browser-holds";
import { drizzleOn } from "./drizzle";
import type { Tx } from "./drizzle";
import { SaidRefusal } from "./said-refusal";
import {
  agents,
  browserSessionPeople,
  browserSessions,
  browserSessionTeams,
  teamPeople,
} from "./schema";
import { transaction } from "./transaction";

export type BrowserRow = typeof browserSessions.$inferSelect;

const READ = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";

// A session, and who asks for it.
export interface BrowserUse {
  id: string;
  personId: string;
}

// A browser to be ended, unless its turn is after this one.
export interface BrowserEnded {
  id: string;
  turn: number;
}

// The turn it is in now, for the browser to be told of. free: it is to be ended.
export interface BrowserTurn {
  hands: BrowserHands | "free";
  sites: string[];
  turn: number;
}

const WORDS: Record<ControlRefusal | "gone", () => string> = {
  busy: () => L("core.agentBrowser.busy"),
  gone: () => L("core.agentBrowser.gone"),
  person: () => L("core.agentBrowser.withPerson"),
  turn: () => L("core.agentBrowser.changedHands"),
};
const no = (why: keyof typeof WORDS): never => {
  throw new SaidRefusal(WORDS[why]);
};

export const controlOf = ({
  heldBy,
  personId,
  turn,
  until,
}: BrowserRow): Control =>
  heldBy === null || personId === null || until === null
    ? { turn }
    : { hold: { by: heldBy, personId, until }, turn };

export async function putControl(
  db: Tx,
  id: string,
  { hold, turn }: Control
): Promise<void> {
  await db
    .update(browserSessions)
    .set({
      heldBy: hold?.by ?? null,
      personId: hold?.personId ?? null,
      turn,
      until: hold?.until ?? null,
    })
    .where(eq(browserSessions.id, id));
}

// No id has a NUL, and the database would fail on one instead of finding nothing.
const idIs = (id: string) =>
  eq(browserSessions.id, id.includes("\0") ? "" : id);

// Whoever may call this agent now, in their own conversation with it.
async function callsAgent(
  c: PoolClient,
  agentId: string,
  personId: string
): Promise<boolean> {
  if (agentId.includes("\0")) {
    return false;
  }
  const person = await presentPerson(c, personId);
  const agent = await activeAgent(c, agentId);
  return (
    person !== undefined &&
    agent !== undefined &&
    seesAgent(person, [], agent.id) &&
    missingFor("dm", await permissionsIn(c, personId)).length === 0
  );
}

// The sessions listed for someone, or for a team they are in.
export async function listedFor(
  db: Tx,
  personId: string
): Promise<Set<string>> {
  const rows = await db
    .select({ id: browserSessionPeople.sessionId })
    .from(browserSessionPeople)
    .where(eq(browserSessionPeople.personId, personId))
    .union(
      db
        .select({ id: browserSessionTeams.sessionId })
        .from(browserSessionTeams)
        .innerJoin(
          teamPeople,
          eq(teamPeople.teamId, browserSessionTeams.teamId)
        )
        .where(eq(teamPeople.personId, personId))
    );
  return new Set(rows.map(({ id }) => id));
}

export async function mayUse(
  c: PoolClient,
  { agentId, id }: Pick<BrowserRow, "agentId" | "id">,
  personId: string
): Promise<boolean> {
  const listed = await listedFor(drizzleOn(c), personId);
  return listed.has(id) && (await callsAgent(c, agentId, personId));
}

// What the team's history keeps: which session, of which agent and who. Never
// where it went. self: whoever changed the list let themselves in, or out.
export async function noteBrowser(
  c: PoolClient,
  kind: AuditKind,
  { agentId, id, name }: Pick<BrowserRow, "agentId" | "id" | "name">,
  { actor, at, self }: { actor: string; at: number; self?: "in" | "out" }
): Promise<void> {
  const [agent] = await drizzleOn(c)
    .select({ name: agents.name })
    .from(agents)
    .where(eq(agents.id, agentId));
  const detail = {
    agent: agent?.name ?? "",
    name,
    ...(self === undefined ? {} : { self }),
  };
  await audit(c, { actor, at, detail, kind, target: id });
}

// The session, for someone who may use it. Anyone else reads the same as if
// there were none.
async function usableRow(
  c: PoolClient,
  { id, personId }: BrowserUse,
  lock = false
): Promise<BrowserRow> {
  const query = drizzleOn(c).select().from(browserSessions).where(idIs(id));
  const [row] = await (lock ? query.for("update") : query);
  return row !== undefined && (await mayUse(c, row, personId))
    ? row
    : no("gone");
}

// Lasting longer, only while it is the same turn.
async function keep(
  c: PoolClient,
  row: BrowserRow,
  now: number
): Promise<BrowserTurn> {
  const { hold } = controlOf(row);
  if (hold === undefined) {
    return no("turn");
  }
  const until = keptUntil(hold, now);
  if (until !== undefined) {
    await drizzleOn(c)
      .update(browserSessions)
      .set({ until })
      .where(
        and(eq(browserSessions.id, row.id), eq(browserSessions.turn, row.turn))
      );
  }
  return { hands: hold.by, sites: row.sites, turn: row.turn };
}

const viewOf = (
  row: BrowserRow,
  personId: string,
  now: number
): BrowserView => {
  const hold = holdNow(controlOf(row), now);
  const theirs = hold?.personId === personId ? hold.by : "busy";
  const { id, name, sites } = row;
  return { hands: hold === undefined ? "free" : theirs, id, name, sites };
};

export class PostgresBrowserSessions {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  // The sessions of an agent this person may use now.
  async usable(
    personId: string,
    agentId: string,
    now: number
  ): Promise<BrowserView[]> {
    return await transaction(
      this.#pool,
      async (c) => {
        if (!(await callsAgent(c, agentId, personId))) {
          return [];
        }
        const db = drizzleOn(c);
        const listed = await listedFor(db, personId);
        const rows = await db
          .select()
          .from(browserSessions)
          .where(eq(browserSessions.agentId, agentId))
          .orderBy(asc(browserSessions.createdAt), asc(browserSessions.id));
        return rows
          .filter(({ id }) => listed.has(id))
          .map((row) => viewOf(row, personId, now));
      },
      READ
    );
  }

  // The agent begins to work with it for this person.
  async begin(use: BrowserUse, now: number): Promise<BrowserTurn> {
    return await this.#move(use, async (c, row) => {
      await refuseWhilePaused(c);
      return begin(controlOf(row), use.personId, now);
    });
  }

  // The person takes it, from the agent working for them or from nobody.
  async take(use: BrowserUse, now: number): Promise<BrowserTurn> {
    return await this.#move(use, async (c, row) => {
      const was = controlOf(row);
      const next = take(was, use.personId, now);
      if (typeof next !== "string" && next.turn !== was.turn) {
        await noteBrowser(c, "browser.taken", row, {
          actor: use.personId,
          at: now,
        });
      }
      return next;
    });
  }

  // To the agent. While agents are paused, to nobody.
  async handBack(
    use: BrowserUse & { turn: number },
    now: number
  ): Promise<BrowserTurn> {
    return await this.#move(use, async (c, row) => {
      const was = controlOf(row);
      const next = handBack(was, use, now);
      return typeof next !== "string" && (await agentsPaused(c))
        ? freed(was)
        : next;
    });
  }

  // Asked before each thing done in a turn: a step of the agent, a key of the
  // person. It lasts longer for it. Returns where the agent may go.
  async inTurn(
    use: InTurn & { id: string },
    now: number
  ): Promise<BrowserTurn> {
    return await transaction(this.#pool, async (c) => {
      const row = await usableRow(c, use);
      if (use.by === "agent") {
        await refuseWhilePaused(c);
      }
      if (!going(controlOf(row), use, now)) {
        no("turn");
      }
      return await keep(c, row, now);
    });
  }

  // Asked before each picture: whoever the agent works for watches it, and
  // whoever has it sees what they do. Only the second makes it last.
  async watch(use: BrowserUse, now: number): Promise<BrowserTurn> {
    return await transaction(this.#pool, async (c) => {
      const row = await usableRow(c, use);
      const hold = holdNow(controlOf(row), now);
      if (hold === undefined || hold.personId !== use.personId) {
        return no("turn");
      }
      return hold.by === "person"
        ? await keep(c, row, now)
        : { hands: hold.by, sites: row.sites, turn: row.turn };
    });
  }

  // Done with it, by whoever has it in that turn. A turn that passed, or that is
  // someone else's, does nothing.
  async leave(use: InTurn & { id: string }, now: number): Promise<void> {
    await transaction(this.#pool, async (c) => {
      const db = drizzleOn(c);
      const [row] = await db
        .select()
        .from(browserSessions)
        .where(idIs(use.id))
        .for("update");
      if (row !== undefined && going(controlOf(row), use, now)) {
        await putControl(db, row.id, freed(controlOf(row)));
      }
    });
  }

  // Takes back each one whose time ended or whose person may no longer use it.
  // Of the browsers `open` now, says which nobody has. Each is to be ended, if
  // its turn is not after `turn`: one that is began meanwhile.
  async sweep(open: readonly string[], now: number): Promise<BrowserEnded[]> {
    return await transaction(this.#pool, async (c) => {
      // Shared with every change of hands, and held off by what deletes many.
      await shareAdministration(c);
      const db = drizzleOn(c);
      const rows = await db
        .select()
        .from(browserSessions)
        .where(
          or(
            isNotNull(browserSessions.heldBy),
            inArray(browserSessions.id, [...open])
          )
        )
        .orderBy(asc(browserSessions.id))
        .for("update");
      // Of one that was removed, every turn passed.
      const ended = new Map(open.map((id) => [id, Number.MAX_SAFE_INTEGER]));
      for (const row of rows) {
        const control = controlOf(row);
        const hold = holdNow(control, now);
        // oxlint-disable-next-line no-await-in-loop -- one connection
        if (hold !== undefined && (await mayUse(c, row, hold.personId))) {
          ended.delete(row.id);
        } else if (control.hold === undefined) {
          ended.set(row.id, control.turn);
        } else {
          // oxlint-disable-next-line no-await-in-loop -- one connection
          await putControl(db, row.id, freed(control));
          ended.set(row.id, control.turn);
        }
      }
      return [...ended]
        .filter(([id]) => open.includes(id))
        .map(([id, turn]) => ({ id, turn }));
    });
  }

  // As a server starts no browser is open, so nobody has one.
  async start(): Promise<void> {
    await transaction(this.#pool, async (c) => {
      await lockAdministration(c);
      await freeHolds(c);
    });
  }

  // A change of hands, one at a time. Who may use it and whether agents are
  // paused stay as they are until it ends.
  async #move(
    use: BrowserUse,
    change: (
      c: PoolClient,
      row: BrowserRow
    ) => Control | ControlRefusal | Promise<Control | ControlRefusal>
  ): Promise<BrowserTurn> {
    return await transaction(this.#pool, async (c) => {
      await shareAdministration(c);
      const row = await usableRow(c, use, true);
      const control = await change(c, row);
      if (typeof control === "string") {
        return no(control);
      }
      await putControl(drizzleOn(c), row.id, control);
      return {
        hands: control.hold?.by ?? "free",
        sites: row.sites,
        turn: control.turn,
      };
    });
  }
}
