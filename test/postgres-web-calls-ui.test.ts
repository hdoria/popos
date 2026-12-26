// Calls as people use them, on the built server in Chromium with its fake camera
// and microphone, over a real LiveKit (docs/postgres-calls.md): calling someone,
// who answers or doesn't; a channel's call and its card; losing the channel in
// the middle; the page coming back by itself after a restart; a second tab; and
// the chat when the media goes. Needs `npm run build`, Chromium, Docker and
// LiveKit: runs only with POSTGRES_PROOF=1. CALLS_SHOTS: a folder for
// screenshots, if wanted.
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as wait } from "node:timers/promises";

import type { Room } from "livekit-client";
import { chromium } from "playwright";
import type { Browser, Locator, Page as Tab } from "playwright";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { hashSecret } from "../src/core/people-rules";
import type { EnteredCall } from "../src/shared/calls";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { FAKE_DEVICES, linesOf, watchLines } from "./helpers/call-media";
import { skipFirstSetup, withoutFirstSetup } from "./helpers/first-setup";
import { LiveKit, liveKitReady, voiceOn } from "./helpers/livekit";
import type { Voice } from "./helpers/livekit";
import { openPage, waitFor } from "./helpers/postgres-page";

declare global {
  interface Window {
    LivekitClient: typeof import("livekit-client");
    agent: Room;
    // How long a device takes to open, and each track one ever gave.
    devicesMs: number;
    // Gives back the devices a test took away.
    plug: () => void;
    // Each screen it ever gave, among the tracks too.
    screens: MediaStreamTrack[];
    // Each element that was told to play.
    sounds: HTMLMediaElement[];
    tracks: MediaStreamTrack[];
  }
}

interface Someone {
  errors: string[];
  id: string;
  key: string;
  tab: Tab;
}

const SHOTS = process.env.CALLS_SHOTS;

let livekit: LiveKit;
let voice: Voice;
let server: BuiltServer;
let browser: Browser;
let ana: Someone;
let bia: Someone;
let pair = "";

const shot = async ({ tab }: Someone, name: string): Promise<void> => {
  if (SHOTS !== undefined) {
    // What is arriving on screen has arrived.
    await wait(500);
    await tab.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  }
};

// What the voice service shows to be answered at /voice-bridge.
const BRIDGE = randomBytes(24).toString("hex");

const settings = () => ({
  TUCANO_LIVEKIT_URL: livekit.url,
  TUCANO_VOICE_BRIDGE_TOKEN: BRIDGE,
  TUCANO_VOICE_TOKEN: voice.token,
  TUCANO_VOICE_URL: voice.url,
});

const at = (id: string): string => `${server.url}/#/c/${id}`;

async function person(id: string, width: number): Promise<Someone> {
  const key = `p_${randomBytes(32).toString("base64url")}`;
  await server.admin.query(
    "INSERT INTO person_keys (hash, person_id, created_at) VALUES ($1, $2, $3)",
    [hashSecret(key), id, Date.now()]
  );
  const context = await browser.newContext({
    locale: "pt-BR",
    permissions: ["camera", "microphone"],
    serviceWorkers: "block",
    viewport: { height: 800, width },
  });
  await context.addCookies([
    { httpOnly: true, name: "tucano", url: server.url, value: key },
  ]);
  await watchLines(context);
  await context.addInitScript(() => {
    window.screens = [];
    window.sounds = [];
    const { prototype } = HTMLMediaElement;
    // oxlint-disable-next-line typescript/unbound-method -- called on its own element
    prototype.play = new Proxy(prototype.play, {
      apply: async (play, element: HTMLMediaElement) => {
        window.sounds.push(element);
        await Reflect.apply(play, element, []);
      },
    });
    window.tracks = [];
    window.devicesMs = 0;
    const ask = navigator.mediaDevices.getUserMedia.bind(
      navigator.mediaDevices
    );
    navigator.mediaDevices.getUserMedia = async (what) => {
      await new Promise((resolve) => {
        setTimeout(resolve, window.devicesMs);
      });
      const stream = await ask(what);
      window.tracks.push(...stream.getTracks());
      return stream;
    };
    const show = navigator.mediaDevices.getDisplayMedia.bind(
      navigator.mediaDevices
    );
    navigator.mediaDevices.getDisplayMedia = async (what) => {
      const stream = await show(what);
      window.screens.push(...stream.getTracks());
      window.tracks.push(...stream.getTracks());
      return stream;
    };
  });
  const tab = await context.newPage();
  const errors: string[] = [];
  tab.on("pageerror", (error) => errors.push(error.message));
  await tab.goto(server.url);
  return { errors, id, key, tab };
}

// Asks the server as this person, as a page of theirs would.
const ask = async <T>(
  { key }: Someone,
  method: string,
  params: unknown
): Promise<T> => {
  const page = await openPage(server.url, { cookie: `tucano=${key}` });
  try {
    return await page.call<T>(method, params);
  } finally {
    page.close();
  }
};

const channel = async (name: string): Promise<string> =>
  await ask<string>(ana, "createChannel", { name, people: [ana.id, bia.id] });

// Bytes of sound that have reached this page, over every line it had.
const heard = async ({ tab }: Someone): Promise<number> =>
  await tab.evaluate(async () => {
    const reports = await Promise.all(
      window.lines.map(async (line) => await line.getStats())
    );
    const all = reports.flatMap(
      // oxlint-disable-next-line typescript/no-unsafe-return -- the browser's types leave these reports untyped
      (r): RTCInboundRtpStreamStats[] => [...r.values()]
    );
    return all
      .filter((one) => one.type === "inbound-rtp" && one.kind === "audio")
      .reduce((sum, one) => sum + (one.bytesReceived ?? 0), 0);
  });

const hears = async (one: Someone): Promise<void> => {
  const before = await heard(one);
  await waitFor("sound", async () => {
    const now = await heard(one);
    return now > before + 1000;
  });
};

// How far the sounds this page plays out loud have gone, in seconds.
const played = async ({ tab }: Someone): Promise<number> =>
  await tab.evaluate(() =>
    [...new Set(window.sounds)]
      .filter(
        (one) =>
          one instanceof HTMLAudioElement &&
          !one.paused &&
          !one.muted &&
          one.volume > 0
      )
      .reduce((sum, one) => sum + one.currentTime, 0)
  );

