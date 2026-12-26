// Turns the camera off for every page (docs/desktop-client.md): the app's window
// closed, and nobody sees any more that it is on. Electron can't take a camera
// back from a page, which may keep a copy of it or say nothing. Chromium has the
// camera in a process of its own, and with that process gone every copy ends,
// while a call's sound, which isn't there, goes on. Chromium starts it again
// when a page next asks for a camera or for the list of them.
import { app } from "electron";

const CAMERA = "video_capture.mojom.VideoCaptureService";
// Between the page being told and it no longer mattering what it did.
const LET_IT_MS = 500;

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

export function cameraOff(): void {
  setTimeout(() => {
    for (const { pid, serviceName } of app.getAppMetrics()) {
      if (serviceName === CAMERA) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // Gone already.
        }
      }
    }
  }, LET_IT_MS);
}
