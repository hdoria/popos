// A small app around src/main/screen-share.ts, for screen-share-desktop.test.ts:
// a page takes the window that is shared, keeps a copy, and lets go of each. It
// says what it saw in one line. Playwright can't drive this one: it makes every
// page it reaches look captured. With `--other` it is another app, that fills
// the screen for a while.
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { setTimeout } from "node:timers/promises";

import {
  app,
  BrowserWindow,
  desktopCapturer,
  protocol,
  session,
} from "electron";

import { ScreenShare } from "../../src/main/screen-share";
import { askForCamera } from "../../src/main/server-media";
import { chooseScreen, sayNotShared } from "../../src/main/server-screen";
import { IDENTITY } from "../../src/shared/identity";

const SHEET = "Planilha de teste";
const SIGN = "ana.example.com";

const OTHER_MS = 9000;
// What the system last said of whether each window can be seen, which a Mac
// tells by "show" and "hide": one behind another app that fills the screen is
// still visible to Electron.
const seen = new Map<number, boolean>();
app.on("browser-window-created", (_event, one) => {
  const { id } = one;
  one.on("show", () => {
    seen.set(id, true);
  });
  one.on("hide", () => {
    seen.set(id, false);
  });
});

// As a presentation does.
const fillTheScreen = async (): Promise<void> => {
  const slides = new BrowserWindow({ fullscreen: true });
  await slides.loadURL("data:text/html,<title>Slides</title><h1>1");
  await setTimeout(OTHER_MS);
};

// The choices, answered with what `does` sends as soon as they are up, and how
// long after they were still there.
const picking = async (
  parent: BrowserWindow,
  waitMs: number,
  does: (picker: Electron.BrowserWindow) => void
): Promise<{ picked: boolean; stayed: boolean }> => {
  let stayed = false;
  app.once("browser-window-created", (_event, picker) => {
    picker.once("show", () => {
      void (async () => {
        await setTimeout(waitMs);
        does(picker);
        await setTimeout(500);
        stayed = !picker.isDestroyed();
        if (stayed) {
          picker.close();
        }
      })();
    });
  });
  const picked = await chooseScreen(parent, SIGN);
  return { picked: picked !== undefined, stayed };
};
// What becomes of a question when its window closes under it, and how many
// windows are left of it.
const closedUnder = async (
  asks: (window: BrowserWindow) => Promise<unknown>,
  waitMs: number
): Promise<{ left: number; said: unknown }> => {
  const window = new BrowserWindow({ height: 500, width: 600 });
  await window.loadURL("data:text/html,<h1>app");
  const before = BrowserWindow.getAllWindows().length;
  const answer = (async () => String(await asks(window)))();
  if (waitMs > 0) {
    await setTimeout(waitMs);
  }
  window.close();
  const said = await Promise.race([answer, setTimeout(5000, "never")]);
  await setTimeout(500);
  return { left: BrowserWindow.getAllWindows().length - before + 1, said };
};
const click = ({ webContents }: Electron.BrowserWindow): void => {
  for (const type of ["mouseDown", "mouseUp"] as const) {
    webContents.sendInputEvent({
      button: "left",
      clickCount: 1,
      type,
      x: 120,
      y: 170,
    });
  }
};
const tabAndEnter = ({ webContents }: Electron.BrowserWindow): void => {
  for (const keyCode of ["Tab", "Enter"]) {
    webContents.sendInputEvent({ keyCode, type: "keyDown" });
    if (keyCode === "Enter") {
      webContents.sendInputEvent({ keyCode: "\r", type: "char" });
    }
    webContents.sendInputEvent({ keyCode, type: "keyUp" });
  }
};

protocol.registerSchemesAsPrivileged([
  {
    privileges: { secure: true, standard: true },
    scheme: IDENTITY.scheme,
  },
]);

// Another app of this kind, which fills the screen.
const fillFromAnother = (): ChildProcess =>
  spawn(process.execPath, [
    ...process.argv.slice(1, 2),
    `--user-data-dir=${app.getPath("userData")}-other`,
    "--other",
  ]);

