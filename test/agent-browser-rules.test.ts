// What the agents' browser decides without a Chrome (docs/adr/0017).
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import { Devtools } from "../src/runner/browser/devtools.ts";
import { TypedSecrets } from "../src/runner/browser/typed-secrets.ts";
import { WriteGate } from "../src/runner/browser/write-gate.ts";
import {
  describeWrite,
  goesOn,
  onSites,
  verdictOn,
} from "../src/runner/browser/writes.ts";
import type { Asked } from "../src/runner/browser/writes.ts";

const SITES = ["shop.com", "example.com.br"];
const BUY: Asked = {
  method: "POST",
  page: true,
  touched: true,
  type: "Fetch",
  url: "https://shop.com/buy",
};

describe("what a page may send while the agent drives", () => {
  it.each([
    { asked: {}, verdict: "hold" },
    { asked: { method: "DELETE" }, verdict: "hold" },
    { asked: { type: "Document" }, verdict: "hold" },
    { asked: { page: false, type: "Document" }, verdict: "hold" },
    { asked: { url: "https://pay.shop.com/x" }, verdict: "hold" },
    { asked: { method: "GET" }, verdict: "pass" },
    { asked: { method: "GET", url: "https://cdn.net/a.js" }, verdict: "pass" },
    { asked: { touched: false }, verdict: "pass" },
    { asked: { type: "Ping" }, verdict: "drop" },
    { asked: { touched: false, type: "Ping" }, verdict: "drop" },
    { asked: { url: "https://tracker.net/x" }, verdict: "drop" },
    {
      asked: { touched: false, url: "https://tracker.net/x" },
      verdict: "drop",
    },
    {
      asked: { method: "GET", type: "Document", url: "https://evil.net/" },
      verdict: "away",
    },
    {
      asked: { type: "Document", url: "https://evil.net/" },
      verdict: "away",
    },
    {
      asked: {
        method: "GET",
        page: false,
        type: "Document",
        url: "https://frame.net/",
      },
      verdict: "pass",
    },
  ])("$asked: $verdict", ({ asked, verdict }) => {
    expect(verdictOn({ ...BUY, ...asked }, SITES)).toBe(verdict);
  });

  it.each([
    { on: true, url: "https://shop.com/" },
    { on: true, url: "https://SHOP.com:8443/a" },
    { on: true, url: "https://conta.example.com.br/" },
    { on: false, url: "https://notshop.com/" },
    { on: false, url: "https://shop.com.evil.net/" },
    { on: false, url: "https://shop.com@evil.net/" },
    { on: false, url: "https://com.br/" },
    { on: false, url: "about:blank" },
    { on: false, url: "" },
  ])("$url is on the sites: $on", ({ on, url }) => {
    expect(onSites(url, SITES)).toBe(on);
  });
});

const told = (postData: string, kind: string): string[] =>
  describeWrite({
    headers: { "Content-Type": kind },
    method: "POST",
    postData,
    url: "https://shop.com/buy?session=abc#x",
  }).fields;

describe("what a person is told of a request", () => {
  it("names the site and the path, without what comes after it", () => {
    expect(
      describeWrite({ method: "PUT", url: "https://shop.com/buy?token=abc" })
    ).toStrictEqual({
      fields: [],
      method: "PUT",
      url: "https://shop.com/buy",
    });
  });

  it("names the fields and never says what is in them", () => {
    expect(
      told("card=4242&size=L&size=M", "application/x-www-form-urlencoded")
    ).toStrictEqual(["card", "size"]);
    expect(told('{"card":"4242","n":1}', "application/json")).toStrictEqual([
      "card",
      "n",
    ]);
    expect(
      told(
        '--x\r\nContent-Disposition: form-data; name="photo"; filename="a.png"\r\n\r\nname="no"\r\n--x--',
        "multipart/form-data; boundary=x"
      )
    ).toContain("photo");
    expect(told("4242", "text/plain")).toStrictEqual([]);
    expect(told("[1]", "application/json")).toStrictEqual([]);
  });

  it("keeps the names short and few", () => {
    const many = new URLSearchParams(
      Array.from({ length: 50 }, (_, n) => [`${n}${"a".repeat(5000)}`, "1"])
    );
    const names = told(
      many.toString(),
      "application/x-www-form-urlencoded;charset=UTF-8"
    );
    expect(names).toHaveLength(20);
    // Cut further once what a person typed is hidden in them.
    expect(Math.max(...names.map(({ length }) => length))).toBeLessThan(1001);
  });
});

