// The four ways a routine repeats need a browser to be placed. They were one line that neither shrank nor wrapped, wider
// than the form on a phone, and the last of them, on a date, was past its edge.
import { existsSync, readFileSync } from "node:fs";

import { parseHTML } from "linkedom";
import { chromium } from "playwright";
import type { Browser, Page as View } from "playwright";
import { act } from "react";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { State } from "../src/renderer/src/store";
import { L, setLang } from "../src/shared/lang";
import type { Lang } from "../src/shared/lang";
import type { Agent, Conversation } from "../src/shared/types";

// Where the app's page is drawn, to be measured in the browser as it comes out.
const dom = parseHTML(
  '<!doctype html><html><body><div id="root"></div></body></html>'
);
class Watcher {
  disconnect = vi.fn<() => void>();
  observe = vi.fn<() => void>();
}
Object.assign(globalThis, {
  Element: dom.Element,
  HTMLElement: dom.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  Node: dom.Node,
  ResizeObserver: Watcher,
  cancelAnimationFrame: vi.fn<() => void>(),
  document: dom.document,
  matchMedia: () => ({ matches: false }),
  requestAnimationFrame: vi.fn<() => number>(),
  window: dom.window,
});
Object.assign(dom.window, { tucano: {} });
vi.mock(import("open-bot-avatar/dom"), () => ({
  mountAvatar: () => ({
    destroy: vi.fn<() => void>(),
    update: vi.fn<() => void>(),
  }),
}));
let state: State;
vi.mock(import("../src/renderer/src/store"), async (original) => ({
  ...(await original()),
  useStore: <T,>(select: (s: State) => T): T => select(state),
}));

const { createRoot } = await import("react-dom/client");
const { RoutinesPage } =
  await import("../src/renderer/src/components/Routines");
const { setAgentAccess } = await import("../src/renderer/src/postgres-agents");
const { setServed } = await import("../src/renderer/src/served");
const { getState } = await import("../src/renderer/src/store");

const LIA: Agent = {
  archived: false,
  color: "sky",
  computer: false,
  effort: "low",
  grants: {},
  handle: "lia",
  id: "a1",
  instructions: "",
  limit: 0,
  memory: "auto",
  modelId: "sonnet",
  name: "Lia",
  role: "",
  used: 0,
};
const DM: Conversation = {
  id: "d1",
  kind: "dm",
  members: ["a1"],
  name: "a1",
  owner: "ana",
};

const read = (path: string): Buffer =>
  readFileSync(new URL(`../${path}`, import.meta.url));

// One font in the place of the machine's own, which the app writes with: how much room a word takes is the same everywhere.
const LETTERS = {
  latin: "U+0000-00FF, U+0131",
  "latin-ext": "U+0100-0130, U+0132-02BA",
};
const fonts = Object.entries(LETTERS)
  .map(([set, range]) => {
    const file = read(
      `node_modules/@fontsource-variable/inter/files/inter-${set}-opsz-normal.woff2`
    );
    return `@font-face { font-family: "Inter Variable"; font-weight: 100 900; unicode-range: ${range};
      src: url(data:font/woff2;base64,${file.toString("base64")}) }`;
  })
  .join("\n");
const css = [
  "styles",
  "skins",
  "desktop",
  "rail",
  "docs",
  "leve",
  "completo",
  "postgres-agents",
]
  .map((name) => read(`src/renderer/src/${name}.css`).toString("utf-8"))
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

let view: View;
beforeAll(async () => {
  if (browser) {
    view = await browser.newPage();
  }
});

afterAll(async () => {
  await browser?.close();
});

const press = async (button: Element): Promise<void> => {
  await act(async () => {
    button.dispatchEvent(new dom.Event("click", { bubbles: true }));
  });
};
const REPEATS = '.routine-when [role="radio"]';
// The form of a new routine, with one of the ways it repeats picked.
const draw = async (lang: Lang, picked: number): Promise<string> => {
  setLang(lang);
  setServed({
    postgres: { methods: ["listRoutines", "saveRoutine"], timeZone: "UTC" },
  });
  setAgentAccess({ manage: true, service: "available" });
  const now = getState();
  state = {
    ...now,
    agents: [LIA],
    conversations: [DM],
    people: [{ about: "", id: "ana", name: "Ana", role: "owner" }],
    ready: true,
    settings: { ...now.settings, language: lang },
    you: "ana",
  };
  const at = dom.document.querySelector("#root")!;
  const root = createRoot(at);
  await act(async () => {
    root.render(<RoutinesPage />);
  });
  await press(at.querySelector(".phead__actions .btn--primary")!);
  await press(at.querySelectorAll(REPEATS)[picked]!);
  const { innerHTML } = at;
  await act(async () => {
    root.unmount();
  });
  return innerHTML;
};
const open = async (
  width: number,
  lang: Lang,
  picked: number
): Promise<void> => {
  const drawn = await draw(lang, picked);
  await view.setViewportSize({ height: 860, width });
  await view.setContent(`<!doctype html><html data-skin="desktop" style='--font: "Inter Variable"; --i-display: var(--font)'>
    <style>${fonts}${css} * { animation: none !important; transition: none !important }</style>
    <div id="root"><div class="app"><button class="mobile-nav">Menu</button><aside class="sidebar"></aside>
    <main class="main">${drawn}</main></div></div>`);
  await view.evaluate(async () => {
    await document.fonts.ready;
  });
};

