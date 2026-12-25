// A call from the desktop app: its own question about the camera, and both
// people seen and heard over a real LiveKit, one in the built app and the other
// in Chromium. The devices are Chromium's fake ones, so a Mac asks nothing: what
// it would answer is this test's. Needs `npm run build`, a screen, Chromium
// (Playwright), Docker and LiveKit: runs only with POSTGRES_PROOF=1.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { chromium, _electron as electron } from "playwright";
import type { Browser, ElectronApplication, Page as Tab } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashSecret } from "../src/core/people-rules";
import { pairingLink } from "../src/shared/servers";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { FAKE_DEVICES } from "./helpers/call-media";
import { withoutFirstSetup } from "./helpers/first-setup";
import { LiveKit, liveKitReady, voiceOn } from "./helpers/livekit";
import type { Voice } from "./helpers/livekit";
import { openPage, waitFor } from "./helpers/postgres-page";

const REPO = path.join(import.meta.dirname, "..");
const SHOTS = process.env.CALLS_SHOTS;
const ready =
  builtServerReady &&
  liveKitReady &&
  existsSync(path.join(REPO, "out/main/index.js")) &&
  existsSync(chromium.executablePath()) &&
  (process.platform !== "linux" || process.env.DISPLAY !== undefined);

// A person's picture in the call, really arriving.
const seenOf = (name: string): string =>
  `[...document.querySelectorAll('[aria-label="A reunião em que você está"] li')].some((seat) => seat.textContent.includes('${name}') && (seat.querySelector('video')?.videoWidth ?? 0) > 0)`;
const button = (name: string): string =>
  `[...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') ?? b.textContent).trim() === '${name}')`;
const REFUSED =
  "document.body.textContent.includes('O aplicativo está sem permissão para usar a câmera.')";

