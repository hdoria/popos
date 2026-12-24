// Under the message field, who else is writing there now (docs/postgres-typing.md). It says nothing to a screen reader
// by itself: it comes and goes every few seconds, over what is being read.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { personName, useStore } from "../store";
import { useTypists } from "../typists";

function words(names: string[]): string {
  const [name = "", other = ""] = names;
  if (names.length === 1) {
    return L("ui.typingLine.one", { name });
  }
  return names.length === 2
    ? L("ui.typingLine.two", { name, other })
    : L("ui.typingLine.many", { n: names.length });
}

export function TypingLine({
  conversationId,
  threadId,
}: {
  conversationId: string;
  threadId: string | undefined;
}): ReactNode {
  const writing = useTypists(conversationId, threadId);
  const line = useStore((s) => {
    if (writing.length === 0) {
      return "";
    }
    // Whoever left, or lost the channel, while they wrote goes at once.
    const room = s.conversations.find((c) => c.id === conversationId)?.people;
    const people = writing.filter(
      (id) =>
        s.people.some((p) => p.id === id) &&
        (room === undefined || room.some((p) => p.id === id))
    );
    return people.length > 0
      ? words(people.map((id) => personName(s, id)))
      : "";
  });
  return line ? (
    <p className="typing-line" data-testid="typing-line">
      <span className="typing-line__dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
      <span className="typing-line__words">{line}</span>
    </p>
  ) : null;
}
