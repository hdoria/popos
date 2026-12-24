// draftAgent: what an AI service makes of an agent's job, described by whoever
// manages agents. It saves and grants nothing (src/core/postgres/agent-drafts.ts).
import type { Pool } from "pg";

import { AgentDrafts } from "../core/postgres/agent-drafts";
import type { AiSource } from "../core/postgres/ai-services";
import { Refusal } from "../core/postgres/refusal";
import type { Params } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";

export function serveAgentDrafts(
  pages: Pick<PostgresChatPages, "register">,
  pool: Pool,
  service?: AiSource
): void {
  const drafts = new AgentDrafts(pool, service);
  pages.register("draftAgent", async ({ params, person }) => {
    const wrong =
      paramsError("draftAgent", params) ?? limitError("draftAgent", params);
    if (wrong !== undefined) {
      throw new Refusal(wrong);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its shape was just checked
    const checked = params as Params<"draftAgent">;
    return await drafts.draft(person.id, checked);
  });
}
