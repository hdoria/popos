// In an agent's conversation with nothing said yet, for whoever manages agents
// on PostgreSQL: where to settle what it may use. Each screen says what it has.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type { Agent } from "../../../shared/types";
import { useAgentAccess } from "../postgres-agents";
import { serves } from "../served";
import { navigate, useStore, youPerson } from "../store";
import type { View } from "../store";

import "../postgres-agents.css";

export const AgentFirstSteps = ({ agent }: { agent: Agent }): ReactNode => {
  const manages = useAgentAccess()?.manage === true;
  const role = useStore((s) => youPerson(s)?.role);
  if (!manages || agent.archived) {
    return null;
  }
  const runs = role === "owner" || role === "admin";
  // Only the owner and administrators open a folder or a connector to an agent.
  const places: { label: string; view: View }[] = [
    ...(runs && serves("docs")
      ? [{ label: "ui.hubs.documents", view: { kind: "documents" } as const }]
      : []),
    ...(runs && serves("connections")
      ? [{ label: "ui.connections.title", view: { kind: "people" } as const }]
      : []),
    {
      label: "ui.agentCard.viewFullProfile",
      view: { id: agent.id, kind: "agent" },
    },
  ];
  return (
    <section
      aria-label={L("ui.newAgent.firstSteps", { name: agent.name })}
      className="agent-first"
    >
      <p className="muted small">
        {L("ui.newAgent.firstSteps", { name: agent.name })}
      </p>
      <div className="agent-first__places">
        {places.map(({ label, view }) => (
          <button
            className="btn btn--sm"
            key={label}
            onClick={() => {
              navigate(view);
            }}
            type="button"
          >
            {L(label)}
          </button>
        ))}
      </div>
    </section>
  );
};
