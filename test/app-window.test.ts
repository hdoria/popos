// The desktop app from its entry (src/main/index.ts), as far as its window goes:
// what closing it, hiding it and opening it again tell the servers' pages. And
// how such a page hears of it (src/preload/server.ts).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout } from "node:timers/promises";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const fake = vi.hoisted(() => ({
  exposed: new Map<string, object>(),
  // What the app answers a page's questions with.
  handled: new Map<string, (event: object) => unknown>(),
  // Whether the page gets no camera until the person touches it.
  held: false,
  said: [] as string[],
  switches: [] as string[],
}));

// Takes any call, and answers with itself.
const { anything, telling } = vi.hoisted(() => ({
  anything: (): object => {
    const all: object = new Proxy(vi.fn<() => void>(), {
      apply: () => all,
      construct: () => all,
      get: (_target, name) => (name === "then" ? undefined : all),
    });
    return all;
  },
  // Something that says when things happen to it, as Electron's do.
  telling: () => {
    const heard: [string, (...said: unknown[]) => void][] = [];
    const on = (
      event: string,
      listener: (...said: unknown[]) => void
    ): void => {
      heard.push([event, listener]);
    };
    return {
      on,
      once: on,
      removeListener: (_event: string, listener: unknown): void => {
        heard.splice(
          heard.findIndex(([, one]) => one === listener),
          1
        );
      },
      say: (event: string): void => {
        for (const [name, listener] of heard) {
          if (name === event) {
            listener({}, null);
          }
        }
      },
    };
  },
}));

const app = telling();
const page = telling();
const windows: ReturnType<typeof telling>[] = [];
// Where the person's touches in a server's page reach its preload.
const touched = new EventTarget();
vi.mock(import("electron"), () => {
  const rest = anything();
  Object.assign(app, {
    commandLine: {
      appendSwitch: (name: string, value: string) => {
        fake.switches.push(`${name}=${value}`);
      },
      getSwitchValue: () => "",
      hasSwitch: () => true,
    },
    getAppPath: () => process.cwd(),
    getPreferredSystemLanguages: () => ["en"],
    getVersion: () => "1.0.0",
    isPackaged: false,
    isReady: () => true,
    quit: vi.fn<() => void>(),
    requestSingleInstanceLock: () => true,
    setAboutPanelOptions: vi.fn<() => void>(),
    setAppUserModelId: vi.fn<() => void>(),
    setName: vi.fn<() => void>(),
    whenReady: async () => {
      await Promise.resolve();
    },
  });
  const electron: unknown = {
    // oxlint-disable-next-line eslint/prefer-arrow-callback -- made with `new`, which an arrow refuses
    BrowserWindow: vi.fn<() => object>(function made() {
      const one = {
        ...telling(),
        getNormalBounds: () => ({}),
        isDestroyed: () => false,
        isMaximized: () => false,
        loadURL: async () => {
          await Promise.resolve();
        },
        webContents: {
          ...telling(),
          setWindowOpenHandler: vi.fn<() => void>(),
        },
      };
      windows.push(one);
      return one;
    }),
    Menu: rest,
    Notification: { isSupported: () => false },
    Tray: rest,
    app,
    clipboard: rest,
    contextBridge: {
      exposeInMainWorld: (name: string, given: object) => {
        fake.exposed.set(name, given);
      },
    },
    dialog: rest,
    ipcMain: {
      handle: (channel: string, answer: (event: object) => unknown) => {
        fake.handled.set(channel, answer);
      },
      on: vi.fn<() => void>(),
    },
    ipcRenderer: {
      ...page,
      invoke: async (channel: string) =>
        await Promise.resolve(channel === "server:camera-held" && fake.held),
    },
    nativeImage: rest,
    powerMonitor: rest,
    protocol: rest,
    safeStorage: rest,
    screen: { getAllDisplays: () => [] },
    session: rest,
    shell: rest,
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in for what the entry uses
  return electron as typeof import("electron");
});
vi.mock(import("../src/main/servers"), () => {
  const servers: unknown = {
    BUTTONS_IN_BAR: { x: 0, y: 0 },
    // oxlint-disable-next-line eslint/prefer-arrow-callback -- made with `new`, which an arrow refuses
    Servers: vi.fn<() => object>(function made() {
      return {
        cameraHeld: () => fake.held,
        list: () => [],
        menu: () => [],
        place: vi.fn<() => void>(),
        restore: vi.fn<() => void>(),
        serverOf: (_page: unknown, url: string) =>
          url === "https://ana.example.com/" ? "ana" : undefined,
        windowClosed: () => fake.said.push("closed"),
        windowOpening: () => fake.said.push("opening"),
      };
    }),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in for what the entry uses
  return servers as typeof import("../src/main/servers");
});
vi.mock(import("../src/main/updates"), () => {
  const updates: unknown = {
    // oxlint-disable-next-line eslint/prefer-arrow-callback -- made with `new`, which an arrow refuses
    Updates: vi.fn<() => object>(function made() {
      return { start: vi.fn<() => void>() };
    }),
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in for what the entry uses
  return updates as typeof import("../src/main/updates");
});

let dir = "";
beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "popos-app-window-"));
  vi.stubEnv("TUCANO_DATA", dir);
  vi.stubGlobal("addEventListener", touched.addEventListener.bind(touched));
  vi.stubGlobal(
    "removeEventListener",
    touched.removeEventListener.bind(touched)
  );
  Object.assign(app, { setPath: vi.fn<() => void>() });
  await import("../src/main/index");
  await setTimeout(0);
});

