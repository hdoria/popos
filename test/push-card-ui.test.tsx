// Choosing what this device is told of (docs/postgres-push.md): the real card
// and store, with the browser and the server replaced at their boundaries.
import { parseHTML } from "linkedom";
import { act } from "react";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { L } from "../src/shared/lang";
import type { PushLevel } from "../src/shared/push";
import type { Params } from "../src/shared/rpc";

// The folder the page is in, and its server's.
const HERE = "https://acme.example/os/";

const { document, window } = parseHTML(
  '<html><body><div id="root"></div></body></html>'
);
Object.assign(document, { oninput: null });
Object.assign(window, {
  isSecureContext: true,
  location: new URL(HERE),
  tucano: { onNavigate() {}, viewing() {} },
});
Object.assign(globalThis, {
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: window.Node,
  document,
  localStorage: { getItem: () => null, removeItem() {}, setItem() {} },
  matchMedia: () => ({
    addEventListener() {},
    matches: false,
    removeEventListener() {},
  }),
  window,
});

const KEY = Buffer.alloc(65, 4).toString("base64url");
const OTHER = Buffer.alloc(65, 5).toString("base64url");

// The browser: what it allows, and the subscription it holds.
let permission: NotificationPermission = "default";
let answer: NotificationPermission = "granted";
let subscription: { key: string; serial: number } | null = null;
let registered = false;
let serial = 0;
const unsubscribed = vi.fn<(serial: number) => void>();
const ask = vi.fn<() => Promise<NotificationPermission>>(async () => {
  await Promise.resolve();
  permission = answer;
  return answer;
});

const held = (now: { key: string; serial: number }) => ({
  options: {
    applicationServerKey: Uint8Array.from(Buffer.from(now.key, "base64url"))
      .buffer,
  },
  toJSON: () => ({
    endpoint: `https://push.example/${now.serial}`,
    keys: { auth: "auth", p256dh: "p256dh" },
  }),
  unsubscribe: async () => {
    await Promise.resolve();
    unsubscribed(now.serial);
    subscription = null;
    return true;
  },
});
const registration = {
  // Another system's, at the root of the same address, when it isn't this page's folder.
  scope: HERE,
  pushManager: {
    getSubscription: async () => {
      await Promise.resolve();
      return subscription && held(subscription);
    },
    subscribe: async (o: { applicationServerKey: Uint8Array }) => {
      await Promise.resolve();
      serial += 1;
      subscription = {
        key: Buffer.from(o.applicationServerKey).toString("base64url"),
        serial,
      };
      return held(subscription);
    },
  },
};
const worker = {
  getRegistration: async () => {
    await Promise.resolve();
    return registered ? registration : undefined;
  },
  ready: Promise.resolve(registration),
  register: vi.fn<(path: string) => Promise<typeof registration>>(async () => {
    await Promise.resolve();
    registered = true;
    if (registration.scope !== HERE) {
      // One of its own, beside the root's, which keeps what it had.
      registration.scope = HERE;
      subscription = null;
    }
    return registration;
  }),
};
const browser = (has: boolean, userAgent = "Chrome", secure = true): void => {
  vi.stubGlobal("navigator", {
    maxTouchPoints: 0,
    userAgent,
    ...(has ? { serviceWorker: worker } : {}),
  });
  Object.assign(window, { isSecureContext: secure });
  for (const name of ["Notification", "PushManager"]) {
    Reflect.deleteProperty(window, name);
  }
  if (has) {
    Object.assign(window, {
      Notification: {
        get permission() {
          return permission;
        },
        requestPermission: ask,
      },
      PushManager: Object,
    });
    vi.stubGlobal("Notification", Reflect.get(window, "Notification"));
  }
};

// The server.
let kept: PushLevel = "off";
let away = false;
const set = vi.fn<(asked: Params<"setWebPush">) => Promise<void>>();
vi.mock(import("../src/renderer/src/rpc"), async (original) => ({
  ...(await original()),
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the card asks for these two alone
  call: (async (method: string, params: Params<"setWebPush">) => {
    if (method === "webPush") {
      if (away) {
        throw new Error("offline");
      }
      return await Promise.resolve({ level: kept, publicKey: KEY });
    }
    await set(params);
    kept = params.level;
    return null;
  }) as Awaited<ReturnType<typeof original>>["call"],
}));

