// What the page does when the network loses a file the app needs to open, on a
// page made of only what lost-app.js touches, loaded again as many times as it
// asks. test/postgres-lost-app.test.ts sees it in Chromium.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { parseHTML } from "linkedom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const FILE = path.join(
  import.meta.dirname,
  "../src/renderer/public/lost-app.js"
);
const SITE = "https://popos.example/os/";
const APP = { src: `${SITE}assets/index-a1.js`, type: "module" };
const BRIDGE = { src: `${SITE}tucano-web.js?v=0123`, type: "" };
// Files the app's script imports, which the page names ahead.
const PART = `${SITE}assets/part-a1.js`;
const OTHER_PART = `${SITE}assets/other-a1.js`;
const LOST = "Part of it didn't arrive.";
const WAITING = "Waiting for the server to answer.";

class FakeScript {
  src: string;
  type: string;

  constructor({ src, type }: { src: string; type: string }) {
    this.src = src;
    this.type = type;
  }
}

type Tell = (event: { target: unknown }) => void;
type Answer = Partial<Pick<Response, "ok" | "status" | "type">> | "none";

// The tab: what stays in it from one load of the page to the next.
let kept = new Map<string, string>();
let loads = 0;
let answer: () => Answer = () => ({ ok: true });
let asked = 0;
let ahead: string[] = [];
// What the network does with a file the page asks for again.
let bring: (file: string, signal: AbortSignal) => Promise<void> = async () => {
  await Promise.resolve();
};
let fileAnswer: () => { ok: boolean } = () => ({ ok: true });
// What the page asked the network for, and its loads, in order.
let order: string[] = [];
// How long each load before this one lasted, and when this one began.
let lasted: number[] = [];
let since = 0;
// The page there now.
let page: Document = parseHTML("").document;
let told: Record<string, Tell[]> = {};
let browser = new EventTarget();

const tell = (type: "error" | "load", script: typeof APP): void => {
  for (const hear of told[type] ?? []) {
    hear({ target: new FakeScript(script) });
  }
};
// Without the file, the page is as it was before it.
const load = (): void => {
  lasted.push(Date.now() - since);
  // What the page before was waiting for goes with it.
  vi.clearAllTimers();
  since = Date.now();
  loads += 1;
  order.push("load");
  told = {};
  page = parseHTML(
    `<html><head>${ahead.map((href) => `<link rel="modulepreload" href="${href}">`).join("")}</head><body><div id=root></div></body></html>`
  ).document;
  Object.defineProperty(page, "readyState", {
    configurable: true,
    value: "interactive",
  });
  Object.assign(page, {
    addEventListener: (type: string, hear: Tell) => {
      told[type] = [...(told[type] ?? []), hear];
    },
  });
  browser = new EventTarget();
  vi.stubGlobal("document", page);
  vi.stubGlobal("window", browser);
  if (existsSync(FILE)) {
    vm.runInThisContext(readFileSync(FILE, "utf-8"), { filename: FILE });
  }
};
const networkBack = (): void => {
  browser.dispatchEvent(new Event("online"));
};
const said = (): string =>
  page.querySelector("[role=alert]")?.textContent ?? "";
const reloadButton = (): HTMLButtonElement | null =>
  page.querySelector<HTMLButtonElement>("[role=alert] button");
// Loses the same file each time the page loads, until it stops asking.
const loseForGood = async (lose: () => void): Promise<number[]> => {
  lasted = [];
  let before = 0;
  while (before !== loads) {
    before = loads;
    lose();
    // oxlint-disable-next-line no-await-in-loop -- one load after the other
    await vi.runAllTimersAsync();
  }
  return lasted;
};
const loseApp = (): void => {
  tell("error", APP);
};
// The browser says that it lost one named ahead.
const loseAhead = (file: string): void => {
  for (const hear of told.error ?? []) {
    hear({ target: page.querySelector(`link[href="${file}"]`) });
  }
};
// As a browser does: its own copy of the page answers when it may, and being
// sent to another site, which the page's protection refuses, is no answer.
const answerOf = ({ cache, redirect }: RequestInit): Answer => {
  const now = cache === "no-store" ? answer() : { ok: true };
  return now !== "none" &&
    now.type === "opaqueredirect" &&
    redirect !== "manual"
    ? "none"
    : now;
};
const network = async (
  url: string,
  init: RequestInit & { signal: AbortSignal }
): Promise<Partial<Response>> => {
  if (init.method === "HEAD") {
    asked += 1;
    order.push("server");
    const now = answerOf(init);
    if (now === "none") {
      throw new TypeError("Failed to fetch");
    }
    return { ok: false, status: 200, type: "basic", ...now };
  }
  order.push(`${init.cache ?? "default"} ${url}`);
  // The answer begins before the file is all there.
  return {
    ...fileAnswer(),
    arrayBuffer: async () => {
      await bring(url, init.signal);
      order.push(`whole ${url}`);
      return new ArrayBuffer(0);
    },
  };
};
const WAITS = [1000, 2000, 4000, 8000, 16_000];

