// The only door to a call's media (docs/adr/0015-porta-da-reuniao.md). LiveKit's
// signalling comes here first, at the page's own address, and on every
// connection and reconnection this server asks the database whether this person
// may be in this call with this device. What the browser brings as a credential
// is thrown away: LiveKit gets one made now, for this person and one minute,
// and never the page's cookie.
//
// A line is known by its person from before anything is asked, so whoever loses
// access while it is still opening is cut too.
import { once } from "node:events";
import { request } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { request as secureRequest } from "node:https";
import type { Duplex } from "node:stream";

import type { Caller } from "../core/postgres/call-store";
import type { CallRooms } from "../core/postgres/calls";
import { BASE_HEADERS, sameOrigin } from "./guard";
import { MediaError } from "./media-error";
import type { VoiceService } from "./voice-service";

const CALL =
  /^\/calls\/(?<callId>[\da-f-]{36})\/(?<entry>[\da-f-]{36})\/rtc\/v1(?<validate>\/validate)?$/u;
// What LiveKit needs of the browser's request. Everything else stays here.
const PASSED = [
  "sec-websocket-extensions",
  "sec-websocket-key",
  "sec-websocket-protocol",
  "sec-websocket-version",
  "user-agent",
] as const;
// The one parameter it needs: what the client can do, and what it reconnects to.
// Another could change who LiveKit takes them for, as `publish` did in old ones.
const JOIN = "join_request";
const CONNECT_MS = 8000;
// Lines one person may have on their way at once, in one call.
const MOST_OPENING = 4;

interface Line {
  // Whether its person was let in. One still being asked about takes no other's
  // place: it may be a page that lost its seat.
  admitted: boolean;
  cut: () => void;
  over: boolean;
}

interface Upstream {
  answer: IncomingMessage;
  head: Buffer;
  socket: Duplex;
}

export interface Doorkeeper {
  // This person's name, if they may be in this call now with this device, and
  // this entry is their last.
  admit: (
    who: Caller,
    at: { callId: string; entry: string }
  ) => Promise<string | undefined>;
  failed: (error: unknown) => void;
  // Whether they may, for a page that only asks.
  mayEnter: (
    who: Caller,
    at: { callId: string; entry: string }
  ) => Promise<boolean>;
  // Whose key the request carries.
  who: (req: IncomingMessage) => Promise<Caller | undefined>;
}

const callAt = (req: IncomingMessage) => {
  // What isn't an address, such as "//", would throw.
  const asked = req.url ?? "/";
  const url = URL.canParse(asked, "http://x")
    ? new URL(asked, "http://x")
    : undefined;
  const at = CALL.exec(url?.pathname ?? "")?.groups;
  return url === undefined || at?.callId === undefined || at.entry === undefined
    ? undefined
    : {
        callId: at.callId,
        entry: at.entry,
        join: url.searchParams.get(JOIN),
        validate: at.validate !== undefined,
      };
};

// Closed on this side too: whoever asked may never close theirs, and nothing
// else puts an end to a connection that was upgraded.
function refuse(socket: Duplex, status: "403 Forbidden" | "503 Unavailable") {
  socket.end(
    `HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`,
    () => {
      socket.destroy();
    }
  );
}

// LiveKit's own answer to the browser's handshake, as it came.
function accepted(answer: IncomingMessage): string {
  const lines = ["HTTP/1.1 101 Switching Protocols"];
  for (let i = 0; i < answer.rawHeaders.length; i += 2) {
    lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
  }
  return `${lines.join("\r\n")}\r\n\r\n`;
}

// Whether this is the page asking why its connection didn't open.
export const asksWhy = (req: IncomingMessage): boolean =>
  callAt(req)?.validate === true;

export class CallDoor implements CallRooms {
  readonly bring?: CallRooms["bring"];
  private readonly voice: VoiceService;
  private readonly livekit: URL;
  private readonly keeper: Doorkeeper;
  // By call and person.
  private readonly lines = new Map<string, Map<string, Set<Line>>>();
  // Who is being taken out of a room. They come back in only after that.
  private readonly leaving = new Map<string, Promise<void>>();
  private stopped = false;

  // `agents`: whether agents have a voice, and come into a call.
  constructor(
    voice: VoiceService,
    livekit: URL,
    keeper: Doorkeeper,
    agents = false
  ) {
    this.voice = voice;
    this.livekit = livekit;
    this.keeper = keeper;
    if (agents) {
      this.bring = async (callId, agent) => {
        await voice.bring(callId, agent);
      };
    }
  }

  async open(callId: string): Promise<void> {
    await this.voice.open(callId);
  }

  async close(callId: string): Promise<void> {
    for (const personId of this.lines.get(callId)?.keys() ?? []) {
      this.cut(callId, personId);
    }
    await this.voice.close(callId);
  }

  async people(callId: string): Promise<string[] | undefined> {
    return await this.voice.people(callId);
  }

  connected(callId: string): string[] {
    const people = [...(this.lines.get(callId) ?? [])];
    return people.flatMap(([personId, lines]) =>
      [...lines].some((line) => line.admitted) ? [personId] : []
    );
  }

  // Their line falls at once, before anyone is asked anything.
  async putOut(callId: string, personId: string): Promise<void> {
    this.cut(callId, personId);
    const key = `${callId} ${personId}`;
    const now = this.leaving.get(key) ?? this.voice.putOut(callId, personId);
    this.leaving.set(key, now);
    try {
      await now;
    } finally {
      this.leaving.delete(key);
    }
  }

