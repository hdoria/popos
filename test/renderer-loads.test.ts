// What the app's page may load on its own
// (docs/adr/0018-paginas-da-web.md): an answer may carry the words of a page
// somebody else wrote, and a picture in them would tell its site what was said,
// with nobody opening anything.
import { readFileSync } from "node:fs";
import path from "node:path";

import { parseHTML } from "linkedom";
import { describe, expect, it } from "vitest";

const html = readFileSync(
  path.join(import.meta.dirname, "../src/renderer/index.html"),
  "utf-8"
);
const { document } = parseHTML(html);
const metaOf = (name: string): string =>
  document
    .querySelector(`meta[http-equiv="${name}"]`)
    ?.getAttribute("content") ?? "";
const policy = new Map(
  metaOf("Content-Security-Policy")
    .split(";")
    .map((rule) => {
      const [name = "", ...from] = rule.trim().split(/\s+/u);
      return [name, from] as const;
    })
);

describe("the app's page", () => {
  it("loads pictures and everything else only from its own server", () => {
    expect(policy.get("default-src")).toStrictEqual(["'self'"]);
    // The one site that isn't: a video's own thumbnail, asked for by its code.
    expect(policy.get("img-src")).toStrictEqual([
      "'self'",
      "data:",
      "tucano:",
      "https://i.ytimg.com",
    ]);
    // No other rule opens what default-src closes.
    for (const [name, from] of policy) {
      const outside = from.filter((source) =>
        /^(?:https?:|wss?:|\*)/u.test(source)
      );
      expect([name, outside]).toStrictEqual([
        name,
        {
          "frame-src": ["http://127.0.0.1:*"],
          "img-src": ["https://i.ytimg.com"],
        }[name] ?? [],
      ]);
    }
  });

  it("says it before anything that could load", () => {
    const [first] = document.querySelectorAll("link, script, style, img");
    const at = html.indexOf("Content-Security-Policy");
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(html.search(/<(?:link|script|style|img)\b/u));
    expect(first).toBeDefined();
  });

  it("looks up no address of a link before somebody opens it", () => {
    expect(metaOf("x-dns-prefetch-control")).toBe("off");
  });
});
