// The person's choice to have the agents a message calls search the web for
// its answer, in the composer (docs/adr/0018-paginas-da-web.md). It holds for
// one send, to the agents it was made for, and never beside files that go to
// them: what a file says could choose the words. It goes once it was sent, and
// one made meanwhile is for the next message.
import { useState } from "react";

import type { Agent } from "../../shared/types";

export const searchesWeb = (agent: Agent): boolean =>
  agent.web === true && agent.webSearch === true;

export const agentIds = (agents: readonly Agent[]): string =>
  agents.map((agent) => agent.id).join(" ");

// What it was made for.
interface Made {
  // Another conversation has another one.
  draft: object;
  to: string;
}

export function useSearchChoice(now: {
  draft: object;
  files: boolean;
  // Whether the option is there at all.
  offered: boolean;
  to: string;
}): {
  choose: (on: boolean) => void;
  chosen: boolean;
  // Told of a send as it starts, to go once it went.
  sent: (sending: Promise<boolean>) => Promise<void>;
} {
  const [made, setMade] = useState<Made>();
  const chosen =
    made !== undefined &&
    now.offered &&
    !now.files &&
    made.draft === now.draft &&
    made.to === now.to;
  if (made !== undefined && !chosen) {
    // It doesn't come back by itself with the same agents, or without files.
    setMade(undefined);
  }
  return {
    choose: (on) => {
      setMade(on ? { draft: now.draft, to: now.to } : undefined);
    },
    chosen,
    sent: async (sending) => {
      if (await sending) {
        setMade((last) => (last === made ? undefined : last));
      }
    },
  };
}
