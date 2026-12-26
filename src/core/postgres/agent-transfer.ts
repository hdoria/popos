// Agents and their skills, out of an installation in a file and into another
// (docs/agent-transfer.md). Both take managing agents. What comes in is as if
// someone had typed it here: the agents in test, answering through this
// installation's default AI, with no wiki, folder, connection, channel or
// routine, and their skills for them alone.
import { randomUUID } from "node:crypto";

import { and, arrayOverlaps, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import { seesAgent } from "../../shared/access";
import { AGENT_FILE, AGENT_FILE_LEFT } from "../../shared/agent-transfer";
import type {
  AgentFileExport,
  AgentFileImport,
  AgentFileLeft,
  AgentFilePreview,
} from "../../shared/agent-transfer";
import { AGENT_LIMITS, refuseAgent } from "../../shared/agents";
import type { Person } from "../../shared/types";
import { isAdmin } from "../policy-people";
import { permissionsIn, shareAdministration } from "./administration";
import { activeAgents } from "./agent-rows";
import { findingsIn } from "./agent-transfer-findings";
import {
  readAgentFile,
  tooMany,
  writeAgentFile,
} from "./agent-transfer-format";
import type { AgentsRead, FileAgent, FileSkill } from "./agent-transfer-format";
import { presentPerson } from "./agents";
import type { PostgresAgents } from "./agents";
import type { ChatDelivery } from "./chat";
import { drizzleOn } from "./drizzle";
import { madeBefore, recordMade } from "./made-once";
import type { MadeRequest } from "./made-once";
import { agentNameKey, looksLikePerson, NAME_LOCK } from "./person-names";
import { agents, people } from "./schema";
import { SKILLS_LOCK } from "./skills";
import { skills } from "./skills-schema";
import { transaction } from "./transaction";

const READ = "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY";
const HANDLE_CHARS = 32;
const SKILL_CHARS = 40;

type Entering<T> = T & { was?: string };
interface Plan {
  agents: Entering<FileAgent>[];
  left: AgentFileLeft[];
  skills: Entering<FileSkill>[];
}

async function manager(c: PoolClient, actorId: string): Promise<Person> {
  const actor = (await presentPerson(c, actorId)) ?? refuseAgent("not-allowed");
  const held = await permissionsIn(c, actor.id);
  return held.includes("manage_agents") ? actor : refuseAgent("not-allowed");
}

const peopleNames = async (c: PoolClient): Promise<string[]> => {
  const rows = await drizzleOn(c).select({ name: people.name }).from(people);
  return rows.map(({ name }) => name);
};

// `text` as it is on the first try, and then with a number after it, within
// `most`.
const numbered = (
  text: string,
  n: number,
  separator: string,
  most: number
): string => {
  if (n === 1) {
    return text;
  }
  const end = `${separator}${n}`;
  return `${text.slice(0, most - end.length).replace(/[\p{Cs}\s_-]+$/u, "")}${end}`;
};

// The first of "Ana", "Ana 2", "Ana 3" that `free` takes. There is one: what is
// taken here ends.
const firstFree = <T>(
  make: (n: number) => T,
  free: (made: T) => boolean
): T => {
  let n = 1;
  let made = make(n);
  while (!free(made)) {
    n += 1;
    made = make(n);
  }
  return made;
};

// The file as it would come in now. Under the name and skills locks what it says
// holds until the commit; without them it is what a preview can tell.
async function planned(
  c: PoolClient,
  actor: Person,
  file: AgentsRead
): Promise<Plan> {
  const db = drizzleOn(c);
  const names = await peopleNames(c);
  const here = await db
    .select({
      archived: agents.archivedAt,
      handle: agents.handle,
      name: agents.name,
    })
    .from(agents)
    .where(isNull(agents.deletedAt));
  const active = here.filter(({ archived }) => archived === null).length;
  if (active + file.agents.length > AGENT_LIMITS.agents) {
    refuseAgent("limit");
  }
  const handles = new Set(here.map(({ handle }) => handle));
  const keys = new Set(here.map(({ name }) => agentNameKey(name)));
  const entering = file.agents.map((agent) => {
    const made = firstFree(
      (n) => ({
        handle: numbered(agent.handle, n, "-", HANDLE_CHARS),
        name: numbered(agent.name, n, " ", AGENT_LIMITS.name),
      }),
      (as) =>
        !handles.has(as.handle) &&
        !keys.has(agentNameKey(as.name)) &&
        !names.some((person) => looksLikePerson(person, as))
    );
    handles.add(made.handle);
    keys.add(agentNameKey(made.name));
    return {
      ...agent,
      ...made,
      ...(made.name === agent.name ? {} : { was: agent.name }),
    };
  });
  // Only an owner or an admin adds to the library (skills.ts).
  if (!isAdmin(actor) && file.skills.length > 0) {
    return {
      agents: entering,
      left: AGENT_FILE_LEFT.filter(
        (what) => what === "skills" || file.left.includes(what)
      ),
      skills: [],
    };
  }
  const library = await db
    .select({ name: skills.name })
    .from(skills)
    .where(eq(skills.state, "active"));
  const taken = new Set(library.map(({ name }) => name));
  const recipes = file.skills.map((skill) => {
    const name = firstFree(
      (n) => numbered(skill.name, n, "-", SKILL_CHARS),
      (as) => !taken.has(as)
    );
    taken.add(name);
    return {
      ...skill,
      name,
      ...(name === skill.name ? {} : { was: skill.name }),
    };
  });
  return { agents: entering, left: file.left, skills: recipes };
}

// Someone who sees only the agents picked for them has these too. An
// administrator's selection waits, with no effect, for the day they are a member
// again (setBaseRole in administration.ts), so it gets them as well: the change
// of role doesn't take from them what they brought in. effective_access shows
// them, still in test, only while the person manages agents. A list that isn't
// one counts as empty: nothing in it was ever given.
async function grant(
  c: PoolClient,
  personId: string,
  agentIds: readonly string[]
): Promise<void> {
  await c.query(
    `UPDATE people SET access = jsonb_set(access, '{agents}', (CASE WHEN jsonb_typeof(access->'agents') = 'array' THEN access->'agents' ELSE '[]'::jsonb END) || to_jsonb($2::text[]))
      WHERE id = $1 AND access->>'mode' = 'picked'`,
    [personId, agentIds]
  );
}

// What an earlier import made, as it is now: the agents that are still here, by
// their names of today, and how many of its skills are.
async function importedBefore(
  c: PoolClient,
  made: readonly string[]
): Promise<AgentFileImport> {
  const db = drizzleOn(c);
  const rows = await db
    .select({ id: agents.id, name: agents.name })
    .from(agents)
    .where(and(inArray(agents.id, [...made]), isNull(agents.deletedAt)));
  const names = new Map(rows.map(({ id, name }) => [id, name]));
  const found = made.flatMap((id) => {
    const name = names.get(id);
    return name === undefined ? [] : [{ id, name }];
  });
  const recipes = await db.$count(skills, inArray(skills.id, [...made]));
  return { agents: found, skills: recipes };
}

export class AgentTransfer {
  private readonly agents: Pick<PostgresAgents, "add" | "announce">;
  private readonly pool: Pool;
  private readonly skillsChanged: () => void;

  constructor(
    pool: Pool,
    store: Pick<PostgresAgents, "add" | "announce">,
    skillsChanged: () => void
  ) {
    this.pool = pool;
    this.agents = store;
    this.skillsChanged = skillsChanged;
  }

  // The file, and what to look at in it before it goes anywhere. An agent this
  // person doesn't see is not one they can name.
  async export(
    actorId: string,
    ids: readonly string[]
  ): Promise<AgentFileExport> {
    const asked = new Set(ids);
    return await transaction(
      this.pool,
      async (c) => {
        const actor = await manager(c, actorId);
        const all = await activeAgents(c);
        const going = all.filter(
          ({ id }) => asked.has(id) && seesAgent(actor, [], id)
        );
        if (going.length === 0 || going.length !== asked.size) {
          refuseAgent("not-found");
        }
        const theirs = await drizzleOn(c)
          .select()
          .from(skills)
          .where(
            and(
              eq(skills.state, "active"),
              or(
                sql`cardinality(${skills.agents}) = 0`,
                arrayOverlaps(skills.agents, [...asked])
              )
            )
          )
          .orderBy(skills.name)
          .limit(AGENT_FILE.skills + 1);
        if (
          going.length > AGENT_FILE.agents ||
          theirs.length > AGENT_FILE.skills
        ) {
          tooMany();
        }
        const text = writeAgentFile(going, theirs);
        const { findings, more } = findingsIn(
          [
            ...going.map((agent) => ({
              text: `${agent.role ?? ""}\n${agent.instructions}`,
              where: agent.name,
            })),
            ...theirs.map((skill) => ({
              text: `${skill.description}\n${skill.body}`,
              where: skill.name,
            })),
          ],
          await peopleNames(c)
        );
        return {
          agents: going.map(({ name }) => name),
          findings,
          more,
          skills: theirs.map(({ name }) => name),
          text,
        };
      },
      READ
    );
  }

  // What an import would make, all of it, and what it would leave. It keeps
  // nothing.
  async preview(actorId: string, text: string): Promise<AgentFilePreview> {
    return await transaction(
      this.pool,
      async (c) => {
        const actor = await manager(c, actorId);
        const plan = await planned(c, actor, readAgentFile(text));
        return {
          agents: plan.agents.map((agent) => ({
            effort: agent.effort,
            handle: agent.handle,
            instructions: agent.instructions,
            look: agent.look,
            name: agent.name,
            role: agent.role,
            skills: plan.skills
              .filter((skill) => skill.agents.includes(agent.key))
              .map(({ name }) => name),
            ...(agent.was === undefined ? {} : { was: agent.was }),
          })),
          left: plan.left,
          once: true,
          skills: plan.skills.map((skill) => ({
            body: skill.body,
            description: skill.description,
            name: skill.name,
            ...(skill.was === undefined ? {} : { was: skill.was }),
          })),
        };
      },
      READ
    );
  }

  // All of it or nothing. The page showed a preview, and the file comes again: it
  // is read and checked as if no one had seen it. With a `clientId`, one asked
  // again answers with what the first made (made-once.ts), and tells no one.
  async import(
    actorId: string,
    text: string,
    clientId?: string,
    now = Date.now()
  ): Promise<AgentFileImport> {
    const made = await transaction(this.pool, async (c) => {
      await shareAdministration(c);
      const actor = await manager(c, actorId);
      const request: MadeRequest | undefined =
        clientId === undefined
          ? undefined
          : { clientId, method: "importAgentFile", personId: actor.id };
      const before = request && (await madeBefore(c, request, text, now));
      if (before !== undefined) {
        return { ...(await importedBefore(c, before)), news: false, out: [] };
      }
      const file = readAgentFile(text);
      await c.query("SELECT pg_advisory_xact_lock($1)", [NAME_LOCK]);
      await c.query("SELECT pg_advisory_xact_lock($1)", [SKILLS_LOCK]);
      const plan = await planned(c, actor, file);
      const ids = new Map(plan.agents.map(({ key }) => [key, randomUUID()]));
      // Before the news of each, which goes to whoever sees it then.
      await grant(c, actor.id, [...ids.values()]);
      const out: ChatDelivery[] = [];
      for (const { handle, key, name, ...agent } of plan.agents) {
        const { effort, instructions, look, role } = agent;
        // oxlint-disable-next-line no-await-in-loop -- a transaction runs one query at a time
        const added = await this.agents.add(
          c,
          actor.id,
          {
            effort,
            handle,
            id: ids.get(key) ?? refuseAgent("invalid"),
            instructions,
            look,
            name,
            role,
            testing: true,
            wiki: "none",
          },
          now
        );
        out.push(...added.out);
      }
      const recipes = plan.skills.map(
        ({ body, description, name, ...skill }) => ({
          // Never none, which would be every agent here: the file has one at least
          // for each, and each came in.
          agents: skill.agents.map(
            (key) => ids.get(key) ?? refuseAgent("invalid")
          ),
          body,
          createdAt: now,
          description,
          id: randomUUID(),
          name,
          state: "active" as const,
          updatedAt: now,
        })
      );
      if (recipes.length > 0) {
        await drizzleOn(c).insert(skills).values(recipes);
      }
      if (request !== undefined) {
        await recordMade(c, request, [
          ...ids.values(),
          ...recipes.map(({ id }) => id),
        ]);
      }
      return {
        agents: plan.agents.map(({ key, name }) => ({
          id: ids.get(key) ?? "",
          name,
        })),
        news: recipes.length > 0,
        out,
        skills: recipes.length,
      };
    });
    this.agents.announce(made.out);
    if (made.news) {
      this.skillsChanged();
    }
    return { agents: made.agents, skills: made.skills };
  }
}
