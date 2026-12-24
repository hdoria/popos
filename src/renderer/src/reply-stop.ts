// Stopping an agent's reply on PostgreSQL, from its row in the conversation (components/ReplyRows.tsx) or from the
// line over the field (components/PostgresAgents.tsx).
import { useState } from "react";

import { message } from "./components/Invite";
import { call } from "./rpc";
import { toast } from "./store";

// Stops asked of the server and not yet answered: the button waits, and what it stops stays until the server's news.
export function useReplyStop(): {
  stop: (id: string) => void;
  stopping: ReadonlySet<string>;
} {
  const [stopping, setStopping] = useState<ReadonlySet<string>>(new Set());
  const ask = async (id: string): Promise<void> => {
    setStopping((s) => new Set(s).add(id));
    try {
      await call("cancelAgentReply", { id });
    } catch (error) {
      toast(message(error));
    }
    setStopping((s) => new Set([...s].filter((other) => other !== id)));
  };
  return {
    stop: (id) => {
      void ask(id);
    },
    stopping,
  };
}
