// PostgreSQL: the messages whose reactions changed since the page opened, each with the ones it was left with. A page of
// the history read before the change still brings the ones it had, and nothing would put it right later.
import type { MessageReaction } from "../../shared/reactions";
import type { Message } from "../../shared/types";

const reacted = new Map<string, { at: number; reactions: MessageReaction[] }>();

export const withReactions = (
  { reactions: _before, ...message }: Message,
  reactions: MessageReaction[]
): Message => (reactions.length > 0 ? { ...message, reactions } : message);

// `at`: the store's own clock, which also dates each read of the history.
export const noteReactions = (
  messageId: string,
  reactions: MessageReaction[],
  at: number
): void => {
  reacted.set(messageId, { at, reactions });
};

// A page of the history whose read started at `read`, with the reactions that changed while it was on its way.
export const asReacted = (page: Message[], read: number): Message[] =>
  page.map((message) => {
    const later = reacted.get(message.id);
    return later && later.at > read
      ? withReactions(message, later.reactions)
      : message;
  });

// The page opened again: what the server sends now is already as it is.
export const forgetReactions = (): void => {
  reacted.clear();
};
