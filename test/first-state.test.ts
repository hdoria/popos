// The first thing the app asks for, when its request fails: the page's bridge
// (WEB in src/server/index.ts) as the server sends it, with the app's own calls
// behind it (src/renderer/src/rpc.ts), in a stand-in browser. A server may have
// taken a request that failed for the page, and then the state still comes on
// the line of events. Or it takes the request, and says there that it could not
// read the state.
import { readFileSync } from "node:fs";
import path from "node:path";

import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ACCESS_SHIM, RELOAD_SHIM } from "../src/server/web-shim";

const SERVER = readFileSync(
  path.join(import.meta.dirname, "../src/server/index.ts"),
  "utf-8"
);
const OPENS = "const WEB = `";
const FROM = SERVER.indexOf(OPENS) + OPENS.length;
const BRIDGE = String(
  // oxlint-disable-next-line typescript/no-implied-eval, eslint/no-new-func, typescript/no-unsafe-call -- reads the template as the server does
  new Function(
    "INSECURE_CONTEXT_SHIM",
    "ACCESS_SHIM",
    "RELOAD_SHIM",
    "version",
    "BOOT_SLOW_MS",
    `return \`${SERVER.slice(FROM, SERVER.indexOf("\n`\n", FROM))}\``
  )("", ACCESS_SHIM, RELOAD_SHIM, "0.0.0", 8000)
);

// What the page hears of a request: a status, or 0 when the network went.
const answered = async (status: number): Promise<object> => {
  await Promise.resolve();
  if (status === 0) {
    throw new TypeError("Failed to fetch");
  }
  return { ok: status < 300, status };
};

// The line of events.
type Hear = (event: { data: string }) => void;
class Line {
  readonly hears = new Map<string, Hear>();
  onerror?: () => void;
  onmessage?: Hear;
  readyState = 1;

  addEventListener(name: string, hear: Hear): void {
    this.hears.set(name, hear);
  }

  close(): void {
    this.readyState = 2;
  }

  says(name: string, data = ""): void {
    this.hears.get(name)?.({ data });
  }

  sends(what: object): void {
    if (this.readyState === 1) {
      this.onmessage?.({ data: JSON.stringify(what) });
    }
  }
}

// What one end sends, the other hears a moment later.
interface End {
  onmessage?: (event: { data: unknown }) => void;
  postMessage: (data: unknown) => void;
}
function channel(): { port1: End; port2: End } {
  const port1: End = {
    postMessage: (data) => {
      queueMicrotask(() => port2.onmessage?.({ data }));
    },
  };
  const port2: End = {
    postMessage: (data) => {
      queueMicrotask(() => port1.onmessage?.({ data }));
    },
  };
  return { port1, port2 };
}

// What the browser keeps from one load of the page to the next.
let kept = new Map<string, string>();
const tries = (): string | undefined => kept.get("tucano:first-state-tries");
const settle = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(0);
};
const STATE = { you: "ana" };
const AGAIN = "I couldn't answer now. Try again.";