  // Nobody comes in after this, not even whoever was already being asked about.
  stop(): void {
    this.stopped = true;
    for (const [callId, people] of this.lines) {
      for (const personId of people.keys()) {
        this.cut(callId, personId);
      }
    }
  }

  // After a connection that didn't open, the page asks here why: refused, it
  // stops trying.
  async validate(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let status = 503;
    try {
      const at = callAt(req);
      const who =
        at && sameOrigin(req) ? await this.keeper.who(req) : undefined;
      const may = at && who ? await this.keeper.mayEnter(who, at) : false;
      status = may ? 200 : 403;
    } catch (error) {
      this.keeper.failed(error);
    }
    res.writeHead(status, { ...BASE_HEADERS, "cache-control": "no-store" });
    res.end();
  }

  async upgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer
  ): Promise<void> {
    socket.on("error", () => {
      socket.destroy();
    });
    const at = callAt(req);
    // A browser always says where a WebSocket comes from.
    if (
      !at ||
      at.validate ||
      req.headers.origin === undefined ||
      !sameOrigin(req)
    ) {
      refuse(socket, "403 Forbidden");
      return;
    }
    try {
      const who = await this.keeper.who(req);
      if (!who || socket.destroyed) {
        refuse(socket, "403 Forbidden");
        return;
      }
      const line = this.lineOf(at.callId, who.personId, socket);
      const credential = line && (await this.credentialFor(who, at, line));
      if (line?.over === true) {
        return;
      }
      if (!line || credential === undefined) {
        refuse(socket, "403 Forbidden");
        return;
      }
      const query = new URLSearchParams({ access_token: credential });
      if (at.join !== null) {
        query.set(JOIN, at.join);
      }
      const upstream = await this.reach(req, `/rtc/v1?${query}`, socket);
      if (line.over) {
        upstream.socket.destroy();
        return;
      }
      socket.write(accepted(upstream.answer));
      socket.write(upstream.head);
      upstream.socket.write(head);
      socket.on("close", () => {
        upstream.socket.destroy();
      });
      for (const gone of ["close", "error"]) {
        upstream.socket.on(gone, () => {
          socket.destroy();
        });
      }
      socket.pipe(upstream.socket).pipe(socket);
    } catch (error) {
      if (socket.destroyed) {
        return;
      }
      this.keeper.failed(error);
      refuse(socket, "503 Unavailable");
    }
  }

  private cut(callId: string, personId: string, but?: Line): void {
    for (const line of this.lines.get(callId)?.get(personId) ?? []) {
      if (line !== but) {
        line.cut();
      }
    }
  }

  private lineOf(
    callId: string,
    personId: string,
    socket: Duplex
  ): Line | undefined {
    const people = this.lines.get(callId) ?? new Map<string, Set<Line>>();
    const theirs = people.get(personId) ?? new Set();
    const opening = [...theirs].filter((line) => !line.admitted).length;
    if (this.stopped || opening >= MOST_OPENING) {
      return undefined;
    }
    const line: Line = {
      admitted: false,
      cut: () => {
        line.over = true;
        socket.destroy();
        theirs.delete(line);
        if (theirs.size === 0 && people.get(personId) === theirs) {
          people.delete(personId);
        }
        if (people.size === 0 && this.lines.get(callId) === people) {
          this.lines.delete(callId);
        }
      },
      over: false,
    };
    this.lines.set(callId, people);
    people.set(personId, theirs);
    theirs.add(line);
    socket.on("close", line.cut);
    return line;
  }

  private async credentialFor(
    who: Caller,
    { callId, entry }: { callId: string; entry: string },
    line: Line
  ): Promise<string | undefined> {
    await Promise.allSettled([this.leaving.get(`${callId} ${who.personId}`)]);
    const name = await this.keeper.admit(who, { callId, entry });
    if (name === undefined || line.over) {
      return undefined;
    }
    line.admitted = true;
    this.cut(callId, who.personId, line);
    return await this.voice.credential(callId, { id: who.personId, name });
  }

  // Given up if the page's side closes meanwhile, as when its person is cut.
  private async reach(
    req: IncomingMessage,
    path: string,
    page: Duplex
  ): Promise<Upstream> {
    const headers = Object.fromEntries(
      PASSED.flatMap((name) => {
        const value = req.headers[name];
        return value === undefined ? [] : [[name, value]];
      })
    );
    const ask = this.livekit.protocol === "https:" ? secureRequest : request;
    const asked = ask(new URL(path, this.livekit), {
      agent: false,
      headers: { ...headers, connection: "Upgrade", upgrade: "websocket" },
    });
    const giveUp = new AbortController();
    const late = setTimeout(() => {
      giveUp.abort(new MediaError("LiveKit took too long to answer"));
    }, CONNECT_MS);
    const left = () => {
      giveUp.abort(new MediaError("The page left before LiveKit answered"));
    };
    page.on("close", left);
    asked.on("response", ({ statusCode }) => {
      giveUp.abort(
        new MediaError(`LiveKit answered ${statusCode} at the door`)
      );
    });
    // Also what it says once given up, which nobody waits for.
    asked.on("error", (error) => {
      giveUp.abort(error);
    });
    let upstream: Upstream | undefined;
    asked.on("upgrade", (answer, socket, head) => {
      upstream = { answer, head, socket };
    });
    asked.end();
    try {
      await once(asked, "upgrade", { signal: giveUp.signal });
    } catch {
      asked.destroy();
    } finally {
      clearTimeout(late);
      page.off("close", left);
    }
    if (!upstream) {
      throw giveUp.signal.reason;
    }
    return upstream;
  }
}
