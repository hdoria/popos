// The browsers an administrator gives the agents (docs/postgres-browser.md):
// each one's name, its sites and who may use it. The owner and administrators
// set them, and that gives them no use of any: they list themselves for it.
import { randomUUID } from "node:crypto";

import { asc, eq, inArray, isNull, and, sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import { BROWSER_LIMITS, siteOf } from "../../shared/browser-sessions";
import type { BrowserSetup } from "../../shared/browser-sessions";
import { L } from "../../shared/lang";
import { freed } from "../browser-control";
import { cleanName } from "../people-rules";
import { isAdmin } from "../policy-people";
import {
  actorOf,
  lockAdministration,
  permissionsIn,
  refuse,
} from "./administration";
import { activeAgent } from "./agents";
import {
  controlOf,
  listedFor,
  mayUse,
  putControl,
  tellFreed,
} from "./browser-holds";
import type { BrowserRow } from "./browser-holds";
import { noteBrowser } from "./browser-sessions";
import { drizzleOn } from "./drizzle";
import type { Tx } from "./drizzle";
import { SaidRefusal } from "./said-refusal";
import {
  browserSessionPeople,
  browserSessions,
  browserSessionTeams,
  people,
  teams,
} from "./schema";
import { transaction } from "./transaction";

const READ = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
// Of what someone typed, in a refusal.
const SHOWN = 80;

type Asked = Partial<Record<keyof BrowserSetup, unknown>>;
type Kept = Pick<BrowserSetup, "name" | "people" | "sites" | "teams">;

async function administrator(c: PoolClient, actorId: string): Promise<void> {
  if (!isAdmin(await actorOf(c, actorId))) {
    refuse("not-allowed");
  }
}

function idsIn(v: unknown): string[] {
  const ids: unknown[] = Array.isArray(v) ? v : refuse("invalid");
  const kept = ids.filter(
    (id): id is string => typeof id === "string" && !id.includes("\0")
  );
  return kept.length === ids.length && ids.length <= BROWSER_LIMITS.people
    ? [...new Set(kept)]
    : refuse("invalid");
}

function siteIn(typed: unknown): string {
  const text = typeof typed === "string" ? typed : "";
  const site = siteOf(text);
  if (site === undefined) {
    throw new SaidRefusal(() =>
      L("core.agentBrowser.badSite", { site: text.trim().slice(0, SHOWN) })
    );
  }
  return site;
}

function sitesIn(v: unknown): string[] {
  const typed: unknown[] = Array.isArray(v) ? v : refuse("invalid");
  const sites = [...new Set(typed.map(siteIn))];
  if (sites.length === 0 || sites.length > BROWSER_LIMITS.sites) {
    throw new SaidRefusal(() =>
      L("core.agentBrowser.howManySites", { max: BROWSER_LIMITS.sites })
    );
  }
  return sites;
}

function nameIn(v: unknown): string {
  const name = typeof v === "string" ? cleanName(v) : "";
  if (name === "") {
    refuse("invalid");
  }
  return name.length > BROWSER_LIMITS.name ? refuse("name-long") : name;
}

async function rowOf(db: Tx, id: unknown): Promise<BrowserRow> {
  const [row] =
    typeof id === "string" && !id.includes("\0")
      ? await db
          .select()
          .from(browserSessions)
          .where(eq(browserSessions.id, id))
          .for("update")
      : [];
  return row ?? refuse("not-found", L("core.agentBrowser.gone"));
}

// The people are here and the teams exist.
async function known(db: Tx, setup: Kept): Promise<void> {
  const here = await db
    .select({ id: people.id })
    .from(people)
    .where(and(inArray(people.id, setup.people), isNull(people.removedAt)));
  const existing = await db
    .select({ id: teams.id })
    .from(teams)
    .where(inArray(teams.id, setup.teams));
  if (
    here.length < setup.people.length ||
    existing.length < setup.teams.length
  ) {
    refuse("invalid");
  }
}

// Its name is no other's of the same agent, and a new one has room.
async function fits(
  db: Tx,
  { agentId, id }: { agentId: string; id: string | undefined },
  name: string
): Promise<void> {
  const all = await db
    .select({
      id: browserSessions.id,
      same: sql<boolean>`lower(${browserSessions.name}) = lower(${name})`,
    })
    .from(browserSessions)
    .where(eq(browserSessions.agentId, agentId));
  if (all.some((other) => other.same && other.id !== id)) {
    throw new SaidRefusal(() => L("core.agentBrowser.nameTaken", { name }));
  }
  if (id === undefined && all.length >= BROWSER_LIMITS.sessions) {
    throw new SaidRefusal(() =>
      L("core.agentBrowser.howMany", { max: BROWSER_LIMITS.sessions })
    );
  }
}

async function list(db: Tx, sessionId: string, setup: Kept): Promise<void> {
  await db
    .delete(browserSessionPeople)
    .where(eq(browserSessionPeople.sessionId, sessionId));
  await db
    .delete(browserSessionTeams)
    .where(eq(browserSessionTeams.sessionId, sessionId));
  if (setup.people.length > 0) {
    await db
      .insert(browserSessionPeople)
      .values(setup.people.map((personId) => ({ personId, sessionId })));
  }
  if (setup.teams.length > 0) {
    await db
      .insert(browserSessionTeams)
      .values(setup.teams.map((teamId) => ({ sessionId, teamId })));
  }
}

const same = (some: readonly string[], others: readonly string[]): boolean =>
  some.length === others.length && some.every((one) => others.includes(one));

// A browser open now goes by the sites it was opened with, and whoever has it
// may be out of the new list.
async function takeBack(
  c: PoolClient,
  was: BrowserRow,
  sites: string[]
): Promise<void> {
  const { personId } = was;
  const stays =
    same(sites, was.sites) &&
    (personId === null ||
      (await mayUse(c, { ...was, personId }, permissionsIn)));
  if (!stays) {
    await putControl(drizzleOn(c), was.id, freed(controlOf(was)));
    await tellFreed(c);
  }
}

// Whether someone is on its list now, themselves or by a team.
const lists = async (
  db: Tx,
  sessionId: string,
  personId: string
): Promise<boolean> => {
  const theirs = await listedFor(db, personId);
  return theirs.has(sessionId);
};

async function listOf(db: Tx, sessionId: string): Promise<string[]> {
  const persons = await db
    .select({ id: browserSessionPeople.personId })
    .from(browserSessionPeople)
    .where(eq(browserSessionPeople.sessionId, sessionId));
  const groups = await db
    .select({ id: browserSessionTeams.teamId })
    .from(browserSessionTeams)
    .where(eq(browserSessionTeams.sessionId, sessionId));
  return [
    ...persons.map(({ id }) => `person ${id}`),
    ...groups.map(({ id }) => `team ${id}`),
  ];
}

export class PostgresBrowserSetups {
  readonly #pool: Pool;

  constructor(pool: Pool) {
    this.#pool = pool;
  }

  async all(actorId: string): Promise<BrowserSetup[]> {
    return await transaction(
      this.#pool,
      async (c) => {
        await administrator(c, actorId);
        const db = drizzleOn(c);
        const rows = await db
          .select()
          .from(browserSessions)
          .orderBy(asc(browserSessions.createdAt), asc(browserSessions.id));
        const persons = await db.select().from(browserSessionPeople);
        const groups = await db.select().from(browserSessionTeams);
        return rows.map(({ agentId, id, name, sites }) => ({
          agentId,
          id,
          name,
          people: persons
            .filter((p) => p.sessionId === id)
            .map((p) => p.personId),
          sites,
          teams: groups.filter((g) => g.sessionId === id).map((g) => g.teamId),
        }));
      },
      READ
    );
  }

  // Makes one, or changes the one `id` names, whose agent stays the same.
  async save(
    actorId: string,
    asked: Asked,
    now: number
  ): Promise<{ id: string }> {
    const setup: Kept = {
      name: nameIn(asked.name),
      people: idsIn(asked.people),
      sites: sitesIn(asked.sites),
      teams: idsIn(asked.teams),
    };
    return await this.#change(actorId, async (c, db) => {
      const was =
        asked.id === undefined ? undefined : await rowOf(db, asked.id);
      const [wanted] = was ? [] : idsIn([asked.agentId]);
      const agent = await activeAgent(c, wanted);
      const agentId =
        was?.agentId ??
        agent?.id ??
        refuse("not-found", L("core.agentBrowser.agentGone"));
      await fits(db, { agentId, id: was?.id }, setup.name);
      await known(db, setup);
      const id = was?.id ?? randomUUID();
      const { name, sites } = setup;
      await db
        .insert(browserSessions)
        .values({ agentId, createdAt: now, id, name, sites, updatedAt: now })
        .onConflictDoUpdate({
          set: { name, sites, updatedAt: now },
          target: browserSessions.id,
        });
      const before = await listOf(db, id);
      const inBefore = await lists(db, id, actorId);
      await list(db, id, setup);
      const by = { actor: actorId, at: now };
      const row = { agentId, id, name };
      if (was === undefined) {
        await noteBrowser(c, "browser.created", row, by);
      } else {
        await takeBack(c, was, sites);
        if (was.name !== name || !same(sites, was.sites)) {
          await noteBrowser(c, "browser.changed", row, by);
        }
      }
      // Made with a list, it says so already, but not that its maker is on it.
      const inNow = await lists(db, id, actorId);
      if (inNow !== inBefore) {
        await noteBrowser(c, "browser.access", row, {
          ...by,
          self: inNow ? "in" : "out",
        });
      }
      // The others changed too, or their own name did and they still use it.
      const after = await listOf(db, id);
      const theirs = inNow === inBefore ? "" : `person ${actorId}`;
      const rest = (all: string[]): string[] =>
        all.filter((one) => one !== theirs);
      if (was !== undefined && !same(rest(before), rest(after))) {
        await noteBrowser(c, "browser.access", row, by);
      }
      return { id };
    });
  }

  // With it go its sign-ins: whoever runs the browsers keeps none of a session
  // that is not here.
  async remove(actorId: string, id: unknown, now: number): Promise<void> {
    await this.#change(actorId, async (c, db) => {
      const row = await rowOf(db, id);
      await noteBrowser(c, "browser.removed", row, { actor: actorId, at: now });
      await db.delete(browserSessions).where(eq(browserSessions.id, row.id));
      await tellFreed(c);
    });
  }

  async #change<T>(
    actorId: string,
    apply: (c: PoolClient, db: Tx) => Promise<T>
  ): Promise<T> {
    return await transaction(this.#pool, async (c) => {
      await lockAdministration(c);
      await administrator(c, actorId);
      return await apply(c, drizzleOn(c));
    });
  }
}
