// On PostgreSQL, an agent's answer from the moment it is asked, at the end of the conversation or of the thread where
// it will be: whose it is, its words while they are written, what the agent is doing, for how long, and Stop. The
// message takes its place once it is written (docs/postgres-agents.md). One for a thread that isn't open shows in the
// conversation without its words, with the way there. Only whoever asked has it.
import { useState } from "react";
import type { ReactNode } from "react";

import type { AgentReplyView, ReplyStep } from "../../../shared/agents";
import { L } from "../../../shared/lang";
import { useAgentAccess, useAgentReplies, writing } from "../postgres-agents";
import { call } from "../rpc";
import { serves } from "../served";
import { openThread, toast, useStore } from "../store";
import { useVisibleClock } from "../visible-clock";
import { message } from "./Invite";
import { AgentAvatar, duration, Icon } from "./ui";

// What it reads, runs or writes: beside the agent's name, and in a sentence with it, for a screen reader.
const STEPS: Record<Exclude<ReplyStep["kind"], "service">, [string, string]> = {
  computer: ["ui.replyRows.computer", "ui.postgresAgents.stepComputer"],
  documents: ["ui.replyRows.documents", "ui.postgresAgents.stepDocuments"],
  file: ["ui.replyRows.file", "ui.postgresAgents.stepFile"],
  memories: ["ui.replyRows.memories", "ui.postgresAgents.stepMemories"],
  search: ["ui.replyRows.search", "ui.postgresAgents.stepSearch"],
  skills: ["ui.replyRows.skills", "ui.postgresAgents.stepSkills"],
  threads: ["ui.replyRows.threads", "ui.postgresAgents.stepThreads"],
  web: ["ui.replyRows.web", "ui.postgresAgents.stepWeb"],
  wiki: ["ui.replyRows.wiki", "ui.postgresAgents.stepWiki"],
};

function doing(reply: AgentReplyView): [string, string] {
  const { picked, status, step } = reply;
  // Whose answer it is isn't known yet.
  if (picked === "choosing") {
    return ["ui.replyRows.choosing", "ui.channelAnswers.choosing"];
  }
  // It may have nothing to add: nobody asked it.
  if (picked !== undefined) {
    return ["ui.replyRows.considering", "ui.channelAnswers.considering"];
  }
  if (status === "pending") {
    return ["ui.replyRows.queued", "ui.postgresAgents.queued"];
  }
  if (step?.kind === "service") {
    return ["ui.replyRows.service", "ui.postgresAgents.stepService"];
  }
  if (writing(reply)) {
    return ["ui.replyRows.writing", "ui.postgresAgents.writing"];
  }
  // A page open since before an update may not know the step: it is thinking.
  return step !== undefined && Object.hasOwn(STEPS, step.kind)
    ? STEPS[step.kind]
    : ["ui.conversation.thinking", "ui.postgresAgents.writing"];
}

function StopReply({ id }: { id: string }): ReactNode {
  const [asking, setAsking] = useState(false);
  // Until the server's news, nothing else changes.
  const stop = async (): Promise<void> => {
    setAsking(true);
    try {
      await call("cancelAgentReply", { id });
    } catch (error) {
      toast(message(error));
    }
    setAsking(false);
  };
  return (
    <button
      aria-label={L("ui.postgresAgents.cancelReply")}
      className="btn btn--xs btn--ghost"
      disabled={asking}
      onClick={() => {
        void stop();
      }}
      type="button"
    >
      <Icon name="stop" size={11} /> {L("ui.conversation.stop")}
    </button>
  );
}

function ReplyRow({
  elsewhere,
  reply,
  words,
}: {
  // The thread it answers in, when that isn't here.
  elsewhere: string | undefined;
  reply: AgentReplyView;
  words: (text: string) => ReactNode;
}): ReactNode {
  // While the AI chooses, the reply holds one of those it may choose: neither its face nor its name says anything yet.
  const choosing = reply.picked === "choosing";
  const agent = useStore((s) =>
    choosing ? undefined : s.agents.find((a) => a.id === reply.agentId)
  );
  const waited = useVisibleClock(true) - reply.createdAt;
  const name = agent?.name ?? L("ui.postgresAgents.theAgent");
  const service = reply.step?.kind === "service" ? reply.step.name : "";
  const [short, sentence] = doing(reply);
  return (
    <article aria-busy={writing(reply)} className="msg msg--agent">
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
        {!choosing && (
          <div className="msg__head">
            <span className="msg__author">{name}</span>
          </div>
        )}
        <p className="sr-only" role="status">
          {L(sentence, { name, service })}
        </p>
        {elsewhere === undefined && writing(reply) && (
          <div className="md md--read">{words(reply.draft ?? "")}</div>
        )}
        <div className="steps__live">
          <span aria-hidden="true" className="steps__pulse" />
          <span aria-hidden="true" className="steps__now shimmer">
            {L(short, { service })}
          </span>
          {waited >= 1000 && (
            <span className="steps__elapsed">{duration(waited)}</span>
          )}
          {serves("cancelAgentReply") && <StopReply id={reply.id} />}
          {elsewhere !== undefined && (
            <button
              className="btn btn--xs btn--ghost"
              onClick={() => {
                openThread(elsewhere);
              }}
              type="button"
            >
              <Icon name="thread" size={11} /> {L("ui.conversation.viewThread")}
            </button>
          )}
        </div>
      </div>
    </article>
  );
}

const asWritten = (text: string): ReactNode => text;

export function ReplyRows({
  conversationId,
  rootId,
  threadOpen,
  threads = false,
  words = asWritten,
}: {
  conversationId: string;
  // Of the thread this list is of; none, the conversation's own.
  rootId?: string | undefined;
  // The thread on screen beside it, which shows its own.
  threadOpen?: string | undefined;
  // Whether answers in threads stay in them, rather than in the conversation's order.
  threads?: boolean;
  // How the words of an answer show while it is written.
  words?: (text: string) => ReactNode;
}): ReactNode {
  const access = useAgentAccess();
  const replies = useAgentReplies(conversationId);
  const paused = useStore((s) => s.settings.paused === true);
  if (access === null) {
    return null;
  }
  const here = ({ status, threadId }: AgentReplyView): boolean =>
    (status === "pending" || status === "running") &&
    (rootId === undefined
      ? threadId === undefined || threadId !== threadOpen
      : threadId === rootId);
  // The latest comes first from the server, and last in a conversation.
  const open =
    access.service === "available" && !paused
      ? replies.filter(here).toReversed()
      : [];
  // Always there, even empty: the last messages would come in again each time it came or went.
  return (
    <div className="reply-rows">
      {open.map((r) => (
        <ReplyRow
          elsewhere={threads && rootId === undefined ? r.threadId : undefined}
          key={r.id}
          reply={r}
          words={words}
        />
      ))}
    </div>
  );
}
