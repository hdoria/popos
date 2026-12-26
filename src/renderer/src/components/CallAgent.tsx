// The agent in a call with one person (docs/adr/0019-voz-dos-agentes.md): its
// face, and whether it is listening, thinking or speaking.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import type { Agent, Message } from "../../../shared/types";
import type { AgentDoing } from "../call-media";
import type { Mine } from "../call-room";
import { agentById, useStore } from "../store";
import { Missing, useArrived } from "./CallMissing";
import { AgentAvatar, Icon } from "./ui";

import "../calls.css";

// Whose private conversation this is; none in a channel.
export const useAgentOf = (conversationId: string): Agent | undefined =>
  useStore((s) => {
    const conversation = s.conversations.find((c) => c.id === conversationId);
    const [id] = conversation?.kind === "dm" ? conversation.members : [];
    return id === undefined ? undefined : agentById(s, id);
  });

// Beside a message that nobody typed.
export const SpokenMark = ({ message }: { message: Message }): ReactNode =>
  message.spoken === true ? (
    <span className="msg__time msg__spoken" title={L("ui.calls.spoken")}>
      <Icon name="call" size={12} />
      <span className="sr-only">{L("ui.calls.spoken")}</span>
    </span>
  ) : null;

const doingWords = (doing: AgentDoing, muted: boolean): string => {
  if (doing === "listening" && muted) {
    return L("ui.calls.agentUnheard");
  }
  return {
    listening: L("ui.calls.agentListening"),
    speaking: L("ui.calls.agentSpeaking"),
    thinking: L("ui.calls.agentThinking"),
    working: L("ui.calls.agentWorking"),
  }[doing];
};

export const AgentSeat = ({
  agent,
  mine: { agents, entry: own, line, seats },
}: {
  agent: Agent;
  mine: Mine;
}): ReactNode => {
  const you = useStore((s) => s.you);
  // While this page has no line of its own, it knows nothing of the agent's.
  const doing = line === "on" ? agents.get(agent.id) : undefined;
  const entry = `${own}/${agent.id}`;
  useArrived(entry, doing !== undefined);
  const speaking = doing === "speaking";
  return (
    <li className={`call-seat ${speaking ? "is-speaking" : ""}`}>
      <span aria-hidden="true">
        <AgentAvatar
          agent={agent}
          busy={doing === "thinking" || doing === "working"}
          size={56}
        />
      </span>
      {speaking && (
        <span aria-hidden="true" className="call-seat__speaking">
          <Icon name="volume" size={14} />
        </span>
      )}
      <span className="call-seat__name">
        <span className="call-seat__words">{agent.name}</span>
        {doing !== undefined && (
          <span className="call-seat__doing">
            {doingWords(doing, seats.get(you)?.muted !== false)}
          </span>
        )}
        {doing === undefined && line === "on" && (
          <span className="call-seat__state" role="status">
            <Missing entry={entry} never={L("ui.calls.agentMissing")} />
          </span>
        )}
      </span>
    </li>
  );
};
