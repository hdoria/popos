// The camera and the microphone of this device: whether they can be used, what
// went wrong with one, and how the person last came into a call with them.
export type DeviceKind = "camera" | "microphone";
// What someone puts in a call. The screen is no device: it is chosen each time.
export type SharedKind = DeviceKind | "screen";

// `unsent`: the device works, and what it hears or sees didn't reach the call.
export type Trouble = "blocked" | "busy" | "insecure" | "missing" | "unsent";

export interface Wants {
  camera: boolean;
  cameraId?: string;
  microphone: boolean;
  microphoneId?: string;
}

const KEY = "tucano.call";

export const inTheApp = (): boolean => "tucanoDesktop" in window;

// The desktop app says that it gives the camera (src/preload/server.ts). One
// from before that refuses it.
const appGives = (what: "camera" | "screen"): boolean => {
  const app: unknown = Reflect.get(window, "tucanoDesktop");
  return (
    typeof app === "object" && app !== null && Reflect.get(app, what) === true
  );
};
export const cameraOffered = (): boolean => !inTheApp() || appGives("camera");

// A phone's browser can't show its screen, and has no way to ask.
export const screenOffered = (): boolean =>
  window.isSecureContext &&
  "getDisplayMedia" in navigator.mediaDevices &&
  (!inTheApp() || appGives("screen"));

// The desktop app's window closed, and it lets no camera stay on: `off` has it
// off here too, instead of broken. Returns how to stop hearing. An app from
// before doesn't tell.
export function onCameraOff(off: () => void): () => void {
  const app: unknown = Reflect.get(window, "tucanoDesktop");
  if (
    typeof app === "object" &&
    app !== null &&
    "onWindowClosed" in app &&
    typeof app.onWindowClosed === "function"
  ) {
    const stop: unknown = Reflect.apply(app.onWindowClosed, app, [off]);
    return () => {
      if (typeof stop === "function") {
        Reflect.apply(stop, undefined, []);
      }
    };
  }
  return () => {
    // Nothing was heard.
  };
}

// The app answers at once. The person waits outside the call meanwhile, so one
// that never does isn't waited for.
const ANSWER_MS = 3000;

// Whether the desktop app's window closed since this server last got the
// camera, which nobody told a page that was opening again just then. Not known,
// it did: nobody is seen without having asked to be.
export async function closedSinceCamera(): Promise<boolean> {
  if (!inTheApp()) {
    return false;
  }
  try {
    const app: unknown = Reflect.get(window, "tucanoDesktop");
    if (
      typeof app === "object" &&
      app !== null &&
      "windowClosed" in app &&
      typeof app.windowClosed === "function"
    ) {
      const closed: unknown = await Promise.race([
        Reflect.apply(app.windowClosed, app, []),
        // oxlint-disable-next-line promise/avoid-new -- a timer has a callback, not a promise
        new Promise((resolve) => {
          setTimeout(resolve, ANSWER_MS);
        }),
      ]);
      return closed !== false;
    }
  } catch {
    // The app didn't say.
  }
  return true;
}

// Outside HTTPS and localhost a browser gives a page neither.
const capture = (): MediaDevices => {
  const devices: MediaDevices | undefined = window.isSecureContext
    ? navigator.mediaDevices
    : undefined;
  if (devices === undefined) {
    throw new DOMException("", "SecurityError");
  }
  return devices;
};

export function troubleOf(error: unknown): Trouble {
  // Without it the browser hides the devices, and each caller fails its own way.
  if (!window.isSecureContext) {
    return "insecure";
  }
  const name = error instanceof Error ? error.name : "";
  if (name === "NotAllowedError") {
    return "blocked";
  }
  if (name === "NetworkError") {
    return "unsent";
  }
  return name === "NotFoundError" || name === "OverconstrainedError"
    ? "missing"
    : "busy";
}

// Undefined: they chose to show nothing, which is no trouble. A Mac that doesn't
// let the browser see the screen is told apart only by the browser's words, and
// Firefox then finds no screen at all.
export function screenTrouble(error: unknown): Trouble | undefined {
  const { message, name } =
    error instanceof Error ? error : { message: "", name: "" };
  if (name === "NotFoundError" || /by system/u.test(message)) {
    return "blocked";
  }
  if (name === "AbortError" || name === "NotAllowedError") {
    return undefined;
  }
  return name === "NetworkError" ? "unsent" : "busy";
}

export async function listen(
  kind: DeviceKind,
  id: string | undefined
): Promise<MediaStream> {
  const which = id === undefined ? true : { deviceId: id };
  return await capture().getUserMedia(
    kind === "camera" ? { video: which } : { audio: which }
  );
}

// The browser only names them once the page was let use one.
export async function devicesOf(kind: DeviceKind): Promise<MediaDeviceInfo[]> {
  const type = kind === "camera" ? "videoinput" : "audioinput";
  const all = await capture().enumerateDevices();
  return all.filter(
    (d) => d.kind === type && d.deviceId !== "" && d.label !== ""
  );
}

// Why a device that was on is off by itself. It opens none to find out: that
// could ask the person for permission in the middle of a call.
export async function whyOff(kind: DeviceKind): Promise<Trouble> {
  try {
    const type = kind === "camera" ? "videoinput" : "audioinput";
    const all = await capture().enumerateDevices();
    const own = all.filter((d) => d.kind === type);
    if (own.length === 0) {
      return "missing";
    }
    // No name: the page may not use it any more.
    return own.every((d) => d.label === "") ? "blocked" : "busy";
  } catch {
    return "busy";
  }
}

export function readWants(text: string | null): Wants | undefined {
  try {
    const said: unknown = JSON.parse(text ?? "null");
    if (typeof said !== "object" || said === null) {
      return undefined;
    }
    const all = new Map<string, unknown>(Object.entries(said));
    const cameraId = all.get("cameraId");
    const microphoneId = all.get("microphoneId");
    return {
      camera: all.get("camera") === true,
      microphone: all.get("microphone") === true,
      ...(typeof cameraId === "string" ? { cameraId } : {}),
      ...(typeof microphoneId === "string" ? { microphoneId } : {}),
    };
  } catch {
    return undefined;
  }
}

// Nobody is seen the first time without having chosen it.
export function lastWants(): Wants {
  let kept: Wants | undefined;
  try {
    kept = readWants(localStorage.getItem(KEY));
  } catch {
    // This browser keeps nothing for the page.
  }
  const wants = kept ?? { camera: false, microphone: true };
  return { ...wants, camera: wants.camera && cameraOffered() };
}

export function keepWants(wants: Wants): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(wants));
  } catch {
    // The next call starts from the usual choice.
  }
}
