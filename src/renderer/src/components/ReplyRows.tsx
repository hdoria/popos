// On PostgreSQL, an agent's answer from the moment it is asked, at the end of the conversation or of the thread where
// it will be: whose it is, what the agent is doing, for how long, and Stop. The message takes its place once it is
// written (docs/postgres-agents.md). Only whoever asked has it.
import type { ReactNode } from "react";

import type { AgentReplyView, ReplyStep } from "../../../shared/agents";
import { L } from "../../../shared/lang";
import { useAgentAccess, useAgentReplies } from "../postgres-agents";
import { useReplyStop } from "../reply-stop";
import { serves } from "../served";
import { useStore } from "../store";
import { useVisibleClock } from "../visible-clock";
import { said } from "./PostgresAgents";
import { AgentAvatar, duration, Icon } from "./ui";

const STEPS: Record<Exclude<ReplyStep["kind"], "service">, string> = {
  documents: "ui.replyRows.documents",
  memories: "ui.replyRows.memories",
  skills: "ui.replyRows.skills",
  threads: "ui.replyRows.threads",
  wiki: "ui.replyRows.wiki",
};

// Beside the agent's name, so without it. A page open since before an update may not know the step: it is thinking.
function doing({ picked, status, step }: AgentReplyView): string {
  if (picked !== undefined) {
    return L("ui.replyRows.considering");
  }
  if (status === "pending") {
    return L("ui.replyRows.queued");
  }
  if (step?.kind === "service") {
    return L("ui.replyRows.service", { service: step.name });
  }
  return L(
    step !== undefined && Object.hasOwn(STEPS, step.kind)
      ? STEPS[step.kind]
      : "ui.conversation.thinking"
  );
}

function ReplyRow({ reply }: { reply: AgentReplyView }): ReactNode {
  const agent = useStore((s) => s.agents.find((a) => a.id === reply.agentId));
  const waited = useVisibleClock(true) - reply.createdAt;
  const { stop, stopping } = useReplyStop();
  const name = agent?.name ?? L("ui.postgresAgents.theAgent");
  return (
    <article aria-busy="true" className="msg msg--agent">
      <div className="msg__gutter">
        {agent !== undefined && (
          <AgentAvatar
            agent={agent}
            busy={reply.status === "running"}
            size={34}
          />
        )}
      </div>
      <div className="msg__body">
        <div className="msg__head">
          <span className="msg__author">{name}</span>
        </div>
        <p className="sr-only" role="status">
          {said(reply, name)?.text}
        </p>
        <div className="steps__live">
          <span aria-hidden="true" className="steps__pulse" />
          <span aria-hidden="true" className="steps__now shimmer">
            {doing(reply)}
          </span>
          {waited >= 1000 && (
            <span className="steps__elapsed">{duration(waited)}</span>
          )}
          {serves("cancelAgentReply") && (
            <button
              aria-label={L("ui.postgresAgents.cancelReply")}
              className="btn btn--xs btn--ghost"
              disabled={stopping.has(reply.id)}
              onClick={() => {
                stop(reply.id);
              }}
              type="button"
            >
              <Icon name="stop" size={11} /> {L("ui.conversation.stop")}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

export function ReplyRows({
  conversationId,
  threadId,
}: {
  conversationId: string;
  threadId: string | undefined;
}): ReactNode {
  const access = useAgentAccess();
  const replies = useAgentReplies(conversationId);
  const paused = useStore((s) => s.settings.paused === true);
  if (access === null) {
    return null;
  }
  // The latest comes first from the server, and last in a conversation.
  const open =
    access.service === "available" && !paused
      ? replies
          .filter(
            (r) =>
              (r.status === "pending" || r.status === "running") &&
              r.threadId === threadId
          )
          .toReversed()
      : [];
  // Always there, even empty: the last messages would come in again each time it came or went.
  return (
    <div className="reply-rows">
      {open.map((r) => (
        <ReplyRow key={r.id} reply={r} />
      ))}
    </div>
  );
}
