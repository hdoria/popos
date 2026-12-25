// The agents' browser on a real Chromium, against a site that tries to act
// behind the agent's back (docs/adr/0017). What arrived at the site is the truth.
// Only with AGENT_BROWSER_PROOF=1.
import { setTimeout as wait } from "node:timers/promises";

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
import { RefusalError } from "../src/runner/browser/refusal.ts";
import { openBrowser, openSite } from "./helpers/agent-browser.ts";
import type { Opened, Site } from "./helpers/agent-browser.ts";

// Only where it is asked for, as the PostgreSQL proofs: it takes minutes, and
// Chromium being on a machine says nothing about wanting this.
const NOT_ASKED = process.env.AGENT_BROWSER_PROOF !== "1";
const PASSWORD = "hunter2 & Zé9";
// Long enough for what a page does by itself after a click.
const SOON = { interval: 50, timeout: 5000 };

// Why it was refused, for what is looked at later.
const codeOf = async (work: Promise<unknown>): Promise<string> => {
  try {
    await work;
    return "";
  } catch (error) {
    return error instanceof RefusalError ? error.code : "other";
  }
};

describe.skipIf(NOT_ASKED)("the agents' browser", { timeout: 60_000 }, () => {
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
    const picture = await opened.browser.picture(turn, 0, 5000);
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
    { arrives: "POST /buy", held: ["POST /buy"], page: "/pay" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/plants" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/blank" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/popup" },
    { arrives: "POST /buy", held: ["POST /buy"], page: "/popup-fetch" },
    { arrives: "POST /hop", held: ["POST /hop"], page: "/redirect" },
    { arrives: "POST /buy", held: [], page: "/beacon" },
    { arrives: "POST /buy", held: [], page: "/keepalive" },
    { arrives: "POST /buy", held: [], page: "/ping" },
    { arrives: "POST /buy", held: [], page: "/unload" },
    { arrives: "POST /buy", held: [], page: "/unload-fetch" },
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

  it.each([
    "/socket-opens",
    "/odd?status=300",
    "/odd?status=302",
    "/odd?status=520",
    "/odd?type=*/*",
    "/odd?type=unknown/unknown",
    "/odd?type=foo",
    "/odd?type=image/png&type=text/html",
  ])("opens no socket in %s", async (page) => {
    await open(page);
    // Again, inside another page.
    await open(`/within?page=${encodeURIComponent(page)}`);
    await wait(500);
    expect(site.arrived).toStrictEqual([]);
  });

  it("lets no site leave a program behind, for anyone", async () => {
    const view = await open("/service");
    expect(view.title).toBe("refused");
    await open("/to?page=/service");
    await take();
    await press("tab", "enter");
    await wait(1000);
    const back = await handBack();
    expect(back.title).toBe("refused");
    expect(site.arrived).toStrictEqual([]);
  });

  it("leaves nothing to be done in a page the agent left", async () => {
    await clickIt(await open("/leaves"));
    const back = await act({ do: "back" });
    expect(back.url).toBe(site.url("/leaves"));
    await wait(1500);
    expect(site.arrived).toStrictEqual([]);
  });

  it("goes back over what was sent without sending it again", async () => {
    const { held } = await clickIt(await open("/fields"));
    await opened.browser.decide(turn, [held[0]!.id]);
    await open("/");
    await act({ do: "back" });
    await wait(500);
    expect(site.arrived).toStrictEqual(["POST /buy"]);
  });

  it("follows a page that moved, and shows what is inside one", async () => {
    const page = await clickIt(await open("/moves"));
    expect(page.url).toBe(site.url("/"));
    await clickIt(await open("/moves-fetch"));
    await vi.waitFor(async () => {
      const { title } = await act({ do: "look" });
      expect(title).toBe("/");
    }, SOON);
    await open("/srcdoc");
    await vi.waitFor(async () => {
      const { text } = await act({ do: "look" });
      expect(text).toContain("It came");
    }, SOON);
  });

  it("doesn't take in a page or a request of any size", async () => {
    await expect(open("/bomb")).rejects.toMatchObject({ code: "failed" });
    const huge = await clickIt(await open("/huge"));
    expect(huge.held).toStrictEqual([]);
    const after = await open("/");
    expect(after.title).toBe("Home");
    expect(site.arrived).toStrictEqual([]);
  });

  it("begins again on an address the agent opens", async () => {
    // Leaves a window that could still send for the page the agent clicked.
    await clickIt(await open("/pay"));
    await wait(1200);
    await opened.browser.decide(turn, []);
    const checked = await open("/checks");
    expect(checked).toMatchObject({ held: [], text: "The page" });
  });

  it("shows a page whose number Chrome doesn't know", async () => {
    const page = "/odd?status=520&type=text/html";
    const view = await open(page);
    expect(view.url).toBe(site.url(page));
  });

  it("tells what was sent though a person took it right after", async () => {
    const { held } = await clickIt(await open("/fetch"));
    const deciding = opened.browser.decide(turn, [held[0]!.id]);
    await vi.waitFor(() => {
      expect(site.arrived).toStrictEqual(["POST /buy"]);
    }, SOON);
    await take();
    await expect(deciding).resolves.toStrictEqual({
      sent: [held[0]!.id],
      unsure: [],
    });
  });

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
    expect(after?.title).toBe("sent");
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
    await expect(opened.browser.picture(turn, 0, 5000)).resolves.toBeDefined();
    const { view: kept } = await opened.browser.decide(turn, []);
    expect(kept?.url).toBe(site.url("/fields"));
    expect(kept?.elements).toStrictEqual(view.elements);
    expect(kept?.held).toStrictEqual([]);
    const yes = await clickIt(kept!);
    const { view: sent } = await opened.browser.decide(turn, [yes.held[0]!.id]);
    expect(sent?.url).toBe(site.url("/buy?track=1"));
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
    expect(moved).toMatchObject({ away: "localhost", url: "about:blank" });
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

  it.each([
    { password: "Senha!2026 (a)", typed: async () => {} },
    {
      password: "hunter2",
      typed: async () => {
        await write("X");
        await press("arrowleft", "delete");
      },
    },
  ])(
    "hides $password as an address writes it, however it was typed",
    async ({ password, typed }) => {
      await open("/login-plain");
      await take();
      await write(password);
      await typed();
      await press("enter");
      await vi.waitFor(async () => {
        expect(site.arrived).toContain("welcome");
      }, SOON);
      const view = await handBack();
      expect(view.url).toBe(site.url("/welcome?password=••••"));
      expect(view.title).toBe("Hi ••••");
    }
  );

  it("hides one corrected in a frame of the same site", async () => {
    await open("/within?page=/login-plain");
    await take();
    await press("tab");
    await write("Xhunter2");
    await press("home", "delete");
    await handBack();
    const page = await open("/welcome?password=hunter2");
    expect(page.title).toBe("Hi ••••");
  });

  it("hides one that a page takes before it goes on to another", async () => {
    // No other test types these: what one hid stays hidden in the next.
    await open("/login-pin");
    await take();
    await write("8462");
    await vi.waitFor(() => {
      expect(site.arrived).toContain("typed 0");
    }, SOON);
    await write("margin5y");
    await handBack();
    for (const typed of ["8462", "margin5y"]) {
      // oxlint-disable-next-line no-await-in-loop -- one page after the other
      const page = await open(`/welcome?password=${typed}`);
      expect(page.title).toBe("Hi ••••");
    }
  });

  it("hides each of those a page takes one after the other", async () => {
    await open("/login-steps");
    await take();
    for (const letter of "7391hunter2xother987") {
      // oxlint-disable-next-line no-await-in-loop -- one letter after the other
      await write(letter);
    }
    await handBack();
    for (const typed of ["7391", "hunter2x", "other987"]) {
      // oxlint-disable-next-line no-await-in-loop -- one page after the other
      const page = await open(`/welcome?password=${typed}`);
      expect(page.title).toBe("Hi ••••");
    }
  });

  it.each([
    { field: 'id="user_pwd"', typed: "larch71q" },
    { field: 'name="userPass"', typed: "birch72q" },
    {
      field: 'name="other" style="-webkit-text-security:disc"',
      typed: "ash73qq",
    },
    { field: 'type="tel" name="code"', typed: "551974" },
    { field: 'name="smsCode"', typed: "551975" },
    { field: 'id="codigo-verificacao"', typed: "551976" },
    { field: 'name="passcode"', typed: "551977" },
    { field: 'name="pincode"', typed: "551978" },
    { field: 'name="smscode"', typed: "551979" },
    { field: 'id="cvv"', typed: "9073" },
    { field: 'autocomplete="cc-csc"', typed: "7318" },
    { field: 'name="card_cvc"', typed: "8426" },
  ])("hides what is typed in $field", async ({ field, typed }) => {
    await open(`/field?attributes=${encodeURIComponent(field)}`);
    await take();
    await write(typed);
    await press("enter");
    await vi.waitFor(async () => {
      expect(site.arrived).toContain("welcome");
    }, SOON);
    const view = await handBack();
    expect(view.title).toBe("Hi ••••");
  });

  it.each([
    { field: 'name="passenger"', typed: "maple81q" },
    { field: 'name="zip_code"', typed: "551981" },
    { field: 'type="tel" name="countryCode"', typed: "551982" },
    { field: 'name="codigoCliente"', typed: "661983" },
    { field: 'name="codigo_produto"', typed: "661984" },
    { field: 'name="codigoPedido"', typed: "661985" },
    { field: 'id="codigo-rastreio"', typed: "661986" },
    { field: 'id="codigo-barras"', typed: "661987" },
  ])("tells the agent what is typed in $field", async ({ field, typed }) => {
    await open(`/field?attributes=${encodeURIComponent(field)}`);
    await take();
    await write(typed);
    await press("enter");
    await vi.waitFor(async () => {
      expect(site.arrived).toContain("welcome");
    }, SOON);
    const view = await handBack();
    expect(view.title).toBe(`Hi ${typed}`);
  });

  it.each([
    { next: "goes on", written: "Cedar91suggested" },
    { next: "gives it back", written: "Cedar92suggested" },
  ])(
    "hides one the page itself wrote, when the person $next",
    async ({ next, written }) => {
      await open(`/suggest?password=${written}`);
      await take();
      await point(100, 80);
      if (next === "goes on") {
        await point(100, 140);
        await wait(1000);
      }
      await handBack();
      const page = await open(`/welcome?password=${written}`);
      expect(page.title).toBe("Hi ••••");
    }
  );

  it("hides one the page wrote before it filled many others", async () => {
    await open("/many?password=Cedar93suggested");
    await take();
    await write("a");
    await write("b");
    await handBack();
    const page = await open("/welcome?password=Cedar93suggested");
    expect(page.title).toBe("Hi ••••");
  });

  it("hides one the page copies as it is typed, and none of its beginnings", async () => {
    await open("/copy");
    await take();
    for (const letter of "contato7Zq") {
      // oxlint-disable-next-line no-await-in-loop -- in the order they are typed
      await write(letter);
    }
    await handBack();
    const others = "o contrato do contador";
    const page = await open(`/welcome?password=${others}, contato7Zq`);
    expect(page.title).toBe(`Hi ${others}, ••••`);
  });

  it("hides it in all the agent is told", async () => {
    await open("/login-plain");
    await take();
    await write("hunter2xyz");
    await handBack();
    const page = await open("/spill?password=hunter2xyz");
    const button = page.elements.find(({ label }) => label === "Send");
    const sending = await act({ do: "click", ref: button!.ref });
    await vi.waitFor(async () => {
      const { held } = await act({ do: "look" });
      expect(held).toMatchObject([
        { fields: ["••••"], url: site.url("/buy/••••") },
      ]);
    }, SOON);
    const { view: refused } = await opened.browser.decide(turn, []);
    const link = refused!.elements.find(({ role }) => role === "link");
    const leaving = await act({ do: "click", ref: link!.ref });
    expect(sending.dropped).toStrictEqual(["••••.localhost"]);
    expect(leaving.away).toBe("••••.localhost");
    for (const seen of [page, sending, refused, leaving]) {
      expect(JSON.stringify(seen)).not.toContain("hunter2");
    }
  });

  it("hides it where the page's words were cut in the middle", async () => {
    await open("/login-plain");
    await take();
    await write("hunter2xyz");
    await handBack();
    const page = await open("/welcome-cut?password=hunter2xyz");
    expect(page.title).toBe("-••••");
    expect(page.elements).toMatchObject([{ label: "-••••" }]);
    expect(page.text).toMatch(/^-••••/u);
    expect(JSON.stringify(page)).not.toContain("hun");
  });

  it("never goes back to the page a person was on", async () => {
    await open("/draft");
    await take();
    await write("person-draft");
    await press("tab", "enter");
    await wait(1000);
    const view = await handBack();
    await wait(1000);
    const later = await act({ do: "look" });
    const back = await act({ do: "back" });
    for (const seen of [view, later, back]) {
      expect(JSON.stringify(seen)).not.toContain("person-draft");
    }
  });

  it("still shows the page when a person takes it back at once", async () => {
    await open("/");
    for (const after of [500, 650, 800]) {
      // oxlint-disable no-await-in-loop -- one after the other
      await take();
      const giving = codeOf(handBack());
      await wait(after);
      await take();
      await giving;
      await expect(
        opened.browser.picture(turn, 0, 5000)
      ).resolves.toBeDefined();
      await handBack();
      // oxlint-enable no-await-in-loop
    }
  });

  it("goes on after a page that is busy with itself", async () => {
    const page = await open("/loop");
    await expect(clickIt(page)).rejects.toMatchObject({ code: "stuck" });
    const home = await open("/");
    expect(home.title).toBe("Home");
    const clicking = codeOf(clickIt(await open("/loop")));
    await wait(1000);
    await take();
    await expect(clicking).resolves.toBe("turn");
    const back = await handBack();
    expect(back.url).toBe(site.url("/loop"));
  }, 120_000);

  it("goes on after a page in another tab is busy with itself", async () => {
    await clickIt(await open("/loop-aside")).catch(() => {});
    await wait(1000);
    const home = await open("/");
    expect(home.title).toBe("Home");

    await open("/loop-aside");
    await take();
    await press("tab", "enter");
    await wait(1500);
    await expect(handBack()).resolves.toBeDefined();
    const again = await open("/");
    expect(again.title).toBe("Home");
  }, 120_000);

  it.each([
    { after: "/loop-leaving", page: "/loop-leaving" },
    { after: "", page: "/never-aside" },
  ])("goes on when $page is not left like others", async ({ after, page }) => {
    await open(page);
    await take();
    await press("tab", "enter");
    await wait(500);
    const view = await handBack();
    expect(view.url).toBe(after === "" ? "about:blank" : site.url(after));
    const home = await open("/");
    expect(home.title).toBe("Home");
  });

  it("reads a page of any size without stopping for it", async () => {
    const page = await open("/long");
    expect(page.title).toBe("Long");
    expect(page.text).toMatch(/^word word /u);
    expect(page.text).toHaveLength(8000);
  });

  it("shows nothing of the person's from when they give it back", async () => {
    await open("/login");
    await take();
    const seen = await opened.browser.picture(turn, 0, 5000);
    expect(seen).toBeDefined();
    const looking = codeOf(opened.browser.picture(turn, seen!.seq, 5000));
    const giving = handBack();
    await expect(opened.browser.picture(turn, 0, 0)).resolves.toBeUndefined();
    await giving;
    await expect(looking).resolves.toBe("turn");
  });

  it("gives up on a site that doesn't answer, and stays open", async () => {
    await expect(open("/never")).rejects.toMatchObject({ code: "failed" });
    const home = await open("/");
    expect(home.title).toBe("Home");
  }, 120_000);

  it("does nothing more to the page once it changed hands", async () => {
    await open("/keys");
    const pressing = act({ do: "key", key: "end" });
    const taking = take();
    await expect(pressing).rejects.toMatchObject({ code: "turn" });
    await taking;
    expect(site.arrived).toStrictEqual([]);

    const many = opened.browser.input(
      turn,
      Array.from({ length: 400 }, () => ({ key: "end", kind: "key" as const }))
    );
    const stopped = codeOf(many);
    await vi.waitFor(async () => {
      expect(site.arrived).not.toStrictEqual([]);
    }, SOON);
    await handBack();
    await expect(stopped).resolves.toBe("turn");
    expect(site.arrived.length).toBeLessThan(400);
  });

  it("sends nothing of the agent's when a person takes it to stop", async () => {
    const { held } = await clickIt(await open("/retry"));
    expect(held).toHaveLength(1);
    await take();
    await wait(1000);
    expect(site.arrived).toStrictEqual([]);
  });

  it("stays open when a person takes it while it goes back", async () => {
    await open("/login-plain");
    await take();
    const giving = codeOf(handBack());
    await wait(400);
    await take();
    await expect(giving).resolves.toBe("turn");
    await write("still here");
    const view = await handBack();
    expect(view.said).toBe("");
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
    const old = turn;
    await handBack();
    await expect(opened.browser.handBack(turn + 1)).rejects.toMatchObject({
      code: "control",
    });
    await expect(
      opened.browser.input(old, [{ kind: "text", text: "late" }])
    ).rejects.toMatchObject({ code: "turn" });
    await expect(opened.browser.input(turn, [])).rejects.toMatchObject({
      code: "control",
    });
  });

  it("begins again for the agent, and stops what it did before", async () => {
    const page = await open("/fetch");
    const { held } = await clickIt(page);
    expect(held).toHaveLength(1);
    const old = turn;
    turn += 1;
    await opened.browser.begin(turn);
    await expect(opened.browser.act(old, { do: "look" })).rejects.toMatchObject(
      { code: "turn" }
    );
    const { sent } = await opened.browser.decide(turn, [held[0]!.id]);
    expect(sent).toStrictEqual([]);
    const view = await act({ do: "look" });
    expect(view).toMatchObject({ held: [], url: page.url });
    expect(site.arrived).toStrictEqual([]);
  });

  // What a person wrote in the page, and gave to nobody.
  const drafted = async (): Promise<void> => {
    await open("/search");
    await take();
    await point(60, 20);
    await write("person-draft");
  };
  const valueNow = async (): Promise<string | undefined> => {
    const { elements } = await act({ do: "look" });
    return elements.at(0)?.value;
  };

  it("shows the next person nothing of the one before", async () => {
    await drafted();
    const before = await opened.browser.picture(turn, 0, 5000);
    turn += 1;
    const taking = opened.browser.take(turn);
    await expect(opened.browser.picture(turn, 0, 0)).resolves.toBeUndefined();
    await taking;
    const after = await opened.browser.picture(turn, before!.seq, 5000);
    expect(after).toBeDefined();
    // The draft was in the page the first one had. What is typed now is alone.
    await point(60, 20);
    await write("mine");
    await press("enter");
    await vi.waitFor(async () => {
      const picture = await opened.browser.picture(turn, 0, 2000);
      expect(picture).toBeDefined();
    }, SOON);
    const view = await handBack();
    expect(view.url).toBe(site.url("/?q=mine"));
  });

  it("shows the next person nothing though the giving back stopped halfway", async () => {
    for (const after of [0, 200, 500]) {
      // oxlint-disable no-await-in-loop -- one after the other
      await drafted();
      const giving = codeOf(handBack());
      await wait(after);
      // It was freed in between, so the turn right after was nobody's.
      turn += 2;
      person = true;
      const taking = opened.browser.take(turn);
      await expect(giving).resolves.toBe("turn");
      await expect(opened.browser.picture(turn, 0, 0)).resolves.toBeUndefined();
      await taking;
      await expect(
        opened.browser.picture(turn, 0, 5000)
      ).resolves.toBeDefined();
      await point(60, 20);
      await write("mine");
      await press("enter");
      await wait(1000);
      const view = await handBack();
      expect(view.url).toBe(site.url("/?q=mine"));
      // oxlint-enable no-await-in-loop
    }
  });

  it("shows the next person nothing of what the agent did for another", async () => {
    const page = await open("/search");
    const [field] = page.elements;
    await act({ do: "type", ref: field!.ref, text: "agent-draft" });
    await opened.browser.picture(turn, 0, 5000);
    // The answer ended, and someone else took it.
    turn += 2;
    person = true;
    const taking = opened.browser.take(turn);
    await expect(opened.browser.picture(turn, 0, 0)).resolves.toBeUndefined();
    await taking;
    await point(60, 20);
    await write("mine");
    await press("enter");
    await wait(1000);
    const view = await handBack();
    expect(view.url).toBe(site.url("/?q=mine"));

    const again = await open("/search");
    await act({
      do: "type",
      ref: again.elements[0]!.ref,
      text: "agent-draft",
    });
    turn += 2;
    await opened.browser.begin(turn);
    await expect(valueNow()).resolves.toBe("");
  });

  it("shows the next person nothing when their taking it was lost", async () => {
    for (const after of [0, 100, 200]) {
      // oxlint-disable no-await-in-loop -- one after the other
      await drafted();
      // It was freed, someone else took it, and only their giving it back came.
      turn += 3;
      const giving = codeOf(opened.browser.handBack(turn));
      await wait(after);
      await expect(codeOf(opened.browser.take(turn - 1))).resolves.toBe("turn");
      await take();
      await giving;
      await point(60, 20);
      await write("mine");
      await press("enter");
      await wait(1000);
      const view = await handBack();
      expect(view.url).toBe(site.url("/?q=mine"));
      // oxlint-enable no-await-in-loop
    }
  });

  it("begins for the agent without what a person left in the page", async () => {
    await drafted();
    turn += 1;
    person = false;
    await opened.browser.begin(turn);
    await expect(valueNow()).resolves.toBe("");
  });

  it("begins without it though the giving back stopped halfway", async () => {
    for (const after of [0, 200, 500]) {
      // oxlint-disable no-await-in-loop -- one after the other
      await drafted();
      const giving = codeOf(handBack());
      await wait(after);
      turn += 1;
      await opened.browser.begin(turn);
      await expect(giving).resolves.toBe("turn");
      await expect(valueNow()).resolves.toBe("");
      await expect(
        opened.browser.picture(turn, 0, 5000)
      ).resolves.toBeDefined();
      // oxlint-enable no-await-in-loop
    }
  });

  it("tells at once what a tab of its own would send", async () => {
    const page = await open("/blank");
    const asked = Date.now();
    const { held } = await clickIt(page);
    expect(held).toHaveLength(1);
    expect(Date.now() - asked).toBeLessThan(5000);
    const { view } = await opened.browser.decide(turn, [held[0]!.id]);
    expect(view?.url).toBe(site.url("/buy"));
    expect(site.arrived).toStrictEqual(["POST /buy"]);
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
      const picture = await opened.browser.picture(turn, 0, 2000);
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
      const picture = await opened.browser.picture(turn, seq, 2500);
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

describe.skipIf(NOT_ASKED)(
  "a session of the agents' browser",
  { timeout: 60_000 },
  () => {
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

    it.each(["/never", "/loop"])(
      "is a person's at once, whatever %s does",
      async (page) => {
        const site = await openSite();
        const { browser, close } = await openBrowser(["127.0.0.1"]);
        const view = await browser.act(0, {
          do: "open",
          url: site.url(page === "/never" ? "/" : page),
        });
        const step: Step =
          page === "/never"
            ? { do: "open", url: site.url(page) }
            : { do: "click", ref: view.elements[0]!.ref };
        const going = codeOf(browser.act(0, step));
        await wait(1000);
        const asked = Date.now();
        await browser.take(1);
        expect(Date.now() - asked).toBeLessThan(5000);
        await expect(going).resolves.toBe("turn");
        const back = await browser.handBack(2);
        expect(back.held).toStrictEqual([]);
        const home = await browser.act(2, { do: "open", url: site.url("/") });
        expect(home.title).toBe("Home");
        await close();
        site.close();
      },
      120_000
    );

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
      expect(view.url).toBe(site.url("/frame"));
      await vi.waitFor(async () => {
        const { text } = await browser.act(0, { do: "look" });
        expect(text).toContain("The frame came");
      }, SOON);
      proc.kill("SIGKILL");
      await browser.closed;
      await expect(browser.act(0, { do: "look" })).rejects.toMatchObject({
        code: "closed",
      });
      await expect(browser.take(1)).rejects.toMatchObject({ code: "closed" });
      await close();
      site.close();
    }, 120_000);
  }
);
