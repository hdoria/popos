// A call with real media, on the built server: LiveKit, two people in Chromium
// with its fake camera and microphone, and LiveKit's own browser client coming
// in by this server's door (docs/adr/0015-porta-da-reuniao.md). What it proves
// is that media flows, that losing access stops it at once and for good, and
// that a restart of this server lets back in only who may be there. Needs `npm
// run build`, Chromium, Docker and LiveKit: runs only with POSTGRES_PROOF=1.
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { request } from "node:http";
import { createRequire } from "node:module";
import { setTimeout as wait } from "node:timers/promises";

import type * as LiveKitClient from "livekit-client";
import { chromium } from "playwright";
import type { Browser, Page as Tab } from "playwright";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import { hashSecret } from "../src/core/people-rules";
import type { EnteredCall } from "../src/shared/calls";
import type { Snapshot } from "../src/shared/rpc";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import {
  FAKE_DEVICES,
  linesOf,
  saidBy,
  watchLines,
} from "./helpers/call-media";
import { withoutFirstSetup } from "./helpers/first-setup";
import { LiveKit, liveKitReady, voiceOn } from "./helpers/livekit";
import type { Voice } from "./helpers/livekit";
import { openPage, waitFor } from "./helpers/postgres-page";
import type { Page } from "./helpers/postgres-page";

declare global {
  interface Window {
    LivekitClient: typeof LiveKitClient;
    // Every time the room was left, and why.
    left: string[];
    room: LiveKitClient.Room;
  }
}

interface Someone {
  id: string;
  key: string;
  page: Page;
  tab: Tab;
}

const CLIENT = readFileSync(
  createRequire(import.meta.url).resolve("livekit-client"),
  "utf-8"
);

let livekit: LiveKit;
let voice: Voice;
let server: BuiltServer;
let browser: Browser;
let ana: Someone;
let bia: Someone;
// Each coming-in of a test, left at its end: one that fails leaves the next none
// of its calls.
let entered: { call: EnteredCall; one: Someone }[] = [];

async function person(id: string): Promise<Someone> {
  const key = `p_${randomBytes(32).toString("base64url")}`;
  await server.admin.query(
    "INSERT INTO person_keys (hash, person_id, created_at) VALUES ($1, $2, $3)",
    [hashSecret(key), id, Date.now()]
  );
  const context = await browser.newContext({
    permissions: ["camera", "microphone"],
    serviceWorkers: "block",
  });
  await context.addCookies([
    { httpOnly: true, name: "tucano", url: server.url, value: key },
  ]);
  // The app's own page reloads to reconnect when the server restarts, which would
  // take this test's LiveKit client with it: here it runs without its bridge.
  // It comes empty, because the page also loads again for one that is lost.
  await context.route(/\/tucano-web\.js/u, async (route) => {
    await route.fulfill({ body: "", contentType: "text/javascript" });
  });
  await watchLines(context);
  const tab = await context.newPage();
  await tab.goto(server.url);
  await tab.evaluate(CLIENT);
  const page = await openPage(server.url, { cookie: `tucano=${key}` });
  return { id, key, page, tab };
}

const enter = async (
  { tab }: Pick<Someone, "tab">,
  call: EnteredCall
): Promise<void> => {
  await tab.evaluate(async (path) => {
    const room = new window.LivekitClient.Room();
    window.room = room;
    // This coming-in's own: an earlier one may still be ending.
    const left: string[] = [];
    window.left = left;
    room.on("disconnected", (why) => {
      const { DisconnectReason } = window.LivekitClient;
      const reason = why === undefined ? "no reason" : DisconnectReason[why];
      left.push(`${new Date().toISOString()} ${reason}`);
    });
    room.on("trackSubscribed", (track) => {
      const player = track.attach();
      player.muted = true;
      document.body.append(player);
    });
    await room.connect(
      `${location.origin.replace("http", "ws")}/calls/${path}`,
      "nothing"
    );
    await room.localParticipant.setMicrophoneEnabled(true);
    await room.localParticipant.setCameraEnabled(true);
  }, `${call.id}/${call.entry}`);
};

const state = async ({ tab }: Pick<Someone, "tab">): Promise<string> =>
  await tab.evaluate(() => window.room.state);

// The bytes of audio and video that reach this person.
const received = async ({ tab }: Someone): Promise<Record<string, number>> =>
  await tab.evaluate(async () => {
    const bytes: Record<string, number> = { audio: 0, video: 0 };
    for (const other of window.room.remoteParticipants.values()) {
      for (const { track } of other.trackPublications.values()) {
        // oxlint-disable-next-line no-await-in-loop -- two tracks
        const stats = await track?.getRTCStatsReport();
        // oxlint-disable-next-line typescript/no-unsafe-assignment -- the browser's types leave these reports untyped
        const all: RTCInboundRtpStreamStats[] = [...(stats?.values() ?? [])];
        for (const one of all) {
          if (one.type === "inbound-rtp") {
            bytes[one.kind] = (bytes[one.kind] ?? 0) + (one.bytesReceived ?? 0);
          }
        }
      }
    }
    return bytes;
  });