afterAll(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  rmSync(dir, { force: true, recursive: true });
});

// A server's page, once it listens. `meanwhile`: before the app's answer to
// whether the camera is held gets there.
const listening = async (meanwhile?: () => void) => {
  await import("../src/preload/server");
  const given = fake.exposed.get("tucanoDesktop");
  const hear: unknown = given && Reflect.get(given, "onWindowClosed");
  if (typeof hear !== "function") {
    throw new TypeError("The page has no way to hear it");
  }
  const off = vi.fn<() => void>();
  const stop: unknown = Reflect.apply(hear, given, [off]);
  meanwhile?.();
  await setTimeout(0);
  return {
    off,
    stop: () => {
      if (typeof stop === "function") {
        Reflect.apply(stop, undefined, []);
      }
    },
  };
};

describe("the app's window", () => {
  it("tells the servers when its window closes and before it opens again, and nothing when it only hides", () => {
    expect(windows).toHaveLength(1);
    expect(fake.said).toStrictEqual(["opening"]);
    for (const event of ["hide", "minimize", "blur"]) {
      windows[0]?.say(event);
    }
    expect(fake.said).toStrictEqual(["opening"]);
    windows[0]?.say("closed");
    expect(fake.said).toStrictEqual(["opening", "closed"]);
    app.say("activate");
    expect(windows).toHaveLength(2);
    expect(fake.said).toStrictEqual(["opening", "closed", "opening"]);
  });

  it("has Chromium keep no list of cameras, which would end empty with them off", () => {
    expect(fake.switches).toContain(
      "disable-features=MediaDevicesSystemMonitorCaching"
    );
  });

  it("lets a server's page hear that the window closed, until it stops listening", async () => {
    const { off, stop } = await listening();
    expect(off).not.toHaveBeenCalled();
    page.say("server:window-closed");
    expect(off).toHaveBeenCalledOnce();
    stop();
    page.say("server:window-closed");
    expect(off).toHaveBeenCalledOnce();
  });

  it("says whether the camera is held to a server's own page, and to nothing else", () => {
    fake.held = true;
    const askedBy = (url: string): unknown => {
      const mainFrame = { url };
      return fake.handled.get("server:camera-held")?.({
        sender: { mainFrame },
        senderFrame: mainFrame,
      });
    };
    expect(askedBy("https://ana.example.com/")).toBeTruthy();
    expect(askedBy("https://elsewhere.example.com/")).toBeFalsy();
    fake.held = false;
    expect(askedBy("https://ana.example.com/")).toBeFalsy();
  });

  it("tells a page that wasn't listening yet as the window closed", async () => {
    fake.held = true;
    const { off, stop } = await listening();
    expect(off).toHaveBeenCalledOnce();
    stop();
    fake.held = false;
  });

  it.each(["pointerdown", "keydown"])(
    "leaves alone the camera of who touched the page before the answer got there, by %s",
    async (touch) => {
      fake.held = true;
      const { off, stop } = await listening(() => {
        touched.dispatchEvent(new Event(touch));
      });
      expect(off).not.toHaveBeenCalled();
      page.say("server:window-closed");
      expect(off).toHaveBeenCalledOnce();
      stop();
      fake.held = false;
    }
  );

  it("tells a page whose window closed right after that touch, before the answer", async () => {
    fake.held = true;
    const { off, stop } = await listening(() => {
      touched.dispatchEvent(new Event("pointerdown"));
      page.say("server:window-closed");
    });
    expect(off).toHaveBeenCalledOnce();
    stop();
    fake.held = false;
  });

  it("goes by the touches after the question alone", async () => {
    fake.held = true;
    const { stop } = await listening();
    touched.dispatchEvent(new Event("pointerdown"));
    stop();
    const again = await listening();
    expect(again.off).toHaveBeenCalledOnce();
    again.stop();
    fake.held = false;
  });
});
