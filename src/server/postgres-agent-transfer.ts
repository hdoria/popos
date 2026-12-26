// exportAgents, previewAgentFile and importAgentFile: agents and their skills in
// a file that goes from one installation to another
// (src/core/postgres/agent-transfer.ts).
import type { Pool } from "pg";

import { AgentTransfer } from "../core/postgres/agent-transfer";
import type { PostgresAgents } from "../core/postgres/agents";
import { Refusal } from "../core/postgres/refusal";
import type { Method, Params } from "../shared/rpc";
import { limitError, paramsError } from "../shared/rpc-shapes";
import type { PostgresChatPages } from "./postgres-chat";

const checked = <M extends Method>(method: M, params: unknown): Params<M> => {
  const wrong = paramsError(method, params) ?? limitError(method, params);
  if (wrong !== undefined) {
    throw new Refusal(wrong);
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- its shape was just checked
  return params as Params<M>;
};

export function serveAgentTransfer(
  pages: Pick<PostgresChatPages, "register" | "tell">,
  pool: Pool,
  agents: PostgresAgents
): void {
  const files = new AgentTransfer(pool, agents, () => {
    pages.tell({ type: "skills_changed" });
  });
  pages.register(
    "exportAgents",
    async ({ params, person }) =>
      await files.export(person.id, checked("exportAgents", params).agentIds)
  );
  pages.register(
    "previewAgentFile",
    async ({ params, person }) =>
      await files.preview(person.id, checked("previewAgentFile", params).text)
  );
  pages.register("importAgentFile", async ({ params, person }) => {
    const { clientId, text } = checked("importAgentFile", params);
    return await files.import(person.id, text, clientId ?? undefined);
  });
}
