// Which agent answers in a channel when a message mentions no one (docs/postgres-agents.md): none, or the channel's
// lead, when one was chosen for it. It is called as if whoever wrote had mentioned it: with their permissions, among the
// agents they see and within their limits, so being the lead gives an agent nothing. What differs is that nobody asked
// for it by name. The message is never refused on its account, it may have nothing to add, and what goes wrong is told
// to whoever wrote and not to the channel.
import type { PoolClient } from "pg";

import { seesAgent } from "../../shared/access";
import type { AgentRecord } from "../../shared/agents";
import { CODE_SPANS } from "../../shared/types";
import { canInvoke } from "./agent-access";
import { activeAgent } from "./agents";
import type { SentMessage } from "./chat";

// What the lead answers when the message wasn't for it. Never published.
const NOTHING_TO_ADD = "NOTHING_TO_ADD";

export const LEAD_RULE = `Nobody mentioned you. You are this channel's lead agent: a message here that mentions no one also comes to you, and most of what people write in a channel is for each other. Answer only when the last message asks for something you can help with. When it is people talking among themselves, news, thanks, a remark, or something meant for someone else, answer with exactly ${NOTHING_TO_ADD} and nothing else.`;

export const nothingToAdd = (text: string): boolean =>
  text.trim() === "" || text.includes(NOTHING_TO_ADD);

const WORDS = /[\p{L}\p{N}]/u;
// Any @ that starts a word, whoever it names: the message is for them. An email address has none.
const ADDRESSED = /(?:^|[^\w@])@[\p{L}\p{N}]/u;

// Whether a lead takes up these words: no longer than an agent reads, and for no one in particular.
export const forLead = (text: string, longest: number): boolean =>
  text.length <= longest &&
  WORDS.test(text) &&
  !ADDRESSED.test(text.replace(CODE_SPANS, " "));

// A reply in `agent_replies` nobody asked for: the lead's, until whoever wrote asks for it again. It never takes the
// place of one they asked for.
export const UNASKED = "(picked IS NOT NULL AND parent_reply_id IS NULL)";
export const unasked = (reply: {
  parent_reply_id: string | null;
  picked: string | null;
}): boolean => reply.picked !== null && reply.parent_reply_id === null;

// A thread is between those already in it: the lead goes on in the ones it answered in.
async function spokeIn(
  c: PoolClient,
  threadId: string,
  agentId: string
): Promise<boolean> {
  const { rows } = await c.query(
    `SELECT 1 FROM messages WHERE (id = $1 OR thread_id = $1) AND author_kind = 'agent' AND author_id = $2 AND deleted_at IS NULL LIMIT 1`,
    [threadId, agentId]
  );
  return rows.length > 0;
}

// The lead a person's message calls, if any. A routine and a to-do already have their agent, and files go only to one
// named in the message. An agent set aside or in test answers no one in a channel.
export async function leadCalled(
  c: PoolClient,
  sent: SentMessage,
  longest: number
): Promise<AgentRecord | undefined> {
  const { conversation, message, person } = sent;
  if (conversation.answers !== "lead" || conversation.archived === true) {
    return undefined;
  }
  if (
    (sent.routineAgentId ?? sent.taskAgentId) !== undefined ||
    sent.shareFiles === true
  ) {
    return undefined;
  }
  if (!forLead(message.text, longest)) {
    return undefined;
  }
  const lead = await activeAgent(c, conversation.lead);
  if (!lead || lead.testing === true || !seesAgent(person, [], lead.id)) {
    return undefined;
  }
  if (
    message.threadId !== undefined &&
    !(await spokeIn(c, message.threadId, lead.id))
  ) {
    return undefined;
  }
  return (await canInvoke(c, conversation, person.id)) ? lead : undefined;
}