// A page just loaded, whose app asked for its first state and heard `first`.
// Any other request hears `other`.
const load = async (first: number, other = 502) => {
  const { document } = parseHTML("<html lang='en'><body></body></html>");
  const line = new Line();
  const asked: string[] = [];
  let access = 200;
  let reloads = 0;
  const window = Object.assign(new EventTarget(), {
    postMessage: (data: string, _to: string, ports: End[]) => {
      window.dispatchEvent(
        Object.assign(new Event("message"), { data, ports, source: window })
      );
    },
  });
  vi.stubGlobal("window", window);
  const browser = {
    EventSource: function EventSource() {
      return line;
    },
    MessageChannel: channel,
    document,
    fetch: async (url: string, init: { body?: string }) => {
      if (!url.startsWith("./rpc?")) {
        return await answered(access);
      }
      const isFirst = init.body?.includes('"method":"snapshot"') === true;
      asked.push(isFirst ? "snapshot" : "another");
      return await answered(isFirst ? first : other);
    },
    location: {
      reload: () => {
        reloads += 1;
      },
    },
    navigator: {},
    sessionStorage: {
      getItem: (key: string) => kept.get(key) ?? null,
      removeItem: (key: string) => kept.delete(key),
      setItem: (key: string, value: string) => kept.set(key, value),
    },
    window,
  };
  // oxlint-disable-next-line typescript/no-implied-eval, eslint/no-new-func, typescript/no-unsafe-call -- runs the page's own script, as the browser does
  new Function(...Object.keys(browser), BRIDGE)(...Object.values(browser));
  // Each load of the page is a new app.
  vi.resetModules();
  const { call, connect } = await import("../src/renderer/src/rpc");
  const connected = connect(() => {
    // No event is told in these tests.
  });
  line.says("hello", "line-1");
  await connected;
  // What the app heard of its first state: nothing yet, the state or an error.
  let app: unknown = "waiting";
  const opening = async (): Promise<void> => {
    try {
      app = await call("snapshot");
    } catch (error) {
      app = error;
    }
  };
  void opening();
  await settle();
  return {
    app: () => app,
    asked,
    call,
    document,
    // As the server says that it could not do what the request with this number
    // asked. `passing`: what failed may pass, as it marks its first state.
    fails: async (id: number, passing?: true) => {
      line.sends({ error: AGAIN, id, ...(passing && { passing }) });
      await settle();
    },
    line,
    reloads: () => reloads,
    // The person's device: the server refuses all of it from now on.
    signOut: () => {
      access = 401;
    },
    // As the server sends it to the request with this number.
    stateComes: async () => {
      line.sends({ id: 1, result: STATE });
      await settle();
    },
  };
};

const MINUTE = 60_000;