const run = async (): Promise<object> => {
  const sheet = new BrowserWindow({ height: 300, title: SHEET, width: 400 });
  await sheet.loadURL(`data:text/html,<title>${SHEET}</title><h1>42`);
  const ses = session.fromPartition("page");
  ses.protocol.handle(
    IDENTITY.scheme,
    () =>
      new Response("<!doctype html>", {
        headers: { "content-type": "text/html" },
      })
  );
  const page = new BrowserWindow({
    height: 300,
    webPreferences: { sandbox: true, session: ses },
    width: 400,
    x: 0,
    y: 0,
  });
  await page.loadURL(`${IDENTITY.scheme}://page/`);
  await setTimeout(1000);

  const share = new ScreenShare();
  // What there was as the page got what was picked.
  let given: object | undefined;
  ses.setPermissionRequestHandler((_page, _permission, done) => {
    done(true);
  });
  ses.setDisplayMediaRequestHandler((_request, give) => {
    void (async () => {
      const all = await desktopCapturer.getSources({
        thumbnailSize: { height: 0, width: 0 },
        types: ["window"],
      });
      const picked = all.find(({ name }) => name === SHEET);
      const frame = picked && (await share.start(picked, SIGN, page));
      given ??= shared();
      give(frame === undefined ? null : { video: frame });
    })();
  });
  // The windows there are for what is shared, and whether the sign is in sight.
  const shared = (): object => {
    const others = BrowserWindow.getAllWindows().filter(
      (one) => one !== sheet && one !== page
    );
    return {
      inSight: others
        .filter((one) => one.isVisible() && seen.get(one.id) === true)
        .map((one) => one.getTitle().includes(SIGN)),
      windows: others.length,
    };
  };
  const inPage = async (script: string): Promise<unknown> => {
    const said: unknown = await page.webContents.executeJavaScript(
      script,
      true
    );
    return said;
  };
  const take = async (): Promise<unknown> =>
    await inPage(`(async () => {
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15, height: 1080, width: 1920 } });
      [window.first] = stream.getVideoTracks();
      window.copy = first.clone();
      const video = document.createElement('video');
      video.muted = true;
      video.srcObject = new MediaStream([copy]);
      document.body.append(video);
      await video.play();
      return [video.videoWidth, video.videoHeight];
    })()`);

  const size = await take();
  await setTimeout(3000);
  const taken = shared();
  await inPage("first.stop()");
  await setTimeout(3000);
  const copyKept = { ...shared(), copy: await inPage("copy.readyState") };
  await inPage("copy.stop()");
  await setTimeout(3000);
  const letGo = shared();
  await take();
  share.stop();
  await setTimeout(1000);
  const stopped = { ...shared(), copy: await inPage("copy.readyState") };

  await take();
  await setTimeout(1000);
  BrowserWindow.getAllWindows()
    .find((one) => one.getTitle().includes(SIGN))
    ?.webContents.forcefullyCrashRenderer();
  await setTimeout(1000);
  const signCrashed = { ...shared(), copy: await inPage("copy.readyState") };

  const picks = {
    click: await picking(page, 1000, click),
    clickAtOnce: await picking(page, 50, click),
    keys: await picking(page, 1000, tabAndEnter),
    keysAtOnce: await picking(page, 50, tabAndEnter),
  };
  const closed = {
    camera: await closedUnder(
      async (window) => await askForCamera(window, SIGN),
      1000
    ),
    choice: await closedUnder(
      async (window) => await chooseScreen(window, SIGN),
      0
    ),
    choiceUp: await closedUnder(
      async (window) => await chooseScreen(window, SIGN),
      2000
    ),
    notShared: await closedUnder(sayNotShared, 1000),
  };
  const all = {
    closed,
    copyKept,
    given,
    letGo,
    picks,
    signCrashed,
    size,
    stopped,
    taken,
  };
  if (process.platform !== "darwin") {
    return all;
  }

  await take();
  const other = fillFromAnother();
  await setTimeout(6000);
  const behindSlides = { ...shared(), copy: await inPage("copy.readyState") };
  await setTimeout(OTHER_MS);
  other.kill();
  const afterSlides = shared();
  share.stop();
  await setTimeout(500);
  await take();
  await setTimeout(1000);
  app.hide();
  await setTimeout(1500);
  const hidden = { ...shared(), copy: await inPage("copy.readyState") };
  app.show();
  await setTimeout(1000);

  // Hidden while the Mac still says that the sign hid, as the other app comes.
  await take();
  await setTimeout(1000);
  const sign = BrowserWindow.getAllWindows().find((one) =>
    one.getTitle().includes(SIGN)
  );
  let hid = false;
  sign?.once("hide", () => {
    hid = true;
    app.hide();
  });
  const again = fillFromAnother();
  await setTimeout(4000);
  const hiddenMeanwhile = {
    ...shared(),
    copy: await inPage("copy.readyState"),
    hid,
  };
  again.kill();
  return { ...all, afterSlides, behindSlides, hidden, hiddenMeanwhile };
};

void (async () => {
  await app.whenReady();
  if (process.argv.includes("--other")) {
    await fillTheScreen();
    app.exit();
    return;
  }
  try {
    process.stdout.write(`SAID ${JSON.stringify(await run())}\n`);
  } catch (error) {
    process.stdout.write(`SAID ${JSON.stringify(String(error))}\n`);
  }
  app.exit();
})();
