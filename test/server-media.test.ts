// The camera and the microphone in the desktop app: only the server's own page
// gets the camera, and only after the person let that server, once.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLang } from "../src/shared/lang";
import { mediaGiven } from "../src/shared/server-media";
import { latch } from "./helpers/latch";

interface Details {
  isMainFrame: boolean;
  mediaTypes?: string[];
  requestingUrl: string;
}
type Handler = (
  sender: unknown,
  permission: string,
  done: (given: boolean) => void,
  details: Details
) => void;

type Listener = (event: object, ...details: unknown[]) => void;

// A page, as far as these tests go.
const contents = () => {
  const on = vi.fn<(event: string, listener: Listener) => void>();
  return {
    close: vi.fn<() => void>(),
    focus: vi.fn<() => void>(),
    isDestroyed: () => false,
    // It answers at once.
    loadURL: async (url: string): Promise<void> => {
      for (const [event, listener] of on.mock.calls) {
        if (event === "did-navigate") {
          listener({}, url, 200);
        }
      }
      await Promise.resolve();
    },
    on,
    send: vi.fn<(channel: string, said: unknown) => void>(),
    setWindowOpenHandler: vi.fn<() => void>(),
  };
};

const fake = vi.hoisted(() => ({
  // Until when the person thinks about it.
  answering: Promise.resolve(),
  asked: [] as string[],
  // How each question was put.
  buttons: [] as unknown[],
  handlers: new Map<string, unknown>(),
  // What the person answers, and what the system does.
  says: 0,
  switches: new Map<string, string>(),
  system: true,
  systemAnswering: Promise.resolve(),
  systemAsked: [] as string[],
  views: [] as ReturnType<typeof contents>[],
}));

// Hoisted with the mock that uses it.
const { sessionOf } = vi.hoisted(() => ({
  sessionOf: (name: string): unknown => ({
    cookies: { on: vi.fn<() => void>(), set: vi.fn<() => void>() },
    on: vi.fn<() => void>(),
    setDevicePermissionHandler: vi.fn<() => void>(),
    setPermissionCheckHandler: vi.fn<() => void>(),
    setPermissionRequestHandler: (handler: unknown): void => {
      fake.handlers.set(name, handler);
    },
  }),
}));