describe("the page's first request", () => {
  beforeEach(() => {
    kept = new Map();
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it.each([
    ["the network went", 0],
    ["a proxy gave up on it", 408],
    ["a proxy let no more through", 429],
    ["the server failed", 500],
    ["a proxy lost the server's answer", 502],
    ["the server was busy", 503],
  ])(
    "opens with the state that comes all the same after %s, without loading again",
    async (_what, status) => {
      const page = await load(status);
      await vi.advanceTimersByTimeAsync(900);
      await page.stateComes();
      expect(page.app()).toStrictEqual(STATE);
      expect(tries()).toBeUndefined();
      await vi.advanceTimersByTimeAsync(30_000);
      expect(page.reloads()).toBe(0);
      expect(page.asked).toStrictEqual(["snapshot"]);
    }
  );

  // How many loads in a row failed before, and the wait of this one.
  it.each([
    [0, 0, 1000],
    [408, 0, 1000],
    [429, 0, 1000],
    [500, 0, 1000],
    [502, 0, 1000],
    [503, 0, 1000],
    [502, 1, 2000],
    [502, 2, 4000],
    [502, 3, 8000],
    [502, 4, 16_000],
    [502, 5, 30_000],
    [502, 6, 30_000],
  ])(
    "after a %i with %i before it, loads again once, %i ms later, if no state comes",
    async (status, before, wait) => {
      if (before > 0) {
        kept.set("tucano:first-state-tries", String(before));
      }
      const page = await load(status);
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(page.reloads()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(page.reloads()).toBe(1);
      expect(tries()).toBe(String(before + 1));
      // The page is on its way out: its line is closed, and brings nothing.
      await page.stateComes();
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(page.reloads()).toBe(1);
    }
  );

  // The page gets over it by itself: an error would only be thrown and lost.
  it.each([0, 502])("tells the app nothing of a %i", async (status) => {
    const page = await load(status);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(page.app()).toBe("waiting");
  });

  it.each([400, 403])(
    "stays, and tells the app, after a %i that loading again can't change",
    async (status) => {
      const page = await load(status);
      expect(page.app()).toBeInstanceOf(Error);
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(page.reloads()).toBe(0);
      expect(tries()).toBeUndefined();
    }
  );

  // How many loads in a row failed before, and the wait of this one.
  it.each([
    [0, 1000],
    [1, 2000],
    [2, 4000],
    [3, 8000],
    [4, 16_000],
    [5, 30_000],
    [6, 30_000],
  ])(
    "when the server couldn't read the state, with %i loads before it, loads again once, %i ms later",
    async (before, wait) => {
      if (before > 0) {
        kept.set("tucano:first-state-tries", String(before));
      }
      const page = await load(204);
      await page.fails(1, true);
      // The line stays up, and its beats count for nothing more.
      page.line.says("ping");
      page.line.says("ping");
      page.line.says("ping");
      await vi.advanceTimersByTimeAsync(wait - 1);
      expect(page.reloads()).toBe(0);
      await vi.advanceTimersByTimeAsync(1);
      expect(page.reloads()).toBe(1);
      expect(tries()).toBe(String(before + 1));
      await vi.advanceTimersByTimeAsync(MINUTE);
      expect(page.reloads()).toBe(1);
      // An error would only be thrown and lost.
      expect(page.app()).toBe("waiting");
    }
  );

  it("counts one load when the request is lost and the server couldn't read the state either", async () => {
    const page = await load(502);
    await vi.advanceTimersByTimeAsync(500);
    await page.fails(1, true);
    await vi.advanceTimersByTimeAsync(499);
    expect(page.reloads()).toBe(0);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(page.reloads()).toBe(1);
    expect(tries()).toBe("1");
  });

  // A refusal has no mark, nor has anything from a server of before it.
  it("stays, and tells the app, when the server says no to the state", async () => {
    const page = await load(204);
    await page.fails(1);
    expect(page.app()).toStrictEqual(new Error(AGAIN));
    page.line.says("ping");
    page.line.says("ping");
    page.line.says("ping");
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(page.reloads()).toBe(0);
    expect(tries()).toBeUndefined();
  });

  it("tells the app what the server says of any other request, before and after the state", async () => {
    const page = await load(204, 204);
    const other = page.call("markRead", { conversationId: "general" });
    void page.fails(2, true);
    await expect(other).rejects.toThrow(AGAIN);
    expect(page.app()).toBe("waiting");
    await page.stateComes();
    expect(page.app()).toStrictEqual(STATE);
    const later = page.call("snapshot");
    void page.fails(3, true);
    await expect(later).rejects.toThrow(AGAIN);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(page.reloads()).toBe(0);
    expect(tries()).toBeUndefined();
  });

  it("loads again at once when the server doesn't know the page's line", async () => {
    const page = await load(410);
    expect(page.reloads()).toBe(1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(page.reloads()).toBe(1);
  });

  it("opens with a state that takes its time, without loading again", async () => {
    const page = await load(204);
    // The third beat says that it was lost, and it comes during the wait.
    page.line.says("ping");
    page.line.says("ping");
    page.line.says("ping");
    await vi.advanceTimersByTimeAsync(900);
    await page.stateComes();
    expect(page.app()).toStrictEqual(STATE);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(page.reloads()).toBe(0);
  });

  it("says that the device was signed out, and loads nothing again", async () => {
    const page = await load(401);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(page.document.body.textContent).toContain("signed out");
    expect(page.reloads()).toBe(0);
  });

  it("no longer loads again when the device is signed out during the wait", async () => {
    const page = await load(0);
    page.signOut();
    page.line.close();
    page.line.onerror?.();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(page.document.body.textContent).toContain("signed out");
    expect(page.reloads()).toBe(0);
  });

  it("tells the app at once of any other request that fails", async () => {
    const page = await load(204);
    const other = page.call("markRead", { conversationId: "general" });
    await expect(other).rejects.toThrow(Error);
    await page.stateComes();
    expect(page.app()).toStrictEqual(STATE);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(page.reloads()).toBe(0);
  });
});
