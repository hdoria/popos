// Which agent answers in a channel when a message mentions no one (docs/postgres-agents.md): none, the channel's lead,
// or the one the AI chooses for that message among those fixed there (agent-choice.ts). It is called as if whoever wrote
// had mentioned it: with their permissions, among the agents they see and within their limits, so being the lead or the
// one chosen gives an agent nothing. What differs is that nobody asked for it by name. The message is never refused on
// its account, it may have nothing to add, and what goes wrong is told to whoever wrote and not to the channel.
import type { PoolClient } from "pg";

import { seesAgent } from "../../shared/access";
import { LASTING_FAILURES } from "../../shared/agents";
import { CODE_SPANS } from "../../shared/types";
import type { Conversation, Message, Person } from "../../shared/types";
import { mayEditChannel } from "../people-rules";
import { canInvoke } from "./agent-access";
import { candidatesIn, spokenIn } from "./agent-choice";
import { activeAgent, presentPerson } from "./agents";
import type { AiServices } from "./ai-services";
import type { SentMessage } from "./chat";
import { drizzleOn } from "./drizzle";
import { sees } from "./opening";

// Why an agent nobody mentioned was the one called. `choosing`: the AI is still to say which (agent-choice.ts), and the
// reply holds one of those it is chosen among.
export type Picked = NonNullable<Message["picked"]> | "choosing";

// What such an agent answers when the message wasn't for it. Never published.
const NOTHING_TO_ADD = "NOTHING_TO_ADD";

const OR_NOTHING = `Answer only when the last message asks for something you can help with. When it is people talking among themselves, news, thanks, a remark, or something meant for someone else, answer with exactly ${NOTHING_TO_ADD} and nothing else.`;

const LEAD_RULE = `Nobody mentioned you. You are this channel's lead agent: a message here that mentions no one also comes to you, and most of what people write in a channel is for each other. ${OR_NOTHING}`;

const AUTO_RULE = `Nobody mentioned you. Among this channel's agents, you were chosen as the one who may help with the last message. ${OR_NOTHING}`;

export const nothingToAdd = (text: string): boolean =>
  text.trim() === "" || text.toUpperCase().includes(NOTHING_TO_ADD);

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

const LASTING = LASTING_FAILURES.map((reason) => `'${reason}'`).join(", ");
// One of those that ended with nothing to tell whoever wrote: no answer to give, no longer the lead's to answer, stopped
// (by an edit, a removal, a pause or themselves), or a failure that trying again wouldn't mend. It leaves what they did
// ask for as it was, with its controls.
export const WORDLESS = `(${UNASKED} AND ((status = 'done' AND answer_id IS NULL) OR status IN ('refused', 'cancelled') OR (status = 'failed' AND reason IN (${LASTING}))))`;

// What the server tells an agent nobody asked. Asked again, it answers as any other.
export const ownRule = (reply: Parameters<typeof unasked>[0]): string => {
  if (!unasked(reply)) {
    return "";
  }
  return reply.picked === "lead" ? LEAD_RULE : AUTO_RULE;
};

interface LeftOut {
  agentId: string;
  // The AI couldn't say which agent answers, so none is named.
  choosing: boolean;
  id: string;
  personal: boolean;
  requestedBy: string;
}

// The reply where what nobody asked for last failed in a way that stays, for whoever may choose who answers there: the
// channel's lead or, where the AI chooses, that choice or one of the agents it chose. It goes once the same works there
// again. A subscription that serves only some may answer the others meanwhile, so that one is read as it is now: it goes
// once the last person left out is served, or no longer reads the channel.
export async function leadOut(
  c: PoolClient,
  person: Person,
  conversation: Conversation,
  o: { ownerId: string; services: AiServices }
): Promise<Pick<LeftOut, "choosing" | "id"> | undefined> {
  const { answers, lead } = conversation;
  if (
    (answers !== "lead" && answers !== "auto") ||
    !mayEditChannel(person, conversation, o.ownerId)
  ) {
    return undefined;
  }
  const ids = [lead].filter(
    (id) => id !== undefined && seesAgent(person, [], id)
  );
  if (answers === "auto") {
    const among = await candidatesIn(c, conversation, person, undefined);
    ids.push(...among.map(({ id }) => id));
  }
  // The last of each kind that nothing has answered since, the newest first.
  const { rows } = await c.query<LeftOut>(
    `SELECT f.id, f.agent_id AS "agentId", f.choosing, f.personal, f.requested_by AS "requestedBy" FROM (
       SELECT DISTINCT ON (picked = 'choosing', CASE WHEN picked <> 'choosing' THEN agent_id END, reason = 'account-private')
              id, agent_id, picked = 'choosing' AS choosing, reason = 'account-private' AS personal, requested_by, finished_at
         FROM agent_replies
        WHERE conversation_id = $1 AND (picked = 'lead') = $3 AND (picked = 'choosing' OR agent_id = ANY ($2::text[]))
          AND ${UNASKED} AND status = 'failed' AND reason IN (${LASTING})
        ORDER BY picked = 'choosing', CASE WHEN picked <> 'choosing' THEN agent_id END, reason = 'account-private', finished_at DESC, id) AS f
      WHERE f.personal OR NOT EXISTS (
        SELECT 1 FROM agent_replies d
         WHERE d.conversation_id = $1 AND d.status = 'done' AND d.finished_at > f.finished_at
           AND CASE WHEN f.choosing THEN d.picked IN ('choosing', 'auto') ELSE d.agent_id = f.agent_id AND d.picked IS DISTINCT FROM 'choosing' END)
      ORDER BY f.finished_at DESC, f.id`,
    [conversation.id, ids, answers === "lead"]
  );
  const stands = async (left: LeftOut): Promise<boolean> => {
    if (!left.personal) {
      return true;
    }
    const agent = await activeAgent(c, left.agentId);
    const who = await presentPerson(c, left.requestedBy);
    if (
      who === undefined ||
      !sees(who, conversation, o.ownerId) ||
      (agent === undefined && !left.choosing)
    ) {
      return false;
    }
    // The AI that chooses is the installation's own.
    const ai = left.choosing ? null : (agent?.ai ?? null);
    const now = await o.services.resolve(drizzleOn(c), ai, [who.id]);
    return now === "account-private";
  };
  const newest = async ([left, ...older]: LeftOut[]): Promise<
    LeftOut | undefined
  > =>
    left === undefined || (await stands(left)) ? left : await newest(older);
  return await newest(rows);
}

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