const { createRoot } = await import("react-dom/client");
const { PushCard } = await import("../src/renderer/src/components/PushCard");
const { refreshPush } = await import("../src/renderer/src/push");
const { setServed } = await import("../src/renderer/src/served");

let root: Root;
const serve = (...methods: ("setWebPush" | "webPush")[]): void => {
  setServed({ postgres: { methods } });
};
beforeEach(() => {
  permission = "default";
  answer = "granted";
  subscription = null;
  registered = false;
  registration.scope = HERE;
  kept = "off";
  away = false;
  set.mockReset().mockResolvedValue(undefined);
  unsubscribed.mockReset();
  ask.mockClear();
  worker.register.mockClear();
  serve("webPush", "setWebPush");
  browser(true);
  root = createRoot(document.querySelector("#root") ?? document.body);
});
afterEach(async () => {
  await act(async () => {
    await Promise.resolve();
    root.unmount();
  });
  vi.unstubAllGlobals();
});

const show = async (): Promise<void> => {
  await act(async () => {
    root.render(<PushCard />);
    await Promise.resolve();
  });
  await act(async () => {
    await new Promise((resolve) => {
      setTimeout(resolve, 5);
    });
  });
};
const words = (): string => document.querySelector("#root")?.textContent ?? "";
const chosen = (): string =>
  document.querySelector('[role="radio"][aria-checked="true"]')?.textContent ??
  "";
const choose = async (label: string): Promise<void> => {
  const button = [...document.querySelectorAll("button")].find(
    (one) => one.textContent === label
  );
  await act(async () => {
    button?.click();
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });
  });
};
const ALL = L("ui.pushCard.all");
const MINE = L("ui.pushCard.mine");
const OFF = L("ui.pushCard.off");

describe("what this device is told of", () => {
  it("is nothing until chosen, and only then the browser asks", async () => {
    await show();
    expect(chosen()).toBe(OFF);
    expect(ask).not.toHaveBeenCalled();
    expect(worker.register).not.toHaveBeenCalled();
    await choose(MINE);
    expect(ask).toHaveBeenCalledOnce();
    expect(worker.register).toHaveBeenCalledExactlyOnceWith("./sw.js");
    expect(set).toHaveBeenCalledExactlyOnceWith({
      auth: "auth",
      endpoint: `https://push.example/${serial}`,
      lang: "pt",
      level: "mine",
      p256dh: "p256dh",
    });
    expect(chosen()).toBe(MINE);
    const first = serial;
    await choose(ALL);
    expect(set).toHaveBeenLastCalledWith(
      expect.objectContaining({
        endpoint: `https://push.example/${first}`,
        level: "all",
      })
    );
    await choose(OFF);
    expect(set).toHaveBeenLastCalledWith({ level: "off" });
    expect(unsubscribed).toHaveBeenCalledExactlyOnceWith(first);
    expect(chosen()).toBe(OFF);
  });

  it("stays as it was when the person says no to the browser", async () => {
    answer = "default";
    await show();
    await choose(ALL);
    expect(set).not.toHaveBeenCalled();
    expect(chosen()).toBe(OFF);
    expect(words()).toContain(L("ui.pushCard.notAllowed"));
    answer = "denied";
    await choose(ALL);
    expect(set).not.toHaveBeenCalled();
    expect(words()).toContain(L("ui.pushCard.blocked"));
    expect(words()).not.toContain(L("ui.pushCard.notAllowed"));
  });

  it("stays as it was when the server says no", async () => {
    await show();
    set.mockRejectedValueOnce(new Error("no"));
    await choose(ALL);
    expect(chosen()).toBe(OFF);
    await choose(ALL);
    expect(chosen()).toBe(ALL);
  });

  it("says so when it can't be read, and reads it again when asked", async () => {
    permission = "granted";
    kept = "mine";
    away = true;
    await show();
    expect(words()).toContain(L("ui.peopleRoles.couldntLoad"));
    expect(document.querySelector('[role="radio"]')).toBeNull();
    await choose(L("ui.peopleRoles.tryAgain"));
    expect(words()).toContain(L("ui.peopleRoles.couldntLoad"));
    away = false;
    await choose(L("ui.peopleRoles.tryAgain"));
    expect(words()).not.toContain(L("ui.peopleRoles.couldntLoad"));
    expect(chosen()).toBe(MINE);
  });

  it("is nothing on a browser that stopped allowing it", async () => {
    kept = "all";
    await show();
    expect(chosen()).toBe(OFF);
  });

  it.each([
    ["insecure", [true, "Chrome", false]],
    ["install", [false, "Mozilla/5.0 (iPhone; CPU iPhone OS 19_0)", true]],
    ["unsupported", [false, "Chrome", true]],
  ] as const)("says why it can't be: %s", async (why, [has, agent, secure]) => {
    browser(has, agent, secure);
    await show();
    expect(words()).toContain(L(`ui.pushCard.${why}`));
    expect(document.querySelector('[role="radio"]')).toBeNull();
  });

  it("isn't offered where it isn't served, nor in the desktop app", async () => {
    serve("webPush");
    await show();
    expect(words()).toBe("");
    serve("webPush", "setWebPush");
    Object.assign(window, { tucanoDesktop: {} });
    await show();
    Reflect.deleteProperty(window, "tucanoDesktop");
    expect(words()).toBe("");
  });
});

