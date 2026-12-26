// What the person shares in a call, for as long as they do
// (docs/desktop-client.md). The server's page doesn't get the screen: it gets a
// window of the app's own that nobody sees, where the app shows it. So the app
// knows whether anyone still takes it, whatever the page says, and closing that
// window ends every copy the page may have kept. Meanwhile a small window over
// all others says so, with the way to stop.
import { BrowserWindow, screen, session } from "electron";
import type { DesktopCapturerSource, WebFrameMain } from "electron";

import { IDENTITY } from "../shared/identity";
import { L, lang } from "../shared/lang";

// What a server's page gets.
export type SharedFrame = WebFrameMain;

const RELAY = `${IDENTITY.scheme}://share/`;
const PARTITION = "popos-share";
// As much as a page asks for (renderer/src/call-media.ts).
const SIZE = { height: 1080, width: 1920 };
const START_MS = 10_000;
const LOOK_MS = 500;
// A page that never takes it, or a sign that never comes, is given up on.
const LOOKS = 20;
// No such place: nothing is ever loaded from it.
const STOP = "https://pick.invalid/stop";
const SIGN = { height: 52, width: 540 };

const RELAY_PAGE = `<!doctype html><title>${IDENTITY.name}</title><style>*{margin:0}html{overflow:hidden;background:#000}video{display:block;width:100vw;height:100vh;object-fit:contain}</style><video muted></video>`;
// Its size, once it shows something. When the system or the shared window ends
// it, the relay closes.
const SHOW = `(async () => {
  const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 } });
  const [track] = stream.getVideoTracks();
  track.addEventListener("ended", () => window.close());
  const video = document.querySelector("video");
  video.srcObject = stream;
  await video.play();
  return [video.videoWidth, video.videoHeight];
})()`;

const safe = (text: string): string =>
  text.replaceAll(/["&<>]/gu, (one) => `&#${one.codePointAt(0)};`);

// Of a long address the end is what shows: whose it is comes last, and anyone
// can write what they want before it.
export function signPage(server: string): string {
  const words = safe(L("main.servers.youShareAt", { server }));
  const [before = "", after = ""] = L("main.servers.youShareAt", {
    server: "\n",
  }).split("\n");
  return `<!doctype html><html lang="${lang()}"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><title>${words}</title><style>
:root{color-scheme:light dark}
body{box-sizing:border-box;display:flex;gap:12px;align-items:center;height:100vh;margin:0;padding:0 10px 0 16px;overflow:hidden;font:13px system-ui;background:#1d1a16;color:#fff;-webkit-app-region:drag}
p{display:flex;flex:1;min-width:0;margin:0;white-space:pre}
b{direction:rtl;min-width:0;overflow:hidden;text-overflow:ellipsis}
a{padding:6px 12px;border-radius:8px;background:#c4322b;color:#fff;text-decoration:none;-webkit-app-region:no-drag}
a:focus-visible{outline:2px solid #fff;outline-offset:2px}
</style><p title="${words}">${safe(before)}<b><bdi dir="ltr">${safe(server)}</bdi></b>${safe(after)}</p><a href="${STOP}">${safe(L("main.servers.stopSharing"))}</a></html>`;
}

// Loads the page and shows it there, and says its size.
async function shownIn(relay: BrowserWindow): Promise<unknown> {
  await relay.loadURL(RELAY);
  const said: unknown = await relay.webContents.executeJavaScript(SHOW, true);
  return said;
}

// The window nobody sees, with what they picked in it.
async function relayOf(source: DesktopCapturerSource): Promise<BrowserWindow> {
  const ses = session.fromPartition(PARTITION);
  if (!ses.protocol.isProtocolHandled(IDENTITY.scheme)) {
    ses.protocol.handle(
      IDENTITY.scheme,
      () =>
        new Response(RELAY_PAGE, {
          headers: {
            "content-security-policy":
              "default-src 'none'; style-src 'unsafe-inline'",
            "content-type": "text/html; charset=utf-8",
          },
        })
    );
    ses.setPermissionRequestHandler((_page, permission, done) => {
      done(permission === "media");
    });
  }
  ses.setDisplayMediaRequestHandler((_request, give) => {
    give({ video: source });
  });
  const relay = new BrowserWindow({
    ...SIZE,
    enableLargerThanScreen: true,
    frame: false,
    show: false,
    skipTaskbar: true,
    useContentSize: true,
    webPreferences: {
      backgroundThrottling: false,
      sandbox: true,
      session: ses,
    },
  });
  relay.excludedFromShownWindowsMenu = true;
  // oxlint-disable-next-line promise/avoid-new -- a time limit
  const tooLong = new Promise<undefined>((resolve) => {
    setTimeout(resolve, START_MS);
  });
  try {
    const said = await Promise.race([shownIn(relay), tooLong]);
    if (said === undefined) {
      throw new Error("The screen took too long");
    }
    const [width, height] = Array.isArray(said) ? said.map(Number) : [];
    if (width !== undefined && height !== undefined && width * height > 0) {
      // Its own shape, with nothing around it.
      const by = Math.min(1, SIZE.width / width, SIZE.height / height);
      relay.setContentSize(Math.round(width * by), Math.round(height * by));
    }
    return relay;
  } catch (error) {
    relay.destroy();
    throw error;
  }
}

function signOf(near: BrowserWindow, server: string): BrowserWindow {
  const { workArea } = screen.getDisplayMatching(near.getBounds());
  const sign = new BrowserWindow({
    ...SIGN,
    alwaysOnTop: true,
    frame: false,
    fullscreenable: false,
    maximizable: false,
    minimizable: false,
    resizable: false,
    show: false,
    skipTaskbar: true,
    // On a Mac, only a panel comes over another app that fills the screen.
    ...(process.platform === "darwin" ? { type: "panel" } : {}),
    webPreferences: { javascript: false, sandbox: true },
    x: Math.round(workArea.x + (workArea.width - SIGN.width) / 2),
    y: workArea.y + workArea.height - SIGN.height - 16,
  });
  // Also over a presentation that fills the screen, and out of what is shared
  // where the system can leave it out.
  sign.setVisibleOnAllWorkspaces(true, {
    skipTransformProcessType: true,
    visibleOnFullScreen: true,
  });
  // Over a video that floats above all windows too.
  sign.setAlwaysOnTop(true, "screen-saver");
  sign.setContentProtection(true);
  sign.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    if (url === STOP) {
      sign.close();
    }
  });
  sign.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  sign.once("ready-to-show", () => {
    sign.showInactive();
  });
  void (async () => {
    try {
      await sign.loadURL(
        `data:text/html;charset=utf-8,${encodeURIComponent(signPage(server))}`
      );
    } catch {
      // Without its sign, nothing is shared.
      if (!sign.isDestroyed()) {
        sign.destroy();
      }
    }
  })();
  return sign;
}

