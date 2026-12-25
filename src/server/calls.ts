// Calls on this server, when it has somewhere for their media to go
// (docs/postgres-calls.md): the rules, the door and the voice service, together.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import type { Pool } from "pg";

import type { Caller } from "../core/postgres/call-store";
import type { PostgresCalls } from "../core/postgres/calls";
import { asksWhy, CallDoor } from "./call-door";
import { MediaError } from "./media-error";
import { serveCalls } from "./postgres-calls";
import type { PostgresChatPages } from "./postgres-chat";
import type { VoiceConfig } from "./voice-config";
import { VoiceService } from "./voice-service";

// The same trouble comes back every few seconds until it is over.
const REPEAT_MS = 60_000;

export interface Calls {
  // Answers a page's question about a connection that didn't open, if it is one.
  answer: (req: IncomingMessage, res: ServerResponse) => boolean;
  stop: () => Promise<void>;
  upgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void;
}

// Only this server's own words, or the kind and code of what failed: what a
// service says can carry an address or a credential.
function worded(error: unknown): string {
  if (error instanceof MediaError) {
    return error.message;
  }
  if (!(error instanceof Error)) {
    return typeof error;
  }
  const code = "code" in error ? error.code : undefined;
  return typeof code === "string" && /^[A-Z0-9_]{1,24}$/u.test(code)
    ? `${error.name} ${code}`
    : error.name;
}

function reporter(): (error: unknown) => void {
  const said = new Map<string, number>();
  return (error) => {
    const line = worded(error);
    if (Date.now() - (said.get(line) ?? 0) >= REPEAT_MS) {
      said.set(line, Date.now());
      // oxlint-disable-next-line no-console -- the server's log is its output
      console.error("[server] calls:", line);
    }
  };
}

export function startCalls(
  pages: PostgresChatPages,
  pool: Pool,
  o: {
    config: VoiceConfig;
    installationId: string;
    // Whose key a request carries.
    who: (req: IncomingMessage) => Promise<Caller | undefined>;
  }
): Calls {
  const failed = reporter();
  const door: CallDoor = new CallDoor(
    new VoiceService(o.config, o.installationId),
    o.config.livekit,
    {
      admit: async (who, at) => await calls.admit(who, at),
      failed,
      mayEnter: async (who, at) => await calls.mayEnter(who, at),
      who: o.who,
    }
  );
  const calls: PostgresCalls = serveCalls(pages, pool, door, { failed });
  // Not waited for: a voice service that is down must not hold up the chat.
  void calls.start();
  return {
    answer: (req, res) => {
      const mine = asksWhy(req);
      if (mine) {
        void door.validate(req, res);
      }
      return mine;
    },
    stop: async () => {
      door.stop();
      await calls.stop();
    },
    upgrade: (req, socket, head) => {
      void door.upgrade(req, socket, head);
    },
  };
}
