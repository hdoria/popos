// The reactions people put on each other's messages, and on an agent's, where a team talks
// (docs/postgres-message-reactions.md). A short list, the same for everyone, in the order the page shows them.
export const REACTIONS = [
  "👍",
  "✅",
  "👀",
  "🎉",
  "❤️",
  "😂",
  "😮",
  "🙏",
] as const;

// One of them on a message, and who put it there, the first one first.
export interface MessageReaction {
  emoji: string;
  people: string[];
}

export const isReaction = (emoji: string): boolean =>
  REACTIONS.some((known) => known === emoji);

// The page's order. One that left the list since stays, after the others.
export const reactionOrder = (emoji: string): number => {
  const known: readonly string[] = REACTIONS;
  const at = known.indexOf(emoji);
  return at === -1 ? known.length : at;
};
