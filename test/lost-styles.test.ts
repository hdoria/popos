// The styles the network lost, on a page made of only what lost-styles.ts
// touches. test/postgres-web-first-setup-ui.test.ts sees it in Chromium; the
// sheet that isn't there yet is Safari's, which CI doesn't have.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Sheet = { cssRules: unknown[] } | null;

class FakeLink extends EventTarget {
  crossOrigin: string | null = null;
  href = "https://popos.example/app.css";
  rel = "";
  sheet: Sheet = null;

  after(link: FakeLink): void {
    page.splice(page.indexOf(this) + 1, 0, link);
  }

  remove(): void {
    page.splice(page.indexOf(this), 1);
  }
}

let page: FakeLink[] = [];
let tellPage: (event: { target: unknown }) => void = () => {};
let browser = new EventTarget();

const linkWith = (sheet: Sheet): FakeLink =>
  Object.assign(new FakeLink(), { rel: "stylesheet", sheet });
const lose = (link: FakeLink | undefined): void => {
  link?.dispatchEvent(new Event("error"));
  tellPage({ target: link });
};
const networkBack = (): void => {
  browser.dispatchEvent(new Event("online"));
};
const start = async (): Promise<void> => {
  vi.resetModules();
  const { askLostStylesAgain } =
    await import("../src/renderer/src/lost-styles");
  askLostStylesAgain();
};

beforeEach(() => {
  page = [];
  vi.useFakeTimers();
  vi.stubGlobal("HTMLLinkElement", FakeLink);
  vi.stubGlobal("document", {
    addEventListener: (_type: string, tell: typeof tellPage) => {
      tellPage = tell;
    },
    createElement: () => new FakeLink(),
    querySelectorAll: () => [...page],
  });
  browser = new EventTarget();
  vi.stubGlobal("window", browser);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("styles the network lost", () => {
  it("leaves alone one that came and one still on its way", async () => {
    page = [linkWith({ cssRules: [{}] }), linkWith(null)];
    await start();
    await vi.runAllTimersAsync();
    expect(page).toHaveLength(2);
  });

  it("asks once for one that both the first look and the browser found", async () => {
    const lost = linkWith({ cssRules: [] });
    page = [lost];
    await start();
    lose(lost);
    await vi.runAllTimersAsync();
    expect(page).toHaveLength(2);
    expect(page[1]?.href).toBe(lost.href);
    page[1]?.dispatchEvent(new Event("load"));
    expect(page).not.toContain(lost);
  });

  it("asks again, waiting longer each time, and stops for a file that is gone", async () => {
    page = [linkWith(null)];
    await start();
    const waits: number[] = [];
    let last: FakeLink | undefined;
    while (last !== page.at(-1)) {
      last = page.at(-1);
      const from = Date.now();
      lose(last);
      // oxlint-disable-next-line no-await-in-loop -- one wait after the other
      await vi.runAllTimersAsync();
      waits.push(Date.now() - from);
    }
    expect(waits).toStrictEqual([1000, 2000, 4000, 8000, 16_000, 0]);
    // Only the network coming back makes it worth asking for once more.
    expect(page).toStrictEqual([last]);
    networkBack();
    expect(page).toHaveLength(2);
  });

  it("asks at once when the network comes back, and not again after the wait", async () => {
    page = [linkWith(null)];
    await start();
    lose(page[0]);
    networkBack();
    expect(page).toHaveLength(2);
    await vi.runAllTimersAsync();
    expect(page).toHaveLength(2);
  });

  it("starts over for one whose last request was still out when the network came back", async () => {
    page = [linkWith(null)];
    await start();
    for (let attempt = 0; attempt < 5; attempt += 1) {
      lose(page.at(-1));
      // oxlint-disable-next-line no-await-in-loop -- one wait after the other
      await vi.runAllTimersAsync();
    }
    const last = page.at(-1);
    networkBack();
    lose(last);
    await vi.runAllTimersAsync();
    expect(page.at(-1)).not.toBe(last);
  });

  it("takes one that can't be read for lost, and asks for it the same way", async () => {
    const lost = linkWith(null);
    lost.crossOrigin = "anonymous";
    Object.defineProperty(lost, "sheet", {
      value: {
        get cssRules(): never {
          throw new DOMException("", "SecurityError");
        },
      },
    });
    page = [lost];
    await start();
    await vi.runAllTimersAsync();
    expect(page).toHaveLength(2);
    expect(page[1]).toMatchObject({
      crossOrigin: "anonymous",
      href: lost.href,
      rel: "stylesheet",
    });
  });

  it("leaves alone a lost link of another kind", async () => {
    page = [linkWith(null)];
    await start();
    const icon = linkWith(null);
    icon.rel = "icon";
    page.push(icon);
    lose(icon);
    await vi.runAllTimersAsync();
    expect(page).toHaveLength(2);
  });
});
