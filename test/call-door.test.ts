// The door to a call's media (src/server/call-door.ts), with a LiveKit and a
// voice service that are stand-ins, over real sockets. Who may be in a call is
// decided elsewhere (postgres-calls.test.ts); here, that nobody passes without
// being asked about, that nothing of the browser's goes along, and that whoever
// is put out is cut, also while still coming in.
import { once } from "node:events";
import { createServer, request } from "node:http";
import type { IncomingHttpHeaders, IncomingMessage, Server } from "node:http";
import { connect as connectSocket } from "node:net";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { asksWhy, CallDoor } from "../src/server/call-door";
import type { Doorkeeper } from "../src/server/call-door";
import { VoiceService } from "../src/server/voice-service";
import { FakeVoiceService, VOICE_TOKEN } from "./helpers/fake-voice-service";
import { Gate } from "./helpers/gate";
import { waitFor } from "./helpers/postgres-page";

const CALL = "0f8b6a52-5d0c-4d5e-9b39-6f0f3b1c2d3e";
const ENTRY = "5a1c9f0e-7b1d-4c52-8f0a-2d9e6b7c8a10";
const RTC = `/calls/${CALL}/${ENTRY}/rtc/v1`;

const listen = async (server: Server): Promise<URL> => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- it listens on a port, never on a pipe
  const { port } = server.address() as AddressInfo;
  return new URL(`http://127.0.0.1:${port}`);
};

interface Reached {
  headers: IncomingHttpHeaders;
  socket: Duplex;
  url: string;
}

// How many of the connections LiveKit got are over.
const endedOf = (reached: Reached[]): number =>
  reached.filter(({ socket }) => socket.readableEnded || socket.destroyed)
    .length;

