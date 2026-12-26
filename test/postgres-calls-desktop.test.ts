// A call from the desktop app: its own question about the camera, and both
// people seen and heard over a real LiveKit, one in the built app and the other
// in Chromium. The devices are Chromium's fake ones, so a Mac asks nothing: what
// it would answer is this test's. The screen is real, and what is shown of it is
// a window of the test's own: a Mac has to let the program that runs this see
// the screen, or that part is skipped. Needs `npm run build`, a screen, Chromium
// (Playwright), Docker and LiveKit: runs only with POSTGRES_PROOF=1.
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

import { chromium, _electron as electron } from "playwright";
import type {
  Browser,
  ElectronApplication,
  Locator,
  Page as Tab,
} from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hashSecret } from "../src/core/people-rules";
import { pairingLink } from "../src/shared/servers";
import { builtServer, builtServerReady } from "./helpers/built-server";
import type { BuiltServer } from "./helpers/built-server";
import { FAKE_DEVICES, watchLines } from "./helpers/call-media";
import { withoutFirstSetup } from "./helpers/first-setup";
import { latch } from "./helpers/latch";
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

// The window goes with the click, at times before Playwright hears that it
// clicked. Whoever calls this waits for what comes of it.
const clickAway = async (what: Locator): Promise<void> => {
  try {
    await what.click();
  } catch (error) {
    if (!String(error).includes("has been closed")) {
      throw error;
    }
  }
};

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
      async () =>
        // A page closed as it is asked may never answer.
        (await Promise.race([
          inApp(`String(!!(${script}))`),
          setTimeout(2000, "late"),
        ])) === "true"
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
  // The window where the person picks what to show.
  const picker = async (): Promise<Tab> => {
    let found: Tab | undefined;
    await waitFor("the choice", async () => {
      found = app.windows().find((one) => one.url().startsWith("popos-picker"));
      return await Promise.resolve(found !== undefined);
    });
    if (found === undefined) {
      throw new Error("There is no choice");
    }
    return found;
  };
  const noPicker = async (): Promise<void> => {
    await waitFor(
      "the choice to close",
      async () =>
        await Promise.resolve(
          app.windows().every((one) => !one.url().startsWith("popos-picker"))
        )
    );
  };
  // Without a script in it, the page takes no click of Playwright's: by the
  // link's own address, as a click there goes.
  const pickWindow = async (title: string): Promise<void> => {
    const page = await picker();
    const html = await page.content();
    const link = new RegExp(
      `<a href="(?<url>[^"]+)" title="${title}"`,
      "u"
    ).exec(html)?.groups?.url;
    if (link === undefined) {
      throw new Error(`${title} isn't among the choices`);
    }
    // Too soon after they came up, no choice counts.
    await setTimeout(1000);
    await clickAway(page.locator(`a[href="${link}"]`));
    await noPicker();
  };
  const seesTheScreen = async (): Promise<boolean> =>
    await app.evaluate(
      ({ systemPreferences }) =>
        process.platform !== "darwin" ||
        systemPreferences.getMediaAccessStatus("screen") === "granted"
    );
  const openSheet = async (): Promise<void> => {
    await app.evaluate(async ({ BrowserWindow }) => {
      const shown = new BrowserWindow({
        height: 300,
        show: false,
        title: "Planilha de teste",
        width: 400,
      });
      await shown.loadURL(
        "data:text/html,<title>Planilha de teste</title><h1>42"
      );
      shown.showInactive();
    });
  };
  const figures = async (): Promise<number> =>
    await bia.locator("figure video").count();
  const seesIt = async (): Promise<boolean> =>
    (await figures()) === 1 &&
    (await bia
      .locator("figure video")
      .evaluate((video: HTMLVideoElement) => video.videoWidth)) > 0;

  // The app's sign that something is shared, and whether it is in sight.
  const SIGN = "Compartilhando na reunião de ";
  const signs = async (): Promise<boolean[]> =>
    await app.evaluate(
      ({ BrowserWindow }, title) =>
        BrowserWindow.getAllWindows()
          .filter((one) => one.getTitle().startsWith(title))
          .map((one) => one.isVisible() && one.isAlwaysOnTop()),
      SIGN
    );
  const stopAtTheSign = async (): Promise<void> => {
    for (const one of app.windows()) {
      // oxlint-disable-next-line no-await-in-loop -- until the one it is
      const title = await one.title();
      if (title.startsWith(SIGN)) {
        // oxlint-disable-next-line no-await-in-loop -- and no other
        await clickAway(one.getByText("Parar de compartilhar"));
        return;
      }
    }
    throw new Error("There is no sign");
  };
  // For Bia, and for the page itself.
  const stopped = async (): Promise<void> => {
    await waitFor("it stopped", async () => (await figures()) === 0);
    await seen(
      "the page knowing it",
      "!document.body.textContent.includes('Você está compartilhando a tela.')"
    );
  };
  // For the app too. Not after a stop on the page: Playwright makes every page
  // look taken by someone, and that is what the app goes by then
  // (screen-share-desktop.test.ts).
  const ended = async (): Promise<void> => {
    await stopped();
    await waitFor("the sign to go", async () => {
      const left = await signs();
      return left.length === 0;
    });
  };
  const seesAna = async (): Promise<boolean> =>
    await bia.evaluate<boolean>(seenOf("Ana Prado"));
  // How much sound reached Bia until now.
  const heardByBia = async (): Promise<number> =>
    await bia.evaluate(async () => {
      const all = await Promise.all(
        window.lines.map(async (line) => await line.getStats())
      );
      const counts = all.map((stats) => {
        let packets = 0;
        // oxlint-disable-next-line unicorn/no-array-for-each -- the browser's own report offers no typed iterator
        stats.forEach((report: Record<string, unknown>) => {
          if (report.type === "inbound-rtp" && report.kind === "audio") {
            packets += Number(report.packetsReceived);
          }
        });
        return packets;
      });
      return Math.max(0, ...counts);
    });
  // The fake microphone is silent at times, when little is sent.
  const goesOnHearing = async (): Promise<void> => {
    const before = await heardByBia();
    await waitFor("her voice", async () => (await heardByBia()) > before + 10);
  };
  // The app's own window, that the server's page is in.
  const inWindow = async (does: "close" | "hide" | "show"): Promise<void> => {
    await app.evaluate(({ BrowserWindow }, what) => {
      BrowserWindow.getAllWindows()
        .find((one) => one.webContents.getURL().startsWith("popos://desktop/"))
        ?.[what]();
    }, does);
  };
  const closeWindow = async (): Promise<void> => {
    await inWindow("close");
  };
  // As a click on the app's icon does, or the app opened again.
  const openWindow = async (): Promise<void> => {
    await app.evaluate(({ app: self }) => {
      if (process.platform === "darwin") {
        self.emit("activate");
      } else {
        self.emit("second-instance", {}, ["popos"]);
      }
    });
    await waitFor(
      "the window",
      async () =>
        await app.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().some((one) => one.isVisible())
        )
    );
    // Sooner than anyone would do something in it.
    await setTimeout(700);
  };
  // The page by itself, without the person. Chromium may never answer one that
  // was busy with the camera as the window closed.
  const pageAsks = async (): Promise<string> =>
    await inApp(
      `Promise.race([
        navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'given', (error) => error.name),
        new Promise((resolve) => { setTimeout(() => { resolve('no answer') }, 10000) }),
      ])`
    );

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
    await watchLines(context);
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
    await app.evaluate(({ safeStorage }) => {
      // Playwright turns the system's password store off, as it does a Mac's
      // keychain, and without one the app keeps no access.
      if (process.platform === "linux") {
        safeStorage.setUsePlainTextEncryption(true);
        Object.assign(safeStorage, {
          getSelectedStorageBackend: () => "gnome_libsecret",
        });
      }
    });
    await answer(true, true);
    const code =
      /\?code=(?<code>[\w-]+)/u.exec(server.command("pair"))?.groups?.code ??
      "";
    await app.evaluate(
      ({ app: self }, url) => {
        // As each system hands the app a link while it is open.
        if (process.platform === "darwin") {
          self.emit("open-url", { preventDefault: () => true }, url);
        } else {
          self.emit("second-instance", {}, ["popos", url]);
        }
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

  it("shows the window the person picks, each time, and stops with it", async ({
    skip,
  }) => {
    if (!(await seesTheScreen())) {
      skip("This Mac doesn't let this program see the screen");
    }
    await openSheet();
    await press("Compartilhar a tela");
    await picker();
    // As the keyboard sends it: Playwright's own keys don't pass by the window.
    await app.evaluate(({ webContents }) => {
      webContents
        .getAllWebContents()
        .find((one) => one.getURL().startsWith("popos-picker"))
        ?.sendInputEvent({ keyCode: "Escape", type: "keyDown" });
    });
    await noPicker();
    // Changing one's mind is no trouble.
    await seen(
      "the button back",
      `!${button("Compartilhar a tela")}?.disabled`
    );
    await expect(
      inApp("String(document.querySelector('.call-trouble')?.textContent)")
    ).resolves.toBe("undefined");
    // Nor does the page bring it up again before they do something there.
    await expect(
      inApp(
        "navigator.mediaDevices.getDisplayMedia({ video: true }).catch((error) => error.name)"
      )
    ).resolves.toBe("AbortError");
    await touch();

    await press("Compartilhar a tela");
    await pickWindow("Planilha de teste");
    await waitFor("the window, in the browser", seesIt);
    await expect(signs()).resolves.toStrictEqual([true]);
    await press("Parar");
    await stopped();

    // Picked again: a yes is for that time alone. And its window closes.
    await press("Compartilhar a tela");
    await pickWindow("Planilha de teste");
    await waitFor("the window again", seesIt);
    await app.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .find((one) => one.getTitle() === "Planilha de teste")
        ?.destroy();
    });
    // A Mac says nothing of a window closed while its program goes on: the last
    // picture stays until the person stops (docs/postgres-calls.md).
    if (process.platform === "darwin") {
      await press("Parar");
      await stopped();
    } else {
      await ended();
    }
  }, 180_000);

  it("says so over everything while the page takes it, and ends it whatever the page does", async ({
    skip,
  }) => {
    if (!(await seesTheScreen())) {
      skip("This Mac doesn't let this program see the screen");
    }
    await openSheet();
    // A page that keeps a copy of what it was given.
    await inApp(`(() => {
      const media = navigator.mediaDevices;
      const ask = media.getDisplayMedia.bind(media);
      media.getDisplayMedia = async (asks) => {
        const stream = await ask(asks);
        window.kept = stream.getVideoTracks()[0].clone();
        return stream;
      };
    })()`);
    await touch();
    await press("Compartilhar a tela");
    await pickWindow("Planilha de teste");
    await waitFor("the window, in the browser", seesIt);

    // Out of sight, the app's window goes on sharing, and the sign says so.
    await inWindow("hide");
    await setTimeout(2000);
    await expect(seesIt()).resolves.toBeTruthy();
    await expect(signs()).resolves.toStrictEqual([true]);
    await inWindow("show");

    // The page says it stopped, and kept a copy, which ends with the rest.
    await press("Parar");
    await stopped();
    await expect(inApp("window.kept.readyState")).resolves.toBe("live");
    await stopAtTheSign();
    await seen("the copy over", "window.kept.readyState === 'ended'");
    await ended();

    await press("Compartilhar a tela");
    await pickWindow("Planilha de teste");
    await waitFor("the window again", seesIt);
    await stopAtTheSign();
    await ended();

    // Closing the app's window ends it, and the camera with it. She stays in the
    // call, heard, and shows neither again by herself.
    await press("Compartilhar a tela");
    await pickWindow("Planilha de teste");
    await waitFor("the window once more", seesIt);
    await closeWindow();
    await ended();
    await expect(inApp("window.kept.readyState")).resolves.toBe("ended");
    await expect(
      bia.evaluate(
        "document.querySelector('[aria-label=\"A reunião em que você está\"]').textContent.includes('Ana Prado')"
      )
    ).resolves.toBeTruthy();
    await waitFor("Ana unseen", async () => !(await seesAna()));
    await goesOnHearing();
    await openWindow();
    await seen("the page again", button("Compartilhar a tela"));
    await seen("the camera off", button("Ligar a câmera"));
    await setTimeout(2000);
    await expect(figures()).resolves.toBe(0);
    await touch();
    await press("Ligar a câmera");
    await waitFor("Ana by her own hand", seesAna);
  }, 180_000);

  it("turns the camera off with the app's window, whatever the page does, and the voice goes on", async () => {
    // A page that keeps a copy of each camera it is given.
    await inApp(`(() => {
      const media = navigator.mediaDevices;
      const ask = media.getUserMedia.bind(media);
      media.getUserMedia = async (asks) => {
        const stream = await ask(asks);
        window.kept = stream.getVideoTracks()[0]?.clone() ?? window.kept;
        return stream;
      };
    })()`);
    await answer(false, true);
    await tryCamera();
    // Over and over: Chromium loses the cameras half of the times without
    // keepNoCameraList (src/main/camera-off.ts).
    for (const time of [1, 2, 3, 4, 5]) {
      // oxlint-disable no-await-in-loop -- one after the other
      await seen(`a copy, time ${time}`, "window.kept?.readyState === 'live'");
      await waitFor("Ana", seesAna);
      await closeWindow();
      await waitFor("Ana unseen", async () => !(await seesAna()));
      await seen("the copy over", "window.kept.readyState === 'ended'");
      // Refused, or with no camera to be found just then.
      await expect(pageAsks()).resolves.not.toBe("given");
      await setTimeout(2000);
      await goesOnHearing();
      await expect(seesAna()).resolves.toBeFalsy();

      await openWindow();
      await seen("the camera off", button("Ligar a câmera"));
      await expect(
        inApp("String(document.querySelector('.call-trouble')?.textContent)")
      ).resolves.toBe("undefined");
      await expect(pageAsks()).resolves.not.toBe("given");
      await touch();
      await press("Ligar a câmera");
      // oxlint-enable no-await-in-loop
    }
    await waitFor("Ana at last", seesAna);
    await expect(asked()).resolves.toStrictEqual([]);
  }, 180_000);

  it("comes back without the camera when the window closes as the page opens again", async () => {
    await inApp("location.reload()");
    await closeWindow();
    await waitFor("Ana unseen", async () => !(await seesAna()));
    await seen("Ana back in the call", button("Sair da reunião"));
    // Until only her new line is counted.
    await setTimeout(3000);
    await goesOnHearing();
    await expect(seesAna()).resolves.toBeFalsy();
    await openWindow();
    await seen("the camera off", button("Ligar a câmera"));
    await setTimeout(1000);
    await expect(seesAna()).resolves.toBeFalsy();
    await expect(
      inApp("String(document.querySelector('.call-trouble')?.textContent)")
    ).resolves.toBe("undefined");
    await touch();
    await press("Ligar a câmera");
    await waitFor("Ana by her own hand", seesAna);
    // On since the window opened: it comes back on.
    await inApp("location.reload()");
    await waitFor("Ana gone for a moment", async () => !(await seesAna()));
    await waitFor("Ana again", seesAna);
  }, 120_000);

  it("comes back without the camera when they touch another thing in the new window before it does", async () => {
    await waitFor("Ana, to begin with", seesAna);
    // The page, without its scripts until the touch. Nothing can be asked in it
    // meanwhile: Electron waits for it to load.
    const touched = latch();
    let waiting = 0;
    await app.context().route("**/*.js", async (route) => {
      waiting += 1;
      await touched.opened;
      await route.continue();
    });
    await inApp("location.reload()");
    try {
      await waitFor(
        "her page without its scripts",
        async () => await Promise.resolve(waiting > 0)
      );
      // The page before would have been told.
      await closeWindow();
      await setTimeout(1000);
      await openWindow();
      await touch();
      await setTimeout(300);
    } finally {
      touched.open();
    }
    await seen("the camera off", button("Ligar a câmera"));
    await setTimeout(2000);
    await goesOnHearing();
    await expect(seesAna()).resolves.toBeFalsy();
    await press("Ligar a câmera");
    await waitFor("Ana by her own hand", seesAna);
  }, 120_000);

  // None after it needs the camera: Chromium may find none until the app opens again.
  it("gets no page a picture, however busy it is with the camera", async () => {
    await inApp(`(async () => {
      const [track] = (await navigator.mediaDevices.getUserMedia({ video: true })).getVideoTracks();
      window.pictures = 0;
      window.busy = true;
      const reader = new MediaStreamTrackProcessor({ track }).readable.getReader();
      (async () => {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          window.pictures += 1;
          value.close();
        }
      })();
      (async () => {
        for (let wide = true; window.busy && track.readyState === "live"; wide = !wide) {
          await track.applyConstraints({ width: { exact: wide ? 1280 : 640 }, height: { exact: wide ? 720 : 480 } }).catch(() => {});
        }
      })();
    })()`);
    await closeWindow();
    await setTimeout(4000);
    // Left alone from here on, a camera that was still on would send some.
    const pictures = await inApp("window.busy = false; window.pictures");
    await setTimeout(1500);
    await expect(inApp("window.pictures")).resolves.toBe(pictures);
    await expect(seesAna()).resolves.toBeFalsy();
    await goesOnHearing();
    await openWindow();
    await expect(pageAsks()).resolves.not.toBe("given");
    await expect(inApp("window.pictures")).resolves.toBe(pictures);
  }, 60_000);

  // The last one: the page comes back out of the call.
  it("gives a page that goes for the screen by itself nothing", async () => {
    // From a frame in it, nobody is even asked.
    await expect(
      inApp(`(async () => {
        const frame = document.createElement('iframe');
        document.body.append(frame);
        try {
          await frame.contentWindow.navigator.mediaDevices.getDisplayMedia({ video: true });
          return 'given';
        } catch (error) {
          return error.name;
        } finally {
          frame.remove();
        }
      })()`)
    ).resolves.toBe("NotAllowedError");

    // The old way asks for the whole screen without a word: the page is closed,
    // and opens again without it.
    await inApp("window.before = true");
    const given: string[] = [];
    // The answer goes with the page: it fails on a Mac, and never comes on Linux.
    void (async () => {
      try {
        given.push(
          await inApp(
            "navigator.mediaDevices.getUserMedia({ video: { mandatory: { chromeMediaSource: 'desktop' } } }).then(() => 'given', (error) => error.name)"
          )
        );
      } catch {
        // Closed, as it should be.
      }
    })();
    await seen(
      "the page again",
      "document.readyState === 'complete' && window.before === undefined"
    );
    expect(given).toStrictEqual([]);
    expect(
      app.windows().some((one) => one.url().startsWith("popos-picker"))
    ).toBeFalsy();
  }, 60_000);
});
