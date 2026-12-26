// What is shared in a call, for as long as it is: the window nobody sees that
// the server's page gets, and the one that says so with the way to stop.
import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setLang } from "../src/shared/lang";

type Told = Map<string, ((...said: unknown[]) => void)[]>;

const fake = vi.hoisted(() => ({
  // Whether a page takes what the hidden window shows.
  captured: false,
  // Whether the sign can be seen.
  inSight: true,
  // Whether the system says so as the sign comes: a Mac does some milliseconds
  // after Electron counts it as visible, and never while it is locked.
  saysShown: true,
  // What the hidden window says once it shows what was picked.
  shows: async (): Promise<unknown> => await Promise.resolve([1600, 1200]),
  // Whether the sign's page comes.
  signLoads: true,
  windows: [] as (ReturnType<typeof windowOf> & { asks?: object })[],
}));

// As much of a window as this uses.
const { windowOf } = vi.hoisted(() => ({
  windowOf: () => {
    const told: Told = new Map();
    const hears = (event: string, listener: () => void): void => {
      told.set(event, [...(told.get(event) ?? []), listener]);
    };
    const say = (event: string, ...said: unknown[]): void => {
      for (const listener of told.get(event) ?? []) {
        listener(...said);
      }
    };
    let gone = false;
    const destroy = (): void => {
      if (!gone) {
        gone = true;
        say("closed");
      }
    };
    return {
      close: destroy,
      destroy,
      excludedFromShownWindowsMenu: false,
      getBounds: () => ({ height: 800, width: 1000, x: 0, y: 0 }),
      isDestroyed: () => gone,
      loadURL: async (url: string): Promise<void> => {
        await Promise.resolve();
        if (url.startsWith("data:") && !fake.signLoads) {
          throw new Error("refused");
        }
        say("ready-to-show");
      },
      isVisible: () => fake.inSight,
      on: hears,
      once: hears,
      removeListener: (event: string, listener: () => void): void => {
        told.set(
          event,
          (told.get(event) ?? []).filter((one) => one !== listener)
        );
      },
      say,
      setAlwaysOnTop: vi.fn<() => void>(),
      setContentProtection: vi.fn<() => void>(),
      setContentSize: vi.fn<(width: number, height: number) => void>(),
      setVisibleOnAllWorkspaces: vi.fn<() => void>(),
      showInactive: vi.fn<() => void>(() => {
        if (fake.inSight && fake.saysShown) {
          say("show");
        }
      }),
      webContents: {
        executeJavaScript: async () => await fake.shows(),
        isBeingCaptured: () => fake.captured,
        mainFrame: { of: "the hidden window" },
        on: hears,
        once: hears,
        setWindowOpenHandler: vi.fn<() => void>(),
      },
    };
  },
}));

vi.mock(import("electron"), () => {
  const electron: unknown = {
    // oxlint-disable-next-line eslint/prefer-arrow-callback -- made with `new`, which an arrow refuses
    BrowserWindow: vi.fn<(asks?: object) => object>(function made(asks) {
      const one = { ...windowOf(), asks };
      fake.windows.push(one);
      return one;
    }),
    screen: {
      getDisplayMatching: () => ({
        workArea: { height: 900, width: 1440, x: 0, y: 25 },
      }),
    },
    session: {
      fromPartition: () => ({
        protocol: {
          handle: vi.fn<() => void>(),
          isProtocolHandled: () => false,
        },
        setDisplayMediaRequestHandler: vi.fn<() => void>(),
        setPermissionRequestHandler: vi.fn<() => void>(),
      }),
    },
  };
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- a stand-in for what screen-share.ts uses
  return electron as typeof import("electron");
});

const { BrowserWindow } = await import("electron");
const { ScreenShare, signPage } = await import("../src/main/screen-share");

const STOP = "https://pick.invalid/stop";
let near: InstanceType<typeof BrowserWindow>;
let share: InstanceType<typeof ScreenShare>;
// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- only passed on
const picked = { id: "window:7:0" } as Electron.DesktopCapturerSource;
const start = async (): Promise<unknown> =>
  await share.start(picked, "ana.example.com", near);
// What came of it, with the errors the person is told of as one word.
const outcome = async (asked: Promise<unknown>): Promise<unknown> => {
  try {
    return await asked;
  } catch {
    return "couldn't";
  }
};
// The hidden window and the sign of the share that began last.
const last = (): typeof fake.windows => fake.windows.slice(-2);
const { platform } = process;
const on = (value: string): void => {
  Object.defineProperty(process, "platform", { value });
};
const open = (): boolean[] => last().map((one) => !one.isDestroyed());

beforeEach(() => {
  vi.useFakeTimers();
  setLang("en");
  fake.captured = false;
  fake.inSight = true;
  fake.saysShown = true;
  fake.signLoads = true;
  fake.shows = async () => await Promise.resolve([1600, 1200]);
  near = new BrowserWindow();
  fake.windows.length = 0;
  share = new ScreenShare();
});

