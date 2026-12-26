// What the way out makes of the heads of plain http (src/runner/head.ts). What it
// does with them is in runner-way-out.test.ts.
import { PassThrough } from "node:stream";
import { text } from "node:stream/consumers";
import { setImmediate as tick } from "node:timers/promises";

import { describe, expect, it } from "vitest";

import { headOf, requestOf } from "../src/runner/head.ts";
import { held } from "./helpers/held";

const END = "\r\n\r\n";
const MOST = 32_768;

// Each piece is one of its own when it is read, however short.
const arriving = async (
  ...pieces: string[]
): Promise<{ from: PassThrough; head: Promise<string> }> => {
  const from = new PassThrough();
  const head = headOf(from);
  // Its end may be told before the test asks for it.
  head.catch(() => {});
  for (const piece of pieces) {
    from.write(piece, "latin1");
    // oxlint-disable-next-line no-await-in-loop -- one after the other
    await tick();
  }
  return { from, head };
};

const post = (...lines: string[]): string =>
  ["POST http://site.test/a HTTP/1.1", ...lines].join("\r\n");

describe("a request's body", () => {
  it.each([
    ["is as long as it says", ["Content-Length: 5"], 5],
    ["is none when it says nothing", ["Host: x"], 0],
    [
      "goes on when it comes in pieces",
      ["Transfer-Encoding: chunked"],
      Infinity,
    ],
    [
      "goes on when it comes in pieces, whatever length it says",
      ["Content-Length: 5", "Transfer-Encoding: chunked"],
      Infinity,
    ],
  ])("%s", (_what, lines, body) => {
    expect(requestOf(post(...lines))?.plain?.body).toBe(body);
  });
});

const eachOf = (words: string): string[] => words.match(/./gsu) ?? [];

describe("a head", () => {
  const head = "GET / HTTP/1.1\r\nX: \u00E9\r\nHost: x";

  it("is read when it comes a byte at a time", async () => {
    const { from, head: read } = await arriving(...eachOf(`${head}${END}rest`));
    from.end();
    await expect(read).resolves.toBe(head);
    await expect(text(from)).resolves.toBe("rest");
  });

  it.each([0, 1, 2, 3, 4])(
    "is read when its end comes in two, after %i",
    async (at) => {
      const { from, head: read } = await arriving(
        head + END.slice(0, at),
        `${END.slice(at)}rest`
      );
      from.end();
      await expect(read).resolves.toBe(head);
      await expect(text(from)).resolves.toBe("rest");
    }
  );

  it("isn't over at an end that only began", async () => {
    const odd = "a\r\n\rb\r\nc\r\n\r";
    const { head: read } = await arriving(...eachOf(`${odd}d${END}`));
    await expect(read).resolves.toBe(`${odd}d`);
  });

  it("gives back all that came after it, in its order", async () => {
    const rest = Array.from({ length: 50_000 }, (_, n) => n).join(" ");
    const { from, head: read } = await arriving(
      `${head}${END}${rest}`,
      ...eachOf(`${END}more`)
    );
    from.end();
    await expect(read).resolves.toBe(head);
    await expect(text(from)).resolves.toBe(`${rest}${END}more`);
  });

  it.each([
    ["in one", (all: string) => [all]],
    ["in pieces", (all: string) => all.match(/.{1,1000}/gsu) ?? []],
  ])("is only so long, %s", async (_how, cut) => {
    const longest = "a".repeat(MOST);
    const fits = await arriving(...cut(longest + END));
    await expect(fits.head).resolves.toBe(longest);
    const over = await arriving(...cut(`${longest}a${END}`));
    await expect(over.head).rejects.toThrow("too long");
    const never = await arriving(...cut(`${longest}aaaa`));
    await expect(never.head).rejects.toThrow("too long");
  });

  it("ends with what it comes from", async () => {
    const { from, head: read } = await arriving(head);
    from.end();
    await expect(read).rejects.toThrow("middle of a head");
  });

  it("takes as much to read, whatever its pieces", async () => {
    const heads: Promise<string>[] = [];
    const froms: PassThrough[] = [];
    const before = held();
    for (let n = 0; n < 4; n += 1) {
      const from = new PassThrough();
      froms.push(from);
      heads.push(headOf(from));
      // Reading by then, so that no two pieces come as one.
      // oxlint-disable-next-line no-await-in-loop -- one after the other
      await tick();
      for (let at = 0; at < 30_000; at += 1) {
        from.write(Buffer.from([97]));
      }
    }
    expect(held() - before).toBeLessThan(1_000_000);
    for (const from of froms) {
      from.end(END);
    }
    await expect(Promise.all(heads)).resolves.toStrictEqual(
      Array.from({ length: 4 }, () => "a".repeat(30_000))
    );
  }, 20_000);
});
