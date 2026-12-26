// What an answer searched the web for, and what had gone out when it was stopped, on a phone and on a computer. How much
// room the words get is the stylesheets' alone, so it needs a browser.
import { existsSync, readFileSync } from "node:fs";

import { chromium } from "playwright";
import type { Browser } from "playwright";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";

import { WebPages, WebSearches } from "../src/renderer/src/components/WebPages";
import { LANGS, setLang } from "../src/shared/lang";

const css = ["styles", "desktop", "rail", "completo", "postgres-agents"]
  .map((name) =>
    readFileSync(
      new URL(`../src/renderer/src/${name}.css`, import.meta.url),
      "utf-8"
    )
  )
  .join("\n");

// Playwright's own Chromium, or the Chrome that a CI runner has. With neither, there is nothing to measure.
const launch = async (): Promise<Browser | undefined> => {
  const own = existsSync(chromium.executablePath());
  try {
    return await chromium.launch(own ? {} : { channel: "chrome" });
  } catch {
    return undefined;
  }
};
const browser = await launch();
vi.setConfig({ hookTimeout: 30_000, testTimeout: 30_000 });

afterEach(() => {
  setLang("en");
});

afterAll(async () => {
  await browser?.close();
});

const SEARCHES = [
  "price of a team plan for ten people",
  "team plans compared, billed by the year, with a discount for more people and what changes in the support",
];
// The room an answer has: on phones, and on a computer.
const PHONE = [206, 246, 276, 340] as const;
const WIDE = [560, 680, 760];

interface Box {
  bottom: number;
  left: number;
  right: number;
  top: number;
}

// Every letter is as wide as the next, so that the fonts of the machine decide nothing.
const measured = async (
  width: number,
  what: ReactNode,
  parts: readonly string[]
): Promise<{ edge: Box; found: Box[][] }> => {
  const view = await browser?.newPage({
    viewport: { height: 600, width: width > 400 ? 1280 : 390 },
  });
  if (!view) {
    throw new Error("no browser");
  }
  await view.setContent(`<!doctype html><html><style>${css}
    #at, #at * { font-family: monospace }</style>
    ${renderToStaticMarkup(
      <div id="at" style={{ width }}>
        {what}
      </div>
    )}</html>`);
  const boxes = await view.evaluate(
    (selectors) =>
      selectors.map((one) =>
        [...document.querySelectorAll(one)].map((el): Box => {
          const { bottom, left, right, top } = el.getBoundingClientRect();
          return { bottom, left, right, top };
        })
      ),
    ["#at", ...parts]
  );
  await view.close();
  const [[edge] = [], ...found] = boxes;
  if (!edge) {
    throw new Error("nothing drawn");
  }
  return { edge, found };
};

const searched = async (
  width: number
): Promise<{ each: Box[]; edge: Box; label: Box; list: Box }> => {
  const { edge, found } = await measured(
    width,
    <WebSearches searches={SEARCHES} />,
    [".web-pages__label", ".web-pages ul", ".web-pages li"]
  );
  const [[label] = [], [list] = [], each = []] = found;
  if (!label || !list) {
    throw new Error("nothing drawn");
  }
  return { each, edge, label, list };
};

describe.skipIf(!browser)("what an answer searched the web for", () => {
  it.each(PHONE)("takes the whole line on a phone, at %i", async (width) => {
    const { edge, label, list } = await searched(width);
    expect(list.top).toBeGreaterThanOrEqual(label.bottom);
    expect(list.left).toBe(edge.left);
    expect(list.right).toBe(edge.right);
  });

  it.each(WIDE)("stays beside whom it went to, at %i", async (width) => {
    const { edge, label, list } = await searched(width);
    expect(list.top).toBeLessThan(label.bottom);
    expect(list.left).toBeGreaterThan(label.right);
    expect(list.right).toBeLessThanOrEqual(edge.right);
  });

  it.each([...PHONE, ...WIDE])(
    "shows where one ends and the next begins, at %i",
    async (width) => {
      const { each } = await searched(width);
      const [one, two] = each;
      expect(each).toHaveLength(2);
      expect((two?.top ?? 0) - (one?.bottom ?? 0)).toBeGreaterThanOrEqual(4);
    }
  );

  it.each(LANGS)(
    "keeps whom it went to inside the narrowest phone, in %s",
    async (code) => {
      setLang(code);
      const { edge, label } = await searched(PHONE[0]);
      expect(label.left).toBe(edge.left);
      expect(label.right).toBeLessThanOrEqual(edge.right);
    }
  );

  it("leaves the pages it read on one line each, beside their name", async () => {
    const { edge, found } = await measured(
      276,
      <WebPages
        pages={[
          "https://example.com/plans",
          `https://example.com/${"plans-".repeat(20)}`,
        ]}
      />,
      [".web-pages__label", ".web-pages ul", ".web-pages li"]
    );
    const [[label] = [], [list] = [], [short, long] = []] = found;
    expect((long?.bottom ?? 0) - (long?.top ?? 0)).toBe(
      (short?.bottom ?? 0) - (short?.top ?? 1)
    );
    expect(list?.left).toBeGreaterThan(label?.right ?? edge.right);
    expect(list?.right).toBeLessThanOrEqual(edge.right);
  });
});

const line = (words: string): ReactNode => (
  <div className="agent-status__line">
    <span className="grow">
      <span id="words">{words}</span>
    </span>
    <button className="btn btn--sm" type="button">
      Try again
    </button>
  </div>
);

const room = async (
  width: number,
  words: string
): Promise<{ above: number; tall: number; under: number }> => {
  const { found } = await measured(width, line(words), [
    ".agent-status__line",
    "#words",
  ]);
  const [[box] = [], [said] = []] = found;
  if (!box || !said) {
    throw new Error("nothing drawn");
  }
  return {
    above: said.top - box.top,
    tall: box.bottom - box.top,
    under: box.bottom - said.bottom,
  };
};

describe.skipIf(!browser)("the line that says an answer was stopped", () => {
  it("keeps several lines off its edges on a phone", async () => {
    const { above, under } = await room(
      350,
      `You stopped Lia's answer. Already sent to Exa: "${SEARCHES[0]}".`
    );
    expect(above).toBeGreaterThanOrEqual(6);
    expect(under).toBeGreaterThanOrEqual(6);
  });

  it("is as tall as before with one line", async () => {
    const { tall } = await room(760, "You stopped Lia's answer.");
    expect(tall).toBe(36);
  });
});