beforeEach(() => {
  vi.useFakeTimers();
  kept = new Map();
  loads = 0;
  lasted = [];
  asked = 0;
  ahead = [];
  order = [];
  bring = async () => {
    await Promise.resolve();
  };
  fileAnswer = () => ({ ok: true });
  answer = () => ({ ok: true });
  vi.stubGlobal("HTMLScriptElement", FakeScript);
  vi.stubGlobal("navigator", { language: "en-US" });
  vi.stubGlobal("sessionStorage", {
    getItem: (key: string) => kept.get(key) ?? null,
    removeItem: (key: string) => kept.delete(key),
    setItem: (key: string, value: string) => kept.set(key, value),
  });
  vi.stubGlobal("location", { href: `${SITE}#/c/1`, reload: load });
  vi.stubGlobal("fetch", network);
  load();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a file the app needs to open, lost by the network", () => {
  it.each([
    ["the app's own", APP],
    ["the page's bridge", BRIDGE],
  ])("loads the page again for %s, and says nothing", async (_name, script) => {
    tell("error", script);
    await vi.advanceTimersByTimeAsync(999);
    expect(loads).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(loads).toBe(2);
    expect(said()).toBe("");
  });

  it("waits longer each time, and stops for one that never comes", async () => {
    await expect(loseForGood(loseApp)).resolves.toStrictEqual(WAITS);
    expect(loads).toBe(6);
    expect(said()).toContain(LOST);
    // Reloaded by hand, it says so at once.
    load();
    tell("error", APP);
    expect(said()).toContain(LOST);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("counts from the start once the app has opened", async () => {
    tell("error", APP);
    await vi.runAllTimersAsync();
    tell("error", APP);
    await vi.runAllTimersAsync();
    expect(loads).toBe(3);
    tell("load", APP);
    expect(kept.size).toBe(0);
    load();
    await expect(loseForGood(loseApp)).resolves.toStrictEqual(WAITS);
  });

  it("goes on counting when the app came and its bridge didn't", async () => {
    await expect(
      loseForGood(() => {
        tell("error", BRIDGE);
        tell("load", APP);
      })
    ).resolves.toStrictEqual(WAITS);
  });

  it.each([
    [
      "refuses to say",
      () => {
        vi.stubGlobal(
          "sessionStorage",
          new Proxy(
            {},
            {
              get: () => {
                throw new DOMException("", "SecurityError");
              },
            }
          )
        );
      },
    ],
    [
      "is full",
      () => {
        vi.stubGlobal("sessionStorage", {
          getItem: () => null,
          setItem: () => {
            throw new DOMException("", "QuotaExceededError");
          },
        });
      },
    ],
    [
      "keeps nothing",
      () => {
        vi.stubGlobal("sessionStorage", {
          getItem: () => null,
          setItem: vi.fn<() => void>(),
        });
      },
    ],
    [
      "has something else there",
      () => {
        kept.set("tucano:opening-tries", "soon");
      },
    ],
    [
      "has a count that never ends",
      () => {
        kept.set("tucano:opening-tries", "-9");
      },
    ],
  ])("never loads by itself where the tab %s", async (_name, change) => {
    change();
    tell("error", APP);
    expect(said()).toContain(LOST);
    await vi.runAllTimersAsync();
    expect(loads).toBe(1);
  });

  it("leaves alone what isn't the app's, and the app once it has opened", async () => {
    tell("error", { src: "chrome-extension://abc/inject.js", type: "module" });
    tell("error", { src: "https://other.example/a.js", type: "module" });
    // What a proxy puts in the page, which a blocker of ads stops.
    tell("error", { src: `${SITE}cdn-cgi/beacon.js`, type: "" });
    tell("error", { src: "", type: "module" });
    for (const hear of told.error ?? []) {
      hear({ target: { href: `${SITE}assets/index-a1.css` } });
    }
    tell("load", APP);
    tell("error", APP);
    await vi.runAllTimersAsync();
    expect(asked).toBe(0);
    expect(loads).toBe(1);
    expect(said()).toBe("");
  });
});

// WebKit kept that it lost one, and lost it again in each new load without
// asking the network (webkit.org/b/270357).
describe("the files the page names ahead", () => {
  beforeEach(() => {
    ahead = [PART, OTHER_PART];
    load();
    order = [];
  });

  it("asks the network for the one that was lost, whole, and only then loads the page", async () => {
    bring = async () => {
      await new Promise((resolve) => {
        setTimeout(resolve, 3000);
      });
    };
    loseAhead(PART);
    tell("error", APP);
    await vi.advanceTimersByTimeAsync(1000);
    expect(order).toStrictEqual(["server", `reload ${PART}`]);
    await vi.advanceTimersByTimeAsync(3000);
    expect(order).toStrictEqual([
      "server",
      `reload ${PART}`,
      `whole ${PART}`,
      "load",
    ]);
  });

  it("asks for one lost after the app was", async () => {
    tell("error", APP);
    loseAhead(OTHER_PART);
    await vi.advanceTimersByTimeAsync(1000);
    expect(order).toStrictEqual([
      "server",
      `reload ${OTHER_PART}`,
      `whole ${OTHER_PART}`,
      "load",
    ]);
  });

  // Asked for twice, on a slow network, none of them would come in time.
  it("leaves alone those that came or are on their way", async () => {
    tell("error", BRIDGE);
    await vi.advanceTimersByTimeAsync(1000);
    expect(order).toStrictEqual(["server", "load"]);
  });

  it("loads the page without the one that never comes, five times and no more", async () => {
    bring = async () => {
      await Promise.reject(new TypeError("Failed to fetch"));
    };
    await expect(
      loseForGood(() => {
        loseAhead(PART);
        loseApp();
      })
    ).resolves.toStrictEqual(WAITS);
    expect(said()).toContain(LOST);
  });

  it("gives up on one that hangs", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const limit = new AbortController();
      setTimeout(() => {
        limit.abort();
      }, ms);
      return limit.signal;
    });
    bring = async (_file, signal) => {
      await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", reject);
      });
    };
    loseAhead(PART);
    tell("error", APP);
    await vi.advanceTimersByTimeAsync(5999);
    expect(order).not.toContain("load");
    await vi.advanceTimersByTimeAsync(1);
    expect(order.at(-1)).toBe("load");
  });

  it.each<[string, Answer, () => { ok: boolean }]>([
    [
      "the network goes",
      "none",
      () => {
        throw new TypeError("Failed to fetch");
      },
    ],
    [
      "the server goes from behind its proxy",
      { status: 502 },
      () => ({ ok: false }),
    ],
  ])(
    "stays when %s while they come, and loads once it is back",
    async (_name, after, given) => {
      fileAnswer = () => {
        answer = () => after;
        return given();
      };
      loseAhead(PART);
      tell("error", APP);
      await vi.advanceTimersByTimeAsync(60_000);
      expect(order).toContain(`reload ${PART}`);
      expect(order).not.toContain("load");
      answer = () => ({ ok: true });
      fileAnswer = () => ({ ok: true });
      await vi.advanceTimersByTimeAsync(16_000);
      expect(order.filter((what) => what === "load")).toHaveLength(1);
    }
  );

  it("are left alone while the server doesn't answer", async () => {
    answer = () => "none";
    loseAhead(PART);
    tell("error", APP);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(new Set(order)).toStrictEqual(new Set(["server"]));
  });
});

