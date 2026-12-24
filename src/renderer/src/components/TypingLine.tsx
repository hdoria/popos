// Under the message field, who else is writing there now (docs/postgres-typing.md). It says nothing to a screen reader
// by itself: it comes and goes every few seconds, over what is being read.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { initials, personName, useStore } from "../store";
import { useTypists } from "../typists";
import { PersonAvatar } from "./PersonPicture";

const FACES = 3;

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
  // Whoever left, or lost the channel, while they wrote goes at once.
  const people = useStore((s) => {
    const room = s.conversations.find((c) => c.id === conversationId)?.people;
    return writing.filter(
      (id) =>
        s.people.some((p) => p.id === id) &&
        (room === undefined || room.some((p) => p.id === id))
    );
  });
  const names = useStore((s) => people.map((id) => personName(s, id)));
  return people.length > 0 ? (
    <p className="typing-line" data-testid="typing-line">
      <span aria-hidden="true" className="typing-line__faces">
        {people.slice(0, FACES).map((id, i) => (
          <PersonAvatar
            id={id}
            initials={initials(names[i] ?? "")}
            key={id}
            size={16}
          />
        ))}
      </span>
      <span className="typing-line__words">{words(names)}</span>
      <span className="typing-line__dots" aria-hidden="true">
        <i />
        <i />
        <i />
      </span>
    </p>
  ) : null;
}
