// Asks the person for the camera and the microphone a server's page wants
// (docs/desktop-client.md): which server it is, and then what the system asks.
import { dialog, systemPreferences } from "electron";
import type { BrowserWindow } from "electron";

import { L } from "../shared/lang";
import type { MediaKind } from "../shared/server-media";

// The system only knows the app, or, away from a Mac, asks nothing: which
// server gets the camera is asked here.
export async function askForCamera(
  window: BrowserWindow,
  server: string
): Promise<boolean> {
  const { response } = await dialog.showMessageBox(window, {
    buttons: [L("main.servers.allow"), L("main.servers.dontAllow")],
    cancelId: 1,
    defaultId: 1,
    detail: L("main.servers.cameraWhenAsked"),
    message: L("main.servers.letItUseTheCamera", { server }),
    type: "question",
  });
  return response === 0;
}

// On a Mac the system asks once for each device. Asked here, its refusal reaches
// the page as one.
async function systemGives(kinds: readonly MediaKind[]): Promise<boolean> {
  if (process.platform !== "darwin") {
    return true;
  }
  for (const kind of kinds) {
    // oxlint-disable-next-line no-await-in-loop -- one question at a time
    if (!(await systemPreferences.askForMediaAccess(kind))) {
      return false;
    }
  }
  return true;
}

export async function giveMedia(
  kinds: readonly MediaKind[],
  mayUseCamera: () => Promise<boolean>,
  answer: (given: boolean) => void
): Promise<void> {
  let given = false;
  try {
    given =
      kinds.length > 0 &&
      (!kinds.includes("camera") || (await mayUseCamera())) &&
      (await systemGives(kinds));
  } catch {
    // Not asked is not given.
  }
  answer(given);
}
