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
import { and, asc, eq, isNotNull } from "drizzle-orm";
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
import { audit, permissionsIn, shareAdministration } from "./administration";
import { refuseWhilePaused } from "./agent-pause";
import { activeAgent, presentPerson } from "./agents";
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

// The turn someone has now, for the browser to be told of.
export interface BrowserTurn {
  hands: BrowserHands;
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

// Whoever may call this agent now, in their own conversation with it.
async function callsAgent(
  c: PoolClient,
  agentId: string,
  personId: string
): Promise<boolean> {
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
async function listedFor(db: Tx, personId: string): Promise<Set<string>> {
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
// where it went.
export async function noteBrowser(
  c: PoolClient,
  kind: AuditKind,
  { agentId, id, name }: Pick<BrowserRow, "agentId" | "id" | "name">,
  { actor, at }: { actor: string; at: number }
): Promise<void> {
  const [agent] = await drizzleOn(c)
    .select({ name: agents.name })
    .from(agents)
    .where(eq(agents.id, agentId));
  const detail = { agent: agent?.name ?? "", name };
  await audit(c, { actor, at, detail, kind, target: id });
}

export async function freeAll(db: Pool | PoolClient): Promise<void> {
  await db.query(`UPDATE browser_sessions
    SET held_by = NULL, person_id = NULL, until = NULL, turn = turn + 1
    WHERE held_by IS NOT NULL`);
}

// The session, for someone who may use it. Anyone else reads the same as if
// there were none.
async function usableRow(
  c: PoolClient,
  { id, personId }: BrowserUse,
  lock = false
): Promise<BrowserRow> {
  const query = drizzleOn(c)
    .select()
    .from(browserSessions)
    .where(eq(browserSessions.id, id));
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

  async handBack(
    use: BrowserUse & { turn: number },
    now: number
  ): Promise<BrowserTurn> {
    return await this.#move(use, (_, row) =>
      handBack(controlOf(row), use, now)
    );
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

  // Done with it. Of someone else's, or of nobody's, it does nothing.
  async leave(use: BrowserUse): Promise<void> {
    await transaction(this.#pool, async (c) => {
      const db = drizzleOn(c);
      const [row] = await db
        .select()
        .from(browserSessions)
        .where(
          and(
            eq(browserSessions.id, use.id),
            eq(browserSessions.personId, use.personId)
          )
        )
        .for("update");
      if (row !== undefined) {
        await putControl(db, row.id, freed(controlOf(row)));
      }
    });
  }

  // Takes back each one whose time ended or whose person may no longer use it.
  // Of the browsers `open` now, returns those nobody has: they are to be ended.
  async sweep(open: readonly string[], now: number): Promise<string[]> {
    return await transaction(this.#pool, async (c) => {
      const db = drizzleOn(c);
      const held = await db
        .select()
        .from(browserSessions)
        .where(isNotNull(browserSessions.heldBy))
        .orderBy(asc(browserSessions.id))
        .for("update");
      const still = new Set<string>();
      for (const row of held) {
        const hold = holdNow(controlOf(row), now);
        // oxlint-disable-next-line no-await-in-loop -- one connection
        if (hold !== undefined && (await mayUse(c, row, hold.personId))) {
          still.add(row.id);
        } else {
          // oxlint-disable-next-line no-await-in-loop -- one connection
          await putControl(db, row.id, freed(controlOf(row)));
        }
      }
      return open.filter((id) => !still.has(id));
    });
  }

  // As a server starts no browser is open, so nobody has one.
  async start(): Promise<void> {
    await freeAll(this.#pool);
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
        hands: control.hold?.by ?? "agent",
        sites: row.sites,
        turn: control.turn,
      };
    });
  }
}
