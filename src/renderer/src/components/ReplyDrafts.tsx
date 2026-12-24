// The words of an agent's answer while it writes, at the end of the conversation or of the thread where it goes. Only
// whoever asked has them, and the message takes their place once it is published (docs/postgres-agents.md).
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { useReplyDrafts } from "../postgres-agents";
import { useStore } from "../store";
import { AgentAvatar } from "./ui";

export function ReplyDrafts({
  conversationId,
  threadId,
  words,
}: {
  conversationId: string;
  threadId: string | undefined;
  words: (text: string) => ReactNode;
}): ReactNode {
  const drafts = useReplyDrafts(conversationId, threadId);
  const agents = useStore((s) => s.agents);
  return drafts.map((r) => {
    const agent = agents.find((a) => a.id === r.agentId);
    return (
      <article aria-busy="true" className="msg msg--agent" key={r.id}>
        <div className="msg__gutter">
          {agent !== undefined && <AgentAvatar agent={agent} busy size={34} />}
        </div>
        <div className="msg__body">
          <div className="msg__head">
            <span className="msg__author">
              {agent?.name ?? L("ui.postgresAgents.theAgent")}
            </span>
          </div>
          <div className="md md--read">{words(r.draft ?? "")}</div>
        </div>
      </article>
    );
  });
}
