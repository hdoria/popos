// The agents ticked in a channel's window (components/Dialogs.tsx) and in a group's sheet (components/leve/team/
// Group.tsx). It keeps only what the person turned, over whoever is in the channel now: what someone else changes while
// it is open shows there, and saving sends nothing of theirs.
import { useState } from "react";

export interface AgentChoice {
  // Who comes in and who goes out, or nothing to save.
  change: { add?: string[]; remove?: string[] } | undefined;
  has: (id: string) => boolean;
  turn: (id: string, on: boolean) => void;
}

export const useAgentChoice = (members: string[]): AgentChoice => {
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