interface Thing {
  // How far the middle of its text is from its own.
  aside: number;
  bottom: number;
  // What it is painted with.
  color: string;
  cut: boolean;
  height: number;
  left: number;
  right: number;
  text: string;
  top: number;
  width: number;
}
// What is seen of these, to the pixel. The browser runs it.
const measured = (all: Element[]): Thing[] =>
  all.map((thing) => {
    const box = thing.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(thing);
    const text = range.getBoundingClientRect();
    const aside = (text.left + text.right - box.left - box.right) / 2;
    return {
      aside: Math.round(Math.abs(aside)),
      bottom: Math.round(box.bottom),
      color: getComputedStyle(thing).backgroundColor,
      cut: thing.scrollWidth > thing.clientWidth,
      height: Math.round(box.height),
      left: Math.round(box.left),
      right: Math.round(box.right),
      text: thing.textContent.trim(),
      top: Math.round(box.top),
      width: Math.round(box.width),
    };
  });
const seen = async (what: string): Promise<Thing[]> =>
  await view.locator(what).evaluateAll(measured);
const rows = (things: Thing[]): number =>
  new Set(things.map(({ top }) => top)).size;
const apart = (a: Thing, b: Thing): boolean =>
  a.right <= b.left ||
  b.right <= a.left ||
  a.bottom <= b.top ||
  b.bottom <= a.top;

// The ways that can't be read or reached whole: past an edge of their block, cut, or with another over them.
const lostOf = async (): Promise<string[]> => {
  const ways = await seen(REPEATS);
  const [block] = await seen(".routine-when");
  return ways
    .filter(
      (way) =>
        way.cut ||
        way.left < block!.left ||
        way.right > block!.right ||
        ways.some((other) => other !== way && !apart(other, way))
    )
    .map(({ text }) => text);
};

// The text of what has the focus, and of what gets it at each Tab after that.
const tabThrough = async (many: number): Promise<string[]> => {
  const here = (await view.locator(":focus").textContent()) ?? "";
  if (many <= 1) {
    return [here];
  }
  await view.keyboard.press("Tab");
  return [here, ...(await tabThrough(many - 1))];
};

const LANGS = ["en", "pt", "tr"] as const;
const PICKS = [0, 1, 2, 3] as const;
const inEach = (widths: readonly number[]): [number, Lang, number][] =>
  widths.flatMap((width) =>
    LANGS.flatMap((lang) =>
      PICKS.map((picked): [number, Lang, number] => [width, lang, picked])
    )
  );
const labels = (): string[] => [
  L("ui.routines.everyWeek"),
  L("ui.routines.monthly"),
  L("ui.routines.once"),
  L("ui.routines.onADate"),
];

describe.skipIf(!browser)("how a routine repeats, in its form", () => {
  it.each(inEach([320, 390, 560, 561, 760]))(
    "at %i, in %s, is read whole and reached by a finger, with number %i picked",
    async (width, lang, picked) => {
      await open(width, lang, picked);
      const ways = await seen(REPEATS);
      const [block] = await seen(".routine-when");
      expect(ways.map(({ text }) => text)).toStrictEqual(labels());
      await expect(lostOf()).resolves.toStrictEqual([]);
      // A finger's height, and no more: each label is on one line.
      expect(ways.map(({ height }) => height)).toStrictEqual([44, 44, 44, 44]);
      expect(Math.min(...ways.map((way) => way.width))).toBeGreaterThan(44);
      expect(ways.map(({ aside }) => aside)).toStrictEqual([0, 0, 0, 0]);
      // On one line, or two by two across the whole form: never three and one.
      expect(rows(ways)).toBe(width > 560 ? 1 : 2);
      expect(new Set(ways.map(({ left }) => left)).size).toBe(
        width > 560 ? 4 : 2
      );
      const across =
        ways[0]!.left - block!.left === block!.right - ways[3]!.right;
      expect(across).toBe(width <= 560);
      // The one picked is the only one with a color of its own.
      const others = ways.filter((_, i) => i !== picked);
      expect(new Set(others.map(({ color }) => color)).size).toBe(1);
      expect(ways[picked]!.color).not.toBe(others[0]!.color);
    }
  );

  // A browser may be set to never write smaller than this.
  it.each(inEach([320]))(
    "at %i, in %s, wraps rather than leave the form with larger letters, with number %i picked",
    async (width, lang, picked) => {
      await open(width, lang, picked);
      await view.addStyleTag({
        content: "button { font-size: 16px !important }",
      });
      await expect(lostOf()).resolves.toStrictEqual([]);
    }
  );

  it.each(LANGS)(
    "on a phone, in %s, is read in the order Tab goes through",
    async (lang) => {
      await open(390, lang, 0);
      const ways = await seen(REPEATS);
      const asRead = ways.toSorted((a, b) => a.top - b.top || a.left - b.left);
      await view.locator(REPEATS).first().focus();
      const reached = await tabThrough(ways.length);
      expect(reached).toStrictEqual(labels());
      expect(asRead.map(({ text }) => text)).toStrictEqual(labels());
    }
  );

  it.each(LANGS)(
    "on a phone, in %s, leaves the week and the list on one line",
    async (lang) => {
      await open(390, lang, 0);
      const ways = await seen('.rt-bar__views [role="radio"]');
      expect(ways).toHaveLength(2);
      expect(rows(ways)).toBe(1);
      expect(Math.max(...ways.map(({ height }) => height))).toBeLessThan(44);
    }
  );

  // Wider than a phone, as it was.
  it.each(inEach([761, 1280]))(
    "at %i, in %s, is one low line beside its name, with number %i picked",
    async (width, lang, picked) => {
      await open(width, lang, picked);
      const ways = await seen(REPEATS);
      const [name] = await seen(".routine-when__k");
      expect(ways.map(({ text }) => text)).toStrictEqual(labels());
      expect(rows(ways)).toBe(1);
      expect(ways[0]!.height).toBe(27);
      expect(name!.right).toBeLessThan(ways[0]!.left);
      expect(name!.top).toBeLessThan(ways[0]!.bottom);
    }
  );
});