const plays = async (one: Someone): Promise<void> => {
  const before = await played(one);
  await waitFor("sound out loud", async () => {
    const now = await played(one);
    return now > before + 0.5;
  });
};

// The devices this page has open: none, once it is out of every call.
const devicesOn = async ({ tab }: Someone): Promise<string[]> =>
  await tab.evaluate(() =>
    window.tracks
      .filter((track) => track.readyState === "live")
      .map((track) => track.kind)
  );

// What the page's microphone sends, with nobody told: it stays on for everyone.
const sends = async (
  { tab }: Someone,
  what: "microphone" | "nothing" | "silence"
): Promise<void> => {
  await tab.evaluate(async (kind) => {
    const microphone = window.tracks.findLast(
      (track) => track.kind === "audio" && track.readyState === "live"
    );
    // Samples of nothing, as a microphone in a quiet room gives: with no source at
    // all there would be none, and nothing would be sent.
    const context = new AudioContext();
    const silence = context.createMediaStreamDestination();
    const quiet = new ConstantSourceNode(context, { offset: 0 });
    quiet.connect(silence);
    quiet.start();
    const [silent] = silence.stream.getAudioTracks();
    const tracks = { microphone, nothing: null, silence: silent };
    const senders = window.lines
      .filter((line) => line.connectionState === "connected")
      .flatMap((line) => line.getTransceivers())
      .filter(
        ({ currentDirection, receiver }) =>
          currentDirection === "sendonly" && receiver.track.kind === "audio"
      );
    if (senders.length !== 1) {
      throw new Error(`${senders.length} microphones on their way`);
    }
    await senders[0]?.sender.replaceTrack(tracks[kind] ?? null);
  }, what);
};

const button = (one: Someone, name: string): Locator =>
  one.tab.getByRole("button", { exact: true, name });

const stage = ({ tab }: Someone): Locator =>
  tab.getByRole("region", { name: /^(?:A reunião em que|Chamada com )/u });

const seat = (one: Someone, name: string): Locator =>
  stage(one).getByRole("listitem").filter({ hasText: name });

const blamed = async (one: Someone, name: string): Promise<number> =>
  await seat(one, name).getByText("Sem som").count();

const widthOf = async (of: Locator): Promise<number> =>
  await of.evaluate((one) => one.getBoundingClientRect().width);

// The preview's own button, after the one that opened it.
const go = async (one: Someone, name: string): Promise<void> => {
  await one.tab
    .getByRole("dialog")
    .getByRole("button", { exact: true, name })
    .click();
  await stage(one).waitFor();
};

// How much of it a finger would reach, with nothing else over it.
const uncovered = async (part: Locator): Promise<number> =>
  await part.evaluate((element) => {
    const { height, left, top, width } = element.getBoundingClientRect();
    // Along its middle, both ways: a round one has nothing in its corners.
    const points = [0.1, 0.3, 0.5, 0.7, 0.9].flatMap((step) => [
      { x: step, y: 0.5 },
      { x: 0.5, y: step },
    ]);
    const reached = points.filter(({ x, y }) =>
      element.contains(
        document.elementFromPoint(left + width * x, top + height * y)
      )
    );
    return reached.length / points.length;
  });

// Once the page has settled: narrowed, its sidebar slides away over the menu.
const reachable = async (part: Locator, message: string): Promise<void> => {
  await expect.poll(async () => await uncovered(part), { message }).toBe(1);
};

const says = async (one: Someone, text: string): Promise<void> => {
  await one.tab.getByText(text, { exact: true }).first().waitFor();
};

// An address of a conversation the page hasn't heard of yet leads nowhere, and
// until the page gets there the buttons are the other conversation's.
const open = async (
  { tab }: Someone,
  id: string,
  name: string
): Promise<void> => {
  await tab
    .locator(".sidebar")
    .getByText(name, { exact: true })
    .first()
    .waitFor({ state: "attached" });
  await tab.goto(at(id));
  await tab
    .locator(".topbar__name")
    .filter({ hasText: name })
    .waitFor({ state: "attached" });
};

const write = async ({ tab }: Someone, text: string): Promise<void> => {
  const field = tab.locator(".composer__field textarea");
  await field.fill(text);
  await field.press("Enter");
};

// What a picture really shows, not only that there is a place for it.
const seen = async (one: Someone, name: string): Promise<void> => {
  await waitFor(`${name}'s picture`, async () => {
    const video = seat(one, name).locator("video");
    return (
      (await video.count()) === 1 &&
      (await video.evaluate((v: HTMLVideoElement) => v.videoWidth)) > 0
    );
  });
};

const screenOf = async (one: Someone, name: string): Promise<void> => {
  await waitFor(`${name}'s screen`, async () => {
    const video = stage(one)
      .locator("figure")
      .filter({ hasText: `${name} está compartilhando a tela` })
      .locator("video");
    return (
      (await video.count()) === 1 &&
      (await video.evaluate((v: HTMLVideoElement) => v.videoWidth)) > 0
    );
  });
};

const screensOn = async ({ tab }: Someone): Promise<number> =>
  await tab.evaluate(
    () => window.screens.filter((one) => one.readyState === "live").length
  );

const line = (speaker: string, startMs: number, text: string): object => ({
  endMs: startMs + 1000,
  lang: null,
  speaker,
  startMs,
  text,
});

// An agent in a call's room, as the voice service has it there: it says what it
// is doing in its attributes, and speaks by a microphone of its own.
const agentIn = async (
  room: string,
  agentId: string
): Promise<{
  does: (state: string) => Promise<void>;
  leave: () => Promise<void>;
}> => {
  const token = livekit.token(
    {
      canPublish: true,
      canSubscribe: false,
      canUpdateOwnMetadata: true,
      room,
      roomJoin: true,
    },
    { attributes: { state: "listening" }, name: "Lia", sub: `a:${agentId}` }
  );
  const tab = await browser.newPage();
  await tab.goto(`${server.url}/health`);
  await tab.addScriptTag({
    path: "node_modules/livekit-client/dist/livekit-client.umd.js",
  });
  await tab.evaluate(
    async ([url, credential]) => {
      const { Room } = window.LivekitClient;
      window.agent = new Room();
      await window.agent.connect(url, credential);
      await window.agent.localParticipant.setMicrophoneEnabled(true);
    },
    [livekit.env.LIVEKIT_URL ?? "", token] as const
  );
  return {
    does: async (state) => {
      await tab.evaluate(async (now) => {
        await window.agent.localParticipant.setAttributes({ state: now });
      }, state);
    },
    leave: async () => {
      await tab.close();
    },
  };
};

