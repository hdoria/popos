// A small app around src/main/screen-share.ts, for screen-share-desktop.test.ts:
// a page takes the window that is shared, keeps a copy, and lets go of each. It
// says what it saw in one line. Playwright can't drive this one: it makes every
// page it reaches look captured.
import { setTimeout } from "node:timers/promises";

import {
  app,
  BrowserWindow,
  desktopCapturer,
  protocol,
  session,
} from "electron";

import { ScreenShare } from "../../src/main/screen-share";
import { IDENTITY } from "../../src/shared/identity";

const SHEET = "Planilha de teste";
const SIGN = "ana.example.com";

protocol.registerSchemesAsPrivileged([
  {
    privileges: { secure: true, standard: true },
    scheme: IDENTITY.scheme,
  },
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
      give(frame === undefined ? null : { video: frame });
    })();
  });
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
  // The windows there are for what is shared, and whether the sign is in sight.
  const shared = (): object => {
    const others = BrowserWindow.getAllWindows().filter(
      (one) => one !== sheet && one !== page
    );
    return {
      inSight: others
        .filter((one) => one.isVisible())
        .map((one) => one.getTitle().includes(SIGN)),
      windows: others.length,
    };
  };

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
  return { copyKept, letGo, size, stopped, taken };
};

void (async () => {
  await app.whenReady();
  try {
    process.stdout.write(`SAID ${JSON.stringify(await run())}\n`);
  } catch (error) {
    process.stdout.write(`SAID ${JSON.stringify(String(error))}\n`);
  }
  app.exit();
})();
