// The screen a server's page asks to show in a call (docs/desktop-client.md):
// the person picks it each time, in a window of the app's own. The page gets
// what was picked, never the list, its names or its pictures.
import {
  BrowserWindow,
  desktopCapturer,
  dialog,
  session,
  shell,
  systemPreferences,
} from "electron";
import type { DesktopCapturerSource, Session, WebContents } from "electron";

import { L } from "../shared/lang";
import { PRODUCT } from "../shared/product";
import { pickerPage, pickOf } from "./screen-picker";

// The screen or window to show.
export type Shown = DesktopCapturerSource;

const PICKER = "popos-picker";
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
  const { response } = await dialog.showMessageBox(window, {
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
  picker.webContents.on("will-navigate", (event, url) => {
    event.preventDefault();
    const said = pickOf(url);
    if (said !== undefined) {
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
  return picked;
}

let choosing = false;
export async function chooseScreen(
  window: BrowserWindow,
  server: string
): Promise<Shown | undefined> {
  if (choosing) {
    return undefined;
  }
  choosing = true;
  try {
    if (!(await systemLets(window))) {
      return undefined;
    }
    const sources = await desktopCapturer.getSources({
      thumbnailSize: { height: 200, width: 320 },
      types: ["screen", "window"],
    });
    // There the system's own window asked already, and this is its answer.
    return process.platform === "linux" &&
      process.env.XDG_SESSION_TYPE === "wayland"
      ? sources[0]
      : await pick(window, server, sources);
  } finally {
    choosing = false;
  }
}

// Answers a page's request for the screen, once it may ask. Electron asks the
// same for two ways of getting it: the one that brings up the choice, whose
// handler it calls before `answer` returns, and an old one of Chromium's that
// takes the whole screen without a word. A page that tries the old one is closed
// before it gets anything.
export function screenGate(
  ses: Session,
  choose: () => Promise<Shown | undefined>
): (sender: WebContents, answer: (given: boolean) => void) => void {
  // While a page's request is being answered, and until the choice comes up.
  const waiting = new Set<"page">();
  ses.setDisplayMediaRequestHandler((_request, give) => {
    const expected = waiting.delete("page");
    void (async () => {
      let source: Shown | undefined;
      try {
        source = expected ? await choose() : undefined;
      } catch {
        // Not chosen is not given.
      }
      try {
        // Never the computer's sound, even if the page asks for it.
        give(source === undefined ? null : { video: source });
      } catch {
        // The page is gone.
      }
    })();
  });
  return (sender, answer) => {
    waiting.add("page");
    answer(true);
    if (waiting.delete("page")) {
      // oxlint-disable-next-line no-console -- the app's log is its output
      console.error(
        `[servers] ${PRODUCT.displayName} closed a page that went for the screen by itself`
      );
      sender.forcefullyCrashRenderer();
    }
  };
}
