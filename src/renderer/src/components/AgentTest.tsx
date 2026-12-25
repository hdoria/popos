// An agent in test on PostgreSQL: made, and seen only by whoever manages agents
// until one of them releases it to the team. There is no way back to test.
import { useRef, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type { Agent } from "../../../shared/types";
import { useAgentAccess } from "../postgres-agents";
import { call } from "../rpc";
import { serves } from "../served";
import { navigate, toast } from "../store";
import { message } from "./Invite";
import { Icon } from "./ui";

import "../postgres-agents.css";

export const ReleaseAgent = ({ agent }: { agent: Agent }): ReactNode => {
  const manages = useAgentAccess()?.manage === true;
  const [sending, setSending] = useState(false);
  const sent = useRef(false);
  if (
    agent.testing !== true ||
    agent.archived ||
    !manages ||
    !serves("releaseAgent")
  ) {
    return null;
  }
  const release = async (): Promise<void> => {
    if (sent.current) {
      return;
    }
    sent.current = true;
    setSending(true);
    try {
      await call("releaseAgent", { id: agent.id });
      toast(L("ui.agentTest.released", { name: agent.name }), undefined, "ok");
    } catch (error) {
      toast(message(error));
    }
    sent.current = false;
    setSending(false);
  };
  return (
    <button
      className="btn btn--primary btn--sm"
      disabled={sending}
      onClick={() => {
        void release();
      }}
      type="button"
    >
      {L("ui.agentTest.release")}
    </button>
  );
};

// Over the field of its conversation, where it is tested.
export const AgentInTest = ({ agent }: { agent: Agent }): ReactNode =>
  agent.testing === true &&
  !agent.archived && (
    <section
      aria-label={L("ui.agentTest.badge")}
      className="agent-status agent-test"
    >
      <Icon name="eye" size={14} />
      <span className="agent-test__text">
        {L("ui.agentTest.banner", { name: agent.name })}{" "}
        {L("ui.agentTest.openToAll")}
      </span>
      <span className="agent-test__actions">
        <button
          className="btn btn--sm"
          onClick={() => {
            navigate({ id: agent.id, kind: "agent" });
          }}
          type="button"
        >
          {L("ui.agentPage.edit")}
        </button>
        <ReleaseAgent agent={agent} />
      </span>
    </section>
  );