const moved = (value: string) => [{ name: "Location", value }];

describe("an answer that goes on to another address", () => {
  it.each([
    { goes: true, headers: moved("/next"), status: 302 },
    { goes: true, headers: moved("/next"), status: 308 },
    // Chrome shows these as pages, and a page can open a socket.
    { goes: false, headers: [], status: 302 },
    { goes: false, headers: moved(" "), status: 302 },
    { goes: false, headers: moved("/next"), status: 300 },
    { goes: false, headers: moved("/next"), status: 200 },
  ])("$status $headers: $goes", ({ goes, headers, status }) => {
    expect(goesOn(status, headers)).toBe(goes);
  });
});

describe("what a person typed into a password field", () => {
  it("is hidden however an address writes it", () => {
    const secrets = new TypedSecrets();
    secrets.typed("my pass");
    secrets.typed("&wordX");
    secrets.erased();
    expect(secrets.mask("my pass&word")).toBe("my pass&word");
    secrets.done();
    expect(
      secrets.mask("a my pass&word b my%20pass%26word c my+pass%26word")
    ).toBe("a •••• b •••• c ••••");
  });

  // Each browser and form writes some letters and not others.
  it.each([
    "Senha!2026 a+b(c)",
    "Senha%212026+a%2Bb(c)",
    "Senha!2026%20a+b%28c%29",
    "Senha%25212026%2520a%252bb%2528c%2529",
    "senha!2026 \n a+b(c)",
  ])("is hidden as %s", (shown) => {
    const secrets = new TypedSecrets();
    secrets.typed("Senha!2026 a+b(c)");
    secrets.done();
    expect(secrets.mask(`<${shown}>`)).toBe("<••••>");
  });

  it("is hidden whole when it was typed in parts", () => {
    const secrets = new TypedSecrets();
    secrets.typed("first");
    secrets.shows("first");
    secrets.done();
    secrets.typed("second");
    secrets.shows("firstsecond");
    secrets.done();
    expect(secrets.mask("firstsecond, first and second")).toBe(
      "••••, •••• and ••••"
    );
  });

  it("leaves the page readable when it is very short", () => {
    const secrets = new TypedSecrets();
    secrets.typed("a1");
    secrets.done();
    expect(secrets.mask("a1 area")).toBe("a1 area");
  });
});

const line = (): {
  chrome: Devtools;
  from: PassThrough;
  to: PassThrough;
} => {
  const to = new PassThrough();
  const from = new PassThrough();
  return { chrome: new Devtools(to, from), from, to };
};

