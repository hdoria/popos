// Asks the person for the camera and the microphone a server's page wants
// (docs/desktop-client.md): which server it is, and then what the system asks.
import { systemPreferences } from "electron";
import type { BrowserWindow, InputEvent, WebContents } from "electron";

import { L } from "../shared/lang";
import type { MediaKind } from "../shared/server-media";
import { askOver } from "./ask-over";

// The system only knows the app, or, away from a Mac, asks nothing: which
// server gets the camera is asked here.
export async function askForCamera(
  window: BrowserWindow,
  server: string
): Promise<boolean> {
  const response = await askOver(window, {
    buttons: [L("main.servers.allow"), L("main.servers.dontAllow")],
    cancelId: 1,
    defaultId: 1,
    detail: L("main.servers.cameraWhenAsked"),
    message: L("main.servers.letItUseTheCamera", { server }),
    type: "question",
  });
  return response === 0;
}

// What only the person does in a page: its own script can't make one of these.
const TOUCHES = new Set<InputEvent["type"]>([
  "gestureTap",
  "keyDown",
  "mouseDown",
  "rawKeyDown",
  "touchStart",
]);

// The servers told no, until the person does something in their page again: it
// can't ask over and over.
export class Refusals {
  private readonly held = new Set<string>();

  holds(server: string): boolean {
    return this.held.has(server);
  }

  hold(server: string): void {
    this.held.add(server);
  }

  // Every page of a server's, from the start: the one that asked may be gone,
  // and another in its place, by the time the person answers.
  watch(server: string, page: WebContents): void {
    page.on("input-event", (_event, { type }) => {
      if (TOUCHES.has(type)) {
        this.held.delete(server);
      }
    });
  }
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
  // `seen`: the page is on screen, which it may have left while they answered.
  {
    gotCamera,
    mayUseCamera,
    seen,
  }: {
    gotCamera: () => void;
    mayUseCamera: () => Promise<boolean>;
    seen: () => boolean;
  },
  answer: (given: boolean) => void
): Promise<void> {
  const camera = kinds.includes("camera");
  let given = false;
  try {
    given =
      kinds.length > 0 &&
      (!camera || (await mayUseCamera())) &&
      (await systemGives(kinds)) &&
      (!camera || seen());
  } catch {
    // Not asked is not given.
  }
  if (given && camera) {
    gotCamera();
  }
  answer(given);
}
