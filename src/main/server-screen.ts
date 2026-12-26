// The screen a server's page asks to show in a call (docs/desktop-client.md):
// the person picks it each time, in a window of the app's own. The page gets
// what was picked, never the list, its names or its pictures.
import {
  BrowserWindow,
  desktopCapturer,
  session,
  shell,
  systemPreferences,
} from "electron";
import type { DesktopCapturerSource, Session, WebContents } from "electron";

import { L } from "../shared/lang";
import { PRODUCT } from "../shared/product";
import { askOver } from "./ask-over";
import { pickerPage, pickOf } from "./screen-picker";
import type { SharedFrame } from "./screen-share";

// The screen or window to show.
export type Shown = DesktopCapturerSource;

const PICKER = "popos-picker";
// A click or a key meant for what was there before the choices came up.
const TOO_SOON_MS = 700;
const MAC_SETTINGS =
  "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

// A Mac only lets the app see the screen after the person allows it in the
// system's settings, and the app opens again. Asking for the list is what puts
// the app among those the settings show.
async function systemLets(window: BrowserWindow): Promise<boolean> {
  if (
    process.platform !== "darwin" ||
    systemPreferences.getMediaAccessStatus("screen") === "granted"
  ) {
    return true;
  }
  const response = await askOver(window, {
    buttons: [L("main.servers.openSettings"), L("main.servers.cancel")],
    cancelId: 1,
    defaultId: 0,
    detail: L("main.servers.allowTheScreenInSettings"),
    message: L("main.servers.theMacHidesTheScreen"),
    type: "info",
  });
  if (response === 0) {
    try {
      await desktopCapturer.getSources({ types: ["screen"] });
    } catch {
      // Refused, as expected.
    }
    await shell.openExternal(MAC_SETTINGS);
  }
  return false;
}

async function pick(
  parent: BrowserWindow,
  server: string,
  sources: readonly Shown[]
): Promise<Shown | undefined> {
  const page = pickerPage(
    server,
    sources.map(({ id, name, thumbnail }) => ({
      name,
      screen: id.startsWith("screen:"),
      ...(thumbnail.isEmpty()
        ? {}
        : {
            picture: `data:image/jpeg;base64,${thumbnail.toJPEG(75).toString("base64")}`,
          }),
    }))
  );
  // Too long for a data: address, with many windows open.
  const ses = session.fromPartition(PICKER);
  if (ses.protocol.isProtocolHandled(PICKER)) {
    ses.protocol.unhandle(PICKER);
  }
  ses.protocol.handle(
    PICKER,
    () =>
      new Response(page, {
        headers: { "content-type": "text/html; charset=utf-8" },
      })
  );
  const picker = new BrowserWindow({
    fullscreenable: false,
    height: 560,
    maximizable: false,
    minimizable: false,
    modal: true,
    parent,
    show: false,
    title: L("main.servers.chooseWhatToShow"),
    webPreferences: { javascript: false, sandbox: true, session: ses },
    width: 760,
  });
  picker.removeMenu();
  let picked: Shown | undefined;
  let since = Number.POSITIVE_INFINITY;
  picker.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    const said = pickOf(url);
    const soon = performance.now() - since < TOO_SOON_MS;
    if (said === "cancel" || (said !== undefined && !soon)) {
      picked = said === "cancel" ? undefined : sources[said];
      picker.close();
    }
  });
  picker.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  picker.webContents.on("before-input-event", (_event, { key }) => {
    if (key === "Escape") {
      picker.close();
    }
  });
  picker.once("ready-to-show", () => {
    picker.show();
    since = performance.now();
  });
  // oxlint-disable-next-line promise/avoid-new -- the window tells by an event
  const closed = new Promise<void>((resolve) => {
    picker.once("closed", resolve);
  });
  try {
    await picker.loadURL(`${PICKER}://choose/`);
  } catch {
    // Closed before it came.
    if (!picker.isDestroyed()) {
      picker.destroy();
    }
  }
  await closed;
  // With the pictures of everything the person has open.
  ses.protocol.unhandle(PICKER);
  return picked;
}

// The page is only told that it got nothing, as when the person cancels.
export async function sayNotShared(window: BrowserWindow): Promise<void> {
  await askOver(window, {
    detail: L("main.servers.pickAnother"),
    message: L("main.servers.couldntShareIt"),
    type: "warning",
  });
}

export async function chooseScreen(
  window: BrowserWindow,
  server: string
): Promise<Shown | undefined> {
  if (!(await systemLets(window))) {
    return undefined;
  }
  const sources = await desktopCapturer.getSources({
    thumbnailSize: { height: 200, width: 320 },
    types: ["screen", "window"],
  });
  // Closed meanwhile, the choice would come up by itself, with nobody to close it.
  if (window.isDestroyed()) {
    return undefined;
  }
  // Also on Wayland, where the system's own window asked already: whether it did
  // can't be told, and the first of a list nobody saw may be the whole screen.
  return await pick(window, server, sources);
}

// Answers a page's request for the screen, once it may ask. Electron asks the
// same for two ways of getting it: the one that brings up the choice, whose
// handler it calls before `answer` returns, and an old one of Chromium's that
// takes the whole screen without a word. A page that tries the old one is closed
// before it gets anything.
export function screenGate(
  ses: Session,
  choose: () => Promise<SharedFrame | undefined>
): (sender: WebContents, answer: (given: boolean) => void) => void {
  // The page whose request is being answered, until the choice comes up.
  const waiting = new Set<WebContents>();
  ses.setDisplayMediaRequestHandler((_request, give) => {
    const asked = waiting.size > 0;
    waiting.clear();
    void (async () => {
      let frame: SharedFrame | undefined;
      try {
        frame = asked ? await choose() : undefined;
      } catch {
        // Not chosen is not given.
      }
      try {
        // Never the computer's sound, even if the page asks for it.
        give(frame === undefined ? null : { video: frame });
      } catch {
        // The page is gone.
      }
    })();
  });
  return (sender, answer) => {
    waiting.add(sender);
    answer(true);
    if (waiting.delete(sender)) {
      // oxlint-disable-next-line no-console -- the app's log is its output
      console.error(
        `[servers] ${PRODUCT.displayName} closed a page that went for the screen by itself`
      );
      sender.forcefullyCrashRenderer();
    }
  };
}
