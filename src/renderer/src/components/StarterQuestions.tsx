// In an agent's conversation with nothing said yet, on PostgreSQL: what to ask
// first, by the job it was made for. For whoever manages agents, and for
// someone an invite just brought whom it answers. One click sends it. Nothing
// while no AI is connected.
import { useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { questionsFor } from "../../../shared/starter-questions";
import type { Agent } from "../../../shared/types";
import { useAgentsOff } from "../agents-off";
import { useAgentAccess } from "../postgres-agents";
import { sendMessage, useStore } from "../store";

import "../postgres-agents.css";

export const StarterQuestions = ({
  agent,
  conversationId,
}: {
  agent: Agent;
  conversationId: string;
}): ReactNode => {
  const manages = useAgentAccess()?.manage === true;
  const answersMe = useStore(
    (s) => s.arrival?.agentIds.includes(agent.id) === true
  );
  const off = useAgentsOff() !== undefined;
  const [sending, setSending] = useState(false);
  const questions = questionsFor(agent.role);
  if (
    !(manages || answersMe) ||
    off ||
    agent.archived ||
    questions.length === 0
  ) {
    return null;
  }
  const ask = async (question: string): Promise<void> => {
    setSending(true);
    // What went wrong is said by the send itself, and the questions stay.
    await sendMessage(conversationId, question);
    setSending(false);
  };
  return (
    <section
      aria-label={L("ui.firstSetup.questions")}
      className="agent-first agent-first--questions"
    >
      <p className="muted small">{L("ui.firstSetup.questions")}</p>
      {questions.map((question) => (
        <button
          className="btn"
          disabled={sending}
          key={question}
          onClick={() => {
            void ask(question);
          }}
          type="button"
        >
          {question}
        </button>
      ))}
    </section>
  );
};
