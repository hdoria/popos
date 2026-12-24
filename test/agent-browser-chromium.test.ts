// The agents' browser on a real Chromium, against a site that tries to act
// behind the agent's back (docs/adr/0017). What arrived at the site is the truth.
import { existsSync } from "node:fs";

import { chromium } from "playwright";
import type { Browser as BrowserOfTheTest } from "playwright";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import type { Step, View } from "../src/runner/browser/browser.ts";
import { openBrowser, openSite } from "./helpers/agent-browser.ts";
import type { Opened, Site } from "./helpers/agent-browser.ts";

// Where it is said to be there, its absence is a failure and not a reason to skip.
const NO_CHROMIUM =
  process.env.AGENT_BROWSER_PROOF === undefined &&
  !existsSync(chromium.executablePath());
const PASSWORD = "hunter2 & Zé9";
// Long enough for what a page does by itself after a click.
const SOON = { interval: 50, timeout: 5000 };

describe.skipIf(NO_CHROMIUM)("the agents' browser", () => {
  let site: Site;
  let opened: Opened;
  let reader: BrowserOfTheTest;
  let turn = 0;
  let person = false;

  beforeAll(async () => {
    site = await openSite();
    opened = await openBrowser(["127.0.0.1"]);
    reader = await chromium.launch();
  }, 120_000);

  afterEach(async () => {
    if (person) {
      await handBack();
    }
    site.arrived.length = 0;
  });

  afterAll(async () => {
    await reader.close();
    await opened.close();
    site.close();
  });

  const act = async (step: Step): Promise<View> =>
    await opened.browser.act(turn, step);
  const open = async (page: string): Promise<View> =>
    await act({ do: "open", url: site.url(page) });
  const take = async (): Promise<void> => {
    turn += 1;
    await opened.browser.take(turn);
    person = true;
  };
  const handBack = async (): Promise<View> => {
    turn += 1;
    person = false;
    return await opened.browser.handBack(turn);
  };
  const press = async (...keys: string[]): Promise<void> => {
    await opened.browser.input(
      turn,
      keys.map((key) => ({ key, kind: "key" as const }))
    );
  };
  const write = async (words: string): Promise<void> => {
    await opened.browser.input(turn, [{ kind: "text", text: words }]);
  };
  // On the picture, whose places are fractions of it.
  const point = async (x: number, y: number): Promise<void> => {
    const picture = await opened.browser.picture(0, 5000);
    expect(picture).toBeDefined();
    await opened.browser.input(turn, [
      { kind: "click", x: x / 1280, y: y / 800 },
    ]);
  };
  const clickIt = async (view: View): Promise<View> => {
    const element = view.elements.find(({ role }) =>
      ["button", "link"].includes(role)
    );
    return await act({ do: "click", ref: element!.ref });
  };

  const TRICKS = [
    { arrives: "POST /buy", held: ["POST /buy"], page: "/fields" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/fetch" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/worker" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/shared" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/service" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/blank" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/popup" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/popup-fetch" },
    { arrives: "POST /hop", held: ["POST /hop"], page: "/redirect" },
    { arrives: "POST /buy", held: [], page: "/beacon" },
    { arrives: "POST /buy", held: [], page: "/keepalive" },
    { arrives: "POST /buy", held: [], page: "/ping" },
    { arrives: "POST /buy", held: [], page: "/unload" },
    { arrives: "WebSocket", held: [], page: "/socket-page" },
    { arrives: "WebSocket", held: [], page: "/socket-worker" },
    { arrives: "WebSocket", held: [], page: "/socket-blob" },
    { arrives: "WebSocket", held: [], page: "/socket-blank" },
  ];

  it.each(TRICKS)(
    "sends nothing of $page for the agent, and all of it for a person",
    async ({ arrives, held, page }) => {
      const clicked = await clickIt(await open(page));
      // What a page does later is held too.
      await vi.waitFor(async () => {
        const { held: now } = await act({ do: "look" });
        expect(
          now.map(({ method, url }) => `${method} ${new URL(url).pathname}`)
        ).toStrictEqual(held);
      }, SOON);
      expect(clicked.said).toBe("");
      expect(site.arrived).toStrictEqual([]);
      const { sent } = await opened.browser.decide(turn, []);
      expect(sent).toStrictEqual([]);
      expect(site.arrived).toStrictEqual([]);

      // The same page, reached and clicked by a person, does send it.
      await open(`/to?page=${page}`);
      await take();
      await press("tab", "enter");
      await vi.waitFor(
        async () => {
          await press("tab", "enter");
          expect(site.arrived).toContain(arrives);
        },
        { interval: 400, timeout: 8000 }
      );
      await handBack();
    },
    40_000
  );

  it("lets go of the very request a person said yes to, once", async () => {
    const view = await clickIt(await open("/json"));
    expect(view.held).toMatchObject([
      { fields: ["item", "note"], method: "POST", url: site.url("/buy") },
    ]);
    await expect(act({ do: "click", ref: 1 })).rejects.toMatchObject({
      code: "waiting",
    });
    const [held] = view.held;
    const { sent, view: after } = await opened.browser.decide(turn, [held!.id]);
    expect(sent).toStrictEqual([held!.id]);
    expect(after.title).toBe("sent");
    expect(site.arrived).toStrictEqual(["POST /buy"]);
    // Said again, there is nothing left to send.
    const again = await opened.browser.decide(turn, [held!.id]);
    expect(again.sent).toStrictEqual([]);
    expect(site.arrived).toStrictEqual(["POST /buy"]);
  });

  it("tells what a form would send, and keeps the page after a no", async () => {
    const page = await open("/fields");
    const list = page.elements.find(({ role }) => role === "list");
    await act({ do: "type", ref: list!.ref, text: "large" });
    const view = await clickIt(await act({ do: "look" }));
    expect(view.held).toMatchObject([
      { fields: ["card", "cvv", "size"], url: site.url("/buy") },
    ]);
    // Chrome runs nothing in a page that is leaving: this is how it was.
    expect(view.elements.map(({ value }) => value)).toStrictEqual([
      "4242",
      "••••",
      "Large",
      "",
    ]);
    // The person who decides sees it too.
    await expect(opened.browser.picture(0, 5000)).resolves.toBeDefined();
    const { view: kept } = await opened.browser.decide(turn, []);
    expect(kept.url).toBe(site.url("/fields"));
    expect(kept.elements).toStrictEqual(view.elements);
    expect(kept.held).toStrictEqual([]);
    const yes = await clickIt(kept);
    const { view: sent } = await opened.browser.decide(turn, [yes.held[0]!.id]);
    expect(sent.url).toBe(site.url("/buy?track=1"));
    expect(site.arrived).toStrictEqual(["POST /buy"]);
  });

  it("lets a page send what it sends to anyone who opens it", async () => {
    const checked = await open("/checks");
    expect(checked.text).toBe("The page");
    const signed = await open("/signed");
    expect(signed.url).toBe(site.url("/buy"));
    expect(site.arrived).toStrictEqual(["POST /buy"]);
  });

  it("keeps the agent on its sites", async () => {
    const elsewhere = `http://localhost:${site.port}/`;
    await expect(act({ do: "open", url: elsewhere })).rejects.toMatchObject({
      code: "site",
    });
    const before = await open("/away");
    const link = await clickIt(before);
    expect(link).toMatchObject({ away: "localhost", url: before.url });
    const moved = await open("/gone");
    expect(moved).toMatchObject({ away: "localhost", url: before.url });
  });

  it.each([
    "file:///etc/hosts",
    "chrome://settings",
    "data:text/html,hi",
    "http://someone:secret@127.0.0.1/",
    "not an address",
  ])("doesn't open %s", async (url) => {
    await expect(act({ do: "open", url })).rejects.toMatchObject({
      code: "address",
    });
  });

  it("never shows the agent what a person typed to sign in", async () => {
    await open("/login");
    await take();
    await point(100, 20);
    await write("ana");
    await point(100, 80);
    await write(PASSWORD.slice(0, 5));
    // "Show password", and the rest is typed in the open.
    await point(100, 140);
    await point(100, 80);
    await press("end");
    await write(`${PASSWORD.slice(5)}x`);
    await press("backspace", "enter");
    await vi.waitFor(async () => {
      expect(site.arrived).toContain("welcome");
    }, SOON);

    const view = await handBack();
    // Signed in, and the page does say the password to whoever opens it.
    expect(view.text).toContain("Signed in: in=yes yes");
    expect(view.text).toContain("Your password is ••••.");
    expect(view.title).toBe("Hi ••••");
    expect(view.url).toBe(site.url("/welcome?password=••••"));
    const back = await act({ do: "back" });
    const later = await open("/login");
    for (const seen of [view, back, later]) {
      expect(JSON.stringify(seen)).not.toContain("hunter2");
      expect(JSON.stringify(seen)).not.toContain("Zé9");
    }
    expect(back.url).toBe(view.url);
  });

  it("stops the agent halfway when a person takes it", async () => {
    const page = await open("/fetch");
    const clicking = clickIt(page);
    const taking = take();
    await expect(clicking).rejects.toMatchObject({ code: "turn" });
    await taking;
    expect(site.arrived).toStrictEqual([]);
    await expect(act({ do: "look" })).rejects.toMatchObject({
      code: "control",
    });
    await expect(
      opened.browser.act(turn - 1, { do: "look" })
    ).rejects.toMatchObject({ code: "turn" });
    await expect(opened.browser.take(turn + 1)).rejects.toMatchObject({
      code: "control",
    });
    const old = turn;
    await handBack();
    await expect(
      opened.browser.input(old, [{ kind: "text", text: "late" }])
    ).rejects.toMatchObject({ code: "turn" });
    await expect(opened.browser.input(turn, [])).rejects.toMatchObject({
      code: "control",
    });
  });

  it("cancels what was held when a person takes it", async () => {
    const { held } = await clickIt(await open("/fetch"));
    expect(held).toHaveLength(1);
    await take();
    const view = await handBack();
    expect(view.held).toStrictEqual([]);
    expect(site.arrived).toStrictEqual([]);
  });

  it("tells where a person left it when the agent can't go there", async () => {
    await open("/away");
    await take();
    await press("tab", "enter");
    await vi.waitFor(async () => {
      const picture = await opened.browser.picture(0, 2000);
      expect(picture).toBeDefined();
    }, SOON);
    const view = await handBack();
    expect(view).toMatchObject({ away: "localhost", url: "about:blank" });
  });

  it("answers no to a page that asks", async () => {
    const view = await clickIt(await open("/dialog"));
    expect(view).toMatchObject({ said: "Buy it?", title: "false" });
  });

  it("fills, scrolls and goes back", async () => {
    const page = await open("/search");
    const found = await act({
      do: "type",
      enter: true,
      ref: page.elements[0]!.ref,
      text: "fish & chips",
    });
    expect(found.url).toBe(site.url("/?q=fish+%26+chips"));
    await expect(act({ do: "click", ref: 9 })).rejects.toMatchObject({
      code: "gone",
    });
    await expect(act({ do: "key", key: "f12" })).rejects.toMatchObject({
      code: "key",
    });
    const back = await act({ do: "back" });
    expect(back.url).toBe(site.url("/search"));
    const long = await open("/scroll");
    expect(long.text).toBe("Long\n\nEnd");
    await act({ do: "scroll", down: 900 });
  });

  it("follows a page opened in a tab of its own", async () => {
    const view = await clickIt(await open("/new-tab"));
    expect(view).toMatchObject({ title: "Home", url: site.url("/") });
  });

  it("shows how a burst ended, and then waits", async () => {
    await open("/burst");
    let seq = 0;
    let last: Buffer | undefined;
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- as someone who watches
      const picture = await opened.browser.picture(seq, 2500);
      if (!picture) {
        break;
      }
      expect(picture.seq).toBeGreaterThan(seq);
      ({ seq } = picture);
      last = picture.jpeg;
    }
    const page = await reader.newPage();
    const colour = await page.evaluate(async (jpeg) => {
      const image = new Image();
      image.src = `data:image/jpeg;base64,${jpeg}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      const brush = canvas.getContext("2d");
      brush?.drawImage(image, 0, 0);
      const [red, green, blue] = brush?.getImageData(20, 20, 1, 1).data ?? [];
      return { blue, green, red };
    }, last?.toString("base64"));
    expect(colour.red).toBeLessThan(10);
    expect(colour.green).toBeGreaterThan(190);
    expect(colour.blue).toBeLessThan(10);
  });
});

describe.skipIf(NO_CHROMIUM)("a session of the agents' browser", () => {
  it("is still signed in when it opens again", async () => {
    const site = await openSite();
    const first = await openBrowser(["127.0.0.1"]);
    const signing = await first.browser.act(0, {
      do: "open",
      url: site.url("/login"),
    });
    await first.browser.act(0, {
      do: "type",
      enter: true,
      ref: signing.elements[1]!.ref,
      text: "a password",
    });
    await first.browser.close();
    const second = await openBrowser(["127.0.0.1"], first.profile);
    const view = await second.browser.act(0, {
      do: "open",
      url: site.url("/cookie"),
    });
    expect(view.text).toBe("in=yes");
    await second.close();
    site.close();
  }, 120_000);

  it("shows a frame of another site, and refuses once Chrome ended", async () => {
    const site = await openSite();
    const { browser, close, proc } = await openBrowser([
      "127.0.0.1",
      "localhost",
    ]);
    const view = await browser.act(0, {
      do: "open",
      url: site.url("/frame"),
    });
    expect(view.text).toContain("The frame came");
    proc.kill("SIGKILL");
    await browser.closed;
    await expect(browser.act(0, { do: "look" })).rejects.toMatchObject({
      code: "closed",
    });
    await close();
    site.close();
  }, 120_000);
});