describe("a network that isn't there", () => {
  it("spends no try, says it waits, and loads the page when the server answers", async () => {
    answer = () => "none";
    tell("error", APP);
    await vi.advanceTimersByTimeAsync(4000);
    expect(said()).toBe("");
    await vi.advanceTimersByTimeAsync(4000);
    expect(said()).toContain(WAITING);
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(loads).toBe(1);
    // Never more than four times a minute.
    expect(asked).toBeLessThan(240);
    answer = () => ({ ok: true });
    await vi.advanceTimersByTimeAsync(16_000);
    expect(loads).toBe(2);
    expect([...kept.values()]).toStrictEqual(["1"]);
  });

  it("asks at once when it comes back, one request at a time", async () => {
    answer = () => "none";
    tell("error", APP);
    await vi.advanceTimersByTimeAsync(60_000);
    const before = asked;
    networkBack();
    networkBack();
    expect(asked).toBe(before + 1);
    // Still not there: from the first wait again.
    answer = () => ({ ok: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(loads).toBe(2);
  });

  it("asks no more often for having come and gone", async () => {
    answer = () => "none";
    tell("error", APP);
    for (let times = 0; times < 5; times += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await vi.advanceTimersByTimeAsync(1500);
      networkBack();
    }
    await vi.advanceTimersByTimeAsync(60_000);
    const before = asked;
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(asked - before).toBeLessThan(240);
  });

  it("loads once for each time it comes back after the last try, never more", async () => {
    await loseForGood(loseApp);
    for (const back of [7, 8, 9]) {
      networkBack();
      // oxlint-disable-next-line no-await-in-loop -- one drop after the other
      await vi.runAllTimersAsync();
      expect(loads).toBe(back);
      tell("error", APP);
      // oxlint-disable-next-line no-await-in-loop -- one drop after the other
      await vi.runAllTimersAsync();
      expect(loads).toBe(back);
      expect(said()).toContain(LOST);
    }
  });

  it("gives up on a request that hangs", async () => {
    const limit = new AbortController();
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockReturnValueOnce(limit.signal);
    vi.stubGlobal(
      "fetch",
      async (_url: string, { signal }: { signal: AbortSignal }) => {
        asked += 1;
        await new Promise((_resolve, reject) => {
          signal.addEventListener("abort", reject);
        });
      }
    );
    tell("error", APP);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(asked).toBe(1);
    expect(timeout).toHaveBeenCalledWith(5000);
    limit.abort();
    await vi.advanceTimersByTimeAsync(1000);
    expect(asked).toBe(2);
    expect(loads).toBe(1);
  });

  it.each<[string, Answer, number]>([
    ["the page", { ok: true }, 2],
    ["a sign-in that ended", { status: 401 }, 2],
    ["a refusal the page explains", { status: 403 }, 2],
    ["a sign-in on another site", { status: 0, type: "opaqueredirect" }, 2],
    ["a proxy that refuses the question", { status: 405 }, 2],
    ["a proxy that doesn't know the question", { status: 501 }, 2],
    ["a proxy with no server behind it", { status: 502 }, 1],
    ["a server that is starting", { status: 503 }, 1],
  ])("takes %s for an answer or not", async (_name, given, expected) => {
    answer = () => given;
    tell("error", APP);
    await vi.advanceTimersByTimeAsync(1000);
    expect(loads).toBe(expected);
  });
});

describe("the message", () => {
  beforeEach(() => {
    kept.set("tucano:opening-tries", "5");
  });

  it.each([
    ["pt-BR", "pt", "Não deu pra abrir a página.", "Recarregar"],
    ["pt-PT", "pt", "Não deu pra abrir a página.", "Recarregar"],
    ["en-GB", "en", "The page didn't open.", "Reload"],
    ["tr", "tr", "Sayfa açılmadı.", "Yenile"],
    ["de-DE", "en", "The page didn't open.", "Reload"],
  ])("speaks to a browser in %s", (language, lang, title, button) => {
    vi.stubGlobal("navigator", { language });
    tell("error", APP);
    const message = page.querySelector("[role=alert]");
    expect(message?.getAttribute("lang")).toBe(lang);
    expect(message?.querySelector("h1")?.textContent).toBe(title);
    expect(reloadButton()?.textContent).toBe(button);
    expect(page.querySelectorAll("[role=alert]")).toHaveLength(1);
  });

  it("loads the page when asked, once the server answers", async () => {
    tell("error", APP);
    answer = () => "none";
    const button = reloadButton();
    button?.click();
    expect(said()).toContain(WAITING);
    // The same button, so whoever pressed it by keyboard is still on it.
    expect(reloadButton()).toBe(button);
    await vi.advanceTimersByTimeAsync(0);
    expect(loads).toBe(1);
    answer = () => ({ ok: true });
    button?.click();
    await vi.advanceTimersByTimeAsync(0);
    expect(loads).toBe(2);
  });

  it("waits for the page to be there, when the bridge is lost before it", () => {
    Object.defineProperty(page, "readyState", {
      configurable: true,
      value: "loading",
    });
    tell("error", BRIDGE);
    expect(said()).toBe("");
    Object.defineProperty(page, "readyState", { value: "interactive" });
    for (const hear of told.DOMContentLoaded ?? []) {
      hear({ target: page });
    }
    expect(said()).toContain(LOST);
  });
});
