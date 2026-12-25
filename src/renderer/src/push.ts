// This browser told of what arrives while the app is closed
// (docs/postgres-push.md): whether it can be, its subscription, and what the
// server keeps of it. The worker is /sw.js (src/server/push-worker.ts).
import { lang } from "../../shared/lang";
import type { PushLevel, PushSubscribed } from "../../shared/push";
import { call } from "./rpc";
import { serves } from "./served";

// Why this browser can't be told, or that it can.
export type PushPlace =
  | "blocked"
  | "insecure"
  | "install"
  | "ready"
  | "unsupported";

// The desktop app has no browser service that could wake it for a notice.
export const offersPush = (): boolean =>
  serves("webPush", "setWebPush") && !("tucanoDesktop" in window);

// An iPad says it is a Mac, one with a touch screen.
const isIos = (): boolean =>
  /iPhone|iPad|iPod/u.test(navigator.userAgent) ||
  (navigator.userAgent.includes("Macintosh") && navigator.maxTouchPoints > 1);

export function pushPlace(): PushPlace {
  if (!window.isSecureContext) {
    return "insecure";
  }
  if (
    !("serviceWorker" in navigator) ||
    !("PushManager" in window) ||
    !("Notification" in window)
  ) {
    // An iPhone only has them once the page is on its Home Screen.
    return isIos() ? "install" : "unsupported";
  }
  return Notification.permission === "denied" ? "blocked" : "ready";
}

export const pushAllowed = (): boolean =>
  pushPlace() === "ready" && Notification.permission === "granted";

const bytesOf = (key: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    atob(key.replaceAll("-", "+").replaceAll("_", "/")),
    (char) => char.codePointAt(0) ?? 0
  );

const sameKey = (one: PushSubscription, key: Uint8Array): boolean => {
  const own = one.options.applicationServerKey;
  if (own === null) {
    return false;
  }
  const bytes = new Uint8Array(own);
  return bytes.length === key.length && bytes.every((b, i) => b === key[i]);
};

// One change at a time: an opening that finds nothing to be told of must not
// undo what the person just chose.
let last: Promise<unknown> = Promise.resolve();
async function inTurn<T>(job: () => Promise<T>): Promise<T> {
  const before = last;
  const work = (async () => {
    try {
      await before;
    } catch {
      // Whoever asked for that one was told.
    }
    return await job();
  })();
  last = work;
  return await work;
}

// This server's worker. In a folder of an address, where it has none yet the
// browser answers with the one at the root: another system's, not to be touched.
const ours = async (): Promise<ServiceWorkerRegistration | undefined> => {
  const worker = await navigator.serviceWorker.getRegistration("./");
  const folder = new URL("./", window.location.href).href;
  return worker?.scope === folder ? worker : undefined;
};

const mine = async (): Promise<PushSubscription | undefined> => {
  const worker = await ours();
  return (await worker?.pushManager.getSubscription()) ?? undefined;
};

// Subscribed with this server's key, again if it had another's: an address
// made for one key takes no message signed with another.
async function subscribed(publicKey: string): Promise<PushSubscribed> {
  const { pushManager } = await navigator.serviceWorker.register("./sw.js");
  await navigator.serviceWorker.ready;
  const key = bytesOf(publicKey);
  let had = await pushManager.getSubscription();
  if (had && !sameKey(had, key)) {
    await had.unsubscribe();
    had = null;
  }
  const now =
    had ??
    (await pushManager.subscribe({
      applicationServerKey: key,
      userVisibleOnly: true,
    }));
  const { endpoint = "", keys = {} } = now.toJSON();
  const { auth = "", p256dh = "" } = keys;
  return { auth, endpoint, p256dh };
}

async function listen(
  level: Exclude<PushLevel, "off">,
  publicKey: string
): Promise<void> {
  const address = await subscribed(publicKey);
  await call("setWebPush", { ...address, lang: lang(), level });
}

// What this device is told of now. A browser that stopped allowing it is told
// of nothing, whatever the server still keeps.
export async function pushLevel(): Promise<PushLevel> {
  const { level } = await call("webPush");
  return pushAllowed() ? level : "off";
}

// Changed by the person, from a click: only there may a browser ask whether it
// is allowed. False when they, or the browser, said no.
export async function choosePush(level: PushLevel): Promise<boolean> {
  if (level === "off") {
    await inTurn(async () => {
      await call("setWebPush", { level });
      const had = await mine();
      await had?.unsubscribe();
    });
    return true;
  }
  if ((await Notification.requestPermission()) !== "granted") {
    return false;
  }
  await inTurn(async () => {
    const { publicKey } = await call("webPush");
    await listen(level, publicKey);
  });
  return true;
}

// On each opening, and once the language changes: the browser may have a new
// address, and a device signed out of here has nothing more to be told. One that
// is told but has no worker here chose it before the server moved into this
// folder: its notices still wake the worker at the root, another system's now,
// until this one takes their place.
async function refreshed(): Promise<void> {
  if (!offersPush() || !pushAllowed()) {
    return;
  }
  const { level, publicKey } = await call("webPush");
  if (level === "off") {
    const had = await mine();
    await had?.unsubscribe();
    return;
  }
  await listen(level, publicKey);
}

export async function refreshPush(): Promise<void> {
  try {
    await inTurn(refreshed);
  } catch {
    // The next opening tries again.
  }
}