// What LiveKit's client knows in this page: whether it is in, why it left, and
// whom it has with it.
const roomOf = async (tab: Tab): Promise<string> =>
  await tab.evaluate(() => {
    const { left, room } = window;
    return JSON.stringify({
      left,
      others: [...room.remoteParticipants.values()].map((other) => ({
        identity: other.identity,
        tracks: [...other.trackPublications.values()].map((one) => ({
          kind: one.kind,
          muted: one.isMuted,
          subscribed: one.isSubscribed,
        })),
      })),
      state: room.state,
      who: room.localParticipant.identity,
    });
  });

// A failure of media with what each side knows: a run that fails in CI is the
// only one there is to look at.
const explained = async (
  what: () => Promise<unknown>,
  tabs?: Record<string, Tab>
): Promise<void> => {
  try {
    await what();
  } catch (error) {
    const pages = await Promise.all(
      Object.entries(tabs ?? { Ana: ana.tab, Bia: bia.tab }).map(
        async ([name, tab]) => {
          const [room, lines] = await Promise.all([
            saidBy(roomOf(tab)),
            linesOf(tab),
          ]);
          return `${name}: ${room}\n ${lines}`;
        }
      )
    );
    throw new Error(
      [
        String(error),
        ...pages,
        `This server: ${server.log()}`,
        `LiveKit: ${livekit.log}`,
      ].join("\n"),
      { cause: error }
    );
  }
};

const hears = async (
  one: Someone,
  tabs?: Record<string, Tab>
): Promise<void> => {
  let before: Record<string, number> = {};
  let now = before;
  await explained(async () => {
    before = await received(one);
    try {
      await waitFor("audio and video", async () => {
        now = await received(one);
        return (
          (now.audio ?? 0) > (before.audio ?? 0) + 1000 &&
          (now.video ?? 0) > (before.video ?? 0) + 1000
        );
      });
    } catch (error) {
      throw new Error(
        `${one.id} got ${JSON.stringify(before)}, then ${JSON.stringify(now)}`,
        { cause: error }
      );
    }
  }, tabs);
};

const channel = async (name: string): Promise<string> =>
  await ana.page.call<string>("createChannel", {
    name,
    people: [ana.id, bia.id],
  });

const start = async (
  one: Someone,
  conversationId: string
): Promise<EnteredCall> => {
  const call = await one.page.call<EnteredCall>("startCall", {
    conversationId,
  });
  entered.push({ call, one });
  return call;
};

const join = async (one: Someone, callId: string): Promise<EnteredCall> => {
  const call = await one.page.call<EnteredCall>("joinCall", { callId });
  entered.push({ call, one });
  return call;
};

const leave = async (
  { page }: Someone,
  { entry, id }: EnteredCall
): Promise<unknown> => await page.call("leaveCall", { callId: id, entry });

// A call with both in it: `call` as Ana came in, `hers` as Bia did.
const both = async (
  name: string
): Promise<{ call: EnteredCall; hers: EnteredCall; id: string }> => {
  const id = await channel(name);
  const call = await start(ana, id);
  const hers = await join(bia, call.id);
  await explained(
    async () => await Promise.all([enter(ana, call), enter(bia, hers)])
  );
  await Promise.all([hears(ana), hears(bia)]);
  await expect(livekit.people(call.id)).resolves.toStrictEqual(
    [`u:${ana.id}`, `u:${bia.id}`].toSorted()
  );
  return { call, hers, id };
};

const handshake = async (
  at: string,
  headers: Record<string, string>
): Promise<string> => {
  const asked = request(at, {
    headers: {
      connection: "Upgrade",
      "sec-websocket-key": "AAAAAAAAAAAAAAAAAAAAAA==",
      "sec-websocket-version": "13",
      upgrade: "websocket",
      ...headers,
    },
  });
  let said = "";
  asked.on("response", (res) => {
    said = String(res.statusCode);
    res.resume();
  });
  asked.on("upgrade", (res, socket) => {
    said = String(res.statusCode);
    socket.destroy();
  });
  asked.on("error", (error) => {
    said ||= error.message;
  });
  asked.end();
  await waitFor("an answer", () => said !== "");
  return said;
};

const settings = () => ({
  TUCANO_LIVEKIT_URL: livekit.url,
  TUCANO_VOICE_TOKEN: voice.token,
  TUCANO_VOICE_URL: voice.url,
});