const shownOf = async (all: Locator): Promise<boolean[]> => {
  const each = await all.all();
  return await Promise.all(each.map(async (one) => await one.isVisible()));
};

const ready =
  builtServerReady &&
  (process.env.GITHUB_ACTIONS === "true" ||
    (liveKitReady && existsSync(chromium.executablePath())));

describe.skipIf(!ready)("calls on the page", () => {
  beforeAll(async () => {
    livekit = await LiveKit.start();
    voice = await voiceOn(livekit);
    await voice.start();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start(settings());
    await withoutFirstSetup(server.admin);
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    await server.admin.query(
      "INSERT INTO people (id, name, role, created_at) VALUES ('person-bia', 'Bia', 'member', 1)"
    );
    browser = await chromium.launch({
      args: FAKE_DEVICES,
    });
    ana = await person(rows[0]?.id ?? "", 1280);
    bia = await person("person-bia", 390);
    pair = await ask<string>(ana, "openPair", { personId: bia.id });
  }, 400_000);

  // Which side stopped, and what each page showed.
  afterEach(async ({ task }) => {
    if (task.result?.state === "fail") {
      const pages = [ana, bia].flatMap((one) => one.tab.context().pages());
      const said = await Promise.all(
        pages.map(async (tab, i) => {
          await tab.screenshot({
            path: path.join(SHOTS ?? tmpdir(), `failed-${i}.png`),
          });
          return await linesOf(tab);
        })
      );
      process.stderr.write(`${[...said, livekit.log].join("\n\n")}\n`);
    }
  });

  afterAll(async () => {
    await browser?.close();
    await server?.clean();
    await voice?.stop();
    await livekit?.stop();
  }, 120_000);

  it("calls someone wherever they are, and both hear and see each other", async () => {
    const elsewhere = await channel("recados");
    await open(bia, elsewhere, "recados");
    await open(ana, pair, "Bia");
    await button(ana, "Ligar").click();
    const preview = ana.tab.getByRole("dialog");
    await says(ana, "Sua câmera está desligada");
    await preview.getByRole("button", { name: "Ligar a câmera" }).click();
    await waitFor("her own picture", async () => {
      const width = await preview
        .locator("video")
        .evaluate((v: HTMLVideoElement) => v.videoWidth);
      return width > 0;
    });
    await shot(ana, "1-preview");
    await go(ana, "Ligar");
    await seat(ana, "Chamando Bia…").waitFor();

    const ring = bia.tab.getByRole("alertdialog");
    await ring.getByText("Ana Prado está ligando para você").waitFor();
    await shot(bia, "2-ringing");
    await ring.getByRole("button", { name: "Atender" }).click();
    await stage(bia).waitFor();
    await ring.waitFor({ state: "detached" });
    // Whoever answers is heard, and seen only when they choose to be.
    await Promise.all([hears(ana), hears(bia), seen(bia, "Ana Prado")]);
    await expect(seat(ana, "Bia").locator("video").count()).resolves.toBe(0);
    await button(bia, "Ligar a câmera").click();
    await seen(ana, "Bia");
    await shot(ana, "3-in-the-call");
    await shot(bia, "4-in-the-call-phone");
    // Off, it is let go; on again, it is seen again.
    await button(bia, "Desligar a câmera").click();
    await seat(ana, "Bia").locator("video").waitFor({ state: "detached" });
    await expect(devicesOn(bia)).resolves.toStrictEqual(["audio"]);
    await button(bia, "Ligar a câmera").click();
    await seen(ana, "Bia");
    await expect(devicesOn(bia)).resolves.toHaveLength(2);

    await button(ana, "Desligar o microfone").click();
    await seat(bia, "Ana Prado").getByText("Microfone desligado:").waitFor();
    // Another page of the app, and the call goes on.
    await write(bia, "Estou ouvindo bem");
    await says(bia, "Estou ouvindo bem");
    await open(ana, elsewhere, "recados");
    await says(ana, "Estou ouvindo bem");
    await stage(ana).waitFor();
    await seen(ana, "Bia");

    await button(bia, "Sair da reunião").click();
    await says(ana, "A chamada acabou.");
    await stage(ana).waitFor({ state: "detached" });
    await expect(stage(bia).count()).resolves.toBe(0);
    await expect(devicesOn(ana)).resolves.toStrictEqual([]);
    await expect(devicesOn(bia)).resolves.toStrictEqual([]);
  }, 120_000);

  it("tells who isn't heard, and why, from who says nothing", async () => {
    const id = await channel("silencio");
    await Promise.all([open(ana, id, "silencio"), open(bia, id, "silencio")]);
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    await seat(ana, "Você").waitFor();
    // In the call, and never in its media.
    await ask(bia, "startCall", { conversationId: id });
    await seat(ana, "Bia").getByText("Conectando…").waitFor();
    await seat(ana, "Bia").getByText("Sem conexão").waitFor();
    await shot(ana, "9-not-connected");
    await button(bia, "Entrar por aqui").click();
    await go(bia, "Entrar");
    await hears(ana);
    await expect(seat(ana, "Bia").textContent()).resolves.toMatch(/Bia$/u);

    // Her microphone hears nothing at all, and is on.
    await sends(bia, "silence");
    await wait(12_000);
    await expect(seat(ana, "Bia").textContent()).resolves.toMatch(/Bia$/u);
    // It is on, and nothing of it leaves.
    await sends(bia, "nothing");
    await seat(ana, "Bia").getByText("Sem som").waitFor();
    await shot(ana, "10-no-sound");
    await expect(
      seat(bia, "Ana Prado").getByText("Sem som").count()
    ).resolves.toBe(0);
    await sends(bia, "microphone");
    await seat(ana, "Bia").getByText("Sem som").waitFor({ state: "detached" });
    await Promise.all(
      [ana, bia].map(async (one) => {
        await button(one, "Sair da reunião").click();
      })
    );
  }, 90_000);

  it("blames nobody for what this page's own line does", async () => {
    const id = await channel("congelada");
    await Promise.all([open(ana, id, "congelada"), open(bia, id, "congelada")]);
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    await button(bia, "Entrar").click();
    await go(bia, "Entrar");
    await Promise.all([hears(ana), hears(bia)]);
    livekit.freeze(true);
    const since = Date.now();
    try {
      await waitFor(
        "LiveKit's client to notice",
        async () => {
          const [ofBia, ofAna, noticed] = await Promise.all([
            blamed(ana, "Bia"),
            blamed(bia, "Ana Prado"),
            stage(ana).getByText("Reconectando…").count(),
          ]);
          expect([ofBia, ofAna]).toStrictEqual([0, 0]);
          return noticed === 1;
        },
        60_000
      );
      // Long enough for whoever is blamed after six seconds.
      expect(Date.now() - since).toBeGreaterThan(8000);
    } finally {
      livekit.freeze(false);
    }
    await stage(ana).getByText("Reconectando…").waitFor({ state: "detached" });
    await Promise.all([hears(ana), hears(bia)]);
    await Promise.all(
      [ana, bia].map(async (one) => {
        await button(one, "Sair da reunião").click();
      })
    );
  }, 150_000);

  it("tells of a microphone that never sent a thing", async () => {
    const id = await channel("muda");
    await Promise.all([open(ana, id, "muda"), open(bia, id, "muda")]);
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    // Nothing of hers either: LiveKit has nothing to report on.
    await button(ana, "Desligar o microfone").click();
    await bia.tab.evaluate(() => {
      const { mediaDevices } = navigator;
      const real = mediaDevices.getUserMedia.bind(mediaDevices);
      const { stream } = new AudioContext().createMediaStreamDestination();
      mediaDevices.getUserMedia = async () => await Promise.resolve(stream);
      window.plug = () => {
        mediaDevices.getUserMedia = real;
      };
    });
    await button(bia, "Entrar").click();
    await go(bia, "Entrar");
    await button(bia, "Desligar o microfone").waitFor();
    await seat(ana, "Bia").getByText("Sem som").waitFor();
    // Muted isn't without sound.
    await expect(blamed(bia, "Ana Prado")).resolves.toBe(0);
    await bia.tab.evaluate(() => {
      window.plug();
    });
    await Promise.all(
      [ana, bia].map(async (one) => {
        await button(one, "Sair da reunião").click();
      })
    );
  }, 60_000);

  it("fits the names on the narrowest phone", async () => {
    const id = await channel("planejamento");
    await open(bia, id, "planejamento");
    const before = bia.tab.viewportSize();
    await bia.tab.setViewportSize({ height: 640, width: 320 });
    // Beside the call's button, enough of the channel's name to tell it by.
    await button(bia, "Reunião").waitFor();
    const name = bia.tab.locator(".topbar__name h1");
    await expect(widthOf(name)).resolves.toBeGreaterThan(70);
    const topic = "O que falta decidir até o fim do trimestre";
    await ask(ana, "setTopic", { id, topic });
    await bia.tab.getByText(topic).waitFor({ state: "attached" });
    await shot(bia, "13-channel-narrow");
    await expect(widthOf(name)).resolves.toBeGreaterThan(70);
    // Where there is no such button, as on a server without calls, the header is
    // what it always was.
    const beside = bia.tab.locator(
      ".topbar__title > :is(.topbar__topic, button.tag)"
    );
    const start = button(bia, "Reunião");
    await expect(beside.count()).resolves.toBe(2);
    await expect(shownOf(beside)).resolves.toStrictEqual([false, false]);
    await start.evaluate((one) => {
      one.classList.remove("topbar__call");
    });
    await expect(shownOf(beside)).resolves.toStrictEqual([true, true]);
    await start.evaluate((one) => {
      one.classList.add("topbar__call");
    });
    // In the call, and never in its media.
    const { entry, id: callId } = await ask<EnteredCall>(ana, "startCall", {
      conversationId: id,
    });
    await button(bia, "Entrar").click();
    await go(bia, "Entrar");
    const waited = seat(bia, "Ana Prado");
    await waited.getByText("Sem conexão").waitFor();
    await shot(bia, "14-seats-narrow");
    // The menu's button is over the call now, and leaves its header the room for
    // the whole name.
    await expect(
      name.evaluate((h1) => h1.scrollWidth - h1.clientWidth)
    ).resolves.toBeLessThanOrEqual(0);
    await expect(
      bia.tab.locator(".conversation .topbar").evaluate((bar) => {
        const actions = bar.querySelector(".topbar__actions");
        const edge = actions?.getBoundingClientRect().left ?? 0;
        return [...bar.querySelectorAll(".topbar__title > *")].every(
          (one) => one.getBoundingClientRect().right <= edge
        );
      })
    ).resolves.toBeTruthy();
    // The whole name, over what is wrong.
    await expect(
      waited
        .locator(".call-seat__words")
        .evaluate((one) => one.scrollWidth - one.clientWidth)
    ).resolves.toBe(0);
    await bia.tab.setViewportSize(before ?? { height: 800, width: 390 });
    await button(bia, "Sair da reunião").click();
    await ask(ana, "leaveCall", { callId, entry });
  }, 60_000);

  it("says why a microphone went off by itself, and turns it on again when asked", async () => {
    const id = await channel("desligado");
    await Promise.all([open(ana, id, "desligado"), open(bia, id, "desligado")]);
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    await button(bia, "Entrar").click();
    await go(bia, "Entrar");
    await hears(ana);
    // Unplugged, with no other to use in its place.
    await bia.tab.evaluate(() => {
      const { mediaDevices } = navigator;
      const all = mediaDevices.enumerateDevices.bind(mediaDevices);
      const real = mediaDevices.getUserMedia.bind(mediaDevices);
      mediaDevices.enumerateDevices = async () => await Promise.resolve([]);
      mediaDevices.getUserMedia = async () =>
        await Promise.reject(new DOMException("", "NotFoundError"));
      window.plug = () => {
        mediaDevices.enumerateDevices = all;
        mediaDevices.getUserMedia = real;
      };
      const microphone = window.tracks.findLast(
        (track) => track.kind === "audio" && track.readyState === "live"
      );
      microphone?.stop();
      microphone?.dispatchEvent(new Event("ended"));
    });
    await says(bia, "Nenhum microfone foi encontrado neste aparelho.");
    await button(bia, "Ligar o microfone").waitFor();
    await seat(ana, "Bia").getByText("Microfone desligado:").waitFor();
    await shot(bia, "16-unplugged");
    await bia.tab.evaluate(() => {
      window.plug();
    });
    await button(bia, "Ligar o microfone").click();
    await hears(ana);
    await expect(
      bia.tab.getByText("Nenhum microfone foi encontrado").count()
    ).resolves.toBe(0);
    await Promise.all(
      [ana, bia].map(async (one) => {
        await button(one, "Sair da reunião").click();
      })
    );
  }, 90_000);

  it("keeps the keyboard's place as a call comes and goes", async () => {
    const id = await channel("teclado");
    await open(ana, id, "teclado");
    await button(ana, "Reunião").focus();
    await ana.tab.keyboard.press("Enter");
    await ana.tab
      .getByRole("dialog")
      .getByRole("button", { exact: true, name: "Iniciar" })
      .focus();
    await ana.tab.keyboard.press("Enter");
    // The call's own: the window before it has one with that name too.
    const mute = stage(ana).getByRole("button", {
      exact: true,
      name: "Desligar o microfone",
    });
    await mute.waitFor();
    const place = async (): Promise<string> =>
      await ana.tab.evaluate(() => {
        const one = document.activeElement;
        return one?.getAttribute("aria-label") ?? one?.className ?? "";
      });
    await waitFor(
      "the call to have the keyboard",
      async () => (await place()) === "A reunião em que você está"
    );
    await shot(ana, "15-keyboard");
    await ana.tab.keyboard.press("Tab");
    await expect(place()).resolves.toMatch(/call-stage__name/u);
    // Taken over from another page, and back.
    await ask(ana, "startCall", { conversationId: id });
    await button(ana, "Entrar por aqui").focus();
    await ana.tab.keyboard.press("Enter");
    await mute.waitFor();
    await expect(place()).resolves.toBe("A reunião em que você está");
    await button(ana, "Sair da reunião").focus();
    await ana.tab.keyboard.press("Enter");
    await stage(ana).waitFor({ state: "detached" });
    await expect(place()).resolves.toBe("main");
    await button(ana, "Reunião").waitFor();
    await ana.tab.keyboard.press("Tab");
    await expect(place()).resolves.not.toBe("main");
    await expect(
      ana.tab.locator("main").getAttribute("tabindex")
    ).resolves.toBeNull();
  }, 60_000);

  it("keeps the way back under the keyboard when the microphone opens only after", async () => {
    const id = await channel("demorado");
    await open(ana, id, "demorado");
    await ana.tab.evaluate(() => {
      window.devicesMs = 1000;
    });
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    await stage(ana).getByText("Só você está aqui.").waitFor();
    const before = await ana.tab.evaluate(() => window.tracks.length);
    await ask(ana, "startCall", { conversationId: id });
    await button(ana, "Entrar por aqui").focus();
    await waitFor("the microphone to open, and to be let go of", async () => {
      const now = await ana.tab.evaluate(() => window.tracks.length);
      const on = await devicesOn(ana);
      return now > before && on.length === 0;
    });
    // What the page does about it, it has done.
    await wait(500);
    await ana.tab.evaluate(() => {
      window.devicesMs = 0;
    });
    await expect(
      ana.tab.evaluate(() => document.activeElement?.textContent)
    ).resolves.toBe("Entrar por aqui");
    await ana.tab.keyboard.press("Enter");
    await stage(ana)
      .getByRole("button", { exact: true, name: "Desligar o microfone" })
      .waitFor();
    await button(ana, "Sair da reunião").click();
    await stage(ana).waitFor({ state: "detached" });
  }, 60_000);

  it("keeps the call at hand, and rings, while the first setup is open", async () => {
    await server.admin.query("DELETE FROM activity WHERE id = 'not-new'");
    try {
      await ana.tab.reload();
      await skipFirstSetup(ana.tab);
      const id = await channel("configurando");
      await open(ana, id, "configurando");
      await button(ana, "Reunião").click();
      await go(ana, "Iniciar");
      await button(ana, "Desligar o microfone").waitFor();
      await button(ana, "Continuar").click();
      await ana.tab.locator(".first-setup").waitFor();
      await shot(ana, "11-first-setup");
      await ana.tab.setViewportSize({ height: 640, width: 375 });
      await shot(ana, "12-first-setup-phone");
      const place = await ana.tab
        .locator(".first-setup__card")
        .evaluate((card) => {
          card.scrollIntoView();
          const over = document
            .querySelector(".call-stage")
            ?.getBoundingClientRect();
          return card.getBoundingClientRect().top - (over?.bottom ?? 0);
        });
      expect(place).toBeGreaterThanOrEqual(0);
      await button(ana, "Desligar o microfone").click();
      await button(ana, "Ligar o microfone").waitFor();
      await open(bia, pair, "Ana Prado");
      await button(bia, "Ligar").click();
      await go(bia, "Ligar");
      const ring = ana.tab.getByRole("alertdialog");
      await ring.getByText("Bia está ligando para você").waitFor();
      await ring.getByRole("button", { name: "Recusar" }).click();
      await says(bia, "Ana Prado recusou a chamada.");
      await button(ana, "Sair da reunião").click();
      await stage(ana).waitFor({ state: "detached" });
      await skipFirstSetup(ana.tab);
    } finally {
      await withoutFirstSetup(server.admin);
      await ana.tab.setViewportSize({ height: 800, width: 1280 });
    }
  }, 90_000);

  it("reaches everyone in a call that fills a small phone", async () => {
    const id = await channel("cheia");
    await open(bia, id, "cheia");
    await button(bia, "Reunião").click();
    await go(bia, "Iniciar");
    await seat(bia, "Você").waitFor();
    const before = bia.tab.viewportSize();
    await bia.tab.setViewportSize({ height: 553, width: 375 });
    await button(bia, "Ampliar a chamada").click();
    // As many seats as fifteen people have.
    const shown = await stage(bia)
      .getByRole("list")
      .evaluate((list) => {
        const more = Array.from({ length: 14 }, () => {
          const one = document.createElement("li");
          one.className = "call-seat";
          return one;
        });
        list.append(...more);
        list.scrollTop = list.scrollHeight;
        const last = list.lastElementChild?.getBoundingClientRect();
        for (const one of more) {
          one.remove();
        }
        return last?.bottom;
      });
    expect(shown).toBeLessThanOrEqual(553);
    await bia.tab.setViewportSize(before ?? { height: 800, width: 390 });
    await button(bia, "Sair da reunião").click();
    await stage(bia).waitFor({ state: "detached" });
  }, 60_000);

  it("covers nothing a person presses while the server doesn't answer", async () => {
    const id = await channel("espera");
    // A page of its own: one that fails halfway leaves hers as it was.
    const phone = {
      ...bia,
      errors: [] as string[],
      tab: await bia.tab.context().newPage(),
    };
    phone.tab.on("pageerror", (error) => phone.errors.push(error.message));
    const waiting = phone.tab.getByText("Esperando o servidor responder.");
    const drops = async (): Promise<void> => {
      await phone.tab.route("**/", async (route) => {
        await (route.request().method() === "HEAD"
          ? route.abort("internetdisconnected")
          : route.fallback());
      });
      await phone.tab.evaluate(() => {
        window.tucano.reload?.();
      });
      await waiting.waitFor();
    };
    const comesBack = async (): Promise<void> => {
      const reopened = phone.tab.waitForEvent("load");
      await phone.tab.unroute("**/");
      await reopened;
    };
    const parts = {
      camera: button(phone, "Ligar a câmera"),
      field: phone.tab.locator(".composer__field textarea"),
      leave: button(phone, "Sair da reunião"),
      menu: button(phone, "Abrir o menu"),
      microphone: button(phone, "Desligar o microfone"),
      widen: button(phone, "Ampliar a chamada"),
    };
    const measure = async (
      width: number,
      names: (keyof typeof parts)[]
    ): Promise<void> => {
      await phone.tab.setViewportSize({ height: 667, width });
      await Promise.all(
        names.map(async (name) => {
          await reachable(parts[name], `${name} at ${width}`);
        })
      );
      await shot(phone, `13-no-answer-${names.length}-${width}`);
    };

    try {
      await phone.tab.goto(server.url);
      await open(phone, id, "espera");
      await drops();
      await measure(320, ["menu", "field"]);
      await measure(375, ["menu", "field"]);
      await measure(1280, ["field"]);
      await comesBack();

      await open(phone, id, "espera");
      await button(phone, "Reunião").click();
      await go(phone, "Iniciar");
      await seat(phone, "Você").waitFor();
      await drops();
      const controls = ["microphone", "camera", "leave", "field"] as const;
      await measure(320, ["menu", "widen", ...controls]);
      await measure(375, ["menu", "widen", ...controls]);
      await measure(768, [...controls]);
      await measure(1280, [...controls]);
      // It is still said with the call alone on the page.
      await parts.widen.click();
      await reachable(waiting, "what it waits for");
      await reachable(parts.leave, "leave, with the call alone");
      await comesBack();
      await seat(phone, "Você").waitFor();
      await parts.leave.click();
      await stage(phone).waitFor({ state: "detached" });

      await open(ana, pair, "Bia");
      await button(ana, "Ligar").click();
      await go(ana, "Ligar");
      const ring = phone.tab.getByRole("alertdialog");
      await ring.waitFor();
      await phone.tab.setViewportSize({ height: 667, width: 375 });
      await drops();
      await Promise.all(
        ["Atender", "Recusar"].map(async (name) => {
          await reachable(ring.getByRole("button", { name }), name);
        })
      );
      await shot(phone, "14-no-answer-ringing");
      expect(phone.errors).toStrictEqual([]);
    } finally {
      await phone.tab.close();
      if (await stage(ana).isVisible()) {
        await button(ana, "Sair da reunião").click();
        await stage(ana).waitFor({ state: "detached" });
      }
    }
  }, 120_000);

  it("turns off every device of whoever loses access, in a call and before one", async () => {
    await server.admin.query(
      "INSERT INTO people (id, name, role, created_at) VALUES ('person-caio', 'Caio', 'member', 1)"
    );
    const caio = await person("person-caio", 1280);
    const [first, second] = await Promise.all(
      ["primeira", "segunda"].map(
        async (name) =>
          await ask<string>(ana, "createChannel", {
            name,
            people: [ana.id, caio.id],
          })
      )
    );
    await open(caio, first ?? "", "primeira");
    await button(caio, "Reunião").click();
    await go(caio, "Iniciar");
    await seat(caio, "Você").waitFor();
    await open(caio, second ?? "", "segunda");
    await button(caio, "Reunião").click();
    await caio.tab
      .getByRole("dialog")
      .getByRole("button", { name: "Ligar a câmera" })
      .click();
    await waitFor(
      "the call's microphone and the preview's devices",
      async () => {
        const on = await devicesOn(caio);
        return on.length === 3;
      }
    );
    await ask(ana, "removePerson", { id: caio.id });
    await caio.tab.getByText("Este aparelho foi desconectado").waitFor();
    await expect(devicesOn(caio)).resolves.toStrictEqual([]);
    expect(caio.errors).toStrictEqual([]);
    await caio.tab.context().close();
  }, 60_000);

  it("shows a screen to the others until it is stopped, in the call or by the browser", async () => {
    const id = await channel("tela");
    await Promise.all([open(ana, id, "tela"), open(bia, id, "tela")]);
    // As she last came into a call, whether or not she did in the tests before.
    await ana.tab.evaluate(() => {
      localStorage.setItem("tucano.call", '{"camera":true,"microphone":true}');
    });
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    await bia.tab
      .getByRole("region", { name: "Reunião em andamento" })
      .getByRole("button", { name: "Entrar" })
      .click();
    await go(bia, "Entrar");
    await Promise.all([hears(ana), hears(bia)]);

    // With the camera on too: two pictures of the same person at once.
    await seen(bia, "Ana Prado");
    await button(ana, "Desligar a câmera").click();
    await seat(bia, "Ana Prado")
      .locator("video")
      .waitFor({ state: "detached" });
    await button(ana, "Ligar a câmera").click();
    await seen(bia, "Ana Prado");
    await button(ana, "Compartilhar a tela").click();
    await says(ana, "Você está compartilhando a tela.");
    await screenOf(bia, "Ana Prado");
    await seat(bia, "Ana Prado").getByText("Compartilhando a tela:").waitFor();
    // Not to herself: her own page in it would show itself, over and over.
    await expect(stage(ana).locator("figure").count()).resolves.toBe(0);
    await expect(screensOn(ana)).resolves.toBe(1);
    await shot(ana, "7-sharing");
    await shot(bia, "8-screen-phone");

    // The last to share is the one seen, and the first is back when that ends.
    await button(bia, "Compartilhar a tela").click();
    await screenOf(ana, "Bia");
    await shot(ana, "9-screen");
    await button(ana, "Ampliar a chamada").click();
    await shot(ana, "10-screen-wide");
    await button(ana, "Reduzir a chamada").click();
    await button(bia, "Parar").click();
    await stage(ana).locator("figure").waitFor({ state: "detached" });
    await screenOf(bia, "Ana Prado");
    await expect(screensOn(bia)).resolves.toBe(0);

    // As the browser's own button to stop does.
    await ana.tab.evaluate(() => {
      const screen = window.screens.at(-1);
      screen?.stop();
      screen?.dispatchEvent(new Event("ended"));
    });
    await stage(bia).locator("figure").waitFor({ state: "detached" });
    await stage(ana)
      .getByText("Você está compartilhando a tela.")
      .waitFor({ state: "detached" });
    // It can be shown again, and goes with the access.
    await button(bia, "Compartilhar a tela").click();
    await screenOf(ana, "Bia");
    await ask(ana, "setChannelPeople", { id, people: [ana.id] });
    await stage(bia).waitFor({ state: "detached" });
    await stage(ana).locator("figure").waitFor({ state: "detached" });
    await expect(devicesOn(bia)).resolves.toStrictEqual([]);
    await button(ana, "Sair da reunião").click();
    await stage(ana).waitFor({ state: "detached" });
    expect([...ana.errors, ...bia.errors]).toStrictEqual([]);
  }, 120_000);

  it("leaves no camera on when someone leaves while it opens", async () => {
    const id = await channel("saida");
    await open(ana, id, "saida");
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    await button(ana, "Desligar o microfone").waitFor();
    // As she last came in: seen. Turned off, the camera is let go.
    await button(ana, "Desligar a câmera").click();
    await button(ana, "Ligar a câmera").waitFor();
    await expect(devicesOn(ana)).resolves.toStrictEqual(["audio"]);
    const before = await ana.tab.evaluate(() => {
      window.devicesMs = 1000;
      return window.tracks.length;
    });
    await button(ana, "Ligar a câmera").click();
    await button(ana, "Sair da reunião").click();
    await stage(ana).waitFor({ state: "detached" });
    await waitFor(
      "the camera to have opened",
      async () =>
        await ana.tab.evaluate((n) => window.tracks.length > n, before)
    );
    await wait(500);
    await expect(devicesOn(ana)).resolves.toStrictEqual([]);
    await ana.tab.evaluate(() => {
      window.devicesMs = 0;
    });
  }, 60_000);

  it("says who declined, and leaves a missed call to whoever didn't answer", async () => {
    await button(bia, "Reunião").click();
    await bia.tab.getByRole("dialog").waitFor();
    await open(ana, pair, "Bia");
    await button(ana, "Ligar").click();
    await go(ana, "Ligar");
    // With a window open, by the keyboard alone.
    const decline = bia.tab.getByRole("button", { name: "Recusar" });
    await decline.waitFor();
    await waitFor("the keyboard to reach the call", async () => {
      await bia.tab.keyboard.press("Tab");
      return await decline.evaluate((one) => one === document.activeElement);
    });
    await bia.tab.keyboard.press("Enter");
    await says(ana, "Bia recusou a chamada.");
    await bia.tab.keyboard.press("Escape");
    await bia.tab.getByRole("dialog").waitFor({ state: "detached" });
    await stage(ana).waitFor({ state: "detached" });

    await button(ana, "Ligar").click();
    await go(ana, "Ligar");
    const ring = bia.tab.getByRole("alertdialog");
    await ring.waitFor();
    await button(ana, "Sair da reunião").click();
    await ring.waitFor({ state: "detached" });
    await open(bia, pair, "Ana Prado");
    await says(bia, "Chamada perdida de Ana Prado");
    await expect(ring.count()).resolves.toBe(0);
    await shot(bia, "5-missed");
  }, 60_000);

  it("shows a channel's call on a card, without ringing, and takes out whoever loses the channel", async () => {
    const id = await channel("corte");
    await Promise.all([open(ana, id, "corte"), open(bia, id, "corte")]);
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    await says(ana, "Só você está aqui.");
    const card = bia.tab.getByRole("region", { name: "Reunião em andamento" });
    await card.getByText("Ana Prado").waitFor();
    await expect(bia.tab.getByRole("alertdialog").count()).resolves.toBe(0);
    await shot(bia, "6-card");
    await card.getByRole("button", { name: "Entrar" }).click();
    await go(bia, "Entrar");
    await Promise.all([hears(ana), hears(bia)]);

    await ask(ana, "setChannelPeople", { id, people: [ana.id] });
    await says(bia, "Você não está mais na chamada.");
    await stage(bia).waitFor({ state: "detached" });
    const last = await heard(bia);
    await wait(2000);
    await expect(heard(bia)).resolves.toBe(last);
    await says(ana, "Só você está aqui.");
    await button(ana, "Sair da reunião").click();
  }, 90_000);

  it("comes back into the call by itself when the server restarts, as the person was", async () => {
    const id = await channel("reinicio");
    await Promise.all([open(ana, id, "reinicio"), open(bia, id, "reinicio")]);
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    await button(bia, "Entrar").click();
    await go(bia, "Entrar");
    await Promise.all([hears(ana), hears(bia), seen(bia, "Ana Prado")]);
    await button(bia, "Desligar o microfone").click();
    await button(bia, "Ligar o microfone").waitFor();

    const reopened = [ana, bia].map(
      async (one) => await one.tab.waitForEvent("load", { timeout: 60_000 })
    );
    await server.stop();
    await wait(3000);
    await server.start(settings());
    await Promise.all(reopened);
    await Promise.all(
      [ana, bia].map(async (one) => {
        await seat(one, "Você").waitFor();
      })
    );
    await seen(bia, "Ana Prado");
    await hears(bia);
    await button(bia, "Ligar o microfone").waitFor();
    await seat(ana, "Bia").getByText("Microfone desligado:").waitFor();
    await expect(seat(ana, "Bia").count()).resolves.toBe(1);
    await button(bia, "Sair da reunião").click();
    await button(ana, "Sair da reunião").click();
  }, 120_000);

  it("moves to another tab, and comes back only when asked", async () => {
    const id = await channel("abas");
    await open(ana, id, "abas");
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    const second = { ...ana, tab: await ana.tab.context().newPage() };
    await second.tab.goto(server.url);
    await open(second, id, "abas");
    await says(second, "Você está nela por outra aba ou aparelho.");
    await button(second, "Entrar por aqui").click();
    await go(second, "Entrar");
    await seat(second, "Você").waitFor();
    await says(ana, "Você entrou nesta chamada por outra aba ou aparelho.");
    await shot(ana, "7-elsewhere");
    await wait(3000);
    await expect(button(second, "Desligar o microfone").count()).resolves.toBe(
      1
    );
    await button(ana, "Entrar por aqui").click();
    await seat(ana, "Você").waitFor();
    await says(second, "Você entrou nesta chamada por outra aba ou aparelho.");
    await button(ana, "Sair da reunião").click();
    await second.tab.close();
  }, 90_000);

  it("talks to an agent in their conversation, and keeps there what was said", async () => {
    await server.stop();
    await server.start({
      ...settings(),
      // Never asked for anything here: with it, agents answer on this server.
      TUCANO_OPENAI_API_KEY: "fixture-only-not-a-key",
    });
    await ana.tab.reload();
    const lia = await ask<{ id: string }>(ana, "createAgent", {
      handle: "lia",
      name: "Lia",
    });
    const id = await ask<string>(ana, "openDm", { agentId: lia.id });
    await open(ana, id, "Lia");
    await button(ana, "Ligar").click();
    const preview = ana.tab.getByRole("dialog");
    await preview.getByText("Sua voz é transcrita pela Deepgram").waitFor();
    await expect(
      preview.getByRole("button", { name: /câmera/u }).count()
    ).resolves.toBe(0);
    await shot(ana, "17-agent-preview");
    await go(ana, "Ligar");
    await seat(ana, "Lia").getByText("Conectando…").waitFor();
    await seat(ana, "Lia").getByText("O agente não está na chamada").waitFor();
    await shot(ana, "18-agent-missing");

    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM calls WHERE conversation_id = $1",
      [id]
    );
    const callId = rows[0]?.id ?? "";
    const agent = await agentIn(callId, lia.id);
    try {
      await seat(ana, "Lia").getByText("Ouvindo").waitFor();
      await shot(ana, "19-agent-listening");
      await agent.does("addressed");
      await seat(ana, "Lia").getByText("Pensando").waitFor();
      await agent.does("speaking");
      await seat(ana, "Lia").getByText("Falando").waitFor();
      await hears(ana);
      await plays(ana);
      await agent.does("working");
      await seat(ana, "Lia").getByText("Trabalhando no pedido").waitFor();
      await agent.does("speaking");
      const told = await fetch(`${server.url}/voice-bridge/events`, {
        body: JSON.stringify({
          events: [
            {
              callId,
              items: [
                line(`u:${ana.id}`, 1000, "Que horas é a reunião?"),
                line(`a:${lia.id}`, 3000, "Às três da tarde."),
              ],
              type: "utterances",
            },
          ],
        }),
        headers: {
          authorization: `Bearer ${BRIDGE}`,
          "content-type": "application/json",
        },
        method: "POST",
      });
      expect(told.status).toBe(200);
      await says(ana, "Que horas é a reunião?");
      await says(ana, "Às três da tarde.");
      await expect(
        shownOf(ana.tab.getByTitle("Dito em uma chamada"))
      ).resolves.toStrictEqual([true, true]);
      await shot(ana, "20-agent-speaking");
      await ana.tab.setViewportSize({ height: 800, width: 390 });
      await reachable(button(ana, "Desligar"), "hanging up on a phone");
      await shot(ana, "21-agent-phone");
      await ana.tab.setViewportSize({ height: 800, width: 1280 });
      // Paused, no agent hears anyone.
      await ask(ana, "pauseAgents", { paused: true });
      await says(ana, "A chamada acabou.");
      await expect(devicesOn(ana)).resolves.toStrictEqual([]);
      await ask(ana, "pauseAgents", { paused: false });
    } finally {
      await agent.leave();
    }
  }, 90_000);

  it("keeps the chat going when the media goes, and says so", async () => {
    const id = await channel("queda");
    await open(ana, id, "queda");
    await button(ana, "Reunião").click();
    await go(ana, "Iniciar");
    await seat(ana, "Você").waitFor();
    await livekit.stop();
    await button(ana, "Entrar de novo").waitFor({ timeout: 60_000 });
    await says(
      ana,
      "A conexão com a chamada caiu. As mensagens continuam funcionando."
    );
    await expect(devicesOn(ana)).resolves.toStrictEqual([]);
    await shot(ana, "8-media-gone");
    await write(ana, "A conversa continua");
    await says(ana, "A conversa continua");
    expect([...ana.errors, ...bia.errors]).toStrictEqual([]);
  }, 120_000);
});