vi.mock(import("electron"), () => {
  const sessions = new Map<string, unknown>();
  const electron: unknown = {
    BrowserWindow: vi.fn<() => void>(),
    app: {
      commandLine: {
        appendSwitch: (name: string, value: string): void => {
          fake.switches.set(name, value);
        },
        getSwitchValue: (name: string): string => fake.switches.get(name) ?? "",
      },
      getAppMetrics: () => [
        { pid: 11, type: "Browser" },
        { pid: 12, serviceName: "audio.mojom.AudioService" },
        { pid: 13, serviceName: "video_capture.mojom.VideoCaptureService" },
      ],
    },
    WebContentsView: class {
      setBounds = vi.fn<() => void>();
      webContents = contents();
      constructor() {
        fake.views.push(this.webContents);
      }
    },
    dialog: {
      showMessageBox: async (
        _window: unknown,
        { message, ...asks }: { message: string }
      ) => {
        fake.asked.push(message);
        fake.buttons.push(asks);
        await fake.answering;
        return { response: fake.says };
      },
    },
    session: {
      fromPartition: (name: string): unknown => {
        const known = sessions.get(name) ?? sessionOf(name);
        sessions.set(name, known);
        return known;
      },
    },
    shell: {},
    systemPreferences: {
      askForMediaAccess: async (kind: string) => {
        fake.systemAsked.push(kind);
        await fake.systemAnswering;
        return fake.system;
      },
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in for what servers.ts uses
  return electron as typeof import("electron");
});

const { BrowserWindow } = await import("electron");
const { keepNoCameraList } = await import("../src/main/camera-off");
const { Servers } = await import("../src/main/servers");

const ANA = "https://ana.example.com";
const BIA = "https://bia.example.com";
const window = Object.assign(new BrowserWindow(), {
  contentView: {
    addChildView: vi.fn<() => void>(),
    removeChildView: vi.fn<() => void>(),
  },
  getContentBounds: () => ({ height: 800, width: 1000 }),
  isDestroyed: () => false,
  isMinimized: vi.fn<() => boolean>(),
  isVisible: vi.fn<() => boolean>(),
  setTitle: vi.fn<() => void>(),
  setWindowButtonPosition: vi.fn<() => void>(),
});

let dir = "";
let servers: InstanceType<typeof Servers>;
const file = (): string => path.join(dir, "servers.json");
const open = async (): Promise<void> => {
  fake.handlers.clear();
  fake.views.length = 0;
  servers = new Servers({
    changed: vi.fn<() => void>(),
    dataDir: () => dir,
    seal: (text) => text,
    showLocal: vi.fn<() => void>(),
    unseal: () => "token",
    window: () => window,
  });
  await servers.show("bia");
  await servers.show("ana");
};
// What Electron says of a page.
type Contents = ReturnType<typeof contents> | undefined;
const say = (page: Contents, said: string, ...details: unknown[]): void => {
  for (const [event, listener] of page?.on.mock.calls ?? []) {
    if (event === said) {
      listener({}, ...details);
    }
  }
};
// The person does something in the page on screen, or only moves over it.
const input = (type: string): void => {
  say(fake.views.at(-1), "input-event", { type });
};
const pageOf = (id: string): Contents => fake.views[id === "bia" ? 0 : 1];

async function ask(
  id: string,
  mediaTypes: string[],
  more: Partial<Details> & { sender?: unknown } = {}
): Promise<boolean> {
  const { sender = pageOf(id), ...details } = more;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- kept by the stand-in above
  const handler = fake.handlers.get(`persist:server-${id}`) as Handler;
  // oxlint-disable-next-line promise/avoid-new -- Electron answers by a callback
  return await new Promise((resolve) => {
    handler(sender, "media", resolve, {
      isMainFrame: true,
      mediaTypes,
      requestingUrl: `${id === "ana" ? ANA : BIA}/`,
      ...details,
    });
  });
}

const { platform } = process;
const on = (value: string): void => {
  Object.defineProperty(process, "platform", { value });
};

beforeEach(async () => {
  setLang("en");
  window.isMinimized.mockReturnValue(false);
  window.isVisible.mockReturnValue(true);
  fake.asked.length = 0;
  fake.buttons.length = 0;
  fake.systemAsked.length = 0;
  fake.answering = Promise.resolve();
  fake.says = 0;
  fake.system = true;
  fake.systemAnswering = Promise.resolve();
  on("linux");
  dir = mkdtempSync(path.join(tmpdir(), "popos-server-media-"));
  writeFileSync(
    file(),
    JSON.stringify([
      { id: "ana", origin: ANA, token: "sealed" },
      { id: "bia", origin: BIA, token: "sealed" },
    ])
  );
  await open();
});

afterEach(() => {
  on(platform);
  rmSync(dir, { force: true, recursive: true });
});

describe("the devices a server's page gets", () => {
  const own = { origin: ANA, own: true };
  const page = { frameUrl: `${ANA}/`, mainFrame: true };

  it("gives its own page both", () => {
    expect(
      mediaGiven({ ...page, types: ["audio", "video"] }, own)
    ).toStrictEqual(["microphone", "camera"]);
  });

  it.each([
    ["a frame inside it", { ...page, mainFrame: false }, own],
    ["an agent's page", { ...page, frameUrl: `${ANA}/preview/5173/` }, own],
    ["any other address", { ...page, frameUrl: `${ANA}/doc/1` }, own],
    ["a window of its own", page, { ...own, own: false }],
  ])("gives %s the microphone, never the camera", (_who, asking, where) => {
    expect(mediaGiven({ ...asking, types: ["audio"] }, where)).toStrictEqual([
      "microphone",
    ]);
    expect(mediaGiven({ ...asking, types: ["video"] }, where)).toStrictEqual(
      []
    );
    expect(
      mediaGiven({ ...asking, types: ["audio", "video"] }, where)
    ).toStrictEqual([]);
  });

  it("gives another address nothing, nor what it doesn't know", () => {
    const other = { ...page, frameUrl: `${BIA}/` };
    expect(mediaGiven({ ...other, types: ["audio"] }, own)).toStrictEqual([]);
    expect(
      mediaGiven({ ...page, frameUrl: "", types: ["audio"] }, own)
    ).toStrictEqual([]);
    expect(mediaGiven({ ...page, types: ["screen"] }, own)).toStrictEqual([]);
  });
});

describe("the question about a server's camera", () => {
  it("is asked once for each server, by its address, and kept", async () => {
    await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    expect(fake.asked).toStrictEqual(["Let ana.example.com use your camera?"]);
    await open();
    await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    expect(fake.asked).toHaveLength(1);
    await servers.show("bia");
    await expect(ask("bia", ["video"])).resolves.toBeTruthy();
    expect(fake.asked.at(-1)).toBe("Let bia.example.com use your camera?");
  });

  it("is one, however many times the page asks meanwhile", async () => {
    const both = [ask("ana", ["video"]), ask("ana", ["video"])];
    await expect(Promise.all(both)).resolves.toStrictEqual([true, true]);
    expect(fake.asked).toHaveLength(1);
  });

  it("gives the camera for its own button alone, and no other way of closing it", async () => {
    // One is Esc, the other no button at all.
    for (const says of [1, 2]) {
      fake.says = says;
      // oxlint-disable-next-line no-await-in-loop -- one question after the other
      await expect(ask("ana", ["video"])).resolves.toBeFalsy();
      input("mouseDown");
    }
    expect(fake.buttons[0]).toMatchObject({
      buttons: ["Allow", "Don't allow"],
      cancelId: 1,
      defaultId: 1,
    });
    expect(readFileSync(file(), "utf-8")).not.toContain("camera");
  });

  it("answered no, is asked again only after the person does something there", async () => {
    fake.says = 1;
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    fake.says = 0;
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    input("mouseMove");
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    expect(fake.asked).toHaveLength(1);
    input("mouseDown");
    await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    expect(fake.asked).toHaveLength(2);
  });

  it.each([
    [
      "its page crashed",
      async (): Promise<void> => {
        say(pageOf("ana"), "render-process-gone");
        await servers.show("ana");
      },
    ],
    [
      "the server was paired again",
      async (): Promise<void> => {
        await servers.keep(ANA, "another");
      },
    ],
  ])("answered no after %s, listens to the new page", async (_why, again) => {
    const answer = latch();
    fake.answering = answer.opened;
    fake.says = 1;
    const old = ask("ana", ["video"]);
    await again();
    const sender = fake.views.at(-1);
    expect(sender).not.toBe(pageOf("ana"));
    answer.open();
    await expect(old).resolves.toBeFalsy();
    await expect(ask("ana", ["video"], { sender })).resolves.toBeFalsy();
    expect(fake.asked).toHaveLength(1);
    fake.says = 0;
    input("mouseDown");
    await expect(ask("ana", ["video"], { sender })).resolves.toBeTruthy();
    expect(fake.asked).toHaveLength(2);
  });

  it("answered no for one server, is asked still for another", async () => {
    fake.says = 1;
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    fake.says = 0;
    await servers.show("bia");
    await expect(ask("bia", ["video"])).resolves.toBeTruthy();
    expect(fake.asked).toHaveLength(2);
  });

  it("is one at a time, even when the server changes its own access", async () => {
    const answer = latch();
    fake.answering = answer.opened;
    const first = ask("ana", ["video"]);
    const saved = readFileSync(file(), "utf-8");
    writeFileSync(file(), saved.replaceAll('"sealed"', '"changed"'));
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    expect(fake.asked).toHaveLength(1);
    answer.open();
    await expect(first).resolves.toBeFalsy();
  });

  it("answered after the server was paired again, lets the new access nothing", async () => {
    const answer = latch();
    fake.answering = answer.opened;
    const old = ask("ana", ["video"]);
    await servers.keep(ANA, "another");
    answer.open();
    await expect(old).resolves.toBeFalsy();
    expect(readFileSync(file(), "utf-8")).not.toContain("camera");
    const sender = fake.views.at(-1);
    await expect(ask("ana", ["video"], { sender })).resolves.toBeTruthy();
    expect(fake.asked).toHaveLength(2);
  });

  it("never comes from a server out of sight, nor gives it the camera it may have", async () => {
    await expect(ask("bia", ["video"])).resolves.toBeFalsy();
    expect(fake.asked).toStrictEqual([]);
    await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    window.isVisible.mockReturnValue(false);
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    window.isVisible.mockReturnValue(true);
    window.isMinimized.mockReturnValue(true);
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    window.isMinimized.mockReturnValue(false);
    await servers.show("bia");
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    await servers.show("ana");
    await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    expect(fake.asked).toHaveLength(1);
  });

  it("gives no camera to a server the person left before answering", async () => {
    const answer = latch();
    fake.answering = answer.opened;
    const asked = ask("ana", ["video"]);
    await servers.show("bia");
    answer.open();
    await expect(asked).resolves.toBeFalsy();
    // They did say yes to it.
    await servers.show("ana");
    await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    expect(fake.asked).toHaveLength(1);
  });

  it("is about the camera alone, and the microphone works out of sight too", async () => {
    await expect(ask("ana", ["audio"])).resolves.toBeTruthy();
    await expect(ask("bia", ["audio"])).resolves.toBeTruthy();
    window.isVisible.mockReturnValue(false);
    await expect(ask("ana", ["audio"])).resolves.toBeTruthy();
    expect(fake.asked).toStrictEqual([]);
  });

  it("isn't asked for who may not have it, nor for the screen", async () => {
    const inFrame = { isMainFrame: false };
    await expect(ask("ana", ["video"], inFrame)).resolves.toBeFalsy();
    const elsewhere = { sender: contents() };
    await expect(ask("ana", ["video"], elsewhere)).resolves.toBeFalsy();
    // The screen comes without a type.
    await expect(ask("ana", [])).resolves.toBeFalsy();
    expect(fake.asked).toStrictEqual([]);
  });
});

describe("the camera when the app's window closes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("is off for every page, once each was told, and the sound goes on", () => {
    const kill = vi.spyOn(process, "kill").mockReturnValue(true);
    servers.windowClosed();
    for (const id of ["ana", "bia"]) {
      expect(pageOf(id)?.send).toHaveBeenCalledWith(
        "server:window-closed",
        null
      );
    }
    expect(kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(500);
    expect(kill.mock.calls).toStrictEqual([[13, "SIGKILL"]]);
  });

  it("stays with a process that ended by itself meanwhile", () => {
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw new Error("ESRCH");
    });
    servers.windowClosed();
    expect(() => vi.advanceTimersByTime(500)).not.toThrow();
  });

  it("isn't on again in the new window before the person does something there", async () => {
    vi.spyOn(process, "kill").mockReturnValue(true);
    await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    servers.windowClosed();
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    await expect(ask("ana", ["audio"])).resolves.toBeTruthy();
    input("mouseMove");
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    input("mouseDown");
    await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    // The yes from before still holds.
    expect(fake.asked).toHaveLength(1);
  });

  it("is found again after: no list of cameras is kept, and what was off stays off", () => {
    fake.switches.set("disable-features", "Another");
    keepNoCameraList();
    expect(fake.switches.get("disable-features")).toBe(
      "Another,MediaDevicesSystemMonitorCaching"
    );
  });
});

