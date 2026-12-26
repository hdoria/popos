// What a routine's run was given and can't look up this time
// (docs/postgres-routines.md, "A run with nothing new"). Nobody told the agent,
// so it would take what it wasn't offered for nothing new.
import { eq } from "drizzle-orm";
import type { PoolClient } from "pg";

import type { Asked } from "./agent-access";
import { drizzleOn } from "./drizzle";
import { writerStillRuns } from "./routine-writer";
import { connectorAccess } from "./schema";

// all: whoever wrote the routine can no longer run it, so it looks nothing up
// (routine-writer.ts). service: one the agent was given isn't ready, or not
// everyone who reads the answer sees the agent.
export type OutOfReach = "all" | "service";

// `offered`: how many connected services this round may use.
export async function outOfReach(
  c: PoolClient,
  a: Asked,
  offered: number
): Promise<OutOfReach | undefined> {
  if (!(await writerStillRuns(c, a))) {
    return "all";
  }
  const given = await drizzleOn(c).$count(
    connectorAccess,
    eq(connectorAccess.agentId, a.agent.id)
  );
  return given > offered ? "service" : undefined;
}
