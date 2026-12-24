// PostgreSQL: who else is writing in each conversation and thread (docs/postgres-typing.md). Each one goes away by
// itself when the server says nothing more of them for a while, and at once when their message arrives.
import { useCallback, useSyncExternalStore } from "react";

import type { CoreEvent } from "../../shared/rpc";
import type { Message } from "../../shared/types";
import { TYPING } from "../../shared/typing";

const NOBODY: readonly string[] = [];
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
// The people of each place, whoever began first ahead.
const writing = new Map<string, readonly string[]>();

const placeOf = (conversationId: string, threadId?: string): string =>
  JSON.stringify([conversationId, threadId]);

function change(place: string, people: readonly string[]): void {
  if (people.length === 0) {
    writing.delete(place);
  } else {
    writing.set(place, people);
  }
  for (const listener of listeners) {
    listener();
  }
}

function stopped(place: string, personId: string): void {
  const key = JSON.stringify([place, personId]);
  const timer = timers.get(key);
  if (timer === undefined) {
    return;
  }
  clearTimeout(timer);
  timers.delete(key);
  const people = writing.get(place) ?? NOBODY;
  change(
    place,
    people.filter((id) => id !== personId)
  );
}

// `messages`: the conversation's. Theirs may arrive before the news of them writing it.
export function heardTyping(
  { at, conversationId, personId, threadId }: CoreEvent & { type: "typing" },
  messages: readonly Message[]
): void {
  const sent = messages.some(
    (m) =>
      m.at >= at &&
      m.author.kind === "person" &&
      m.author.id === personId &&
      m.threadId === threadId
  );
  if (sent) {
    return;
  }
  const place = placeOf(conversationId, threadId);
  const key = JSON.stringify([place, personId]);
  clearTimeout(timers.get(key));
  timers.set(
    key,
    setTimeout(() => {
      stopped(place, personId);
    }, TYPING.shownMs)
  );
  const people = writing.get(place) ?? NOBODY;
  if (!people.includes(personId)) {
    change(place, [...people, personId]);
  }
}

export function heardMessage({
  author,
  conversationId,
  threadId,
}: Message): void {
  if (author.kind === "person" && author.id !== undefined) {
    stopped(placeOf(conversationId, threadId), author.id);
  }
}

const subscribe = (listener: () => void): (() => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function useTypists(
  conversationId: string,
  threadId?: string
): readonly string[] {
  const place = placeOf(conversationId, threadId);
  const read = useCallback(() => writing.get(place) ?? NOBODY, [place]);
  return useSyncExternalStore(subscribe, read, read);
}