describe("the page of a server's view", () => {
  it.each([`${ANA}/preview/5173/`, `${ANA}/doc/1`, `${BIA}/`])(
    "gets no camera when it was loaded from %s",
    async (url) => {
      say(pageOf("ana"), "did-navigate", url, 200);
      await expect(ask("ana", ["video"])).resolves.toBeFalsy();
      await expect(ask("ana", ["audio"])).resolves.toBeTruthy();
      expect(fake.asked).toStrictEqual([]);
      say(pageOf("ana"), "did-navigate", `${ANA}/`, 200);
      await expect(ask("ana", ["video"])).resolves.toBeTruthy();
    }
  );
});

describe("what a Mac asks the person", () => {
  beforeEach(() => {
    on("darwin");
  });

  it("comes after the server's question, for each device", async () => {
    await expect(ask("ana", ["audio", "video"])).resolves.toBeTruthy();
    expect(fake.systemAsked).toStrictEqual(["microphone", "camera"]);
  });

  it("refused, is a refusal to the page", async () => {
    fake.system = false;
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    await expect(ask("ana", ["audio"])).resolves.toBeFalsy();
  });

  it("answered with the server out of sight, gives it no camera", async () => {
    const answer = latch();
    fake.systemAnswering = answer.opened;
    const asked = ask("ana", ["video"]);
    await vi.waitFor(() => {
      expect(fake.systemAsked).toStrictEqual(["camera"]);
    });
    await servers.show("bia");
    answer.open();
    await expect(asked).resolves.toBeFalsy();
  });

  it("isn't asked for a server the person refused", async () => {
    fake.says = 1;
    await expect(ask("ana", ["video"])).resolves.toBeFalsy();
    expect(fake.systemAsked).toStrictEqual([]);
  });
});
