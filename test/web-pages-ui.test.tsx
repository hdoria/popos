// The web pages, and what was searched, under an agent's answer
// (src/renderer/src/components/WebPages.tsx).
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { WebPages, WebSearches } from "../src/renderer/src/components/WebPages";
import { L } from "../src/shared/lang";

describe("the web pages an answer read", () => {
  it("are links that open outside, each with its whole address", () => {
    const one = "https://www.example.com/";
    const two = "https://example.org/a/plan?for=teams&year=2026";
    const html = renderToStaticMarkup(<WebPages pages={[one, two]} />);
    expect(html).toContain(L("ui.webPages.read", { count: 2 }));
    expect(html.match(/<a /gu)).toHaveLength(2);
    expect(html).toContain(`href="${one}"`);
    expect(html).toContain(">example.com</a>");
    expect(html).toContain(">example.org/a/plan?for=teams&amp;year=2026</a>");
    // The page it opens can't reach this one, nor hear where it came from.
    expect(html.match(/rel="noopener noreferrer"/gu)).toHaveLength(2);
    expect(html.match(/target="_blank"/gu)).toHaveLength(2);
    expect(html).not.toContain("<img");
  });

  it("say it of one as of one", () => {
    const html = renderToStaticMarkup(
      <WebPages pages={["https://example.com/plans"]} />
    );
    expect(html).toContain(L("ui.webPages.read", { count: 1 }));
  });
});

describe("what an answer searched the web for", () => {
  it("is said whole and as text, with whom it went to, and leads nowhere", () => {
    const long = `team plans ${"x".repeat(180)}`;
    const html = renderToStaticMarkup(
      <WebSearches searches={[long, "<b>prices</b>", long]} />
    );
    const label = L("ui.webPages.searched", { count: 2, service: "Exa" });
    expect(html).toContain(label);
    expect(html).toContain(`<ul aria-label="${label}">`);
    // The same words twice are said once.
    expect(html.match(/<li>/gu)).toHaveLength(2);
    expect(html).toContain(`<li>${long}</li>`);
    expect(html).toContain("&lt;b&gt;prices&lt;/b&gt;");
    expect(html).not.toContain("<a ");
  });
});
