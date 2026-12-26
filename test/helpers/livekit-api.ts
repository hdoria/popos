// LiveKit as its own API speaks, and a stand-in for the voice service on top of
// it: the voice service is a private repository. The proofs of calls use both,
// here (livekit.ts) and in a container (voice-stand-in.ts).
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, Server } from "node:http";

import { readBody } from "./fake-voice-service";

export const LIVEKIT_IMAGE = "livekit/livekit-server:v1.14.1";
export const KEY = "proof";

const part = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

export class LiveKitApi {
  readonly url: string;
  protected readonly key: string;
  protected readonly secret: string;

  constructor(url: string, key: string, secret: string) {
    this.url = url;
    this.key = key;
    this.secret = secret;
  }

  token(video: object, who: object = {}, seconds = 60): string {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      exp: now + seconds,
      iss: this.key,
      nbf: now - 5,
      video,
      ...who,
    };
    const said = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
    const sign = createHmac("sha256", this.secret).update(said);
    return `${said}.${sign.digest("base64url")}`;
  }

  // Undefined: LiveKit has no such thing.
  async ask(
    method: string,
    body: Record<string, unknown>
  ): Promise<Record<string, unknown> | undefined> {
    const room = body.room ?? body.name;
    const token = this.token({
      room,
      roomAdmin: true,
      roomCreate: true,
      roomList: true,
    });
    const res = await fetch(`${this.url}/twirp/livekit.RoomService/${method}`, {
      body: JSON.stringify(body),
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      method: "POST",
    });
    if (res.status === 404) {
      return undefined;
    }
    if (!res.ok) {
      throw new Error(`LiveKit answered ${res.status} to ${method}`);
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- LiveKit's own answer, read by the tests alone
    return (await res.json()) as Record<string, unknown>;
  }

  // Undefined: there is no room.
  async people(room: string): Promise<string[] | undefined> {
    const rooms = await this.ask("ListRooms", { names: [room] });
    if (!Array.isArray(rooms?.rooms) || rooms.rooms.length === 0) {
      return undefined;
    }
    const found = await this.ask("ListParticipants", { room });
    const people = Array.isArray(found?.participants) ? found.participants : [];
    return people.map((p: { identity: string }) => p.identity).toSorted();
  }
}

const asks = (publish: unknown, what: string): boolean =>
  typeof publish === "object" &&
  publish !== null &&
  Reflect.get(publish, what) === true;

async function standIn(
  livekit: LiveKitApi,
  req: IncomingMessage,
  token: string
): Promise<[number, object?]> {
  if (req.headers.authorization !== `Bearer ${token}`) {
    return [401];
  }
  const body = await readBody(req);
  const [room = String(body.callId), what, identity = ""] = decodeURIComponent(
    req.url ?? ""
  )
    .split("/")
    .slice(3);
  if (req.method === "POST" && what === undefined) {
    await livekit.ask("CreateRoom", { emptyTimeout: 300, name: room });
    return [204];
  }
  const people = await livekit.people(room);
  if (!people) {
    return [404, { code: "call_not_found" }];
  }
  if (what === "tokens") {
    const grant = {
      canPublish: true,
      canPublishSources: [
        ...(asks(body.publish, "audio") ? ["microphone"] : []),
        ...(asks(body.publish, "video") ? ["camera"] : []),
        ...(asks(body.publish, "screen")
          ? ["screen_share", "screen_share_audio"]
          : []),
      ],
      canSubscribe: true,
      room,
      roomJoin: true,
    };
    const who = { name: body.name, sub: body.identity };
    return [200, { token: livekit.token(grant, who, Number(body.ttlSeconds)) }];
  }
  // The real one sends an agent in and has it speak. Here a proof plays the agent.
  if (what === "agents") {
    return [200, {}];
  }
  if (req.method === "GET") {
    return [200, { identities: people }];
  }
  const gone = await (what === "people"
    ? livekit.ask("RemoveParticipant", {
        identity,
        // Without it, LiveKit still takes the credentials of the last minute.
        revoke_token_ts: Math.floor(Date.now() / 1000),
        room,
      })
    : livekit.ask("DeleteRoom", { room }));
  return gone ? [204] : [404, { code: "not_in_call" }];
}

export const spoken = (livekit: LiveKitApi, token: string): Server =>
  createServer((req, res) => {
    void (async () => {
      let answer: [number, object?] = [500];
      try {
        answer = await standIn(livekit, req, token);
      } catch {
        // LiveKit failed: a 500, as the service answers.
      }
      const [status, body] = answer;
      res.writeHead(status, { "content-type": "application/json" });
      res.end(body && JSON.stringify(body));
    })();
  });