describe.skipIf(!ready)("a call from the desktop app", () => {
  let app: ElectronApplication;
  let bia: Tab;
  let browser: Browser;
  let livekit: LiveKit;
  let server: BuiltServer;
  let voice: Voice;

  const inApp = async (script: string): Promise<string> =>
    await app.evaluate(
      async ({ webContents }, { js, origin }) => {
        const view = webContents
          .getAllWebContents()
          .find((contents) => contents.getURL().startsWith(origin));
        const said: unknown = await view?.executeJavaScript(js, true);
        return String(said);
      },
      { js: script, origin: server.url }
    );
  const seen = async (what: string, script: string): Promise<void> => {
    await waitFor(
      what,
      async () => (await inApp(`String(!!(${script}))`)) === "true"
    );
  };
  const press = async (name: string): Promise<void> => {
    await seen(name, button(name));
    await inApp(`${button(name)}.click()`);
  };
  const shot = async (name: string): Promise<void> => {
    if (SHOTS !== undefined) {
      const picture = await app.evaluate(async ({ webContents }, origin) => {
        const view = webContents
          .getAllWebContents()
          .find((contents) => contents.getURL().startsWith(origin));
        const taken = await view?.capturePage();
        return taken?.toPNG().toString("base64") ?? "";
      }, server.url);
      writeFileSync(
        path.join(SHOTS, `${name}.png`),
        Buffer.from(picture, "base64")
      );
    }
  };
  // What the person and the system answer from here on, and what the app asked.
  const answer = async (person: boolean, system: boolean): Promise<void> => {
    await app.evaluate(
      ({ dialog, systemPreferences }, says) => {
        const asked: string[] = [];
        Object.assign(globalThis, { asked });
        Object.assign(dialog, {
          showMessageBox: async (...args: { message: string }[]) => {
            asked.push(args.at(-1)?.message ?? "");
            return await Promise.resolve({ response: says.person ? 0 : 1 });
          },
        });
        Object.assign(systemPreferences, {
          askForMediaAccess: async () => await Promise.resolve(says.system),
        });
      },
      { person, system }
    );
  };
  const asked = async (): Promise<unknown> =>
    await app.evaluate((): unknown => Reflect.get(globalThis, "asked"));
  // As the person's own keyboard does: a click made by the page isn't one.
  const touch = async (): Promise<void> => {
    await app.evaluate(({ webContents }, origin) => {
      webContents
        .getAllWebContents()
        .find((contents) => contents.getURL().startsWith(origin))
        ?.sendInputEvent({ keyCode: "Shift", type: "keyDown" });
    }, server.url);
  };
  const tryCamera = async (): Promise<void> => {
    await press("Desligar a câmera");
    await press("Ligar a câmera");
  };

  beforeAll(async () => {
    livekit = await LiveKit.start();
    voice = await voiceOn(livekit);
    await voice.start();
    server = await builtServer("Pomar");
    server.command("owner", "Ana Prado");
    await server.start({
      TUCANO_LIVEKIT_URL: livekit.url,
      TUCANO_VOICE_TOKEN: voice.token,
      TUCANO_VOICE_URL: voice.url,
    });
    await withoutFirstSetup(server.admin);
    const key = `p_${randomBytes(32).toString("base64url")}`;
    await server.admin.query(
      "INSERT INTO people (id, name, role, created_at) VALUES ('person-bia', 'Bia', 'member', 1)"
    );
    await server.admin.query(
      "INSERT INTO person_keys (hash, person_id, created_at) VALUES ($1, 'person-bia', $2)",
      [hashSecret(key), Date.now()]
    );
    const { rows } = await server.admin.query<{ id: string }>(
      "SELECT id FROM people WHERE role = 'owner'"
    );
    const page = await openPage(server.url, { cookie: `tucano=${key}` });
    const pair = await page.call<string>("openPair", { personId: rows[0]?.id });
    page.close();

    browser = await chromium.launch({ args: FAKE_DEVICES });
    const context = await browser.newContext({
      locale: "pt-BR",
      permissions: ["camera", "microphone"],
      serviceWorkers: "block",
    });
    await context.addCookies([
      { httpOnly: true, name: "tucano", url: server.url, value: key },
    ]);
    bia = await context.newPage();
    await bia.goto(`${server.url}/#/c/${pair}`);

    const { ELECTRON_RUN_AS_NODE: _, ...env } = process.env;
    app = await electron.launch({
      args: [
        ".",
        "--use-mock-keychain",
        "--background",
        "--use-fake-device-for-media-stream",
        "--autoplay-policy=no-user-gesture-required",
      ],
      cwd: REPO,
      env: {
        ...env,
        TUCANO_DATA: mkdtempSync(path.join(tmpdir(), "popos-desktop-calls-")),
        TUCANO_LOCALE: "pt-BR",
      },
    });
    await app.firstWindow();
    await answer(true, true);
    const code =
      /\?code=(?<code>[\w-]+)/u.exec(server.command("pair"))?.groups?.code ??
      "";
    await app.evaluate(
      ({ app: self }, url) => {
        self.emit("open-url", { preventDefault: () => true }, url);
      },
      pairingLink({ code, origin: server.url })
    );
    await waitFor(
      "the server's page",
      async () => (await inApp("document.readyState")) === "complete"
    );
    await inApp(`location.hash = '#/c/${pair}'`);
  }, 400_000);

  afterAll(async () => {
    await app?.close();
    await browser?.close();
    await server?.clean();
    await voice?.stop();
    await livekit?.stop();
  }, 120_000);

  it("asks for the camera, does without it when refused, and shows both once allowed", async () => {
    await press("Ligar");
    await answer(false, true);
    await press("Ligar a câmera");
    await seen("the person's refusal", REFUSED);
    await expect(asked()).resolves.toHaveLength(1);
    await shot("app-1-refused");
    // Told no, it doesn't ask again by itself.
    await inApp(
      "navigator.mediaDevices.getUserMedia({ video: true }).catch(() => {})"
    );
    await expect(asked()).resolves.toHaveLength(1);
    await touch();

    if (process.platform === "darwin") {
      // They let the server, and the Mac didn't let the app.
      await answer(true, false);
      await tryCamera();
      await waitFor("the app's question", async () => {
        const all = await asked();
        return Array.isArray(all) && all.length === 1;
      });
      await seen("the system's refusal", REFUSED);
    }
    await answer(true, true);
    await tryCamera();
    await seen(
      "her own picture",
      "(document.querySelector('[role=dialog] video')?.videoWidth ?? 0) > 0"
    );
    await shot("app-2-preview");
    await inApp(
      "[...document.querySelectorAll('[role=dialog] footer button')].at(-1).click()"
    );

    await bia
      .getByRole("alertdialog")
      .getByRole("button", { name: "Atender" })
      .click();
    await bia
      .getByRole("button", { exact: true, name: "Ligar a câmera" })
      .click();
    await seen("Bia, in the app", seenOf("Bia"));
    const seesAna = async (): Promise<boolean> =>
      await bia.evaluate<boolean>(seenOf("Ana Prado"));
    await waitFor("Ana, in the browser", seesAna);
    await shot("app-3-in-the-call");

    // Allowed once, it isn't asked again.
    await answer(false, true);
    await press("Desligar a câmera");
    await waitFor("Ana unseen", async () => !(await seesAna()));
    await press("Ligar a câmera");
    await waitFor("Ana again", seesAna);
    await expect(asked()).resolves.toStrictEqual([]);
  }, 180_000);
});
