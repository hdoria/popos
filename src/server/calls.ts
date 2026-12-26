// Calls on this server, when it has somewhere for their media to go
// (docs/postgres-calls.md): the rules, the door and the voice service, together.
// And what the service asks of this server, when agents have a voice in them
// (docs/adr/0019-voz-dos-agentes.md).
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Duplex } from "node:stream";

import type { Pool } from "pg";

import type { Listening } from "../core/ai/call-time";
import { AgentVoice } from "../core/postgres/agent-voice";
import type { AiServices } from "../core/postgres/ai-services";
import type { Caller } from "../core/postgres/call-store";
import type { PostgresCalls } from "../core/postgres/calls";
import { asksWhy, CallDoor } from "./call-door";
import { MediaError } from "./media-error";
import { serveCalls } from "./postgres-calls";
import type { PostgresChatPages } from "./postgres-chat";
import type { VoiceBridge } from "./voice-bridge";
import type { VoiceConfig } from "./voice-config";
import { VoiceService } from "./voice-service";

// The same trouble comes back every few seconds until it is over.
const REPEAT_MS = 60_000;

export interface Calls {
  // Answers a page's question about a connection that didn't open, if it is one.
  answer: (req: IncomingMessage, res: ServerResponse) => boolean;
  // What the voice service asks this server. Unset: agents have no voice here.
  bridge?: VoiceBridge;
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
    installation: { id: string; name: string };
    // How long someone waits for an agent to speak, when not the usual.
    listening?: Listening;
    // The models agents answer with.
    services: AiServices;
    // Whose key a request carries.
    who: (req: IncomingMessage) => Promise<Caller | undefined>;
  }
): Calls {
  const failed = reporter();
  const service = new VoiceService(o.config, o.installation.id);
  const token = o.config.bridge;
  const door: CallDoor = new CallDoor(
    service,
    o.config.livekit,
    {
      admit: async (who, at) => await calls.admit(who, at),
      failed,
      mayEnter: async (who, at) => await calls.mayEnter(who, at),
      who: o.who,
    },
    token !== undefined
  );
  const voice =
    token === undefined
      ? undefined
      : new AgentVoice(pool, pages.chat, pages.replies, {
          failed,
          installation: o.installation,
          ...(o.listening === undefined ? {} : { listening: o.listening }),
          say: async (...said) => {
            await service.say(...said);
          },
          services: o.services,
        });
  const calls: PostgresCalls = serveCalls(pages, pool, door, {
    ended: (callId) => {
      voice?.ended(callId);
    },
    failed,
  });
  if (voice !== undefined) {
    pages.offerAgentVoice();
    pages.onReplies((conversationId) => {
      void voice.changed(conversationId);
    });
  }
  // Not waited for: a voice service that is down must not hold up the chat.
  void calls.start();
  return {
    ...(voice === undefined || token === undefined
      ? {}
      : { bridge: { token, voice } }),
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
