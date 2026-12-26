// What the way out makes of the heads of plain http (src/runner/head.ts). What it
// does with them is in runner-way-out.test.ts.
import { describe, expect, it } from "vitest";

import { requestOf } from "../src/runner/head.ts";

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