describe("on opening the app", () => {
  it("does nothing on a device that never asked", async () => {
    permission = "granted";
    await refreshPush();
    expect(set).not.toHaveBeenCalled();
    expect(worker.register).not.toHaveBeenCalled();
  });

  it("lets go of the browser's address once it is told of nothing", async () => {
    // Another person signed in here, or this device was signed out.
    permission = "granted";
    registered = true;
    subscription = { key: KEY, serial: 90 };
    await refreshPush();
    expect(unsubscribed).toHaveBeenCalledExactlyOnceWith(90);
    expect(set).not.toHaveBeenCalled();
  });

  // Beside another system: where this server has no worker yet, the browser answers with the root's.
  it("leaves alone what another system at the root of the address is told of", async () => {
    permission = "granted";
    registered = true;
    registration.scope = "https://acme.example/";
    subscription = { key: OTHER, serial: 93 };
    await refreshPush();
    expect(unsubscribed).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
    expect(worker.register).not.toHaveBeenCalled();
    kept = "mine";
    await show();
    await choose(OFF);
    expect(set).toHaveBeenLastCalledWith({ level: "off" });
    expect(unsubscribed).toHaveBeenCalledExactlyOnceWith(serial);
    expect(serial).not.toBe(93);
  });

  // The server moved from the root into this folder: what it sends would wake the worker of whatever is there now.
  it("takes its notices from the root's worker to its own once the server moved into a folder", async () => {
    permission = "granted";
    registered = true;
    registration.scope = "https://acme.example/";
    subscription = { key: KEY, serial: 94 };
    kept = "mine";
    await refreshPush();
    expect(ask).not.toHaveBeenCalled();
    expect(unsubscribed).not.toHaveBeenCalled();
    expect(worker.register).toHaveBeenCalledExactlyOnceWith("./sw.js");
    expect(set).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        endpoint: `https://push.example/${serial}`,
        level: "mine",
      })
    );
    expect(serial).not.toBe(94);
  });

  it("tells the server the address the browser has now", async () => {
    permission = "granted";
    registered = true;
    kept = "mine";
    subscription = { key: KEY, serial: 91 };
    await refreshPush();
    expect(set).toHaveBeenLastCalledWith(
      expect.objectContaining({
        endpoint: "https://push.example/91",
        level: "mine",
      })
    );
    // Made for another key: this server's messages would never arrive.
    subscription = { key: OTHER, serial: 92 };
    await refreshPush();
    expect(unsubscribed).toHaveBeenCalledExactlyOnceWith(92);
    expect(set).toHaveBeenLastCalledWith(
      expect.objectContaining({
        endpoint: `https://push.example/${serial}`,
        level: "mine",
      })
    );
  });

  it("fails quietly", async () => {
    permission = "granted";
    registered = true;
    kept = "all";
    set.mockRejectedValueOnce(new Error("offline"));
    await expect(refreshPush()).resolves.toBeUndefined();
  });
});
