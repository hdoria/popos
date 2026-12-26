// A source that a routine's runs used and that went (docs/postgres-routines.md,
// "A source that went"). Nobody tells the agent, so its runs would go on ending
// with nothing new without looking there. Which sources they used is kept, never
// what was read, and whoever saved the routine hears once, in their own
// conversation with the agent, that something is out of its reach.
import { randomUUID } from "node:crypto";

import { and, eq, or } from "drizzle-orm";
import type { Pool, PoolClient } from "pg";

import { L } from "../../shared/lang";
import { noNewsPhrase } from "../../shared/routine-news";
import { shareAdministration } from "./administration";
import { stillAsked } from "./agent-access";
import type { Asked } from "./agent-access";
import { readableFolders, WIKI } from "./agent-knowledge";
import type { KnowledgeRead } from "./agent-knowledge";
import { agentsPaused } from "./agent-pause";
import { presentPerson, reserveDm } from "./agents";
import { conversationAt, conversationEvents } from "./chat";
import type { ChatDelivery, PostgresChat } from "./chat";
import type { ServiceUse } from "./connector-use";
import { shareDocsLock } from "./documents";
import { drizzleOn } from "./drizzle";
import { writerStillRuns } from "./routine-writer";
import { connectorAccess, routines, routineUsedSources } from "./schema";
import { transaction } from "./transaction";

type Source = Pick<typeof routineUsedSources.$inferSelect, "kind" | "sourceId">;

type Run = Parameters<typeof stillAsked>[1];

interface Place {
  id: string;
  name: string;
  // What their page hears of a conversation opened for this.
  opened: ChatDelivery[];
  owner: string;
}

// What a run looked something up in: the wiki, a service that one of its
// readings went to, and each folder it named or that a document it found or read
// is in. Not one it only saw in a list: that one names the documents of every
// folder.
function usedIn(
  reads: readonly KnowledgeRead[],
  uses: readonly ServiceUse[]
): Source[] {
  const folders = reads.flatMap(({ call, documents = [], selectedFolder }) => [
    ...(call.name === "docs_list" ? [] : documents.map((d) => d.folder)),
    ...(selectedFolder === undefined ? [] : [selectedFolder]),
  ]);
  const services = uses.filter((u) => u.sent).map((u) => u.connectorId);
  return [
    ...(reads.some((r) => WIKI.includes(r.call.name))
      ? [{ kind: "wiki" as const, sourceId: "" }]
      : []),
    ...[...new Set(folders)].map((sourceId) => ({
      kind: "folder" as const,
      sourceId,
    })),
    ...[...new Set(services)].map((sourceId) => ({
      kind: "service" as const,
      sourceId,
    })),
  ];
}

// In the transaction that ends the run, which checked all of this just before
// and holds the routine.
export async function keepUsed(
  c: PoolClient,
  routineId: string,
  { reads = [], uses = [] }: { reads?: KnowledgeRead[]; uses?: ServiceUse[] }
): Promise<void> {
  const used = usedIn(reads, uses);
  if (used.length > 0) {
    await drizzleOn(c)
      .insert(routineUsedSources)
      .values(used.map((source) => ({ ...source, routineId })))
      .onConflictDoNothing();
  }
}

// Which of those its runs can't look up any more. None while whoever saved it
// can't run it: it looks nothing up then, its page says so, and what it used may
// be back once someone reviews it. None while every agent is paused either: they
// write nothing then.
async function lostBy(c: PoolClient, a: Asked): Promise<Source[]> {
  if (a.routine === undefined) {
    return [];
  }
  const db = drizzleOn(c);
  const used = await db
    .select({
      kind: routineUsedSources.kind,
      sourceId: routineUsedSources.sourceId,
    })
    .from(routineUsedSources)
    .where(eq(routineUsedSources.routineId, a.routine.id));
  if (
    used.length === 0 ||
    (await agentsPaused(c)) ||
    !(await writerStillRuns(c, a))
  ) {
    return [];
  }
  const given = await db
    .select({ id: connectorAccess.connectorId })
    .from(connectorAccess)
    .where(eq(connectorAccess.agentId, a.agent.id));
  let folders: { id: string }[] = [];
  if (used.some(({ kind }) => kind === "folder")) {
    await shareDocsLock(c);
    const readable = await readableFolders(c, a, false);
    folders = readable?.folders ?? [];
  }
  const within = {
    folder: new Set(folders.map(({ id }) => id)),
    service: new Set(given.map(({ id }) => id)),
    wiki: new Set(a.agent.wiki === "read" ? [""] : []),
  };
  return used.filter(({ kind, sourceId }) => !within[kind].has(sourceId));
}

// Where whoever saved it hears of what this run's routine lost, if it lost
// anything: their own conversation with the agent, opened now if they had none.
async function whereToTell(
  c: PoolClient,
  run: Run,
  now: number
): Promise<Place | undefined> {
  await shareAdministration(c);
  const a = await stillAsked(c, run);
  const lost = a === undefined ? [] : await lostBy(c, a);
  if (a?.routine === undefined || lost.length === 0) {
    return undefined;
  }
  const { id: routineId, owner } = a.routine;
  const [routine] = await drizzleOn(c)
    .select({ name: routines.name })
    .from(routines)
    .where(eq(routines.id, routineId));
  const writer = await presentPerson(c, owner);
  if (routine === undefined || writer === undefined) {
    return undefined;
  }
  const { id, made } = await reserveDm(
    c,
    writer,
    a.agent.id,
    randomUUID(),
    now
  );
  const dm = made ? await conversationAt(c, id) : undefined;
  const opened = dm ? await conversationEvents(c, dm, [writer]) : [];
  return { id, name: routine.name, opened, owner };
}

// After a run, whatever it came to. In a channel the run itself shows nothing of
// it, not even by answering what it would otherwise not: whoever came in and
// can't read a folder would learn that there is one. What is told is forgotten
// with the message that tells it, so two runs never say it twice, and one that
// failed to leaves it for the next.
export async function tellLost(
  pool: Pool,
  chat: PostgresChat,
  run: Run,
  now = Date.now()
): Promise<void> {
  const place = await transaction(
    pool,
    async (c) => await whereToTell(c, run, now)
  );
  if (place === undefined) {
    return;
  }
  chat.announce(place.opened, place.id);
  let lost: Source[] = [];
  let routineId = "";
  await chat.agentMessage(
    {
      agentId: run.agent_id,
      conversationId: place.id,
      text: L("shared.routineNews.lostSource", {
        name: place.name,
        noNewsPhrase: noNewsPhrase(),
      }),
    },
    {
      // Again, in the turn of that conversation: it may be told by now, back, or somebody else's to hear.
      allowed: async (c) => {
        const a = await stillAsked(c, run);
        if (a?.routine?.owner !== place.owner) {
          return false;
        }
        routineId = a.routine.id;
        lost = await lostBy(c, a);
        return lost.length > 0;
      },
      written: async (c) => {
        await drizzleOn(c)
          .delete(routineUsedSources)
          .where(
            and(
              eq(routineUsedSources.routineId, routineId),
              or(
                ...lost.map(({ kind, sourceId }) =>
                  and(
                    eq(routineUsedSources.kind, kind),
                    eq(routineUsedSources.sourceId, sourceId)
                  )
                )
              )
            )
          );
      },
    },
    now
  );
}