afterEach(() => {
  on(platform);
  share.stop();
  vi.useRealTimers();
});

describe("a screen shared in a call", () => {
  it("goes to the page through a window of the app's, in its own shape, with a sign over all", async () => {
    await expect(start()).resolves.toStrictEqual({ of: "the hidden window" });
    const [relay, sign] = last();
    expect(relay?.setContentSize).toHaveBeenCalledWith(1440, 1080);
    expect(relay?.showInactive).not.toHaveBeenCalled();
    expect(sign?.showInactive).toHaveBeenCalledOnce();
    expect(open()).toStrictEqual([true, true]);
  });

  it("is shown where nobody sees it, by a page that can do nothing else", async () => {
    await start();
    expect(last()[0]?.asks).toMatchObject({
      show: false,
      webPreferences: { sandbox: true },
    });
    expect(last()[1]?.asks).toMatchObject({
      webPreferences: { javascript: false, sandbox: true },
    });
  });

  it.each([
    ["darwin", "panel"],
    ["linux", undefined],
    ["win32", undefined],
  ])(
    "keeps its sign over everything else on %s, and out of the picture",
    async (system, type) => {
      on(system);
      await start();
      const [, sign] = last();
      expect(Reflect.get(sign?.asks ?? {}, "type")).toBe(type);
      expect(sign?.setAlwaysOnTop).toHaveBeenLastCalledWith(
        true,
        "screen-saver"
      );
      expect(sign?.setVisibleOnAllWorkspaces).toHaveBeenLastCalledWith(
        true,
        expect.objectContaining({ visibleOnFullScreen: true })
      );
      expect(sign?.setContentProtection).toHaveBeenLastCalledWith(true);
    }
  );

  it("goes on while the page takes it, and ends when it no longer does", async () => {
    await start();
    fake.captured = true;
    vi.advanceTimersByTime(60_000);
    expect(open()).toStrictEqual([true, true]);
    fake.captured = false;
    vi.advanceTimersByTime(500);
    expect(open()).toStrictEqual([false, false]);
  });

  it("ends when the page never takes it", async () => {
    await start();
    vi.advanceTimersByTime(9000);
    expect(open()).toStrictEqual([true, true]);
    vi.advanceTimersByTime(1000);
    expect(open()).toStrictEqual([false, false]);
  });

  it.each([
    [
      "the person follows the sign's link",
      (): void =>
        last()[1]?.say(
          "will-navigate",
          { preventDefault: vi.fn<() => void>() },
          STOP
        ),
    ],
    ["the sign closes", (): void => last()[1]?.close()],
    ["the sign crashes", (): void => last()[1]?.say("render-process-gone")],
    [
      "the app's window closes",
      (): void => {
        near.destroy();
      },
    ],
    ["the system stops it", (): void => last()[0]?.close()],
    [
      "what shows it crashes",
      (): void => last()[0]?.say("render-process-gone"),
    ],
    [
      "the app says so",
      (): void => {
        share.stop();
      },
    ],
  ])("ends whole when %s, whatever the page does", async (_why, ends) => {
    await start();
    fake.captured = true;
    vi.advanceTimersByTime(500);
    ends();
    expect(open()).toStrictEqual([false, false]);
  });

  it("stays when the sign goes for any other address", async () => {
    await start();
    last()[1]?.say(
      "will-navigate",
      { preventDefault: vi.fn<() => void>() },
      "https://ana.example.com/"
    );
    expect(open()).toStrictEqual([true, true]);
  });

  it("is one: another ends the last, and only that", async () => {
    await start();
    const first = last();
    await start();
    expect(first.map((one) => one.isDestroyed())).toStrictEqual([true, true]);
    expect(open()).toStrictEqual([true, true]);
  });

  it("ends when its sign goes out of sight, though nothing says so", async () => {
    await start();
    fake.captured = true;
    vi.advanceTimersByTime(60_000);
    expect(open()).toStrictEqual([true, true]);
    fake.inSight = false;
    vi.advanceTimersByTime(500);
    expect(open()).toStrictEqual([false, false]);
  });

  it("waits for its sign to come, but not for long", async () => {
    fake.inSight = false;
    const asked = outcome(start());
    await vi.advanceTimersByTimeAsync(9000);
    expect(open()).toStrictEqual([true, true]);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(asked).resolves.toBe("couldn't");
    expect(open()).toStrictEqual([false, false]);
  });

  it("gives the page nothing before its sign is in sight, and gives it right then", async () => {
    fake.inSight = false;
    const given = vi.fn<(frame: unknown) => void>();
    const asked = (async () => {
      given(await start());
    })();
    await vi.advanceTimersByTimeAsync(3000);
    expect(open()).toStrictEqual([true, true]);
    expect(given).not.toHaveBeenCalled();
    fake.inSight = true;
    last()[1]?.say("show");
    await asked;
    expect(given).toHaveBeenCalledWith({ of: "the hidden window" });
    // From here on, the page has as long as ever to take it.
    vi.advanceTimersByTime(9000);
    expect(open()).toStrictEqual([true, true]);
  });

  it("waits for the system to say that the sign shows, and half a second at most", async () => {
    fake.saysShown = false;
    const given = vi.fn<(frame: unknown) => void>();
    const asked = (async () => {
      given(await start());
    })();
    await vi.advanceTimersByTimeAsync(400);
    expect(given).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(100);
    await asked;
    expect(given).toHaveBeenCalledWith({ of: "the hidden window" });
  });

  it.each([
    [
      "its sign crashes",
      (): void => last()[1]?.say("render-process-gone"),
      true,
    ],
    ["its sign closes", (): void => last()[1]?.close(), true],
    ["what was picked ends", (): void => last()[0]?.close(), true],
    [
      "the app's window closes",
      (): void => {
        near.destroy();
      },
      false,
    ],
    [
      "the app stops it",
      (): void => {
        share.stop();
      },
      false,
    ],
  ])(
    "gives the page nothing when %s before the sign is in sight",
    async (_what, happens, told) => {
      fake.inSight = false;
      const asked = outcome(start());
      await vi.advanceTimersByTimeAsync(600);
      const both = last();
      expect(both.map((one) => one.isDestroyed())).toStrictEqual([
        false,
        false,
      ]);
      happens();
      await expect(asked).resolves.toBe(told ? "couldn't" : undefined);
      expect(both.map((one) => one.isDestroyed())).toStrictEqual([true, true]);
    }
  );

  it("gives the page nothing when another begins before its sign, or before it shows a thing", async () => {
    fake.inSight = false;
    const first = start();
    await vi.advanceTimersByTimeAsync(600);
    const [relay, sign] = last();
    // Two at once, neither of which shows anything yet.
    const second = start();
    fake.inSight = true;
    const third = start();
    await expect(first).resolves.toBeUndefined();
    await expect(second).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(500);
    await expect(third).resolves.toBeDefined();
    expect([relay, sign].map((one) => one?.isDestroyed())).toStrictEqual([
      true,
      true,
    ]);
    expect(fake.windows.filter((one) => !one.isDestroyed())).toHaveLength(2);
  });

  it("ends once, and leaves the app's window with nothing of it", async () => {
    await start();
    const [relay, sign] = last();
    const said = vi.fn<() => void>();
    relay?.once("closed", said);
    sign?.once("closed", said);
    sign?.close();
    sign?.say("render-process-gone");
    expect(said).toHaveBeenCalledTimes(2);
    await start();
    // What ended before says nothing of the one there is now.
    sign?.say("render-process-gone");
    relay?.say("render-process-gone");
    expect(open()).toStrictEqual([true, true]);
  });

  it("isn't shared when the app's window closed meanwhile", async () => {
    const asked = start();
    near.destroy();
    await expect(asked).resolves.toBeUndefined();
    expect(fake.windows.map((one) => one.isDestroyed())).toStrictEqual([true]);
  });

  it("is given up on when it can't be shown, or takes too long", async () => {
    fake.shows = async () => await Promise.reject(new Error("refused"));
    await expect(start()).rejects.toThrow("refused");
    // oxlint-disable-next-line promise/avoid-new -- one that never answers
    fake.shows = async () => await new Promise(() => {});
    const asked = start();
    void vi.advanceTimersByTimeAsync(10_000);
    await expect(asked).rejects.toThrow("too long");
    expect(fake.windows.map((one) => one.isDestroyed())).toStrictEqual([
      true,
      true,
    ]);
  });

  it("isn't shared without its sign", async () => {
    fake.signLoads = false;
    await expect(outcome(start())).resolves.toBe("couldn't");
    expect(open()).toStrictEqual([false, false]);
  });
});

describe("the sign", () => {
  it("cuts a long address at the start, where anyone can write anything", () => {
    const { document } = parseHTML(
      signPage("example.com.a-long-one.evil.example.net")
    );
    const address = document.querySelector("p b");
    expect(address?.textContent).toBe(
      "example.com.a-long-one.evil.example.net"
    );
    expect(address?.querySelector("bdi")?.getAttribute("dir")).toBe("ltr");
    expect(document.querySelector("style")?.textContent).toMatch(
      /b\{direction:rtl;[^}]*text-overflow:ellipsis/u
    );
  });

  it("says where it is shared, in the person's language, without a script", () => {
    setLang("pt");
    const { document } = parseHTML(signPage('<script>1</script> & "co"'));
    expect(document.querySelector("script")).toBeNull();
    expect(document.querySelector("p")?.textContent).toBe(
      'Compartilhando na reunião de <script>1</script> & "co"'
    );
    const link = document.querySelector("a");
    expect([link?.getAttribute("href"), link?.textContent]).toStrictEqual([
      STOP,
      "Parar de compartilhar",
    ]);
  });
});
