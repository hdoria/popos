// Why no agent answers now, on an installation whose data is in PostgreSQL: it has no AI service, or someone paused
// every agent (docs/postgres-agents.md). Nothing while they answer, and nothing on SQLite, which says it its own way.
import { L } from "../../shared/lang";
import { useAgentAccess } from "./postgres-agents";
import { onPostgres } from "./served";
import { useStore } from "./store";

export function useAgentsOff(): string | undefined {
  const access = useAgentAccess();
  const paused = useStore((s) => s.settings.paused === true);
  if (!onPostgres()) {
    return undefined;
  }
  if (access?.service !== "available") {
    return L("ui.postgresAgents.serviceOffMention");
  }
  return paused ? L("ui.postgresAgents.paused") : undefined;
}
