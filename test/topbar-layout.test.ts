// The name in a conversation's header needs a browser: how much of it shows is the stylesheets' alone. It was cut to
// nothing when it was alone there, because its share was of a title no wider than itself.
import { existsSync, readFileSync } from "node:fs";

import { chromium } from "playwright";
import type { Browser } from "playwright";
import { afterAll, describe, expect, it, vi } from "vitest";

const css = ["styles", "desktop", "rail", "leve"]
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

afterAll(async () => {
  await browser?.close();
});

const PEOPLE = '<button class="tag">3 people</button>';
const TOPIC = `<span class="topbar__topic">${"What we settle this quarter ".repeat(20)}</span>`;
const PEEK = '<button class="icon-btn topbar__peek"></button>';

// Every letter as wide as the next, so that the fonts of the machine decide nothing.
const header = (name: string, before: string, after: string): string => `
  <!doctype html><html><style>${css}
  .topbar { font-family: monospace }</style>
  <div class="app"><aside class="sidebar"></aside><main class="main"><div class="split"><section class="conversation"><header class="topbar">
    <div class="topbar__title">
      ${before}<button class="topbar__name"><svg width="16" height="16"></svg><h1>${name}</h1></button>${after}
    </div>
    <div class="topbar__actions"><button class="icon-btn"></button></div>
  </header></section></div></main></div>`;

// How much of the name shows, from 0 to 1, and whether what is beside it stays off the actions.
const measure = async (
  width: number,
  html: string
): Promise<{ apart: boolean; shown: number }> => {
  const view = await browser?.newPage({ viewport: { height: 600, width } });
  if (!view) {
    throw new Error("no browser");
  }
  await view.setContent(html);
  const found = await view.locator(".topbar").evaluate((bar) => {
    const name = bar.querySelector("h1");
    const title = bar.querySelector(".topbar__title")?.lastElementChild;
    const actions = bar.querySelector(".topbar__actions");
    return {
      apart:
        (title?.getBoundingClientRect().right ?? Infinity) <=
        (actions?.getBoundingClientRect().left ?? 0),
      shown: (name?.clientWidth ?? 0) / (name?.scrollWidth ?? 1),
    };
  });
  await view.close();
  return found;
};

const NAME = "sales-in-second-half";
const ALONE: [string, string][] = [
  ["alone", ""],
  ["beside the button that opens the sidebar", PEEK],
];

describe.skipIf(!browser)("the name in a conversation's header", () => {
  it.each([
    ...ALONE.map(([what, before]) => [what, before, ""]),
    ["with who reads it", "", PEOPLE],
    ["with a long topic", "", TOPIC],
  ])("is whole %s", async (_, before, after) => {
    const all = await Promise.all(
      [1920, 1280, 900].map(
        async (width) => await measure(width, header(NAME, before, after))
      )
    );
    expect(all).toStrictEqual(all.map(() => ({ apart: true, shown: 1 })));
  });

  it.each(ALONE)("is whole %s on a phone", async (_, before) => {
    await expect(measure(390, header(NAME, before, ""))).resolves.toStrictEqual(
      { apart: true, shown: 1 }
    );
  });

  it("leaves room for the topic when it is longer than the header", async () => {
    const { apart, shown } = await measure(
      1280,
      header("a-very-long-name-".repeat(20), "", TOPIC)
    );
    expect(apart).toBeTruthy();
    expect(shown).toBeGreaterThan(0.1);
    expect(shown).toBeLessThan(0.5);
  });
});
