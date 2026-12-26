// What a person picks in a channel's windows (components/Dialogs.tsx) and in a group's sheet (components/leve/team/
// Group.tsx): its agents and who reads it. They keep only what the person turned, over what the channel has now: what
// someone else changes while it is open shows there, and saving sends nothing of theirs.
import { useState } from "react";

import type { Conversation } from "../../shared/types";

export interface Choice {
  // Who comes in and who goes out, or nothing to save.
  change: { add?: string[]; remove?: string[] } | undefined;
  has: (id: string) => boolean;
  turn: (id: string, on: boolean) => void;
}

export const useChoice = (members: string[]): Choice => {
  const [turned, setTurned] = useState<ReadonlyMap<string, boolean>>(new Map());
  const those = (on: boolean): string[] =>
    [...turned].flatMap(([id, to]) => (to === on ? [id] : []));
  const [add, remove] = [those(true), those(false)];
  return {
    change:
      turned.size > 0
        ? {
            ...(add.length > 0 && { add }),
            ...(remove.length > 0 && { remove }),
          }
        : undefined,
    has: (id) => turned.get(id) ?? members.includes(id),
    turn: (id, on) => {
      const next = new Map(turned);
      // Turned back to what the channel has, there is nothing to save of it.
      if (on === members.includes(id)) {
        next.delete(id);
      } else {
        next.set(id, on);
      }
      setTurned(next);
    },
  };
};

// Opening a channel to everyone (null) or closing it to these people is asked by itself; any other change says only who
// comes in and who goes out of a closed one.
export type PeopleChange =
  | { people: string[] | null }
  | { add?: string[]; remove?: string[] };

export interface PeopleChoice extends Omit<Choice, "change"> {
  change: PeopleChange | undefined;
  everyone: boolean;
  // A closed channel that had someone else never opens again.
  locked: boolean;
  setEveryone: (on: boolean) => void;
}

export const usePeopleChoice = (
  { people }: Pick<Conversation, "people">,
  you: string
): PeopleChoice => {
  const { change, has, turn } = useChoice((people ?? []).map((p) => p.id));
  // What this person turned it to, while it isn't what the channel is.
  const [turned, setTurned] = useState<boolean>();
  const open = people === undefined;
  const locked = (people?.length ?? 0) > 1;
  const everyone = !locked && (turned ?? open);
  const asked = (): PeopleChange | undefined => {
    if (everyone) {
      return open ? undefined : { people: null };
    }
    // Whoever closes it stays in it: closing someone else's open channel doesn't shut them out of it.
    return open ? { people: [you, ...(change?.add ?? [])] } : change;
  };
  return {
    change: asked(),
    everyone,
    has,
    locked,
    setEveryone: (on) => {
      setTurned(on === open ? undefined : on);
    },
    turn,
  };
};
