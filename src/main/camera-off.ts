// Turns the camera off for every page (docs/desktop-client.md): the app's window
// closed, and nobody sees any more that it is on. Electron can't take a camera
// back from a page, which may keep a copy of it or say nothing. Chromium has the
// camera in a process of its own, and with that process gone every copy ends,
// while a call's sound, which isn't there, goes on. Chromium starts it again by
// itself, or when a page next asks for a camera or for the list of them, and a
// camera that wasn't sending just then may go on in the new one: it is ended
// again and again, until there is a window.
import { randomInt } from "node:crypto";

import { app } from "electron";

const CAMERA = "video_capture.mojom.VideoCaptureService";
// Between the page being told and it no longer mattering what it did.
const LET_IT_MS = 500;
// Close together at first, and then for as long as it takes, further apart: a
// Mac starts that process again each time.
const CLOSE_MS = 100;
const CLOSE_TIMES = 30;
const APART_MS = 10_000;
// As a window opens, and over before anyone can turn the camera on in it: asked
// for right after that process ended, there would be no camera.
const OPENING_TIMES = 5;

// Chromium keeps the list of cameras, and asked for it as that process ends, it
// would keep an empty one: there would be no camera until the app opens again.
// Called before the app is ready.
export function keepNoCameraList(): void {
  const off = app.commandLine.getSwitchValue("disable-features");
  app.commandLine.appendSwitch(
    "disable-features",
    [off, "MediaDevicesSystemMonitorCaching"].filter(Boolean).join(",")
  );
}

function endCamera(): void {
  for (const { pid, serviceName } of app.getAppMetrics()) {
    if (serviceName === CAMERA) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Gone already.
      }
    }
  }
}

export class CameraOff {
  // Until a page gets one, there is none to turn off.
  private given = false;
  private next: NodeJS.Timeout | undefined;

  // A page is getting the camera.
  gave(): void {
    this.given = true;
    this.stop();
  }

  // The window closed.
  start(): void {
    this.stop();
    if (this.given) {
      this.after(LET_IT_MS, 1, Infinity);
    }
  }

  // Another is about to open.
  finish(): void {
    if (this.next !== undefined) {
      this.end(1, OPENING_TIMES);
    }
  }

  private stop(): void {
    clearTimeout(this.next);
    this.next = undefined;
  }

  private end(time: number, times: number): void {
    endCamera();
    this.stop();
    if (time < times) {
      const gap = time < CLOSE_TIMES ? CLOSE_MS : APART_MS;
      // Never at a time that a page could know.
      this.after(randomInt(gap / 2, gap + gap / 2), time + 1, times);
    }
  }

  private after(ms: number, time: number, times: number): void {
    this.next = setTimeout(() => {
      this.end(time, times);
    }, ms);
  }
}