export class ScreenShare {
  // Ends the one there is.
  private end: (() => void) | undefined;
  // The one asked for last, until something stops it.
  private asked: symbol | undefined;

  // What the page gets, once the sign is in sight. Undefined when it was stopped
  // before; throws when it couldn't be shown, or its sign couldn't.
  async start(
    source: DesktopCapturerSource,
    server: string,
    near: BrowserWindow
  ): Promise<SharedFrame | undefined> {
    this.stop();
    const asked = Symbol(server);
    this.asked = asked;
    const relay = await relayOf(source);
    if (near.isDestroyed() || this.asked !== asked) {
      relay.destroy();
      return undefined;
    }
    // oxlint-disable-next-line promise/avoid-new -- the windows tell by events
    return await new Promise((resolve, reject) => {
      this.showing(relay, signOf(near, server), near, { reject, resolve });
    });
  }

  private showing(
    relay: BrowserWindow,
    sign: BrowserWindow,
    near: BrowserWindow,
    // Only the first of these counts.
    page: {
      reject: (error: Error) => void;
      resolve: (frame: SharedFrame | undefined) => void;
    }
  ): void {
    let taken = false;
    let seen = false;
    let looks = 0;
    // The sign comes, then the page takes it: each has some time to begin, and
    // none to stop. Looked at, since a Mac says that the sign hid when it is
    // still there, as another app fills the screen, and nothing when the app is
    // hidden right then. Shown again, the sign would bring the app's other
    // windows with it.
    const look = (): void => {
      looks += 1;
      const late = looks >= LOOKS;
      const inSight = !sign.isDestroyed() && sign.isVisible();
      if (!inSight) {
        if (seen || late) {
          fail();
        }
        return;
      }
      if (!seen) {
        seen = true;
        looks = 0;
        page.resolve(relay.webContents.mainFrame);
        return;
      }
      const takes = !relay.isDestroyed() && relay.webContents.isBeingCaptured();
      if (!takes && (taken || late)) {
        end();
        return;
      }
      taken = takes;
    };
    const looking = setInterval(look, LOOK_MS);
    let ended = false;
    const end = (): void => {
      // Closing what is left tells of it again.
      if (ended) {
        return;
      }
      ended = true;
      page.resolve(undefined);
      clearInterval(looking);
      near.removeListener("closed", end);
      if (this.end === end) {
        this.end = undefined;
      }
      for (const one of [relay, sign]) {
        if (!one.isDestroyed()) {
          one.destroy();
        }
      }
    };
    // Before the page got it, the person is told.
    const fail = (): void => {
      if (!ended) {
        page.reject(new Error("The screen or its sign is gone"));
        end();
      }
    };
    this.end = end;
    // Not before: Electron counts it as visible some milliseconds before a Mac
    // shows it. One that is locked never says so, and is looked at above.
    sign.once("show", look);
    relay.once("closed", fail);
    relay.webContents.once("render-process-gone", fail);
    sign.once("closed", fail);
    sign.webContents.once("render-process-gone", fail);
    near.once("closed", end);
  }

  stop(): void {
    this.asked = undefined;
    this.end?.();
  }
}
