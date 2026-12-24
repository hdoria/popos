// Which agent answers in a channel when a message mentions no one (docs/postgres-agents.md): none, the channel's lead,
// or the one the AI chooses for that message among those fixed there (agent-choice.ts). It is called as if whoever wrote
// had mentioned it: with their permissions, among the agents they see and within their limits, so being the lead or the
// one chosen gives an agent nothing. What differs is that nobody asked for it by name. The message is never refused on
// its account, it may have nothing to add, and what goes wrong is told to whoever wrote and not to the channel.
import type { PoolClient } from "pg";

import { seesAgent } from "../../shared/access";
import { CODE_SPANS } from "../../shared/types";
import type { Message } from "../../shared/types";
import { canInvoke } from "./agent-access";
import { candidatesIn, spokenIn } from "./agent-choice";
import { activeAgent } from "./agents";
import type { SentMessage } from "./chat";

// Why an agent nobody mentioned was the one called. `choosing`: the AI is still to say which (agent-choice.ts), and the
// reply holds one of those it is chosen among.
export type Picked = NonNullable<Message["picked"]> | "choosing";

// What such an agent answers when the message wasn't for it. Never published.
const NOTHING_TO_ADD = "NOTHING_TO_ADD";

const OR_NOTHING = `Answer only when the last message asks for something you can help with. When it is people talking among themselves, news, thanks, a remark, or something meant for someone else, answer with exactly ${NOTHING_TO_ADD} and nothing else.`;

const LEAD_RULE = `Nobody mentioned you. You are this channel's lead agent: a message here that mentions no one also comes to you, and most of what people write in a channel is for each other. ${OR_NOTHING}`;

const AUTO_RULE = `Nobody mentioned you. Among this channel's agents, you were chosen as the one who may help with the last message. ${OR_NOTHING}`;

export const nothingToAdd = (text: string): boolean =>
  text.trim() === "" || text.includes(NOTHING_TO_ADD);

const WORDS = /[\p{L}\p{N}]/u;
// Any @ that starts a word, whoever it names: the message is for them. An email address has none.
const ADDRESSED = /(?:^|[^\w@])@[\p{L}\p{N}]/u;

// Whether an agent takes up these words by itself: no longer than an agent reads, and for no one in particular.
export const forLead = (text: string, longest: number): boolean =>
  text.length <= longest &&
  WORDS.test(text) &&
  !ADDRESSED.test(text.replace(CODE_SPANS, " "));

// A reply in `agent_replies` nobody asked for, until whoever wrote asks for it again. It never takes the place of one
// they asked for.
export const UNASKED = "(picked IS NOT NULL AND parent_reply_id IS NULL)";
export const unasked = (reply: {
  parent_reply_id: string | null;
  picked: string | null;
}): boolean => reply.picked !== null && reply.parent_reply_id === null;

// What the server tells an agent nobody asked. Asked again, it answers as any other.
export const ownRule = (reply: Parameters<typeof unasked>[0]): string => {
  if (!unasked(reply)) {
    return "";
  }
  return reply.picked === "lead" ? LEAD_RULE : AUTO_RULE;
};

export interface Volunteer {
  id: string;
  picked: Picked;
}

async function leadFor(
  c: PoolClient,
  { conversation, message, person }: SentMessage
): Promise<Volunteer | undefined> {
  const lead = await activeAgent(c, conversation.lead);
  if (!lead || lead.testing === true || !seesAgent(person, [], lead.id)) {
    return undefined;
  }
  if (message.threadId !== undefined) {
    const there = await spokenIn(c, message.threadId);
    if (!there.has(lead.id)) {
      return undefined;
    }
  }
  return { id: lead.id, picked: "lead" };
}

// With a single one there is nothing to choose: it is asked at once, and may have nothing to add.
async function chosenAmong(
  c: PoolClient,
  { conversation, person }: SentMessage,
  threadId: string | undefined
): Promise<Volunteer | undefined> {
  const [first, ...others] = await candidatesIn(
    c,
    conversation,
    person,
    threadId
  );
  return (
    first && { id: first.id, picked: others.length === 0 ? "auto" : "choosing" }
  );
}

// The agent a person's message calls by itself, if any. A routine and a to-do already have their agent, and files go
// only to one named in the message. An agent set aside or in test answers no one in a channel. A thread is between those
// already in it: an agent goes on in the ones it answered in.
export async function volunteer(
  c: PoolClient,
  sent: SentMessage,
  longest: number
): Promise<Volunteer | undefined> {
  const { conversation, message, person } = sent;
  const { answers } = conversation;
  if (
    (answers !== "lead" && answers !== "auto") ||
    conversation.archived === true
  ) {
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
  const found =
    answers === "lead"
      ? await leadFor(c, sent)
      : await chosenAmong(c, sent, message.threadId);
  return found && (await canInvoke(c, conversation, person.id))
    ? found
    : undefined;
}
