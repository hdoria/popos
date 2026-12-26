// The voice service as this server asks it for things, over real HTTP: rooms and
// who is in them, kept in memory. What each test needs it to get wrong is a
// field.
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";

export const VOICE_TOKEN = "v".repeat(40);

interface Asked {
  body: unknown;
  org: string | undefined;
  path: string;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

// What a request says, as an object with nothing in it when it says nothing.
export const readBody = async (
  req: IncomingMessage
): Promise<Record<string, unknown>> => {
  let text = "";
  for await (const part of req) {
    text += String(part);
  }
  const body: unknown = JSON.parse(text === "" ? "{}" : text);
  return isRecord(body) ? body : {};
};

export class FakeVoiceService {
  readonly rooms = new Map<string, Set<string>>();
  readonly asked: Asked[] = [];
  // The agents brought into each room, and what they were told to say there.
  readonly agents = new Map<string, Set<string>>();
  readonly said: { agentId: string; callId: string; text: string }[] = [];
  // Answers every request with this, when set.
  status: number | undefined;
  // Brings no agent into a room.
  agentless = false;
  // Says it took someone out, and didn't.
  deaf = false;
  // Waited for before it gives a credential.
  slow: Promise<void> | undefined;
  readonly server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      void (async () => {
        const [status, body] = await this.answer(req);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      })();
    });
  }

  private async answer(req: IncomingMessage): Promise<[number, unknown?]> {
    const path = decodeURIComponent(req.url ?? "");
    const body = await readBody(req);
    const org = req.headers["x-agentes-org"];
    this.asked.push({
      body,
      org: typeof org === "string" ? org : undefined,
      path: `${req.method} ${path}`,
    });
    if (req.headers.authorization !== `Bearer ${VOICE_TOKEN}`) {
      return [401];
    }
    if (this.status !== undefined) {
      return [this.status, { error: "secret words of the service" }];
    }
    const [callId = "", what, who = "", then] = path.split("/").slice(3);
    if (req.method === "POST" && callId === "") {
      const id = String(body.callId);
      this.rooms.set(id, this.rooms.get(id) ?? new Set());
      return [204];
    }
    if (then === "say") {
      this.said.push({ agentId: who, callId, text: String(body.text) });
      return [204];
    }
    const room = this.rooms.get(callId);
    if (!room) {
      return [404, { code: "call_not_found" }];
    }
    if (what === "agents") {
      return this.bring(callId, String(body.agentId));
    }
    if (what === "tokens") {
      await this.slow;
      return [200, { token: `made-for-${String(body.identity)}` }];
    }
    if (req.method === "GET") {
      return [200, { identities: [...room] }];
    }
    if (what === "people") {
      return this.deaf || room.delete(who)
        ? [204]
        : [404, { code: "not_in_call" }];
    }
    if (!this.deaf) {
      this.rooms.delete(callId);
    }
    return [204];
  }

  private bring(callId: string, agentId: string): [number, unknown?] {
    if (this.agentless) {
      return [502];
    }
    const agents = this.agents.get(callId) ?? new Set();
    this.agents.set(callId, agents.add(agentId));
    return [200, { state: "joining", voice: "on", voiceId: "voice-1" }];
  }
}