const refused = async (p: Promise<unknown>): Promise<boolean> => {
  try {
    await p;
    return false;
  } catch {
    return true;
  }
};

// In CI what is missing fails, instead of passing as skipped.
const ready =
  builtServerReady &&
  (process.env.GITHUB_ACTIONS === "true" ||
    (liveKitReady && existsSync(chromium.executablePath())));

describe.skipIf(!ready)("a call with real media", () => {
  beforeAll(async () => {
    livekit = await LiveKit.start();
    voice = await voiceOn(livekit);
    await voice.start();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start(settings());
    await withoutFirstSetup(server.admin);
    await server.admin.query(
      "INSERT INTO people (id, name, role, created_at) VALUES ('person-bia', 'Bia', 'member', 1)"
    );
  }, 400_000);

  // A browser for each test. In CI, Chromium's fake camera has stopped giving any
  // frame to every page from its second opening on, for as long as it ran.
  beforeEach(async () => {
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    browser = await chromium.launch({ args: FAKE_DEVICES });
    ana = await person(rows[0]?.id ?? "");
    bia = await person("person-bia");
  }, 60_000);

  afterEach(async () => {
    const left = entered;
    entered = [];
    await Promise.allSettled(
      left.map(async ({ call, one }) => await leave(one, call))
    );
    ana?.page.close();
    bia?.page.close();
    await browser?.close();
  }, 60_000);

  afterAll(async () => {
    await server?.clean();
    await voice?.stop();
    await livekit?.stop();
  }, 120_000);

  it("stops the media of whoever loses access at once, and never lets them back in", async () => {
    const { call, hers, id } = await both("corte");
    // A credential of LiveKit's for her, good for hours: as one it renewed.
    const old = livekit.token(
      { room: call.id, roomJoin: true },
      { sub: `u:${bia.id}` },
      3600
    );
    const at = `${server.url}/calls/${hers.id}/${hers.entry}/rtc/v1?access_token=${old}`;
    const asBia = { cookie: `tucano=${bia.key}`, origin: server.url };

    const began = Date.now();
    await ana.page.call("setChannelPeople", { id, people: [ana.id] });
    await waitFor("her to be out", async () => {
      const people = await livekit.people(call.id);
      return people?.length === 1;
    });
    const out = Date.now() - began;
    await waitFor("her page to stop", async () => {
      const now = await state(bia);
      return now === "disconnected";
    });
    expect(out).toBeLessThan(3000);
    const last = await received(bia);
    await wait(2000);
    await expect(received(bia)).resolves.toStrictEqual(last);

    await expect(handshake(at, asBia)).resolves.toBe("403");
    await expect(handshake(at, { origin: server.url })).resolves.toBe("403");
    await expect(refused(enter(bia, hers))).resolves.toBeTruthy();
    await expect(livekit.people(call.id)).resolves.toStrictEqual([
      `u:${ana.id}`,
    ]);
    // The others never left, and the call goes on.
    await expect(state(ana)).resolves.toBe("connected");
    const { calls } = await ana.page.call<Snapshot>("snapshot");
    expect(calls?.map((one) => one.id)).toStrictEqual([call.id]);
    await leave(ana, call);
    await waitFor("the room to go", async () => {
      const people = await livekit.people(call.id);
      return people === undefined;
    });
  }, 120_000);

  it("puts out someone LiveKit has and the call doesn't, however they came in", async () => {
    const { call, hers } = await both("intrusa");
    // Straight to LiveKit, as nobody outside can: its port is private.
    const token = livekit.token(
      { room: call.id, roomJoin: true },
      { sub: "u:person-nobody" },
      3600
    );
    const page = await browser.newPage();
    await page.goto(livekit.url);
    await page.evaluate(CLIENT);
    await page.evaluate(
      async ([url = "", key = ""]) => {
        const room = new window.LivekitClient.Room();
        window.room = room;
        let inside = false;
        room.on("signalConnected", () => {
          inside = true;
        });
        try {
          await room.connect(url, key);
        } catch (error) {
          // LiveKit let them in, and they were put out before their media was up.
          if (!inside || !String(error).includes("cancelled")) {
            throw error;
          }
        }
      },
      [livekit.url.replace("http", "ws"), token]
    );
    await waitFor("them to be out", async () => {
      const now = await state({ tab: page });
      return now === "disconnected";
    });
    await waitFor("the room to have only the two", async () => {
      const people = await livekit.people(call.id);
      return people?.length === 2;
    });
    await expect(livekit.people(call.id)).resolves.toStrictEqual(
      [`u:${ana.id}`, `u:${bia.id}`].toSorted()
    );
    await page.close();
    await Promise.all([hears(ana), hears(bia)]);
    await leave(ana, call);
    await leave(bia, hers);
  }, 120_000);

  it("moves someone to another tab, and the first one doesn't fight for it", async () => {
    const { call, hers } = await both("abas");
    const tab = await ana.tab.context().newPage();
    await tab.goto(server.url);
    await tab.evaluate(CLIENT);
    const second = await join(ana, call.id);
    await enter({ tab }, second);
    await waitFor("the first tab to stop", async () => {
      const now = await state(ana);
      return now === "disconnected";
    });
    await wait(5000);
    await expect(state(ana)).resolves.toBe("disconnected");
    await expect(state({ tab })).resolves.toBe("connected");
    await expect(livekit.people(call.id)).resolves.toHaveLength(2);
    await hears(bia, {
      "Ana's first tab": ana.tab,
      "Ana's second tab": tab,
      Bia: bia.tab,
    });
    // What the first tab still knows takes nobody out.
    await leave(ana, call);
    await expect(state({ tab })).resolves.toBe("connected");
    await leave(ana, second);
    await leave(bia, hers);
    await tab.close();
  }, 120_000);

  it("goes on after this server restarts, without whoever lost access meanwhile", async () => {
    const { call, id } = await both("reinício");
    await server.stop();
    await server.start(settings());
    ana.page = await openPage(server.url, { cookie: `tucano=${ana.key}` });
    bia.page = await openPage(server.url, { cookie: `tucano=${bia.key}` });
    await waitFor("both to be back", async () => {
      const [one, other] = await Promise.all([state(ana), state(bia)]);
      return one === "connected" && other === "connected";
    });
    await Promise.all([hears(ana), hears(bia)]);

    await server.stop();
    await server.admin.query(
      "DELETE FROM conversation_people WHERE conversation_id = $1 AND person_id = $2",
      [id, bia.id]
    );
    await server.start(settings());
    ana.page = await openPage(server.url, { cookie: `tucano=${ana.key}` });
    bia.page = await openPage(server.url, { cookie: `tucano=${bia.key}` });
    await waitFor("her to be out", async () => {
      const people = await livekit.people(call.id);
      return people?.length === 1;
    });
    await waitFor(
      "her page to stop",
      async () => {
        const now = await state(bia);
        return now === "disconnected";
      },
      40_000
    );
    await waitFor("the other to be back", async () => {
      const now = await state(ana);
      return now === "connected";
    });
    await expect(livekit.people(call.id)).resolves.toStrictEqual([
      `u:${ana.id}`,
    ]);
    await leave(ana, call);
  }, 180_000);

  it("leaves no call behind when this server is started without the settings of calls", async () => {
    const { call, id } = await both("desligada");
    const again = async (
      set: Record<string, string>
    ): Promise<Snapshot["calls"]> => {
      await server.stop();
      await server.start(set);
      ana.page = await openPage(server.url, { cookie: `tucano=${ana.key}` });
      bia.page = await openPage(server.url, { cookie: `tucano=${bia.key}` });
      const { calls } = await ana.page.call<Snapshot>("snapshot");
      return calls;
    };
    await expect(again({})).resolves.toBeUndefined();
    await expect(refused(start(ana, id))).resolves.toBeTruthy();
    // On again, it closes the room that was left.
    await expect(again(settings())).resolves.toBeUndefined();
    await waitFor("the room to go", async () => {
      const people = await livekit.people(call.id);
      return people === undefined;
    });
  }, 180_000);

  it("keeps the chat going without the voice service, and cuts whoever loses access when it is back", async () => {
    const { call, id } = await both("queda");
    await voice.stop();
    await ana.page.call("setChannelPeople", { id, people: [ana.id] });
    // Her line falls all the same, and LiveKit's client stops by itself.
    await waitFor("her page to stop", async () => {
      const now = await state(bia);
      return now === "disconnected";
    });
    await waitFor("the end for everyone", async () => {
      const { calls } = await ana.page.call<Snapshot>("snapshot");
      return calls?.some((one) => one.id === call.id) !== true;
    });
    await ana.page.call("sendMessage", {
      conversationId: id,
      text: "A conversa continua",
    });
    await expect(
      refused(ana.page.call("startCall", { conversationId: id }))
    ).resolves.toBeTruthy();
    await voice.start();
    await waitFor("the room to go", async () => {
      const people = await livekit.people(call.id);
      return people === undefined;
    });
    await waitFor("another call", async () => {
      try {
        await start(ana, id);
        return true;
      } catch {
        return false;
      }
    });
    expect(server.log()).not.toContain(voice.token);
    expect(server.log()).not.toContain("access_token");
  }, 120_000);
});