describe("the line to Chrome", () => {
  it("puts together what comes in pieces", async () => {
    const { chrome, from, to } = line();
    const heard = vi.fn<(said: unknown, session: string) => void>();
    chrome.on("Page.opened", heard);
    const asked = chrome.call("Page.enable", { a: 1 }, { session: "S" });
    expect(String(to.read())).toBe(
      '{"id":1,"method":"Page.enable","params":{"a":1},"sessionId":"S"}\0'
    );
    const said = `{"method":"Page.opened","params":{"n":"é"},"sessionId":"S"}\0{"id":1,"result":{"ok":true}}\0`;
    const bytes = Buffer.from(said);
    // Cut in the middle of a letter.
    const at = bytes.indexOf(0xc3) + 1;
    from.write(bytes.subarray(0, at));
    from.write(bytes.subarray(at));
    await expect(asked).resolves.toStrictEqual({ ok: true });
    expect(heard).toHaveBeenCalledExactlyOnceWith({ n: "é" }, "S");
  });

  it("doesn't pass on what Chrome said of an error", async () => {
    const { chrome, from } = line();
    const asked = chrome.call("Page.navigate");
    from.write('{"id":1,"error":{"message":"the page said hunter2"}}\0');
    await expect(asked).rejects.toMatchObject({
      code: "failed",
      message: "The browser refused: failed",
    });
  });

  it("refuses what is going on, and the rest, once it is over", async () => {
    const { chrome, to } = line();
    const hands = new AbortController();
    const asked = chrome.call("Page.enable", {}, { over: hands.signal });
    to.read();
    hands.abort();
    await expect(asked).rejects.toMatchObject({ code: "turn" });
    await expect(
      chrome.call("Page.enable", {}, { over: hands.signal })
    ).rejects.toMatchObject({ code: "turn" });
    expect(to.read()).toBeNull();
  });

  it("lets go of a line of any size, and reads the next", async () => {
    const { chrome, from } = line();
    const heard = vi.fn<(said: unknown, session: string) => void>();
    chrome.on("Fetch.requestPaused", heard);
    const asked = chrome.call("Page.enable");
    const piece = "x".repeat(1024 * 1024);
    from.write('{"method":"Fetch.requestPaused","params":{"n":"');
    for (let n = 0; n < 40; n += 1) {
      from.write(piece);
    }
    from.write('"}}\0{"id":1,"result":{"ok":true}}\0');
    await expect(asked).resolves.toStrictEqual({ ok: true });
    expect(heard).not.toHaveBeenCalled();
  });

  it("gives up on an answer that doesn't come", async () => {
    const { chrome } = line();
    await expect(
      chrome.call("Page.enable", {}, { withinMs: 20 })
    ).rejects.toMatchObject({
      code: "closed",
    });
  });

  it.each(["it ends", "it says something that isn't JSON"])(
    "refuses everything once %s",
    async (how) => {
      const { chrome, from } = line();
      const asked = chrome.call("Page.enable");
      if (how === "it ends") {
        from.end();
        from.resume();
      } else {
        from.write("nonsense\0");
      }
      await expect(asked).rejects.toMatchObject({ code: "closed" });
      await chrome.closed;
      await expect(chrome.call("Page.enable")).rejects.toMatchObject({
        code: "closed",
      });
    }
  );
});

describe("a request of the page before", () => {
  it.each([
    { answer: "Fetch.failRequest", document: "before" },
    { answer: "Fetch.failRequest", document: undefined },
    { answer: "Fetch.continueRequest", document: "now" },
  ])("of $document, coming late: $answer", async ({ answer, document }) => {
    const { chrome, from, to } = line();
    const said = (method: string, params: Record<string, unknown>): void => {
      from.write(`${JSON.stringify({ method, params })}\0`);
    };
    const gate = new WriteGate(chrome, ["shop.com"]);
    const starting = gate.start();
    from.write('{"id":1,"result":{}}\0');
    await starting;
    gate.pageAdded("page", "");
    gate.touched("page");
    said("Network.requestWillBeSent", { loaderId: "before", requestId: "0" });
    if (document !== undefined) {
      said("Network.requestWillBeSent", { loaderId: document, requestId: "1" });
    }
    // Until the line gave it all.
    await setImmediate();
    await gate.pageOpened("page", "now", "https://shop.com/next");
    to.read();
    said("Fetch.requestPaused", {
      frameId: "page",
      networkId: "1",
      request: { headers: {}, method: "POST", url: "https://shop.com/buy" },
      requestId: "paused",
      resourceType: "Fetch",
    });
    await vi.waitFor(() => {
      expect(String(to.read())).toContain(answer);
    });
  });
});
