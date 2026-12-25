// What the agents' browser decides without a Chrome (docs/adr/0017).
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";

import { describe, expect, it, vi } from "vitest";

import {
  AGENT_MS,
  begin,
  handBack,
  PERSON_MS,
  take,
} from "../src/core/browser-control";
import type { Control, ControlRefusal } from "../src/core/browser-control";
import { Browser } from "../src/runner/browser/browser.ts";
import { Devtools } from "../src/runner/browser/devtools.ts";
import { FOCUSED, LOOK } from "../src/runner/browser/page-scripts.ts";
import { Screen } from "../src/runner/browser/screen.ts";
import { Tab } from "../src/runner/browser/tab.ts";
import { TypedSecrets } from "../src/runner/browser/typed-secrets.ts";
import { record, text } from "../src/runner/browser/values.ts";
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
    expect(Math.max(...names.map(({ length }) => length))).toBeLessThan(501);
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

  it.each([
    { password: "Coração 9", shown: "Cora%E7%E3o+9" },
    { password: "Coração 9", shown: "Coração 9".normalize("NFD") },
    { password: "Coração 9", shown: "cora%C3%A7%C3%A3o%209" },
    { password: "100%25 sure", shown: "100%2525%20sure" },
    { password: "a😀bc", shown: "A%F0%9F%98%80BC" },
    { password: "Coração 9", shown: "coracao 9" },
    { password: "Straße", shown: "STRASSE" },
    { password: "a b+cdef", shown: "a+b+cdef" },
    { password: "a b+cdef", shown: "a b cdef" },
    { password: "%cafe1234", shown: "%25cafe1234" },
    { password: "abc 50%", shown: "abc%2050%25" },
    { password: "correct horse", shown: "correct%2Bhorse" },
    { password: "%AB1!", shown: "%25AB1!" },
    { password: "%cc2x", shown: "%25cc2x" },
  ])("hides $password shown as $shown", ({ password, shown }) => {
    const secrets = new TypedSecrets();
    secrets.typed(password);
    secrets.done();
    expect(secrets.mask(`é ${shown}é`)).toBe("é ••••é");
  });

  it.each([
    { hidden: "50••••", password: "%cafe1234", shown: "50%cafe1234" },
    { hidden: "50%••••", password: "cafe1234", shown: "50%cafe1234" },
    { hidden: "••••de", password: "abc50%", shown: "abc50%de" },
    { hidden: "••••de", password: "abc50%", shown: "abc50%25de" },
    { hidden: "••••de", password: "ab 50%", shown: "ab%2050%25de" },
  ])("tells $password from what is around it", ({ hidden, ...rest }) => {
    const secrets = new TypedSecrets();
    secrets.typed(rest.password);
    secrets.done();
    expect(secrets.mask(rest.shown)).toBe(hidden);
  });

  it.each([
    "%20%20",
    "\u0301\u0301\u0301\u0301",
    "+ + +",
    "a\u0301\u0301",
    "e\u0301e\u0301",
    "a    b",
  ])("leaves a page readable after someone typed %j", (password) => {
    const secrets = new TypedSecrets();
    secrets.typed(password);
    secrets.done();
    expect(secrets.mask("a  b free")).toBe("a  b free");
  });

  it("is hidden wherever an address was cut", () => {
    const secrets = new TypedSecrets();
    const password = "hunter2 & Zé9 $x#";
    secrets.typed(password);
    secrets.done();
    const address = `?p=${encodeURIComponent(password).repeat(3)}`;
    for (let end = 4; end < address.length; end += 1) {
      expect(secrets.mask(address.slice(0, end), true)).toBe("?p=••••");
    }
  });

  // A page chooses what its own field shows, and so what is looked for.
  it("takes no longer for a page that chose the words", () => {
    const secrets = new TypedSecrets();
    for (let typed = 0; typed < 20; typed += 1) {
      secrets.shows(`${"a".repeat(3900 + typed)}%+`);
      secrets.done();
    }
    const began = Date.now();
    secrets.mask(`${"a".repeat(19_990)}${"%+".repeat(5)}`, true);
    expect(Date.now() - began).toBeLessThan(1000);
  });

  it("is hidden where the words were cut in the middle of it", () => {
    const secrets = new TypedSecrets();
    secrets.typed("Zé9 secret");
    secrets.done();
    expect(secrets.mask("is Z%C3%A9", true)).toBe("is ••••");
    expect(secrets.mask("is Zé9 secret, ze9 se", true)).toBe("is ••••, ••••");
    expect(secrets.mask("Zé9 secret".repeat(200).slice(0, 995), true)).toBe(
      "••••"
    );
    expect(secrets.mask("is Zé9 se")).toBe("is Zé9 se");
  });

  it("hides words of any size, whatever they are, and at once", () => {
    const secrets = new TypedSecrets();
    for (const words of ["Bo".repeat(5000), "a + + + b", "%25".repeat(2000)]) {
      secrets.typed(words);
      secrets.done();
    }
    const began = Date.now();
    expect(secrets.mask(`<${"Bo".repeat(5000)}>`)).toBe("<••••>");
    expect(secrets.mask(`a${"+".repeat(8000)}`)).toBe(`a${"+".repeat(8000)}`);
    secrets.mask("%25".repeat(3000));
    expect(Date.now() - began).toBeLessThan(2000);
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

  it("is hidden by field and whole when the page changed the field", () => {
    const secrets = new TypedSecrets();
    for (const digit of "7391") {
      secrets.typed("0");
      secrets.erased();
      secrets.typed(digit);
      secrets.shows(digit);
      secrets.moved();
    }
    secrets.typed("hunter2xy");
    secrets.erased();
    secrets.moved();
    secrets.typed("other987");
    secrets.done();
    expect(secrets.mask("7391hunter2x, hunter2x and other987")).toBe(
      "••••, •••• and ••••"
    );
    secrets.typed("later123");
    secrets.done();
    expect(secrets.mask("7391, other987later123")).toBe("••••, ••••");
  });

  it.each([
    { how: "they went on", written: [] },
    { how: "the page took it away", written: [[]] },
    { how: "the page wrote another", written: [["Birch82", "1"]] },
  ])(
    "is hidden as the page last wrote it elsewhere, once $how",
    ({ written }) => {
      const secrets = new TypedSecrets();
      for (const beginning of ["cont", "contato", "contato7", "contato"]) {
        secrets.others([beginning, " Cedar91 "]);
        secrets.moved();
      }
      secrets.others(["contato7Zq", " Cedar91 "]);
      for (const values of written) {
        secrets.others(values);
      }
      secrets.done();
      expect(secrets.mask("conta contato7 contato7Zq cedar91")).toBe(
        "conta contato7 •••• ••••"
      );
    }
  );

  // A page writes as many as it wants.
  it("is hidden however many the page writes after it", () => {
    const secrets = new TypedSecrets();
    secrets.typed("hunter2x");
    secrets.moved();
    secrets.typed("yz");
    secrets.done();
    for (let round = 0; round < 200; round += 1) {
      secrets.others(["again1", `page-${round}-wrote`]);
      secrets.done();
    }
    expect(
      secrets.mask("hunter2xyz again1 page-199-wrote page-150-wrote")
    ).toBe("•••• •••• •••• ••••");
    expect(secrets.mask("page-9-wrote")).toBe("page-9-wrote");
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
      code: "stuck",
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

interface Command {
  method: string;
  params: Record<string, unknown>;
}

// A Chrome of the test's own, that says yes to all but what it is told not to.
const chromeThat = (
  answers: (command: Command) => Record<string, unknown>
): {
  asked: Command[];
  from: PassThrough;
  say: (method: string, params: Record<string, unknown>) => void;
  to: PassThrough;
} => {
  const to = new PassThrough();
  const from = new PassThrough();
  const asked: Command[] = [];
  to.on("data", (chunk: Buffer) => {
    for (const words of String(chunk).split("\0").filter(Boolean)) {
      const { id, method, params } = record(JSON.parse(words));
      const command = { method: text(method), params: record(params) };
      asked.push(command);
      from.write(`${JSON.stringify({ id, ...answers(command) })}\0`);
    }
  });
  const say = (method: string, params: Record<string, unknown>): void => {
    from.write(`${JSON.stringify({ method, params, sessionId: "S" })}\0`);
  };
  return { asked, from, say, to };
};

const buy = (requestId: string) => ({
  frameId: "page",
  networkId: requestId,
  request: { headers: {}, method: "POST", url: "https://shop.com/buy" },
  requestId,
  resourceType: "Fetch",
});

const gateOf = async (): Promise<{
  answered: (id: string) => string | undefined;
  gate: WriteGate;
  say: (method: string, params: Record<string, unknown>) => void;
}> => {
  const { asked, from, say, to } = chromeThat(() => ({ result: {} }));
  const gate = new WriteGate(new Devtools(to, from), ["shop.com"]);
  await gate.start();
  gate.pageAdded("page", "");
  gate.touched("page");
  const answered = (id: string): string | undefined =>
    asked.find(({ params }) => params.requestId === id)?.method;
  return { answered, gate, say };
};

describe("what waits for a person", () => {
  it.each([
    { answer: "Fetch.failRequest", document: "before" },
    { answer: "Fetch.failRequest", document: undefined },
    { answer: "Fetch.continueRequest", document: "now" },
  ])(
    "isn't of $document, come late to another page: $answer",
    async ({ answer, document }) => {
      const { answered, gate, say } = await gateOf();
      const sent = "Network.requestWillBeSent";
      say(sent, { loaderId: "before", requestId: "first" });
      if (document !== undefined) {
        say(sent, { loaderId: document, requestId: "late" });
      }
      // Until the line gave it all.
      await setImmediate();
      await gate.pageOpened("page", "now", "https://shop.com/next");
      say("Fetch.requestPaused", buy("late"));
      await vi.waitFor(() => {
        expect(answered("late")).toBe(answer);
      });
    }
  );

  it("is ten at most, and for ten minutes", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { answered, gate, say } = await gateOf();
      for (let n = 0; n < 11; n += 1) {
        say("Fetch.requestPaused", buy(`r${n}`));
      }
      await setImmediate();
      expect(gate.held).toHaveLength(10);
      expect(answered("r9")).toBeUndefined();
      expect(answered("r10")).toBe("Fetch.failRequest");
      await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
      expect(gate.held).toHaveLength(10);
      await vi.advanceTimersByTimeAsync(1);
      expect(gate.held).toStrictEqual([]);
      expect(answered("r9")).toBe("Fetch.failRequest");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("what whoever watches sees", () => {
  it("is never a picture asked for before it was hidden", async () => {
    const { chrome, from, to } = line();
    const page = { ready: Promise.resolve() };
    const tab = new Tab(chrome, { session: "S", target: "page" }, page);
    const screen = new Screen({ height: 800, width: 1280 });
    const answer = async (data: string): Promise<void> => {
      await vi.waitFor(() => {
        const asked = String(to.read()).split("\0").at(-2) ?? "";
        expect(asked).toContain("Page.captureScreenshot");
        const { id } = record(JSON.parse(asked));
        from.write(`${JSON.stringify({ id, result: { data } })}\0`);
      }, 5000);
    };
    const following = screen.follow(tab);
    from.write('{"id":1,"result":{}}\0');
    await following;
    to.read();
    const watching = screen.after(0, 5000, new AbortController().signal);
    screen.hide();
    screen.show();
    await answer(Buffer.from("the person's").toString("base64"));
    await answer(Buffer.from("the agent's").toString("base64"));
    const picture = await watching;
    expect(String(picture?.jpeg)).toBe("the agent's");
  });
});

describe("a request a person said yes to", () => {
  it("may have gone when Chrome doesn't say, and hasn't after a no", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { from, say, to } = chromeThat(({ method, params }) => {
        if (method !== "Fetch.continueRequest") {
          return { result: {} };
        }
        const { requestId } = params;
        if (requestId === "silent") {
          // An answer to nothing that was asked.
          return { id: -1 };
        }
        return requestId === "refused" ? { error: {} } : { result: {} };
      });
      const gate = new WriteGate(new Devtools(to, from), ["shop.com"]);
      await gate.start();
      gate.pageAdded("page", "");
      gate.touched("page");
      for (const id of ["gone", "refused", "silent"]) {
        say("Fetch.requestPaused", buy(id));
      }
      await setImmediate();
      const [gone, refused, silent] = gate.held.map(({ id }) => id);
      const sending = gate.send([gone!, refused!, silent!, "9"]);
      await vi.advanceTimersByTimeAsync(31_000);
      await expect(sending).resolves.toStrictEqual({
        sent: [gone],
        unsure: [silent],
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("may have gone when Chrome ended before it said so", async () => {
    const { from, say, to } = chromeThat(({ method }) => {
      if (method === "Fetch.continueRequest") {
        from.end();
        return { id: -1 };
      }
      return { result: {} };
    });
    const gate = new WriteGate(new Devtools(to, from), ["shop.com"]);
    await gate.start();
    gate.pageAdded("page", "");
    gate.touched("page");
    say("Fetch.requestPaused", buy("last"));
    await setImmediate();
    const [held] = gate.held;
    await expect(gate.send([held!.id])).resolves.toStrictEqual({
      sent: [],
      unsure: [held!.id],
    });
  });
});

// What has the focus each time it is looked at: when they take the browser, and
// before and after each text. Undefined: the page didn't say.
const typedInto = async (
  fields: ({ place: string; secret: boolean; value: string } | undefined)[],
  texts: string[],
  title: string
): Promise<string> => {
  let looks = 0;
  const valueOf = (expression: string): unknown => {
    if (expression === FOCUSED) {
      looks += 1;
      return fields[looks - 1];
    }
    return expression === LOOK ? { title } : "complete";
  };
  const { from, say, to } = chromeThat(({ method, params }) => {
    if (method === "Target.setAutoAttach") {
      say("Target.attachedToTarget", {
        sessionId: "S",
        targetInfo: { targetId: "page", type: "page" },
      });
    }
    const results: Record<string, Record<string, unknown>> = {
      "Runtime.evaluate": {
        result: { value: valueOf(text(params?.expression)) },
      },
      "Target.getTargetInfo": { targetInfo: { url: "about:blank" } },
    };
    return { result: results[method] ?? {} };
  });
  const browser = await Browser.open(to, from, {
    sites: ["shop.com"],
    turn: 0,
  });
  await browser.take(1);
  await browser.input(
    1,
    texts.map((words) => ({ kind: "text", text: words }))
  );
  const view = await browser.handBack(2);
  return view.title;
};

// A page of the test's own, on a Chrome of its own.
const pageThat = async ({
  answers,
  focused,
  title = () => "",
}: {
  answers?: (command: Command) => Record<string, unknown> | undefined;
  focused?: () => Record<string, unknown>;
  title?: () => string;
}): Promise<{ asked: Command[]; browser: Browser }> => {
  const { asked, from, say, to } = chromeThat((command) => {
    const { method, params } = command;
    if (method === "Target.setAutoAttach") {
      say("Target.attachedToTarget", {
        sessionId: "S",
        targetInfo: { targetId: "page", type: "page" },
      });
    }
    const page = {
      [FOCUSED]: focused?.(),
      [LOOK]: { title: title() },
    };
    const results: Record<string, Record<string, unknown>> = {
      "Page.captureScreenshot": { data: "AAAA" },
      "Runtime.evaluate": {
        result: { value: page[text(params.expression)] ?? "complete" },
      },
      "Target.getTargetInfo": { targetInfo: { url: "about:blank" } },
    };
    return answers?.(command) ?? { result: results[method] ?? {} };
  });
  const browser = await Browser.open(to, from, {
    sites: ["shop.com"],
    turn: 0,
  });
  return { asked, browser };
};

describe("the turns of a browser", () => {
  it("are whole numbers, each after the one before", async () => {
    const { from, to } = chromeThat(() => ({ result: {} }));
    await expect(
      Browser.open(to, from, { sites: [], turn: Number.NaN })
    ).rejects.toMatchObject({ code: "turn" });

    const { browser } = await pageThat({});
    const odd = [Number.NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1];
    for (const turn of [...odd, 0, -1]) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await expect(browser.take(turn)).rejects.toMatchObject({ code: "turn" });
    }
    await browser.take(1);
    for (const turn of [...odd, 0, 1]) {
      const asked = [
        browser.take(turn),
        browser.begin(turn),
        browser.handBack(turn),
      ];
      // oxlint-disable-next-line no-await-in-loop -- as above
      await expect(Promise.allSettled(asked)).resolves.toMatchObject([
        { reason: { code: "turn" } },
        { reason: { code: "turn" } },
        { reason: { code: "turn" } },
      ]);
    }
    await expect(browser.handBack(2)).resolves.toBeDefined();
  }, 30_000);

  it("end every wait for a picture of the one before", async () => {
    const { browser } = await pageThat({});
    const waiting = async (turn: number): Promise<() => Promise<void>> => {
      const seen = await browser.picture(turn, 0, 5000);
      expect(seen).toBeDefined();
      const asked = Date.now();
      const ended = Promise.allSettled([
        browser.picture(turn, seen!.seq, 20_000),
      ]);
      return async () => {
        await expect(ended).resolves.toMatchObject([
          { reason: { code: "turn" } },
        ]);
        expect(Date.now() - asked).toBeLessThan(5000);
        await expect(browser.picture(turn, 0, 0)).rejects.toMatchObject({
          code: "turn",
        });
      };
    };
    for (const { how, next, turn } of [
      { how: "begin", next: 1, turn: 0 },
      { how: "take", next: 2, turn: 1 },
      { how: "handBack", next: 3, turn: 2 },
      { how: "take", next: 5, turn: 3 },
      { how: "take", next: 7, turn: 5 },
    ] as const) {
      // oxlint-disable no-await-in-loop -- one after the other
      const ended = await waiting(turn);
      const changing = browser[how](next);
      await ended();
      await changing;
      // oxlint-enable no-await-in-loop
    }
  }, 30_000);
});

describe("what a person types while the page moves on", () => {
  it("hides no beginning of what the page copies when it once didn't answer", async () => {
    const copied = ["cont", "conta", "", "contato", "contato7Zq"];
    let now = "";
    const { browser } = await pageThat({
      focused: () =>
        now === ""
          ? {}
          : { others: [now], place: "first", secret: false, value: "" },
      title: () => "conta contador contato7Zq",
    });
    await browser.take(1);
    for (const value of copied) {
      now = value;
      // oxlint-disable-next-line no-await-in-loop -- in the order they are typed
      await browser.input(1, [{ kind: "text", text: "x" }]);
    }
    const view = await browser.handBack(2);
    expect(view.title).toBe("conta contador ••••");
  }, 30_000);

  it.each([
    { kind: "click", x: 0.5, y: 0.5 },
    { key: "enter", kind: "key" },
    { key: "tab", kind: "key" },
  ] as const)(
    "is hidden as a key that failed left it, before $kind $key",
    async (then) => {
      let value = "";
      let gone = false;
      const { browser } = await pageThat({
        answers: ({ method, params }) => {
          const fails = params.key === "Delete";
          if (method === "Input.insertText") {
            value += text(params.text);
          } else if (fails) {
            value = "hunter2yzz";
          } else if (method.startsWith("Input.")) {
            gone = true;
          }
          return fails ? { error: {} } : undefined;
        },
        focused: () =>
          gone
            ? { place: "next", secret: false, value: "" }
            : { place: "first", secret: true, value },
        title: () => "Hi hunter2yzz",
      });
      await browser.take(1);
      await browser.input(1, [{ kind: "text", text: "hunter2xyzz" }]);
      await expect(
        browser.input(1, [{ key: "delete", kind: "key" }])
      ).rejects.toMatchObject({ code: "failed" });
      await browser.input(1, [then]);
      const view = await browser.handBack(2);
      expect(view.title).toBe("Hi ••••");
    },
    30_000
  );

  const plain = { place: "other", secret: false, value: "" };
  const password = { place: "first", secret: true, value: "" };
  const next = { ...password, place: "next" };
  const shown = { ...next, value: "other9876" };

  it.each([
    { field: "a password field", secret: true },
    { field: "a field that may have become one", secret: false },
  ])(
    "is hidden when given back before it is in $field",
    async ({ secret }) => {
      const { asked, from, say, to } = chromeThat(({ method, params }) => {
        if (method === "Target.setAutoAttach") {
          say("Target.attachedToTarget", {
            sessionId: "S",
            targetInfo: { targetId: "page", type: "page" },
          });
        } else if (method === "Input.insertText") {
          return { id: -1 };
        }
        const page = {
          [FOCUSED]: { secret, value: "" },
          [LOOK]: { title: "Hi hunter2xyz" },
        };
        const results: Record<string, Record<string, unknown>> = {
          "Runtime.evaluate": {
            result: { value: page[text(params.expression)] ?? "complete" },
          },
          "Target.getTargetInfo": { targetInfo: { url: "about:blank" } },
        };
        return { result: results[method] ?? {} };
      });
      const browser = await Browser.open(to, from, {
        sites: ["shop.com"],
        turn: 0,
      });
      await browser.take(1);
      const typing = Promise.allSettled([
        browser.input(1, [{ kind: "text", text: "hunter2xyz" }]),
      ]);
      await vi.waitFor(() => {
        expect(
          asked.some(({ method }) => method === "Input.insertText")
        ).toBeTruthy();
      });
      const view = await browser.handBack(2);
      await expect(typing).resolves.toMatchObject([
        { reason: { code: "turn" }, status: "rejected" },
      ]);
      expect(view.title).toBe("Hi ••••");
    },
    30_000
  );

  // A key that got there or not: Chrome never says.
  it.each([
    { key: "backspace", now: "", title: "hunter2xyz" },
    { key: "backspace", now: "", title: "hunter2xyzz" },
    { key: "delete", now: "other9876", title: "other9876" },
  ])(
    "is hidden when given back during $key, as $title",
    async ({ key, now, title }) => {
      const { asked, from, say, to } = chromeThat(({ method, params }) => {
        if (method === "Target.setAutoAttach") {
          say("Target.attachedToTarget", {
            sessionId: "S",
            targetInfo: { targetId: "page", type: "page" },
          });
        } else if (method === "Input.dispatchKeyEvent") {
          return { id: -1 };
        }
        const pressed = asked.some(
          (command) => command.method === "Input.dispatchKeyEvent"
        );
        const page = {
          [FOCUSED]: { ...password, value: pressed ? now : "" },
          [LOOK]: { title: `Hi ${title}` },
        };
        const results: Record<string, Record<string, unknown>> = {
          "Runtime.evaluate": {
            result: { value: page[text(params.expression)] ?? "complete" },
          },
          "Target.getTargetInfo": { targetInfo: { url: "about:blank" } },
        };
        return { result: results[method] ?? {} };
      });
      const browser = await Browser.open(to, from, {
        sites: ["shop.com"],
        turn: 0,
      });
      await browser.take(1);
      const typing = Promise.allSettled([
        browser.input(1, [
          { kind: "text", text: "hunter2xyzz" },
          { key, kind: "key" },
        ]),
      ]);
      await vi.waitFor(() => {
        expect(
          asked.some(({ method }) => method === "Input.dispatchKeyEvent")
        ).toBeTruthy();
      });
      const view = await browser.handBack(2);
      await expect(typing).resolves.toMatchObject([
        { reason: { code: "turn" }, status: "rejected" },
      ]);
      expect(view.title).toBe("Hi ••••");
    },
    30_000
  );

  // It failed, they go on typing, and the field never tells what it holds.
  it.each([
    { failed: { key: "space", kind: "key" }, landed: "hun ter", typed: "hun" },
    { failed: { kind: "text", text: "X" }, landed: "hunXter", typed: "hun" },
    {
      failed: { key: "backspace", kind: "key" },
      landed: "hunter",
      not: "hunXter",
      typed: "hunX",
    },
  ] as const)(
    "is hidden whether or not what failed got there: $failed",
    async ({ failed, landed, typed, ...rest }) => {
      const missed = "not" in rest ? rest.not : "hunter";
      const typedNow = (params: Record<string, unknown>): boolean =>
        failed.kind === "key" || text(params.text) === failed.text;
      const { from, say, to } = chromeThat(({ method, params }) => {
        if (method === "Target.setAutoAttach") {
          say("Target.attachedToTarget", {
            sessionId: "S",
            targetInfo: { targetId: "page", type: "page" },
          });
        }
        const input =
          failed.kind === "key" ? "Input.dispatchKeyEvent" : "Input.insertText";
        if (method === input && typedNow(params)) {
          return { error: {} };
        }
        const page = {
          [FOCUSED]: password,
          [LOOK]: { title: `${landed}, ${missed}` },
        };
        const results: Record<string, Record<string, unknown>> = {
          "Runtime.evaluate": {
            result: { value: page[text(params.expression)] ?? "complete" },
          },
          "Target.getTargetInfo": { targetInfo: { url: "about:blank" } },
        };
        return { result: results[method] ?? {} };
      });
      const browser = await Browser.open(to, from, {
        sites: ["shop.com"],
        turn: 0,
      });
      await browser.take(1);
      await expect(
        browser.input(1, [{ kind: "text", text: typed }, failed])
      ).rejects.toMatchObject({ code: "failed" });
      await browser.input(1, [{ kind: "text", text: "ter" }]);
      const view = await browser.handBack(2);
      expect(view.title).toBe("••••, ••••");
    },
    30_000
  );

  it("is hidden however many times it failed: it stops there", async () => {
    const { asked, from, say, to } = chromeThat(({ method, params }) => {
      if (method === "Target.setAutoAttach") {
        say("Target.attachedToTarget", {
          sessionId: "S",
          targetInfo: { targetId: "page", type: "page" },
        });
      }
      if (method === "Input.insertText" && text(params.text) === "X") {
        return { error: {} };
      }
      const page = {
        [FOCUSED]: password,
        [LOOK]: { title: "hunt, huntXX, huntXXXXXX" },
      };
      const results: Record<string, Record<string, unknown>> = {
        "Runtime.evaluate": {
          result: { value: page[text(params.expression)] ?? "complete" },
        },
        "Target.getTargetInfo": { targetInfo: { url: "about:blank" } },
      };
      return { result: results[method] ?? {} };
    });
    const browser = await Browser.open(to, from, {
      sites: ["shop.com"],
      turn: 0,
    });
    await browser.take(1);
    const typing = async (words: string): Promise<void> => {
      await browser.input(1, [{ kind: "text", text: words }]);
    };
    await typing("hunt");
    for (let times = 0; times < 6; times += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await expect(typing("X")).rejects.toMatchObject({ code: "failed" });
    }
    const before = asked.length;
    for (const input of [
      { kind: "text", text: "er" },
      { key: "backspace", kind: "key" },
      { key: "space", kind: "key" },
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- as above
      await expect(browser.input(1, [input])).rejects.toMatchObject({
        code: "stuck",
      });
    }
    expect(
      asked.slice(before).filter(({ method }) => method.startsWith("Input."))
    ).toStrictEqual([]);
    // Somewhere else they type again.
    await browser.input(1, [{ kind: "click", x: 0.5, y: 0.5 }]);
    await expect(typing("other")).resolves.toBeUndefined();
    const view = await browser.handBack(2);
    expect(view.title).toBe("••••, ••••, ••••");
  }, 30_000);

  it("is hidden when it went into a password field after all", async () => {
    const title = await typedInto(
      [plain, plain, password],
      ["hunter2xyz"],
      "Hi hunter2xyz"
    );
    expect(title).toBe("Hi ••••");
  }, 30_000);

  it.each([
    { left: "a field of no password", looks: [plain, plain, shown] },
    { left: "another password at once", looks: [next, next, shown] },
    { left: "another password later", looks: [password, next, shown] },
    { left: "another it didn't tell of", looks: [undefined, next, shown] },
    { left: "another told of late", looks: [undefined, undefined, shown] },
  ])(
    "leaves the password before it hidden, on to $left",
    async ({ looks }) => {
      const title = await typedInto(
        [password, password, password, password, ...looks],
        ["hunt", "er2xyz", "other9876"],
        "Hi hunter2xyz and other9876"
      );
      expect(title).toBe("Hi •••• and ••••");
    },
    30_000
  );

  it("leaves hidden what a field showed before it went on", async () => {
    const title = await typedInto(
      [
        password,
        password,
        { ...password, value: "hunter2xyz" },
        password,
        shown,
      ],
      ["Xhunter2xyz", "z"],
      "Hi hunter2xyz"
    );
    expect(title).toBe("Hi ••••");
  }, 30_000);
});

describe("a tab that never takes what it is opened with", () => {
  it("keeps nobody waiting: neither the agent nor who takes it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let silent = false;
      const { from, say, to } = chromeThat(({ method }) => {
        if (method === "Target.setAutoAttach") {
          say("Target.attachedToTarget", {
            sessionId: "S",
            targetInfo: { targetId: "page", type: "page" },
          });
        }
        return method === "Page.enable" && silent
          ? { id: -1 }
          : { result: { result: { value: "complete" } } };
      });
      const browser = await Browser.open(to, from, {
        sites: ["shop.com"],
        turn: 0,
      });
      silent = true;
      say("Target.attachedToTarget", {
        sessionId: "S",
        targetInfo: { targetId: "another", type: "page" },
      });
      await setImmediate();
      const stuck = Promise.allSettled([browser.act(0, { do: "look" })]);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(stuck).resolves.toMatchObject([
        { reason: { code: "stuck" } },
      ]);
      const looking = Promise.allSettled([browser.act(0, { do: "look" })]);
      await vi.advanceTimersByTimeAsync(100);
      const taking = browser.take(1);
      await expect(looking).resolves.toMatchObject([
        { reason: { code: "turn" } },
      ]);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(taking).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  }, 5000);
});

describe("a browser whose turns the server counts", () => {
  it("follows each change of hands, and refuses the turn before", async () => {
    const { from, say, to } = chromeThat(({ method }) => {
      if (method === "Target.setAutoAttach") {
        say("Target.attachedToTarget", {
          sessionId: "S",
          targetInfo: { targetId: "page", type: "page" },
        });
      }
      const results: Record<string, Record<string, unknown>> = {
        "Runtime.evaluate": { result: { value: "complete" } },
        "Target.getTargetInfo": { targetInfo: { url: "about:blank" } },
      };
      return { result: results[method] ?? {} };
    });
    // The session was used before, by another browser that ended.
    let control: Control = { turn: 7 };
    let now = 0;
    const turnAfter = (change: Control | ControlRefusal): number => {
      if (typeof change === "string") {
        throw new TypeError(change);
      }
      control = change;
      return control.turn;
    };
    const browser = await Browser.open(to, from, {
      sites: ["shop.com"],
      turn: turnAfter(begin(control, "ana", now)),
    });
    const refused = async (turn: number): Promise<void> => {
      const asked = [
        browser.act(turn, { do: "look" }),
        browser.input(turn, [{ kind: "key", key: "end" }]),
      ];
      await expect(Promise.allSettled(asked)).resolves.toMatchObject([
        { reason: { code: "turn" } },
        { reason: { code: "turn" } },
      ]);
    };
    const looks = async (): Promise<void> => {
      await expect(
        browser.act(control.turn, { do: "look" })
      ).resolves.toBeDefined();
    };
    await looks();
    // Another answer of the agent to the same person.
    await browser.begin(turnAfter(begin(control, "ana", now)));
    await refused(control.turn - 1);
    await looks();
    await browser.take(turnAfter(take(control, "ana", now)));
    await refused(control.turn - 1);
    const { turn } = control;
    await browser.handBack(
      turnAfter(handBack(control, { personId: "ana", turn }, now))
    );
    await refused(control.turn - 1);
    await looks();
    // Its time ended with nobody saying so, and someone else takes it.
    now += AGENT_MS;
    await browser.take(turnAfter(take(control, "bia", now)));
    await refused(control.turn - 1);
    await expect(
      browser.input(control.turn, [{ kind: "key", key: "end" }])
    ).resolves.toBeUndefined();
    now += PERSON_MS;
    await browser.begin(turnAfter(begin(control, "ana", now)));
    await refused(control.turn - 1);
    await looks();
  }, 30_000);
});

describe("a browser given back halfway", () => {
  it("shows nothing more and closes, and never keeps a download", async () => {
    const results: Record<string, Record<string, unknown>> = {
      "Page.captureScreenshot": { data: "AAAA" },
      "Runtime.evaluate": { result: { value: "complete" } },
      "Target.getTargetInfo": { targetInfo: { url: "about:blank" } },
    };
    const { asked, from, say, to } = chromeThat(({ method }) => {
      if (method === "Target.setAutoAttach") {
        say("Target.attachedToTarget", {
          sessionId: "S",
          targetInfo: { targetId: "page", type: "page" },
        });
      } else if (method === "Browser.close") {
        from.end();
      }
      return method === "Page.resetNavigationHistory"
        ? { error: {} }
        : { result: results[method] ?? {} };
    });
    const browser = await Browser.open(to, from, {
      sites: ["shop.com"],
      turn: 0,
    });
    const was = (wanted: string): Command | undefined =>
      asked.find(({ method }) => method === wanted);
    expect(was("Browser.setDownloadBehavior")?.params).toStrictEqual({
      behavior: "deny",
    });
    await browser.take(1);
    await expect(browser.picture(1, 0, 1000)).resolves.toBeDefined();
    const giving = Promise.allSettled([browser.handBack(2)]);
    await vi.waitFor(() => {
      expect(was("Page.resetNavigationHistory")).toBeDefined();
    }, 5000);
    await expect(browser.picture(2, 0, 500)).resolves.toBeUndefined();
    await expect(giving).resolves.toMatchObject([
      { reason: { code: "failed" }, status: "rejected" },
    ]);
    expect(was("Browser.close")).toBeDefined();
  }, 30_000);
});
