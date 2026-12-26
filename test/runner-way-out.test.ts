// Where a box with a network may go (src/runner/way-out.ts), with sites of this
// machine in place of the internet's: what is checked, and in what order. The
// server's side is in runner-line.test.ts, and a real box in
// runner-docker.test.ts.
import { once } from "node:events";
import { createServer as createSite } from "node:http";
import type { IncomingMessage, Server as Site } from "node:http";
import { connect, createServer, Socket } from "node:net";
import type { Server } from "node:net";
import { text } from "node:stream/consumers";
import { setTimeout } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WayOut } from "../src/runner/way-out.ts";
import type { WayOutOptions } from "../src/runner/way-out.ts";
import { blocks } from "../src/shared/public-address.ts";

// This machine, standing for the internet and for the inside.
const PUBLIC = "127.0.0.1";
const INSIDE = "10.0.0.7";
const NAMES: Record<string, string[]> = {
  "both.test": [PUBLIC, INSIDE],
  "inside.test": [INSIDE],
  "nowhere.test": [],
  "popos.test": [PUBLIC],
  "popos.test.": [PUBLIC],
  "same-machine.test": ["127.0.0.9"],
  "site.test": [PUBLIC],
};

const portOf = (server: Server | Site): number => {
  const at = server.address();
  if (at === null || typeof at === "string") {
    throw new Error("No port");
  }
  return at.port;
};

const soon = async (check: () => void): Promise<void> => {
  await vi.waitFor(check, { interval: 10, timeout: 5000 });
};

// Until neither side takes any more, for a while.
const settled = async (count: () => number): Promise<number> => {
  let [was, now] = [-1, count()];
  while (now !== was) {
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await setTimeout(300);
    [was, now] = [now, count()];
  }
  return now;
};

const LOT = Buffer.alloc(64_000_000, "0123456789");
// More than the system keeps for the two connections, and far from it all.
const FEW = 24_000_000;

// What a site may say to bring down whoever listens.
const ODD: Record<string, string> = {
  "/again-and-again": "HTTP/1.1 100 X\r\n\r\n".repeat(5000),
  "/large-status": "HTTP/1.1 700 X\r\nContent-Length: 0\r\n\r\n",
  "/long-head": `HTTP/1.1 200 OK\r\nX: ${"a".repeat(40_000)}\r\n\r\n`,
  "/no-status": "HTTP/1.1 000 X\r\nContent-Length: 0\r\n\r\n",
  "/odd-header": "HTTP/1.1 200 OK\r\nX: a\u0001b\r\nContent-Length: 0\r\n\r\n",
  "/not-a-header": "HTTP/1.1 200 OK\r\nX: a\nY: b\r\n\r\n",
  "/small-status": "HTTP/1.1 099 X\r\nContent-Length: 0\r\n\r\n",
  "/upgrade": "HTTP/1.1 101 X\r\nConnection: upgrade\r\nUpgrade: x\r\n\r\nmore",
};