describe("the door to a call", () => {
  let voice: FakeVoiceService;
  let livekit: Server;
  let page: Server;
  let site: URL;
  let door: CallDoor;
  let reached: Reached[];
  // LiveKit's answer to a connection.
  let livekitSays: "in" | "no" | "nothing";
  let admit: ReturnType<typeof vi.fn<Doorkeeper["admit"]>>;
  let failed: ReturnType<typeof vi.fn<Doorkeeper["failed"]>>;
  let mayEnter: ReturnType<typeof vi.fn<Doorkeeper["mayEnter"]>>;
  let who: ReturnType<typeof vi.fn<Doorkeeper["who"]>>;
  // The connections of pages this server still holds.
  let held: Set<Duplex>;
  // Sees a page's connection before the door does.
  let before: ((socket: Duplex) => void) | undefined;

  beforeEach(async () => {
    voice = new FakeVoiceService();
    voice.rooms.set(CALL, new Set());
    reached = [];
    held = new Set();
    before = undefined;
    livekitSays = "in";
    livekit = createServer((_req, res) => {
      res.writeHead(401).end("secret words of LiveKit");
    });
    livekit.on("upgrade", (req: IncomingMessage, socket: Duplex) => {
      reached.push({ headers: req.headers, socket, url: req.url ?? "" });
      if (livekitSays === "nothing") {
        socket.on("error", () => {});
        socket.resume();
        return;
      }
      if (livekitSays === "no") {
        socket.end("HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n");
        return;
      }
      socket.write(
        "HTTP/1.1 101 Switching Protocols\r\nconnection: Upgrade\r\nupgrade: websocket\r\nsec-websocket-accept: yes\r\n\r\nhello"
      );
      socket.on("error", () => {});
      socket.on("data", (data) => {
        socket.write(`back:${String(data)}`);
      });
    });
    admit = vi.fn<Doorkeeper["admit"]>(
      async () => await Promise.resolve("Ana")
    );
    failed = vi.fn<Doorkeeper["failed"]>();
    mayEnter = vi.fn<Doorkeeper["mayEnter"]>(
      async () => await Promise.resolve(true)
    );
    who = vi.fn<Doorkeeper["who"]>(async (req) => {
      await Promise.resolve();
      const { personId, device } =
        /tucano=(?<personId>\w+)-(?<device>\w+)/u.exec(req.headers.cookie ?? "")
          ?.groups ?? {};
      return personId === undefined || device === undefined
        ? undefined
        : { device, personId };
    });
    door = new CallDoor(
      new VoiceService(
        { service: await listen(voice.server), token: VOICE_TOKEN },
        "acme"
      ),
      await listen(livekit),
      {
        admit,
        failed,
        mayEnter,
        who,
      }
    );
    page = createServer((req, res) => {
      if (asksWhy(req)) {
        void door.validate(req, res);
      } else {
        res.writeHead(404).end();
      }
    });
    page.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      before?.(socket);
      void door.upgrade(req, socket, head);
    });
    page.on("connection", (socket: Duplex) => {
      held.add(socket);
      socket.on("close", () => {
        held.delete(socket);
      });
    });
    site = await listen(page);
  });

  afterEach(() => {
    door.stop();
    for (const server of [page, livekit, voice.server]) {
      server.closeAllConnections();
      server.close();
    }
    for (const { socket } of reached) {
      socket.destroy();
    }
  });

  // A browser's connection: what it was told, and what came after.
  const connect = (
    path = RTC,
    headers: Record<string, string | undefined> = {}
  ) => {
    const got = { closed: false, status: 0, text: "" };
    let line: Duplex | undefined;
    const sent = {
      authorization: "Bearer theirs",
      connection: "Upgrade",
      cookie: "tucano=ana-laptop",
      origin: site.origin,
      "sec-websocket-key": "abc",
      "sec-websocket-version": "13",
      upgrade: "websocket",
      ...headers,
    };
    const asked = request(site, {
      headers: Object.fromEntries(
        Object.entries(sent).filter(([, value]) => value !== undefined)
      ),
      path,
    });
    asked.on("error", () => {
      got.closed = true;
    });
    asked.on("response", (res) => {
      got.status = res.statusCode ?? 0;
      res.resume();
    });
    asked.on("upgrade", (res, socket, head) => {
      got.status = res.statusCode ?? 0;
      got.text = String(head);
      line = socket;
      socket.on("data", (data) => {
        got.text += String(data);
      });
      socket.on("error", () => {});
      socket.on("close", () => {
        got.closed = true;
      });
    });
    asked.end();
    return { got, say: (text: string) => line?.write(text) };
  };
  const answered = async (one: ReturnType<typeof connect>): Promise<number> => {
    await waitFor("an answer", () => one.got.status !== 0 || one.got.closed);
    return one.got.status;
  };

  it("passes the conversation with LiveKit, with a credential made now and nothing of the browser's", async () => {
    const one = connect(
      `${RTC}?access_token=theirs&join_request=abc-_%3D&publish=other&sid=x`
    );
    await expect(answered(one)).resolves.toBe(101);
    one.say("hi");
    await waitFor("both ways", () => one.got.text === "helloback:hi");
    expect(admit).toHaveBeenCalledWith(
      { device: "laptop", personId: "ana" },
      expect.objectContaining({ callId: CALL, entry: ENTRY })
    );
    expect(reached).toHaveLength(1);
    const [{ headers, url } = { headers: {}, url: "" }] = reached;
    expect(url).toBe(
      "/rtc/v1?access_token=made-for-u%3Aana&join_request=abc-_%3D"
    );
    expect(headers).toMatchObject({ "sec-websocket-key": "abc" });
    expect(Object.keys(headers)).not.toContain("cookie");
    expect(Object.keys(headers)).not.toContain("authorization");
    expect(Object.keys(headers)).not.toContain("origin");
    expect(door.connected(CALL)).toStrictEqual(["ana"]);
    expect(voice.asked).toStrictEqual([
      {
        body: {
          identity: "u:ana",
          kind: "person",
          name: "Ana",
          publish: { audio: true, screen: false, video: true },
          reopen: false,
          ttlSeconds: 60,
        },
        org: "acme",
        path: `POST /v1/calls/${CALL}/tokens`,
      },
    ]);
  });

  it.each([
    ["another site's page", RTC, { origin: "https://elsewhere.example" }],
    ["no origin", RTC, { origin: undefined }],
    ["no key", RTC, { cookie: undefined }],
    [
      "LiveKit's other paths",
      `/calls/${CALL}/${ENTRY}/twirp/livekit.RoomService`,
      {},
    ],
    ["a call without an entry", `/calls/${CALL}/rtc/v1`, {}],
    ["what is no address", "//", {}],
    ["a call that is no call", "/calls/../rtc", {}],
    ["LiveKit's own path", "/rtc/v1", {}],
    ["the signalling of older clients", `/calls/${CALL}/${ENTRY}/rtc`, {}],
  ])(
    "refuses %s, and LiveKit never hears of it",
    async (_what, path, headers) => {
      await expect(answered(connect(path, headers))).resolves.toBe(403);
      expect(admit).not.toHaveBeenCalled();
      expect(reached).toStrictEqual([]);
    }
  );

  // The status its page reads when its connection didn't open.
  const why = async (headers = {}): Promise<number> => {
    const res = await fetch(new URL(`${RTC}/validate?access_token=x`, site), {
      headers: { cookie: "tucano=ana-laptop", ...headers },
    });
    return res.status;
  };

  it("refuses whoever may not be in the call, on every connection, and says so when asked", async () => {
    await expect(why()).resolves.toBe(200);
    // Asking is no coming in.
    expect(admit).not.toHaveBeenCalled();
    await expect(answered(connect())).resolves.toBe(101);
    admit.mockResolvedValue(undefined);
    mayEnter.mockResolvedValue(false);
    await expect(answered(connect())).resolves.toBe(403);
    await expect(why()).resolves.toBe(403);
    admit.mockRejectedValue(new Error("database"));
    mayEnter.mockRejectedValue(new Error("database"));
    await expect(answered(connect())).resolves.toBe(503);
    await expect(why()).resolves.toBe(503);
    expect(reached).toHaveLength(1);
  });

  it("tells another site's page nothing", async () => {
    await expect(why({ origin: site.origin })).resolves.toBe(200);
    mayEnter.mockClear();
    await expect(why({ origin: "https://elsewhere.example" })).resolves.toBe(
      403
    );
    expect(mayEnter).not.toHaveBeenCalled();
  });

  it("cuts whoever is put out, and lets them back only once they are out", async () => {
    const [ana, bia] = [
      connect(),
      connect(RTC, { cookie: "tucano=bia-laptop" }),
    ];
    await Promise.all([answered(ana), answered(bia)]);
    voice.rooms.set(CALL, new Set(["u:ana", "u:bia"]));
    voice.deaf = true;
    const out = door.putOut(CALL, "ana");
    expect(door.connected(CALL)).toStrictEqual(["bia"]);
    await waitFor("the cut", () => ana.got.closed);
    const again = connect();
    await waitFor(
      "a second try",
      () => voice.asked.filter((a) => a.path.startsWith("DELETE")).length > 1
    );
    expect(again.got.status).toBe(0);
    expect(admit).toHaveBeenCalledTimes(2);
    voice.deaf = false;
    await out;
    expect(voice.rooms.get(CALL)).toStrictEqual(new Set(["u:bia"]));
    await expect(answered(again)).resolves.toBe(101);
    expect(bia.got.closed).toBeFalsy();
  });

  it("cuts a connection put out while it was still coming in", async () => {
    const gate = new Gate();
    admit.mockImplementation(async () => {
      await gate.passed();
      return "Ana";
    });
    const one = connect();
    await waitFor("the question", () => admit.mock.calls.length === 1);
    // Not in yet: they still count as without a line.
    expect(door.connected(CALL)).toStrictEqual([]);
    await door.putOut(CALL, "ana");
    gate.open();
    await waitFor("the cut", () => one.got.closed);
    // Whatever would still be asked for them is by then.
    await expect(
      answered(connect(RTC, { cookie: "tucano=bia-laptop" }))
    ).resolves.toBe(101);
    expect(one.got.status).toBe(0);
    expect(reached).toHaveLength(1);
    expect(JSON.stringify(voice.asked)).not.toContain('"identity":"u:ana"');
  });

  it("keeps the line of the device that is in when another one is refused, and drops it when it comes back", async () => {
    const one = connect();
    await answered(one);
    admit.mockResolvedValueOnce(undefined);
    await expect(
      answered(connect(RTC, { cookie: "tucano=ana-phone" }))
    ).resolves.toBe(403);
    expect(one.got.closed).toBeFalsy();
    await expect(answered(connect())).resolves.toBe(101);
    await waitFor("the older line to go", () => one.got.closed);
    expect(door.connected(CALL)).toStrictEqual(["ana"]);
  });

  it("lets only a few connections of one person wait at once", async () => {
    const gate = new Gate();
    admit.mockImplementation(async () => {
      await gate.passed();
    });
    const waiting = Array.from({ length: 4 }, () => connect());
    await waitFor("four questions", () => admit.mock.calls.length === 4);
    await expect(answered(connect())).resolves.toBe(403);
    gate.open();
    await Promise.all(waiting.map(answered));
    expect(admit).toHaveBeenCalledTimes(4);
  });

  it("closes a refused connection whose other side never does", async () => {
    const { hostname, port } = site;
    const one = connectSocket({
      allowHalfOpen: true,
      host: hostname,
      port: Number(port),
    });
    const ended = once(one, "close");
    one.write(
      `GET ${RTC} HTTP/1.1\r\nhost: x\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\n`
    );
    one.resume();
    await once(one, "end");
    await waitFor("this side to let it go", () => held.size === 0);
    one.destroy();
    await ended;
    expect(held.size).toBe(0);
  });

  it("ends LiveKit's side of whoever is cut, and every line when it stops", async () => {
    const ana = connect();
    const bia = connect(RTC, { cookie: "tucano=bia-laptop" });
    await Promise.all([answered(ana), answered(bia)]);
    await door.putOut(CALL, "ana");
    await waitFor("one of them to end", () => endedOf(reached) === 1);
    expect(bia.got.closed).toBeFalsy();
    door.stop();
    await waitFor("the other to end", () => endedOf(reached) === 2);
    await waitFor("the cut", () => bia.got.closed);
    expect(door.connected(CALL)).toStrictEqual([]);
  });

  it("gives up on a LiveKit that never answers", async () => {
    livekitSays = "nothing";
    const one = connect();
    await waitFor("an answer", () => one.got.status !== 0, 12_000);
    expect(one.got.status).toBe(503);
    expect(failed.mock.calls.map(([error]) => String(error))).toStrictEqual([
      "MediaError: LiveKit took too long to answer",
    ]);
    await waitFor("LiveKit's side to end", () =>
      reached.every(({ socket }) => socket.readableEnded || socket.destroyed)
    );
  }, 20_000);

  it("lets nobody in once it stopped, not even whoever was being asked about", async () => {
    const gate = new Gate();
    who.mockImplementationOnce(async () => {
      await gate.passed();
      return { device: "laptop", personId: "ana" };
    });
    const one = connect();
    await waitFor("the question", () => who.mock.calls.length === 1);
    door.stop();
    gate.open();
    await expect(answered(one)).resolves.toBe(403);
    expect(reached).toStrictEqual([]);
  });

  it("takes nothing as done by something else that answers at the voice service's address", async () => {
    voice.status = 404;
    await expect(door.open(CALL)).rejects.toThrow("answered 404");
    await expect(door.close(CALL)).rejects.toThrow("answered 404");
    await expect(door.people(CALL)).rejects.toThrow("answered 404");
    await expect(door.putOut(CALL, "ana")).rejects.toThrow("answered 404");
  }, 15_000);

  // LiveKit would take one made in the same second as the cut, or after it.
  it("never uses a credential that was being made when they were put out", async () => {
    const gate = new Gate();
    voice.slow = gate.passed();
    const one = connect();
    await waitFor("the credential to be asked for", () =>
      voice.asked.some((asked) => asked.path.endsWith("/tokens"))
    );
    await door.putOut(CALL, "ana");
    gate.open();
    voice.slow = undefined;
    await waitFor("the cut", () => one.got.closed);
    // Whatever would still reach LiveKit for them has by then.
    await expect(
      answered(connect(RTC, { cookie: "tucano=bia-laptop" }))
    ).resolves.toBe(101);
    expect(reached).toHaveLength(1);
    expect(one.got.status).toBe(0);
  });

  it("gives up reaching LiveKit for someone cut meanwhile", async () => {
    livekitSays = "nothing";
    const one = connect();
    await waitFor("LiveKit to hear", () => reached.length === 1);
    await door.putOut(CALL, "ana");
    await waitFor("LiveKit's side to end", () =>
      reached.every(
        (line) => line.socket.readableEnded || line.socket.destroyed
      )
    );
    await waitFor("the cut", () => one.got.closed);
    expect(failed).not.toHaveBeenCalled();
  });

  it("passes nothing on for someone cut at the moment LiveKit answers", async () => {
    let words = "";
    livekit.prependListener("upgrade", (_req, socket: Duplex) => {
      socket.on("data", (data) => {
        words += String(data);
      });
    });
    let cut: Promise<void> | undefined;
    before = (socket) => {
      const off = socket.off.bind(socket);
      // The door stops waiting for LiveKit: it has just answered.
      socket.off = (event: string, listener: () => void) => {
        cut ??= door.putOut(CALL, "ana");
        return off(event, listener);
      };
    };
    const { hostname, host, origin, port } = site;
    const one = connectSocket({ host: hostname, port: Number(port) });
    one.on("error", () => {});
    one.write(
      `GET ${RTC} HTTP/1.1\r\nhost: ${host}\r\norigin: ${origin}\r\ncookie: tucano=ana-laptop\r\nconnection: Upgrade\r\nupgrade: websocket\r\n\r\nearly`
    );
    one.resume();
    await once(one, "close");
    await waitFor("LiveKit's side to end", () => endedOf(reached) === 1);
    expect(words).toBe("");
    await cut;
  });

  it("forgets a line that fell on either side", async () => {
    await answered(connect());
    reached[0]?.socket.destroy();
    await waitFor("the line to go", () => door.connected(CALL).length === 0);
    expect(door.connected(CALL)).toStrictEqual([]);
  });

  it("cuts everyone when a call closes, and says it closed only when the room is gone", async () => {
    const one = connect();
    await answered(one);
    voice.deaf = true;
    await expect(door.close(CALL)).rejects.toThrow("unexpected answer");
    await waitFor("the cut", () => one.got.closed);
    voice.deaf = false;
    await door.close(CALL);
    await door.close(CALL);
    expect(voice.rooms.size).toBe(0);
    await expect(door.people(CALL)).resolves.toBeUndefined();
  });

  it("answers that it is unavailable when the media fails, without the words of whoever failed", async () => {
    livekitSays = "no";
    await expect(answered(connect())).resolves.toBe(503);
    voice.status = 500;
    await expect(answered(connect())).resolves.toBe(503);
    voice.status = undefined;
    livekit.close();
    livekit.closeAllConnections();
    await expect(answered(connect())).resolves.toBe(503);
    const said = failed.mock.calls.map(([error]) => String(error));
    expect(said.slice(0, 2)).toStrictEqual([
      "MediaError: LiveKit answered 401 at the door",
      "MediaError: The voice service answered 500 when asked to give a credential",
    ]);
    expect(said).toHaveLength(3);
    expect(JSON.stringify(said)).not.toMatch(/secret|made-for|vvvv/u);
  });

  it("gives up on taking someone out after a few seconds, and says it failed", async () => {
    voice.rooms.set(CALL, new Set(["u:ana"]));
    voice.deaf = true;
    const began = Date.now();
    // The time can also run out in the middle of a try, which then says so.
    await expect(door.putOut(CALL, "ana")).rejects.toThrow(
      /unexpected answer|aborted due to timeout/u
    );
    expect(Date.now() - began).toBeLessThan(8000);
    // Nobody is there to take out: that is out.
    await door.putOut(CALL, "bia");
  }, 15_000);
});