describe("the way out of a box", () => {
  let box: Server;
  let site: Site;
  let port: number;
  let asked: IncomingMessage[];
  let ways: WayOut[];
  let sockets: Socket[];
  // Every call the code made and the link has not taken.
  let made: Socket[];
  let takes: ((call: Socket) => void)[];
  // How many calls the link left waiting.
  let left: number;

  const lookup = vi.fn<
    (host: string) => Promise<{ address: string; family: number }[]>
  >(async (host) => {
    const found = NAMES[host];
    if (found === undefined) {
      throw new Error("ENOTFOUND");
    }
    return found.map((address) => ({ address, family: 4 }));
  });
  const ask = vi.fn<WayOutOptions["ask"]>();
  // The server is on another address of this machine's.
  const kept = vi.fn<WayOutOptions["kept"]>();

  const open = (o: Partial<WayOutOptions> = {}): WayOut => {
    const way = new WayOut({
      ask,
      call: async (signal) => {
        left += 1;
        const ready = made.shift();
        if (ready !== undefined) {
          return ready;
        }
        // oxlint-disable-next-line promise/avoid-new -- taken by the code's call
        return await new Promise((resolve, reject) => {
          takes.push(resolve);
          signal.addEventListener("abort", () => {
            reject(new Error("over"));
          });
        });
      },
      isPublic: (ip) => ip.startsWith("127."),
      lookup,
      kept,
      ...o,
    });
    ways.push(way);
    return way;
  };

  const calls = async (): Promise<Socket> => {
    const code = connect({ allowHalfOpen: true, port: portOf(box) });
    code.on("error", () => {});
    sockets.push(code);
    await once(code, "connect");
    return code;
  };

  // What comes back until the line ends.
  const says = async (words: string): Promise<string> => {
    const code = await calls();
    code.write(words);
    return await text(code);
  };
  const connects = async (host: string, at = port): Promise<string> => {
    const said = await says(
      `CONNECT ${host}:${at} HTTP/1.1\r\nHost: ${host}:${at}\r\n\r\nGET /in HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`
    );
    return said.split("\r\n", 1)[0] ?? "";
  };

  beforeEach(async () => {
    [asked, ways, sockets, made, takes, left] = [[], [], [], [], [], 0];
    ask.mockReset().mockResolvedValue("yes");
    kept.mockReset().mockResolvedValue({
      addresses: blocks([["127.0.0.9", 32]]),
      names: new Set(["popos.test"]),
    });
    lookup.mockClear();
    box = createServer(
      { allowHalfOpen: true, pauseOnConnect: true },
      (line) => {
        sockets.push(line);
        // As the link's own way to a box has (boxes.ts).
        line.once("close", () => {});
        const take = takes.shift();
        if (take === undefined) {
          made.push(line);
        } else {
          take(line);
        }
      }
    );
    site = createSite((req, res) => {
      asked.push(req);
      if (req.url === "/away") {
        res.writeHead(302, { location: "http://inside.test/" }).end();
      } else if (req.url === "/much") {
        res.end(Buffer.alloc(3_000_000));
      } else if (req.url === "/wait") {
        res.write("so far");
      } else if (req.url === "/early") {
        res.writeEarlyHints({ link: "</a.css>; rel=preload" });
        res.end("at last");
      } else if (req.url === "/silent") {
        req.resume();
      } else if (req.url === "/hangs-up") {
        res.destroy();
      } else if ((req.url ?? "") in ODD) {
        req.socket.write(ODD[req.url ?? ""] ?? "");
      } else {
        res.writeHead(200, {
          "proxy-authenticate": "x",
          "set-cookie": ["a=1", "b=2"],
        });
        req.pipe(res);
      }
    });
    box.listen(0, "127.0.0.1");
    site.listen(0, "127.0.0.1");
    await Promise.all([once(box, "listening"), once(site, "listening")]);
    port = portOf(site);
  });

  afterEach(() => {
    for (const way of ways) {
      way.end();
    }
    for (const one of sockets) {
      one.destroy();
    }
    box.close();
    site.closeAllConnections();
    site.close();
  });

  it("is a line to the place that was asked for, by the address that was checked", async () => {
    const way = open();
    await expect(connects("site.test")).resolves.toBe("HTTP/1.1 200 OK");
    expect(asked.map(({ url }) => url)).toStrictEqual(["/in"]);
    expect(ask.mock.calls).toStrictEqual([["site.test", port]]);
    // Looked up once: a second answer could be another address.
    expect(lookup.mock.calls).toStrictEqual([["site.test"]]);
    expect(way.told()).toStrictEqual([]);
  });

  it("passes on a plain request, with the name that was asked about", async () => {
    open();
    const said = await says(
      `POST http://site.test:${port}/a?b=1 HTTP/1.1\r\nHost: inside.test\r\nProxy-Authorization: secret\r\nX-Mine: 1\r\nContent-Length: 5\r\nConnection: close\r\n\r\nhello`
    );
    expect(said).toContain("200 OK");
    expect(said).toContain("hello");
    expect(said).toContain("set-cookie: a=1\r\nset-cookie: b=2");
    expect(said).not.toContain("proxy-authenticate");
    const [{ headers, method, url } = { headers: {}, method: "", url: "" }] =
      asked;
    expect({ method, url }).toStrictEqual({ method: "POST", url: "/a?b=1" });
    expect(headers).toMatchObject({ host: `site.test:${port}`, "x-mine": "1" });
    expect(headers).not.toHaveProperty("proxy-authorization");
    // The code's own name for it isn't sent as well.
    const names = asked[0]?.rawHeaders.map((one) => one.toLowerCase());
    expect(names?.filter((one) => one === "host")).toHaveLength(1);
  });

  it.each([
    ["GET", 0, ""],
    ["POST", 5, "hello"],
  ])("says so when the site hangs up: %s", async (method, size, body) => {
    open();
    const said = await says(
      `${method} http://site.test:${port}/hangs-up HTTP/1.1\r\nHost: x\r\nContent-Length: ${size}\r\n\r\n${body}`
    );
    expect(said).toContain("HTTP/1.1 502");
  });

  it.each(Object.keys(ODD))("outlives a site that says %s", async (path) => {
    open();
    const said = await says(
      `GET http://site.test:${port}${path} HTTP/1.1\r\nHost: x\r\n\r\n`
    );
    expect(said).toContain("HTTP/1.1 502");
    await expect(connects("site.test")).resolves.toContain("200");
  });

  it.each([
    [
      "a line",
      (at: number) => `CONNECT site.test:${at} HTTP/1.1\r\nHost: x\r\n\r\n`,
    ],
    [
      "a request",
      (at: number) => `GET http://site.test:${at}/ HTTP/1.1\r\nHost: x\r\n\r\n`,
    ],
  ])("gives up on a site that never takes %s", async (_what, words) => {
    const dialed: Socket[] = [];
    open({
      connectMs: 50,
      dial: () => {
        const silent = new Socket();
        dialed.push(silent);
        return silent;
      },
    });
    await expect(says(words(port))).resolves.toContain("HTTP/1.1 502");
    expect(dialed.map(({ destroyed }) => destroyed)).toStrictEqual([true]);
  });

  it("takes one request for each call, and asks nobody about the next", async () => {
    open();
    const one = `POST http://site.test:${port}/one HTTP/1.1\r\nHost: x\r\nContent-Length: 5\r\n\r\nhello`;
    const said = await says(
      `${one}GET http://other.test:${port}/two HTTP/1.1\r\nCookie: secret\r\n\r\n`
    );
    // So that whoever asks waits for nothing more on it.
    expect(said).toMatch(/^HTTP\/1\.1 200 OK\r\nConnection: close\r\n/u);
    expect(said).toMatch(/hello(?:\r\n0\r\n\r\n)?$/u);
    expect(asked.map(({ url }) => url)).toStrictEqual(["/one"]);
    expect(ask).toHaveBeenCalledOnce();
  });

  it("passes on pieces as they came, both ways", async () => {
    open();
    const pieces = `${"1\r\na\r\n".repeat(2000)}0\r\n\r\n`;
    const said = await says(
      `POST http://site.test:${port}/ HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${pieces}`
    );
    expect(said).toContain("200 OK");
    expect(said.match(/a/gu)?.length).toBeGreaterThan(1999);
  });

  it.each([
    ["a plain request", "GET http://[2606:4700::1111]/ HTTP/1.1"],
    ["a line", "CONNECT [2606:4700::1111]:80 HTTP/1.1"],
  ])("takes an address of the newer kind, for %s", async (_what, line) => {
    open({
      dial: () => connect({ allowHalfOpen: true, port }),
      isPublic: () => true,
    });
    const said = await says(
      `${line}\r\nHost: x\r\n\r\nGET / HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`
    );
    expect(said).toContain("200 OK");
    expect(ask).toHaveBeenCalledExactlyOnceWith("[2606:4700::1111]", 80);
  });

  it("reads a request however it is broken up", async () => {
    open();
    const code = await calls();
    code.setNoDelay(true);
    const words = `POST http://site.test:${port}/ HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nhi`;
    for (const one of words) {
      code.write(one);
      // oxlint-disable-next-line no-await-in-loop -- each on its own
      await setTimeout(1);
    }
    await expect(text(code)).resolves.toMatch(/\r\n\r\n.*h.*i/su);
  });

  it("tells who waits to send the rest that they may", async () => {
    open();
    const code = await calls();
    code.write(
      `POST http://site.test:${port}/ HTTP/1.1\r\nHost: x\r\nExpect: 100-continue\r\nContent-Length: 5\r\n\r\n`
    );
    const word = String(await once(code, "data"));
    expect(word).toBe("HTTP/1.1 100 Continue\r\n\r\n");
    code.write("hello");
    await expect(text(code)).resolves.toMatch(/^HTTP\/1\.1 200 OK.*hello/su);
    expect(asked[0]?.headers).not.toHaveProperty("expect");
  });

  it("leaves out what a site says before its answer", async () => {
    open();
    const said = await says(
      `GET http://site.test:${port}/early HTTP/1.1\r\nHost: x\r\n\r\n`
    );
    expect(said).toMatch(/^HTTP\/1\.1 200 OK.*at last/su);
  });

  it.each(["site", "code"] as const)(
    "takes no more than a while of what the %s doesn't read",
    async (slow) => {
      const lines: Socket[] = [];
      const raw = createServer(
        { allowHalfOpen: true, pauseOnConnect: true },
        (line) => {
          sockets.push(line);
          lines.push(line);
        }
      );
      raw.listen(0, "127.0.0.1");
      await once(raw, "listening");
      const dialled: Socket[] = [];
      open({
        dial: (to) => {
          const one = connect(to);
          dialled.push(one);
          return one;
        },
      });
      const code = await calls();
      code.write(
        `CONNECT site.test:${portOf(raw)} HTTP/1.1\r\nHost: x\r\n\r\n`
      );
      const word = String(await once(code, "data"));
      code.pause();
      expect(word).toBe("HTTP/1.1 200 OK\r\n\r\n");
      const [line] = lines;
      const [out] = dialled;
      if (line === undefined || out === undefined) {
        throw new Error("Nobody was called");
      }
      const [from, to] = slow === "site" ? [code, line] : [line, code];
      from.end(LOT);
      const took = await settled(() => out.bytesRead + out.bytesWritten);
      expect(took).toBeGreaterThan(0);
      expect(took).toBeLessThan(FEW);
      expect(out.readableLength + out.writableLength).toBeLessThan(1_000_000);
      // And all of it is there once it is read.
      let [size, right] = [0, true];
      to.on("data", (part: Buffer) => {
        right &&= part.equals(LOT.subarray(size, size + part.length));
        size += part.length;
      });
      to.resume();
      await once(to, "end");
      expect({ right, size }).toStrictEqual({ right: true, size: LOT.length });
      raw.close();
    },
    30_000
  );

  it("keeps little of what a site says while nobody reads it", async () => {
    const dialled: Socket[] = [];
    open({
      dial: (to) => {
        const one = connect(to);
        dialled.push(one);
        return one;
      },
    });
    await connects("site.test");
    const [{ readableHighWaterMark, writableHighWaterMark } = new Socket()] =
      dialled;
    expect(readableHighWaterMark).toBeLessThan(1000);
    expect(writableHighWaterMark).toBeLessThan(1000);
  });

  it("lets go of a site when whoever called is gone", async () => {
    open();
    const code = await calls();
    code.write(
      `GET http://site.test:${port}/silent HTTP/1.1\r\nHost: x\r\n\r\n`
    );
    await soon(() => {
      expect(asked).toHaveLength(1);
    });
    code.resetAndDestroy();
    await soon(() => {
      expect(asked[0]?.socket.destroyed).toBeTruthy();
    });
  });

  it("says nothing to whoever runs the link, however much goes through", async () => {
    const told = vi.fn<(warning: Error) => void>();
    process.on("warning", told);
    try {
      open();
      await Promise.all(
        Array.from({ length: 12 }, async () => await connects("site.test"))
      );
      await setTimeout(20);
      expect(told).not.toHaveBeenCalled();
    } finally {
      process.off("warning", told);
    }
  });

  it("gives the place of a call to the next only after a while", async () => {
    open();
    const from = Date.now();
    for (let n = 0; n < 100; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const code = await calls();
      code.resetAndDestroy();
    }
    await soon(() => {
      expect(left).toBeGreaterThan(100);
    });
    // Three times round the places there are.
    expect(Date.now() - from).toBeGreaterThan(250);
  });

  it("lets go of a call that nobody ends", async () => {
    open();
    const code = await calls();
    code.write("GET / HTTP/1.1\r\n\r\n");
    code.resume();
    // It keeps its own side open.
    await once(code, "end");
    const line = sockets.find((one) => one.localPort === portOf(box));
    await soon(() => {
      expect(line?.destroyed).toBeTruthy();
    });
  });

  it("asks nothing for a call that is gone, and for few a second", async () => {
    const answers: (() => void)[] = [];
    ask.mockImplementation(
      async () =>
        // oxlint-disable-next-line promise/avoid-new -- answered below
        await new Promise((resolve) => {
          answers.push(() => {
            resolve("list");
          });
        })
    );
    open();
    const words = "GET http://site.test/ HTTP/1.1\r\nHost: x\r\n\r\n";
    const some = await Promise.all(Array.from({ length: 12 }, calls));
    for (const code of some) {
      code.write(words);
    }
    await soon(() => {
      expect(ask).toHaveBeenCalledTimes(2);
    });
    for (const code of some) {
      code.destroy();
    }
    await setTimeout(50);
    ask.mockReset().mockResolvedValue("list");
    for (const answer of answers) {
      answer();
    }
    // Those that waited go by without a word to the server.
    const from = Date.now();
    await expect(connects("site.test")).resolves.toContain("403");
    expect(ask).toHaveBeenCalledOnce();
    for (let n = 0; n < 10; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await connects("site.test");
    }
    expect(Date.now() - from).toBeGreaterThan(500);
  });

  it("lets only so many wait to ask, gone or not", async () => {
    // oxlint-disable-next-line promise/avoid-new -- never answered
    ask.mockImplementation(async () => await new Promise(() => {}));
    open();
    for (let n = 0; n < 40; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      const code = await calls();
      code.write("GET http://site.test/ HTTP/1.1\r\nHost: x\r\n\r\n");
      // oxlint-disable-next-line no-await-in-loop -- time to be heard
      await setTimeout(5);
      code.resetAndDestroy();
    }
    await expect(connects("site.test")).resolves.toContain("502");
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it("follows no redirect, and asks again when the code does", async () => {
    open();
    const said = await says(
      `GET http://site.test:${port}/away HTTP/1.1\r\nHost: site.test\r\nConnection: close\r\n\r\n`
    );
    expect(said).toContain("302 Found");
    expect(ask).toHaveBeenCalledOnce();
    await expect(connects("inside.test", 80)).resolves.toContain("403");
  });

  it.each([
    ["an address inside", "inside.test"],
    ["a name with one address inside among others", "both.test"],
    ["an address inside, written as one", INSIDE],
    ["an address inside, written as a number", "167772167"],
    ["the machine the server is on", "same-machine.test"],
    ["the server, by its address", "127.0.0.9"],
    ["the server, by a name that leads elsewhere from here", "popos.test"],
    ["the server, by its name with a dot at the end", "POPOS.test."],
  ])("doesn't lead to %s", async (_what, host) => {
    const way = open();
    await expect(connects(host)).resolves.toBe("HTTP/1.1 403 Forbidden");
    expect(way.told()).toMatchObject([{ why: "inside" }]);
    expect(asked).toHaveLength(0);
  });

  it.each(["list", "port"] as const)(
    "doesn't even look up what the server refuses for its %s",
    async (why) => {
      const way = open();
      ask.mockResolvedValue(why);
      await expect(connects("site.test")).resolves.toBe(
        "HTTP/1.1 403 Forbidden"
      );
      const plain = await says(
        `GET http://site.test:${port}/ HTTP/1.1\r\nHost: site.test\r\nConnection: close\r\n\r\n`
      );
      expect(plain).toContain("403 Forbidden");
      expect(lookup).not.toHaveBeenCalled();
      expect(way.told()).toStrictEqual([{ place: `site.test:${port}`, why }]);
      // Once for each script.
      expect(way.told()).toStrictEqual([]);
    }
  );

  it("leads nowhere when the server doesn't say, or nobody knows the name", async () => {
    const way = open();
    await expect(connects("unknown.test")).resolves.toContain("502");
    await expect(connects("nowhere.test")).resolves.toContain("502");
    ask.mockRejectedValue(new Error("The server didn't say"));
    await expect(connects("site.test")).resolves.toContain("502");
    expect(asked).toHaveLength(0);
    expect(way.told()).toStrictEqual([]);
  });

  it("leads nowhere when the server's own address can't be told", async () => {
    open();
    kept.mockRejectedValue(new Error("EAI_AGAIN"));
    await expect(connects("site.test")).resolves.toContain("502");
    expect(asked).toHaveLength(0);
  });

  it.each([
    ["a user in the address", "CONNECT me@site.test:443"],
    ["no port", "CONNECT site.test"],
    ["a port there isn't", "CONNECT site.test:99999"],
    ["https with no line of its own", "GET https://site.test/"],
    ["no place at all", "GET /"],
    [
      "two lengths",
      `POST http://site.test/`,
      "Content-Length: 5\r\nContent-Length: 6",
    ],
    ["a length that isn't one", "POST http://site.test/", "Content-Length: -5"],
    ["a line that isn't a header", "GET http://site.test/", " folded"],
    ["a space before the colon", "GET http://site.test/", "X : y"],
    [
      "too many lines",
      "GET http://site.test/",
      Array.from({ length: 200 }, () => "a:").join("\r\n"),
    ],
    ["a head too long", "GET http://site.test/", `X: ${"a".repeat(40_000)}`],
  ])("takes no request with %s", async (_what, line, header = "X: y") => {
    open();
    await expect(
      says(`${line} HTTP/1.1\r\nHost: x\r\n${header}\r\n\r\n`)
    ).resolves.toMatch(/^(?:HTTP\/1\.1 (?:400|502).*)?$/su);
    expect(ask).not.toHaveBeenCalled();
  });

  it("asks about two places at once, however many the code tries", async () => {
    const answers: (() => void)[] = [];
    ask.mockImplementation(
      async () =>
        // oxlint-disable-next-line promise/avoid-new -- answered below
        await new Promise((resolve) => {
          answers.push(() => {
            resolve("list");
          });
        })
    );
    open();
    const all = Promise.all(
      ["a", "b", "c", "d", "e"].map(
        async (name) => await connects(`${name}.test`)
      )
    );
    for (const many of [2, 3, 4, 5, 5]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer after the other
      await soon(() => {
        expect(ask).toHaveBeenCalledTimes(many);
      });
      // oxlint-disable-next-line no-await-in-loop -- time to ask one too many
      await setTimeout(20);
      expect(ask).toHaveBeenCalledTimes(many);
      answers.shift()?.();
    }
    await expect(all).resolves.toStrictEqual(
      Array.from({ length: 5 }, () => "HTTP/1.1 403 Forbidden")
    );
  });

  it("goes on for one call after another, with few of them waiting", async () => {
    open();
    await soon(() => {
      expect(left).toBe(4);
    });
    for (let n = 0; n < 6; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await expect(connects("site.test")).resolves.toContain("200");
    }
    await soon(() => {
      expect(left).toBe(10);
    });
  });

  it("holds only so many calls at once", async () => {
    open();
    for (let n = 0; n < 40; n += 1) {
      // oxlint-disable-next-line no-await-in-loop -- in order
      await calls();
    }
    await soon(() => {
      expect(left).toBe(32);
      expect(made).toHaveLength(8);
    });
    sockets.find((one) => one.localPort !== portOf(box))?.destroy();
    await soon(() => {
      expect(made).toHaveLength(7);
    });
  });

  it("asks for a call again when the box couldn't leave one", async () => {
    let tries = 0;
    open({
      call: async () => {
        tries += 1;
        return await Promise.reject(new Error("busy"));
      },
    });
    await soon(() => {
      expect(tries).toBeGreaterThan(4);
    });
  });

  it("ends once more went through than an environment may have", async () => {
    const way = open({ most: 1_000_000 });
    const code = await calls();
    code.write(
      `CONNECT site.test:${port} HTTP/1.1\r\nHost: x\r\n\r\nGET /much HTTP/1.1\r\nHost: x\r\n\r\n`
    );
    code.resume();
    await once(code, "end");
    await expect(connects("site.test")).resolves.toContain("403");
    expect(way.told()).toMatchObject([{ why: "much" }]);
  });

  it("counts what a plain request brings too", async () => {
    const way = open({ most: 1_000_000 });
    const much = `GET http://site.test:${port}/much HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`;
    await says(much).catch(() => "");
    await expect(connects("site.test")).resolves.toContain("403");
    expect(way.told()).toMatchObject([{ why: "much" }]);
  });

  it("cuts what is under way when it ends, and takes nothing more", async () => {
    const way = open();
    const code = await calls();
    code.write(
      `CONNECT site.test:${port} HTTP/1.1\r\nHost: x\r\n\r\nGET /wait HTTP/1.1\r\nHost: x\r\n\r\n`
    );
    await soon(() => {
      expect(asked).toHaveLength(1);
    });
    const before = left;
    way.end();
    code.resume();
    await once(code, "end");
    await soon(() => {
      expect(asked[0]?.socket.destroyed).toBeTruthy();
    });
    expect(left).toBe(before);
  });
});
